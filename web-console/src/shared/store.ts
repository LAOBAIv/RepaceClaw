import { create } from "zustand";
import {
  api,
  ApiError,
  getToken,
  getUserId,
  onUnauthorized,
  TOKEN_KEY,
  USER_KEY
} from "./api";
import { streamTaskEvents } from "./sse";
import { selectableDevices } from "./deviceFilter";
import type { Device, Session, SseFrame, Task } from "./types";
import { isAbortError, listMessages, streamChat, type ChatMessage } from "./chat";
import { clearProfileCache } from "./profile";
import { compareTimeline, isSessionArchived, isSessionPinned, sessionAgent, sessionSort, replyOfTask, timeValue } from "./util";
import {
  readPinnedIds,
  reconcilePinnedSessions,
  resolvePinnedScope,
  updateStoredPinnedId,
  type PinnedScope
} from "./pinned";
import {
  clearActiveSessionId,
  isActiveSessionPersistenceEnabled,
  isRestorableSession,
  readActiveSessionId,
  resolveActiveSessionScope,
  resolveRestoreSession,
  writeActiveSessionId,
  type ActiveSessionScope
} from "./activeSession";

import type { ReasoningEffort } from "./types";

/** 设备选择里的「对话」：与 AI 模型直连，不派发到任何电脑 */
export const DIRECT_CHAT_DEVICE_ID = "__direct_chat__";
const DEVICE_PREF_KEY = "repace_device_id_v1";
/** 会话列表请求序号：后发请求覆盖先发请求，旧响应晚到丢弃，避免刚重命名被旧轮询回滚 */
let sessionsSeq = 0;
/** 正在 PATCH 改名的会话：轮询详情时暂不覆盖本地标题，失败由 renameSession 统一回滚 */
const renamingSessions = new Set<string>();
/** 同一会话的全量消息拉取在途时复用同一个请求，避免 selectSession 与 useSessionSync 首轮重复拉取 */
const messagesInflight = new Map<string, Promise<void>>();

function readDevicePref(): string {
  try {
    return localStorage.getItem(DEVICE_PREF_KEY) || DIRECT_CHAT_DEVICE_ID;
  } catch {
    return DIRECT_CHAT_DEVICE_ID;
  }
}

function writeDevicePref(deviceId: string): void {
  try {
    localStorage.setItem(DEVICE_PREF_KEY, deviceId);
  } catch {
    /* 隐私模式忽略持久化失败 */
  }
}

/** 进行中的一轮（一次只跑一个，与后端串行口径一致）
 *  kind=chat：模型流式回答（默认能力）；kind=task：派设备执行（显式「执行」） */
export interface LiveTask {
  kind: "chat" | "task";
  taskId: string | null;
  messageId: string | null;
  sessionId: string;
  instruction: string;
  /** chat 时累积 assistant 增量文本 */
  text: string;
  model: string | null;
  agentId: string | null;
  frames: SseFrame[];
  phase: "connecting" | "running" | "finished" | "aborted";
  error: string | null;
}

/** 历史消息拉取失败的降级信息（顶部红字：历史加载失败 · GET /chat/messages） */
export interface MessagesError {
  sessionId: string;
  endpoint: string;
  status: number;
  message: string;
}

interface AppState {
  token: string | null;
  userId: string | null;
  loggingIn: boolean;
  loginError: string | null;

  sessions: Session[];
  sessionsLoading: boolean;
  sessionsError: string | null;

  devices: Device[];
  deviceId: string | null;
  devicesError: string | null;

  activeId: string | null;
  tasks: Record<string, Task[]>;
  tasksLoading: string | null;
  tasksError: string | null;

  /** 每个会话的对话消息（user / assistant / task），按时间升序 */
  messages: Record<string, ChatMessage[]>;
  messagesLoading: string | null;
  messagesError: MessagesError | null;

  live: LiveTask | null;
  actionError: string | null;

  /** 另一台设备正在生成当前会话：顶部提示 + 本端发送置灰 */
  remoteGenerating: { sessionId: string; owner: string } | null;
  /** 多端同步提示（例如「已在另一台设备继续此会话」） */
  syncNotice: string | null;

  collapsed: Record<string, boolean>;
  search: string;

  login: (username: string, password: string) => Promise<void>;
  logout: () => void;
  boot: () => Promise<void>;

  loadSessions: () => Promise<void>;
  loadDevices: () => Promise<void>;
  selectSession: (sessionId: string) => Promise<void>;
  loadTasks: (sessionId: string) => Promise<void>;
  loadMessages: (sessionId: string) => Promise<void>;
  /** 增量拉取（since=最后一条 message_id），5 秒一次 / focus 立即 */
  syncMessages: (sessionId: string) => Promise<void>;
  /** 静默刷新会话列表（15 秒一次 / focus 立即） */
  syncSessions: () => Promise<void>;
  /** 当前会话详情：判断另一端是否正在生成 */
  pollSession: (sessionId: string) => Promise<void>;
  clearSyncNotice: () => void;

  createSession: (parentId?: string | null, pluginIds?: string[]) => Promise<Session | null>;
  renameSession: (sessionId: string, title: string) => Promise<boolean>;
  pinSession: (sessionId: string, pinned: boolean) => Promise<boolean>;
  archiveSession: (sessionId: string) => Promise<void>;
  setSessionArchived: (sessionId: string, archived: boolean) => Promise<boolean>;
  promoteSession: (sessionId: string) => Promise<void>;

  setDevice: (deviceId: string) => void;
  toggleCollapse: (sessionId: string) => void;
  setSearch: (value: string) => void;
  clearActionError: () => void;

  send: (
    instruction: string,
    model?: string,
    reasoningEffort?: ReasoningEffort,
    fileIds?: string[],
    pluginIds?: string[]
  ) => Promise<SendResult>;
  runTask: (
    instruction: string,
    reasoningEffort?: ReasoningEffort,
    fileIds?: string[],
    pluginIds?: string[]
  ) => Promise<SendResult>;
  stop: () => Promise<void>;
}

/** 发送结果：409 等失败由调用方决定是否恢复输入，禁止假装成功 */
export interface SendResult {
  ok: boolean;
  status?: number;
  detail?: string;
}

let streamAbort: AbortController | null = null;
let chatAbort: AbortController | null = null;
let msgSeq = 0;
const localId = (prefix: string): string => `${prefix}_${Date.now().toString(36)}${(msgSeq++).toString(36)}`;
const nowIso = (): string => new Date().toISOString();

/** 乐观消息的本地 id（u_xxx / a_xxx）：服务端不认识，也不能当增量游标用 */
const LOCAL_ID_RE = /^[ua]_[0-9a-z]+$/i;
const isLocalId = (id: string | null | undefined): boolean => Boolean(id) && LOCAL_ID_RE.test(String(id));
/** 同一句话的容忍窗口：本地乐观行与服务端行的 created_at 差通常不到 1 秒 */
const RECONCILE_WINDOW_MS = 60_000;

/** 空回复的兜底文案：服务端这一行存的是空串，本地兜底写了这句，必须视为同一句 */
const EMPTY_REPLY_FALLBACK = "（模型没有返回内容）";
const normText = (value: string | null | undefined): string => (value ?? "").trim();
/** 同一句回复的两种身份（服务端空串 / 本地兜底文案）也算同一句；
 *  流式半截文本与后来的全文（一侧是另一侧前缀且够长）也按同一句处理，避免半截行和全文行同屏。 */
const sameReply = (a: string | null | undefined, b: string | null | undefined): boolean => {
  const x = normText(a);
  const y = normText(b);
  if (x === y) return true;
  if ((x === "" && y === EMPTY_REPLY_FALLBACK) || (y === "" && x === EMPTY_REPLY_FALLBACK)) return true;
  if (x.length >= 8 && y.startsWith(x)) return true;
  if (y.length >= 8 && x.startsWith(y)) return true;
  return false;
};

/**
 * 时间线排序（唯一的排序入口，渲染层按数组顺序画，别再按毫秒二次排序）。
 * 排序键是「秒」，不是毫秒：服务端的 created_at 只到秒（`2026-12-16T01:01:41+0800`），
 * 而且它把 assistant 行的 created_at 写成与 user 行同一秒（实测 user 01:01:41 / assistant 01:01:41）；
 * 本地乐观行却是 `nowIso()` 的毫秒值（…41.4xx）。若按毫秒升序，回答（.000）会排到提问（.4xx）前面，
 * 屏幕上就是「回答跑到提问上方，下面又有一条回答」。
 * 同一秒内按 role 定序，同秒同 role 再按 id（服务端是 ULID，天然单调）兜底，保证结果稳定。
 */
function sortMessages(list: ChatMessage[]): ChatMessage[] {
  return list
    .slice()
    .sort((a, b) => compareTimeline({ ts: a.created_at, role: a.role, key: a.id }, { ts: b.created_at, role: b.role, key: b.id }));
}
/** 发送锁（store 层，不只是按钮 disabled）：连点、回车+点击、流未结束都不许再发一次 */
let sendInFlight = false;
/** 新建会话请求去重：同一父级（根会话用 __root__）在途时，连点复用同一个 POST 结果 */
const createSessionInFlight = new Map<string, Promise<Session | null>>();

function sortSessionList(list: Session[]): Session[] {
  return list.slice().sort(sessionSort);
}

/** 当前登录用户/租户的置顶本地缓存作用域（token 或会话列表带 tenant_id） */
function currentPinScope(state: { userId: string | null; token: string | null; sessions: Session[] }): PinnedScope {
  return resolvePinnedScope(state.userId, state.token, state.sessions);
}

/** 当前登录用户/租户的 activeSessionId 本地持久化作用域 */
function currentActiveScope(state: {
  userId: string | null;
  token: string | null;
  sessions: Session[];
}): ActiveSessionScope {
  return resolveActiveSessionScope(state.userId, state.token, state.sessions);
}

/**
 * 选择会话后同步持久化：只有当前用户可见、未归档的会话才写入；
 * 若点击的是已归档会话（仍允许查看）或目标不在列表，则清掉旧记录，刷新后走回退逻辑。
 */
function syncSelectedSessionStorage(
  state: { userId: string | null; token: string | null; sessions: Session[]; activeId: string | null },
  sessionId: string
): void {
  if (!isActiveSessionPersistenceEnabled()) return;
  const scope = currentActiveScope(state);
  const target = state.sessions.find((session) => session.id === sessionId);
  if (target && isRestorableSession(target, scope)) {
    writeActiveSessionId(scope, sessionId);
    return;
  }
  if (!target || state.activeId === sessionId || readActiveSessionId(scope) === sessionId) {
    clearActiveSessionId(scope);
  }
}

/**
 * 会话列表刷新 / 归档 / 删除后校准持久化记录：
 * - activeId 为空时不动（boot 尚未恢复，保留 saved id 供读取）；
 * - 当前 activeId 仍可用 → 写回；已归档 / 被删除 / 归属不符 → 清理，刷新后回退。
 */
function syncStoredActiveAfterListChange(state: {
  userId: string | null;
  token: string | null;
  sessions: Session[];
  activeId: string | null;
}): void {
  if (!isActiveSessionPersistenceEnabled()) return;
  if (!state.activeId) return;
  const scope = currentActiveScope(state);
  const target = state.sessions.find((session) => session.id === state.activeId);
  if (target && isRestorableSession(target, scope)) {
    writeActiveSessionId(scope, state.activeId);
  } else {
    clearActiveSessionId(scope);
  }
}

/**
 * 消息归一：把「同一条消息的两种身份」并成一条。
 * 1) 同一 id：取内容更长的那份（流式增长/中断补写）；
 * 2) 一侧本地乐观行（u_xxx / a_xxx）、一侧服务端行（role 相同、同一句、时间差 < 60s）：
 *    保留服务端 id，本地那条整条让位——否则同一条回复会以两个 id 各显示一次。
 *    **双向都判**：本地行既可能先入（点发送时的乐观行），也可能后入（onDone 晚于 5s 同步已把服务端行拉下来），
 *    只判「服务端行后到」这一种方向时，后入的本地行会绕过归并，屏幕上就出现两条一样的回答。
 * 3) 只按 id 去重、绝不按服务端之间的文本去重（用户真的可以连问两次一样的话）。
 */
function reconcileMessages(list: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  const indexOf = new Map<string, number>();
  for (const msg of list) {
    const at = indexOf.get(msg.id);
    if (at != null) {
      if ((msg.content ?? "").length > (out[at].content ?? "").length) out[at] = { ...out[at], ...msg };
      continue;
    }
    const twin = out.findIndex(
      (o) =>
        isLocalId(o.id) !== isLocalId(msg.id) &&
        o.role === msg.role &&
        sameReply(o.content, msg.content) &&
        Math.abs(timeValue(o.created_at) - timeValue(msg.created_at)) < RECONCILE_WINDOW_MS
    );
    if (twin >= 0) {
      const prior = out[twin];
      if (!isLocalId(msg.id)) {
        // 服务端行胜出（换服务端 id），正文取更长的一份：
        // 服务端存空串/半截时保留本地全文，服务端全文时以服务端为准。
        const kept = (normText(msg.content).length >= normText(prior.content).length ? msg : { ...msg, content: prior.content });
        indexOf.delete(prior.id);
        out[twin] = { ...kept };
        indexOf.set(msg.id, twin);
      } else {
        // 本地行晚到（onDone 晚于 5s 同步）：id 仍用服务端行，只把更长的正文补进去
        const longer = (msg.content ?? "").length > (prior.content ?? "").length;
        out[twin] = longer ? { ...prior, content: msg.content } : prior;
      }
      continue;
    }
    indexOf.set(msg.id, out.length);
    out.push(msg);
  }
  return sortMessages(out);
}

/** 增量游标只认服务端 id：本地乐观 id 传过去服务端会当“未知游标”回全量，进而把整段历史并成两份 */
function serverCursor(list: ChatMessage[]): string | undefined {
  for (let i = list.length - 1; i >= 0; i--) if (!isLocalId(list[i].id)) return list[i].id;
  return undefined;
}

/**
 * 本端刚发出的 user 消息经服务端持久化后，会以服务端 id 在本轮增量轮询里回显。
 * 它和本端 live.instruction / 本地 u_ 乐观行内容一致、会话一致且在去重时间窗内时，
 * 必须识别为「自己的回声」：不能当成另一台设备的新提问去 abort 本端正在读取的流。
 */
function isOwnLiveEcho(
  msg: ChatMessage,
  live: LiveTask | null,
  sessionId: string,
  localPending: ChatMessage[]
): boolean {
  if (!live || live.sessionId !== sessionId) return false;
  if (live.phase !== "running" && live.phase !== "connecting") return false;
  if (msg.role !== "user") return false;
  const content = normText(msg.content);
  if (!content) return false;
  const matchesInstruction = normText(live.instruction) === content;
  const localTwin = localPending.find((m) => m.role === "user" && normText(m.content) === content);
  if (!matchesInstruction && !localTwin) return false;
  const refTs = localTwin ? timeValue(localTwin.created_at) : Date.now();
  const msgTs = timeValue(msg.created_at);
  if (!refTs || !msgTs) return false;
  return Math.abs(msgTs - refTs) < RECONCILE_WINDOW_MS;
}
// 冷启动只跑一次的守卫：带已存 token 刷新页面时补拉会话/设备
const bootState = { done: false };

function errText(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  return (err as Error)?.message ?? String(err);
}

export const useApp = create<AppState>((set, get) => ({
  token: getToken(),
  userId: getUserId(),
  loggingIn: false,
  loginError: null,

  sessions: [],
  sessionsLoading: false,
  sessionsError: null,

  devices: [],
  deviceId: readDevicePref(),
  devicesError: null,

  activeId: null,
  tasks: {},
  tasksLoading: null,
  tasksError: null,

  messages: {},
  messagesLoading: null,
  messagesError: null,

  live: null,
  actionError: null,

  remoteGenerating: null,
  syncNotice: null,

  collapsed: {},
  search: "",

  async login(username, password) {
    set({ loggingIn: true, loginError: null });
    try {
      const res = await api.login(username.trim(), password);
      if (!res?.token) throw new ApiError(200, "登录响应缺少 token");
      localStorage.setItem(TOKEN_KEY, res.token);
      localStorage.setItem(USER_KEY, res.user_id ?? "");
      set({ token: res.token, userId: res.user_id ?? null, loggingIn: false });
      await Promise.all([get().loadSessions(), get().loadDevices()]);
      // 登录后不自动选中会话：H5/Web 都先落在首页（推荐/空态），由用户自己点会话进入
    } catch (err) {
      set({ loggingIn: false, loginError: errText(err) });
    }
  },

  logout() {
    // 登出清理当前登录用户命名空间下的 activeSessionId 与头像本地缓存（必须在清 token/userId 前解析作用域）
    clearActiveSessionId(currentActiveScope(get()));
    clearProfileCache(get().userId);
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    localStorage.removeItem(DEVICE_PREF_KEY);
    if (chatAbort) {
      chatAbort.abort();
      chatAbort = null;
    }
    if (streamAbort) {
      streamAbort.abort();
      streamAbort = null;
    }
    sendInFlight = false;
    set({
      token: null,
      userId: null,
      sessions: [],
      devices: [],
      deviceId: DIRECT_CHAT_DEVICE_ID,
      activeId: null,
      tasks: {},
      messages: {},
      messagesError: null,
      live: null,
      loginError: null,
      sessionsError: null,
      tasksError: null,
      actionError: null,
      remoteGenerating: null,
      syncNotice: null
    });
  },

  async boot() {
    if (!get().token) return;
    if (bootState.done) return;
    bootState.done = true;
    try {
      await Promise.all([get().loadSessions(), get().loadDevices()]);
      const state = get();
      if (state.activeId) return;
      // 会话列表拉取失败时不清 saved id，避免网络抖动把用户记录误清
      if (state.sessionsError) return;
      const scope = currentActiveScope(state);
      const savedId = readActiveSessionId(scope);
      const restored = resolveRestoreSession(state.sessions, savedId, scope);
      if (restored.session) {
        // saved 可用则恢复；已归档/删除/归属不符/不存在则回退首个可用会话，并写回 fallback id
        await get().selectSession(restored.session.id);
      } else if (savedId) {
        // 没有可用会话（全部归档/无权限/列表为空）：回到空白新会话并清掉失效 id
        clearActiveSessionId(scope);
      }
    } catch {
      bootState.done = false;
    }
  },

  async loadSessions() {
    const seq = ++sessionsSeq;
    set({ sessionsLoading: true, sessionsError: null });
    try {
      const res = await api.listSessions();
      if (seq !== sessionsSeq) {
        set({ sessionsLoading: false });
        return;
      }
      const rawSessions = res.sessions ?? [];
      const scope = resolvePinnedScope(get().userId, get().token, rawSessions);
      const sessions = reconcilePinnedSessions(rawSessions, scope).slice().sort(sessionSort);
      set({ sessions, sessionsLoading: false });
      // 不在这里自动选会话：H5 要停在首页（推荐），Web 由 boot() 决定是否落到首个会话
      syncStoredActiveAfterListChange(get());
    } catch (err) {
      if (seq !== sessionsSeq) return;
      set({ sessionsLoading: false, sessionsError: errText(err) });
    }
  },

  async loadDevices() {
    set({ devicesError: null });
    try {
      const res = await api.listDevices();
      // 手机/平板只是查看端，不进入设备选择列表；同时避免历史偏好落到手机
      const devices = selectableDevices(res.devices ?? []);
      const current = get().deviceId;
      const stored = readDevicePref();
      // 「对话」永远是合法选项；没有历史选择时默认直连对话，不自动占用任何电脑
      if (current === DIRECT_CHAT_DEVICE_ID || stored === DIRECT_CHAT_DEVICE_ID) {
        set({ devices, deviceId: DIRECT_CHAT_DEVICE_ID });
        return;
      }
      const keep = current && devices.some((d) => d.device_id === current) ? current : null;
      const storedDevice = stored && devices.some((d) => d.device_id === stored) ? stored : null;
      const next = keep ?? storedDevice ?? DIRECT_CHAT_DEVICE_ID;
      writeDevicePref(next);
      set({ devices, deviceId: next });
    } catch (err) {
      set({ devicesError: errText(err) });
    }
  },

  async selectSession(sessionId) {
    set({ activeId: sessionId, tasksError: null, messagesError: null });
    syncSelectedSessionStorage(get(), sessionId);
    await Promise.all([get().loadTasks(sessionId), get().loadMessages(sessionId)]);
  },

  async loadMessages(sessionId) {
    if (!sessionId) return;
    const pending = messagesInflight.get(sessionId);
    if (pending) return pending;
    const work = (async () => {
      set({ messagesLoading: sessionId, messagesError: null });
      try {
        const list = await listMessages(sessionId);
        set((s) => ({
          messages: { ...s.messages, [sessionId]: reconcileMessages(list) },
          messagesLoading: s.messagesLoading === sessionId ? null : s.messagesLoading
        }));
      } catch (err) {
        const status = err instanceof ApiError ? err.status : 0;
        // 降级：保留本地缓存，只在顶部标红一行
        set((s) => ({
          messagesLoading: s.messagesLoading === sessionId ? null : s.messagesLoading,
          messagesError: {
            sessionId,
            endpoint: "/api/v1/chat/messages",
            status,
            message: errText(err)
          }
        }));
      }
    })();
    messagesInflight.set(sessionId, work);
    try {
      await work;
    } finally {
      if (messagesInflight.get(sessionId) === work) messagesInflight.delete(sessionId);
    }
  },

  async loadTasks(sessionId) {
    set({ tasksLoading: sessionId, tasksError: null });
    try {
      const res = await api.listTasks(sessionId, 50);
      const list = (res.tasks ?? []).slice().sort((a, b) => a.created_at.localeCompare(b.created_at));
      set((s) => ({
        tasks: { ...s.tasks, [sessionId]: list },
        tasksLoading: s.tasksLoading === sessionId ? null : s.tasksLoading
      }));
    } catch (err) {
      set((s) => ({
        tasksError: errText(err),
        tasksLoading: s.tasksLoading === sessionId ? null : s.tasksLoading
      }));
    }
  },

  async syncMessages(sessionId) {
    if (!sessionId) return;
    // 首屏 selectSession 的全量拉取还在途时直接复用，不再并发第二次 GET /chat/messages
    const pendingFull = messagesInflight.get(sessionId);
    if (pendingFull) {
      await pendingFull;
      return;
    }
    const known = get().messages[sessionId] ?? [];
    const since = serverCursor(known);
    let incoming: ChatMessage[] = [];
    try {
      incoming = await listMessages(sessionId, undefined, since);
    } catch {
      // 增量失败不打断当前对话，也不刷红；下一轮或 focus 会再试
      return;
    }
    if (!incoming.length) return;
    const seen = new Set(known.map((m) => m.id));
    // 服务端可能回全量（since 不被支持），所以这里按 id + 本地/服务端同句归一去重
    const fresh = incoming.filter((m) => m.id && !seen.has(m.id));
    if (!fresh.length) return;

    // 另一端发来的 user 消息：打断本端生成，避免两端同时生成打架。
    // 但本端刚发出的消息被服务端持久化后也会以新服务端 id 回到 fresh 里：
    // 若与当前 live.instruction / 本地待确认 u_ 行一致且时间窗合理，视为本端回声，不 abort。
    const live = get().live;
    const currentList = get().messages[sessionId] ?? known;
    const localPending = currentList.filter((m) => m.role === "user" && isLocalId(m.id));
    const remoteUser = fresh.find(
      (m) => m.role === "user" && !isOwnLiveEcho(m, live, sessionId, localPending)
    );
    if (remoteUser && live && live.sessionId === sessionId && (live.phase === "running" || live.phase === "connecting")) {
      if (live.kind === "chat") chatAbort?.abort();
      else streamAbort?.abort();
      set({
        live: { ...live, phase: "aborted", error: "已在另一台设备继续此会话" },
        syncNotice: "已在另一台设备继续此会话，本端已停止生成"
      });
    }

    set((s) => {
      const base = s.messages[sessionId] ?? [];
      return { messages: { ...s.messages, [sessionId]: reconcileMessages([...base, ...fresh]) } };
    });
  },

  async syncSessions() {
    if (!get().token) return;
    const seq = ++sessionsSeq;
    try {
      const res = await api.listSessions();
      if (seq !== sessionsSeq) return;
      const rawSessions = res.sessions ?? [];
      const scope = resolvePinnedScope(get().userId, get().token, rawSessions);
      const sessions = reconcilePinnedSessions(rawSessions, scope).slice().sort(sessionSort);
      set({ sessions });
      syncStoredActiveAfterListChange(get());
    } catch {
      // 静默：列表同步失败不清空、不弹错
    }
  },

  async pollSession(sessionId) {
    if (!sessionId) return;
    try {
      const fresh = await api.getSession(sessionId);
      const state = get();
      const item = state.sessions.find((s) => s.id === sessionId);
      const scope = currentPinScope(state);
      const storedPins = new Set(readPinnedIds(scope));
      const archived = isSessionArchived({
        status: fresh.status ?? item?.status ?? "",
        archived: fresh.archived ?? item?.archived
      });
      const serverPinned = isSessionPinned(fresh);
      const keepPinned = !archived && (serverPinned || storedPins.has(sessionId) || (fresh.pinned === undefined && Boolean(item && isSessionPinned(item))));
      if (archived) updateStoredPinnedId(scope, sessionId, false);
      else if (serverPinned || storedPins.has(sessionId)) updateStoredPinnedId(scope, sessionId, true);
      set((s) => ({
        sessions: s.sessions.map((row) =>
          row.id === sessionId
            ? {
                ...row,
                status: fresh.status,
                title: renamingSessions.has(sessionId) ? row.title : fresh.title ?? row.title,
                // 服务端详情可能滞后或缺失 pinned：与本地置顶缓存的合并结果为准，避免刷新/轮询把置顶冲掉
                pinned: keepPinned,
                archived: fresh.archived ?? row.archived,
                generation_owner: fresh.generation_owner ?? null
              }
            : row
        )
      }));
      const me = get().userId;
      const owner = fresh.generation_owner ?? null;
      const other = fresh.status === "running" && owner && owner !== me ? { sessionId, owner } : null;
      const prev = get().remoteGenerating;
      if (JSON.stringify(prev) !== JSON.stringify(other)) set({ remoteGenerating: other });
    } catch {
      // 详情接口未就绪时保持现状
    }
  },

  clearSyncNotice() {
    set({ syncNotice: null });
  },

  createSession(parentId, pluginIds) {
    const key = `${parentId ?? "__root__"}${pluginIds?.length ? `|${pluginIds.join(",")}` : ""}`;
    const running = createSessionInFlight.get(key);
    if (running) return running;
    const work = (async (): Promise<Session | null> => {
      const parent = parentId ? get().sessions.find((s) => s.id === parentId) ?? null : null;
      const fallbackTitle = parent ? "新子会话" : "新会话";
      try {
        set({ actionError: null });
        const raw = await api.createSession({
          title: fallbackTitle,
          parent_id: parentId ?? null,
          // 后端不做继承，前端把父会话的 workspace_id 带上
          workspace_id: parent?.workspace_id ?? null,
          ...(pluginIds && pluginIds.length ? { plugin_ids: pluginIds } : {})
        });
        const payload = raw as
          | (Partial<Session> & { session_id?: string; session?: Partial<Session> })
          | null
          | undefined;
        const base = payload?.session && !payload.id ? payload.session : payload;
        const createdId =
          (typeof payload?.id === "string" && payload.id) ||
          (typeof payload?.session_id === "string" && payload.session_id) ||
          (typeof payload?.session?.id === "string" && payload.session.id) ||
          "";
        if (!createdId) throw new Error("服务端未返回 session_id");
        const now = nowIso();
        const created: Session = {
          tenant_id: base?.tenant_id ?? "",
          id: createdId,
          parent_id: base?.parent_id ?? parentId ?? null,
          title: base?.title || fallbackTitle,
          status: base?.status || "done",
          workspace_id: base?.workspace_id ?? parent?.workspace_id ?? null,
          device_id: base?.device_id ?? null,
          created_at: base?.created_at ?? now,
          updated_at: base?.updated_at ?? now,
          owner_dept_id: base?.owner_dept_id ?? "",
          owner_user_id: base?.owner_user_id ?? null,
          visibility: base?.visibility ?? "private",
          pinned: base?.pinned ?? false,
          archived: base?.archived ?? false,
          is_system: base?.is_system ?? 0,
          agent_id: base?.agent_id ?? null,
          agent_name: base?.agent_name ?? null,
          agent_model: base?.agent_model ?? null,
          generation_owner: base?.generation_owner ?? null,
          plugin_ids: Array.isArray(base?.plugin_ids)
            ? base.plugin_ids
            : Array.isArray(pluginIds)
              ? pluginIds
              : []
        };
        // 立刻用服务端返回的真实 id 入列并选中，不等后续列表刷新
        set((s) => ({
          actionError: null,
          activeId: created.id,
          sessions: sortSessionList([created, ...s.sessions.filter((item) => item.id !== created.id)]),
          ...(parentId ? { collapsed: { ...s.collapsed, [parentId]: false } } : {}),
          tasksError: null,
          messagesError: null
        }));
        const selectWork = get().selectSession(created.id);
        const refreshWork = get().loadSessions().then(() => {
          // 列表刷新若因服务端延迟暂时没有新会话，仍保留刚返回的真实 id
          set((s) =>
            s.sessions.some((item) => item.id === created.id)
              ? {}
              : { sessions: sortSessionList([created, ...s.sessions]) }
          );
          // 新建即当前选中：列表刷新后再次校准持久化（防止列表中转缺失时被清掉）
          if (get().activeId === created.id) syncSelectedSessionStorage(get(), created.id);
        });
        await Promise.all([selectWork, refreshWork]);
        return created;
      } catch (err) {
        set({ actionError: `新建会话失败：${errText(err)}` });
        return null;
      }
    })();
    createSessionInFlight.set(key, work);
    void work.finally(() => {
      if (createSessionInFlight.get(key) === work) createSessionInFlight.delete(key);
    });
    return work;
  },

  async renameSession(sessionId, title) {
    const trimmed = title.trim();
    if (!trimmed) return false;
    const prev = get().sessions.find((s) => s.id === sessionId);
    if (!prev || prev.title === trimmed) return true;
    // 改名开始即作废在途列表刷新，避免旧 syncSessions 晚到把标题覆盖回旧值
    sessionsSeq++;
    renamingSessions.add(sessionId);
    set((s) => ({
      actionError: null,
      sessions: s.sessions.map((item) => (item.id === sessionId ? { ...item, title: trimmed } : item))
    }));
    try {
      const updated = await api.patchSession(sessionId, { title: trimmed });
      const canonical = typeof updated?.title === "string" && updated.title.trim() ? updated.title : trimmed;
      const scope = currentPinScope(get());
      const storedPins = new Set(readPinnedIds(scope));
      // 以服务端真实返回行回写：左栏与 Web/H5 顶部标题共用 sessions store 同一份标题；
      // pinned 仍与本用户/租户的本地置顶缓存合并，避免 PATCH 响应里的旧状态覆盖置顶
      set((s) => ({
        sessions: s.sessions.map((item) => {
          if (item.id !== sessionId) return item;
          const merged = { ...item, ...(updated ?? {}), title: canonical };
          const archived = isSessionArchived({ status: merged.status, archived: merged.archived });
          const keepPinned = archived
            ? false
            : isSessionPinned(merged) || storedPins.has(sessionId) || isSessionPinned(item);
          return { ...merged, pinned: keepPinned };
        })
      }));
      return true;
    } catch (err) {
      set((s) => ({
        actionError: `改标题失败：${errText(err)}`,
        sessions: s.sessions.map((item) => (item.id === sessionId ? { ...item, title: prev.title } : item))
      }));
      return false;
    } finally {
      renamingSessions.delete(sessionId);
    }
  },

  async pinSession(sessionId, pinned) {
    const state = get();
    const prev = state.sessions.find((s) => s.id === sessionId);
    const prevPinned = prev ? isSessionPinned(prev) : !pinned;
    const scope = currentPinScope(state);
    // 同步写入当前用户/租户的本地置顶缓存；服务端 PATCH 成功后仍以合并结果刷新
    updateStoredPinnedId(scope, sessionId, pinned);
    set((s) => ({
      actionError: null,
      sessions: sortSessionList(
        s.sessions.map((item) => (item.id === sessionId ? { ...item, pinned } : item))
      )
    }));
    try {
      await api.patchSession(sessionId, { pinned });
      // 以服务端真实落库结果刷新列表并重新分组（reconcile 会合并本地备份并清理失效 id）
      await get().loadSessions();
      return true;
    } catch (err) {
      updateStoredPinnedId(scope, sessionId, prevPinned);
      set((s) => ({
        actionError: `${pinned ? "置顶" : "取消置顶"}失败：${errText(err)}`,
        sessions: sortSessionList(
          s.sessions.map((item) => (item.id === sessionId ? { ...item, pinned: prevPinned } : item))
        )
      }));
      return false;
    }
  },

  async archiveSession(sessionId) {
    try {
      set({ actionError: null });
      await api.archiveSession(sessionId);
      await get().loadSessions();
      if (get().activeId === sessionId) await get().loadTasks(sessionId);
      syncStoredActiveAfterListChange(get());
    } catch (err) {
      set({ actionError: `归档失败：${errText(err)}` });
    }
  },

  async setSessionArchived(sessionId, archived) {
    try {
      set({ actionError: null });
      await api.patchSession(sessionId, { archived });
      await get().loadSessions();
      if (archived && get().activeId === sessionId) await get().loadTasks(sessionId);
      syncStoredActiveAfterListChange(get());
      return true;
    } catch (err) {
      set({ actionError: `${archived ? "归档" : "恢复"}失败：${errText(err)}` });
      return false;
    }
  },

  async promoteSession(sessionId) {
    try {
      await api.patchSession(sessionId, { parent_id: null });
      await get().loadSessions();
    } catch (err) {
      set({ actionError: `提升为独立会话失败：${errText(err)}` });
    }
  },

  setDevice(deviceId) {
    writeDevicePref(deviceId);
    set({ deviceId });
  },

  toggleCollapse(sessionId) {
    set((s) => ({ collapsed: { ...s.collapsed, [sessionId]: !s.collapsed[sessionId] } }));
  },

  setSearch(value) {
    set({ search: value });
  },

  clearActionError() {
    set({ actionError: null });
  },

  async send(instruction, model, reasoningEffort, fileIds, pluginIds) {
    const text = instruction.trim();
    const sessionId = get().activeId;
    if (!text || !sessionId) return { ok: false, detail: "缺少会话或内容" };
    // 发送即锁（store 层，不只是按钮 disabled）：连点、回车+点击、流未结束都只发一次
    if (sendInFlight) return { ok: false, detail: "正在发送中" };
    if (get().live && (get().live!.phase === "running" || get().live!.phase === "connecting")) {
      return { ok: false, detail: "正在生成中" };
    }
    sendInFlight = true;

    const active = get().sessions.find((s) => s.id === sessionId) ?? null;
    const agent = sessionAgent(active);
    const pickedModel = model || null;
    const userMsg: ChatMessage = {
      id: localId("u"),
      role: "user",
      content: text,
      created_at: nowIso()
    };
    const assistantId = localId("a");

    set((s) => ({
      actionError: null,
      messagesError: null,
      messages: { ...s.messages, [sessionId]: [...(s.messages[sessionId] ?? []), userMsg] },
      sessions: s.sessions.map((item) =>
        item.id === sessionId
          ? {
              ...item,
              status: "running",
              ...(pluginIds !== undefined ? { plugin_ids: pluginIds } : {})
            }
          : item
      ),
      live: {
        kind: "chat",
        taskId: null,
        messageId: assistantId,
        sessionId,
        instruction: text,
        text: "",
        model: pickedModel,
        agentId: agent.id,
        frames: [],
        phase: "connecting",
        error: null
      }
    }));

    const controller = new AbortController();
    chatAbort = controller;
    let finished = false;
    const isCurrent = () => chatAbort === controller;
    const pickedDevice = get().deviceId;
    const chatDeviceId = pickedDevice && pickedDevice !== DIRECT_CHAT_DEVICE_ID ? pickedDevice : undefined;
    let result: SendResult = { ok: true };
    try {
      await streamChat(
        {
          session_id: sessionId,
          content: text,
          model: pickedModel ?? undefined,
          agent_id: agent.id,
          ...(chatDeviceId ? { device_id: chatDeviceId } : {}),
          reasoning_effort: reasoningEffort,
          ...(fileIds && fileIds.length ? { file_ids: fileIds } : {}),
          ...(pluginIds !== undefined ? { plugin_ids: pluginIds } : {})
        },
        {
          onMeta: (meta) => {
            if (!isCurrent()) return;
            // 注意：实测服务端 SSE meta.message_id 给的是「本轮 user 消息」的 id
            // （例：meta.message_id=m_01M9XCRCM... 对应 user 行，assistant 落库行是另一个 id）。
            // 不能拿它当 assistant 行的 id：否则 finalMsg 会顶着 user 的 id，既和 assistant 服务端行对不上
            // （同一段回复画两遍），又会在同 id 合并时把真正的 user 行顶掉。
            // 所以 live.messageId 保持本地 a_xxx，回流时由 reconcileMessages 按「同角色同句同窗」并到服务端行。
            set((s) =>
              s.live && s.live.sessionId === sessionId
                ? {
                    live: {
                      ...s.live,
                      phase: "running",
                      model: meta.model ?? s.live.model,
                      agentId: meta.agent_id ?? s.live.agentId
                    }
                  }
                : {}
            );
          },
          onDelta: (piece) => {
            if (!isCurrent()) return;
            set((s) => {
              if (!s.live || s.live.sessionId !== sessionId) return {};
              return { live: { ...s.live, phase: "running", text: s.live.text + piece } };
            });
          },
          onDone: (done) => {
            if (!isCurrent()) return;
            finished = true;
            const liveNow = get().live;
            const content = liveNow?.sessionId === sessionId ? liveNow.text : "";
            const finalMsg: ChatMessage = {
              id: liveNow?.messageId ?? assistantId,
              role: "assistant",
              content: content || "（模型没有返回内容）",
              model: liveNow?.model ?? pickedModel,
              agent_id: liveNow?.agentId ?? agent.id,
              created_at: nowIso(),
              status: done?.finish_reason ?? null
            };
            set((s) => ({
              // 同一 id 已在就覆盖（多端同步可能先一步把服务端那条拉下来），不并成两条回答
              messages: { ...s.messages, [sessionId]: reconcileMessages([...(s.messages[sessionId] ?? []), finalMsg]) },
              sessions: s.sessions.map((item) => (item.id === sessionId ? { ...item, status: "done" } : item)),
              live: s.live && s.live.sessionId === sessionId ? { ...s.live, phase: "finished" } : s.live
            }));
            void get().loadSessions();
            set((s) => (s.live && s.live.sessionId === sessionId ? { live: null } : {}));
          },
          onError: (err) => {
            if (!isCurrent()) return;
            finished = true;
            set((s) =>
              s.live && s.live.sessionId === sessionId
                ? { live: { ...s.live, phase: "aborted", error: err.message ?? err.code ?? "模型返回错误" } }
                : {}
            );
          }
        },
        controller.signal
      );

      if (!isCurrent()) return { ok: false, detail: "请求已被替换" };
      if (!finished) {
        // 流结束但没有 done：把已收到的增量落成一条（标明中断原因），并关掉流式占位。
        // 之前这里既保留了 live 占位又追加了一条，用户点「停止」就会看到两条回答；
        // 现在合并成一条：有增量就落一条 stopped/incomplete，然后 live 置空。
        // 只有「一个字都没收到」时才留着 live 占位，用它显示已有友好提示（如「已停止生成」）；
        // 不能覆盖 stop()/多端接管已经写入的 error 文案。
        const liveNow = get().live;
        const content = liveNow?.sessionId === sessionId ? liveNow.text : "";
        const stopped = liveNow?.phase === "aborted";
        set((s) => ({
          messages: content
            ? {
                ...s.messages,
                [sessionId]: reconcileMessages([
                  ...(s.messages[sessionId] ?? []),
                  {
                    id: liveNow?.messageId ?? assistantId,
                    role: "assistant" as const,
                    content,
                    model: liveNow?.model ?? pickedModel,
                    agent_id: liveNow?.agentId ?? agent.id,
                    created_at: nowIso(),
                    status: stopped ? "stopped" : "incomplete"
                  }
                ])
              }
            : s.messages,
          live: content
            ? null
            : s.live && s.live.sessionId === sessionId
              ? { ...s.live, phase: "aborted", error: s.live.error ?? "回答流已结束但未收到 done 帧" }
              : s.live
        }));
      }
    } catch (err) {
      if (!isCurrent()) return { ok: false, detail: "请求已被替换" };
      if (isAbortError(err, controller.signal)) {
        // 兜底：任何未被 streamChat 内部消化的主动中断都不显示英文原始错误，
        // 保留 stop()/多端接管写入的友好提示，并把已收到的增量按 stopped 落库。
        const liveNow = get().live;
        const content = liveNow?.sessionId === sessionId ? liveNow.text : "";
        const stopped = liveNow?.phase === "aborted";
        set((s) => ({
          messages: content
            ? {
                ...s.messages,
                [sessionId]: reconcileMessages([
                  ...(s.messages[sessionId] ?? []),
                  {
                    id: liveNow?.messageId ?? assistantId,
                    role: "assistant" as const,
                    content,
                    model: liveNow?.model ?? pickedModel,
                    agent_id: liveNow?.agentId ?? agent.id,
                    created_at: nowIso(),
                    status: stopped ? "stopped" : "incomplete"
                  }
                ])
              }
            : s.messages,
          sessions: s.sessions.map((item) => (item.id === sessionId ? { ...item, status: "done" } : item)),
          live: content
            ? null
            : s.live && s.live.sessionId === sessionId
              ? { ...s.live, phase: "aborted", error: s.live.error ?? "已停止生成" }
              : s.live
        }));
        return { ok: true };
      }
      const status = err instanceof ApiError ? err.status : 0;
      const detail = err instanceof ApiError ? err.detail || err.message : errText(err);
      if (status === 409) {
        // 文件已属于其他会话：回滚本轮乐观消息与 live 占位，真实展示后端中文错误
        set((s) => ({
          actionError: detail,
          live: null,
          messages: {
            ...s.messages,
            [sessionId]: (s.messages[sessionId] ?? []).filter((m) => m.id !== userMsg.id)
          },
          sessions: s.sessions.map((item) => (item.id === sessionId ? { ...item, status: "done" } : item))
        }));
        result = { ok: false, status, detail };
        return result;
      }
      const message = errText(err);
      set((s) => {
        const next: Partial<AppState> = {
          live: s.live && s.live.sessionId === sessionId ? { ...s.live, phase: "aborted", error: message } : s.live,
          sessions: s.sessions.map((item) => (item.id === sessionId ? { ...item, status: "done" } : item))
        };
        if ([403, 404, 500, 501].includes(status)) {
          next.messagesError = {
            sessionId,
            endpoint: "/api/v1/chat",
            status,
            message
          };
        }
        return next;
      });
      result = { ok: false, status, detail };
    } finally {
      if (isCurrent()) {
        chatAbort = null;
        sendInFlight = false;
      }
    }
    return result;
  },

  /** 显式执行：派设备任务，输出单独一块，不冒充模型回答 */
  async runTask(instruction, reasoningEffort, fileIds, pluginIds) {
    const text = instruction.trim();
    const sessionId = get().activeId;
    if (!text || !sessionId) return { ok: false, detail: "缺少会话或内容" };
    if (get().deviceId === DIRECT_CHAT_DEVICE_ID || !get().deviceId) {
      set({ actionError: "当前为对话模式，不能执行电脑任务。请先切换到真实电脑设备。" });
      return { ok: false, detail: "当前为对话模式，不能执行电脑任务" };
    }
    if (get().live && (get().live!.phase === "running" || get().live!.phase === "connecting")) {
      return { ok: false, detail: "正在生成中" };
    }

    set({
      actionError: null,
      live: {
        kind: "task",
        taskId: null,
        messageId: null,
        sessionId,
        instruction: text,
        text: "",
        model: null,
        agentId: sessionAgent(get().sessions.find((s) => s.id === sessionId)).id,
        frames: [],
        phase: "connecting",
        error: null
      }
    });

    let taskId = "";
    let controller: AbortController | null = null;
    let result: SendResult = { ok: true };
    try {
      const deviceId = get().deviceId ?? undefined;
      const created = await api.createTask({
        instruction: text,
        session_id: sessionId,
        device_id: deviceId,
        reasoning_effort: reasoningEffort,
        ...(fileIds && fileIds.length ? { file_ids: fileIds } : {}),
        ...(pluginIds !== undefined ? { plugin_ids: pluginIds } : {})
      });
      taskId = created.task_id;
      set((s) => (s.live && s.live.sessionId === sessionId ? { live: { ...s.live, taskId, phase: "running" } } : {}));

      controller = new AbortController();
      streamAbort = controller;
      await streamTaskEvents(taskId, {
        signal: controller.signal,
        onFrame: (frame) => {
          if (streamAbort !== controller) return;
          set((s) => {
            if (!s.live || s.live.sessionId !== sessionId) return {};
            return { live: { ...s.live, frames: [...s.live.frames, frame] } };
          });
          if (frame.event === "done") {
            let doneStatus = "completed";
            try {
              doneStatus = String((JSON.parse(frame.data) as { status?: string }).status ?? "completed");
            } catch {
              /* 保持默认 */
            }
            const finished = doneStatus !== "failed";
            set((s) => ({
              // 不再把会话写成 archived：一轮聊完仍留在「进行中/默认列表」
              sessions: finished
                ? s.sessions.map((item) => (item.id === sessionId ? { ...item, status: "done" } : item))
                : s.sessions,
              live: s.live && s.live.sessionId === sessionId ? { ...s.live, phase: "finished" } : s.live
            }));
            if (finished) void api.patchSession(sessionId, { status: "done" }).catch(() => undefined);
            void (async () => {
              await get().loadTasks(sessionId);
              // 任务结束自动生成/更新标题后，列表与顶部共用 session.title，立即刷新避免等到下一轮轮询
              void get().loadSessions();
              // 任务输出落成 role=task 的消息，刷新后仍是「任务块」，不冒充模型回答
              const latest = (get().tasks[sessionId] ?? []).find((t) => t.task_id === taskId);
              const outText = latest ? replyOfTask(latest).text : "";
              set((s) => {
                const list = s.messages[sessionId] ?? [];
                if (list.some((m) => m.id === `t_${taskId}`)) return {};
                const msg: ChatMessage = {
                  id: `t_${taskId}`,
                  role: "task",
                  content: outText || "（无输出）",
                  created_at: latest?.created_at ?? nowIso(),
                  taskId,
                  status: latest?.status ?? "completed"
                };
                return { messages: { ...s.messages, [sessionId]: [...list, msg] } };
              });
              set((s) => (s.live && s.live.taskId === taskId ? { live: null } : {}));
            })();
          }
        }
      });

      if (streamAbort !== controller) return { ok: false, detail: "请求已被替换" };
      set((s) => {
        if (!s.live || s.live.taskId !== taskId) return {};
        if (s.live.phase === "finished") return {};
        return { live: { ...s.live, phase: "aborted", error: "事件流已结束但未收到 done 帧" } };
      });
      result = { ok: false, detail: "事件流已结束但未收到 done 帧" };
    } catch (err) {
      if (!controller) {
        const status = err instanceof ApiError ? err.status : 0;
        const detail = err instanceof ApiError ? err.detail || err.message : errText(err);
        set((s) => ({
          actionError: status === 409 ? detail : `任务创建失败：${detail}`,
          live: s.live && s.live.sessionId === sessionId ? null : s.live,
          sessions: s.sessions.map((item) => (item.id === sessionId ? { ...item, status: "done" } : item))
        }));
        return { ok: false, status, detail };
      }
      if (streamAbort !== controller) return { ok: false, detail: "请求已被替换" };
      if (isAbortError(err, controller.signal)) {
        // 主动中断（多端接管/登出等）：保留已有友好提示，不显示英文底层错误
        set((s) =>
          s.live && s.live.sessionId === sessionId
            ? { live: { ...s.live, phase: "aborted", error: s.live.error ?? "已停止生成" } }
            : {}
        );
        return { ok: false, detail: "已停止生成" };
      }
      const message = errText(err);
      set((s) => (s.live && s.live.sessionId === sessionId ? { live: { ...s.live, phase: "aborted", error: message } } : {}));
      void get().loadTasks(sessionId);
      result = { ok: false, detail: message };
    } finally {
      if (streamAbort === controller) streamAbort = null;
    }
    return result;
  },

  async stop() {
    const live = get().live;
    if (!live) return;
    if (live.kind === "chat") {
      chatAbort?.abort();
      set({ live: { ...live, phase: "aborted", error: "已停止生成" } });
      return;
    }
    if (!live.taskId) return;
    try {
      await api.cancelTask(live.taskId);
    } catch (err) {
      set({ actionError: `取消失败：${errText(err)}` });
    }
  }
}));

onUnauthorized(() => {
  useApp.getState().logout();
});
