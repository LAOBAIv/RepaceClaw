import type { Session, SseFrame, Task, TaskResultEnvelope } from "./types";

/**
 * 会话展示标题的唯一出口：左栏列表与顶部标题必须共用该函数读取同一字段 session.title。
 * 仅当服务端标题为空/纯空白时给出统一兜底，不再允许按「消息数/任务数」切换到欢迎语。
 */
export function sessionDisplayTitle(session: Pick<Session, "title"> | null | undefined): string {
  const raw = typeof session?.title === "string" ? session.title.trim() : "";
  return raw || "未命名会话";
}

export function fmtTime(value: string | null | undefined): string {
  if (!value) return "-";
  const normalized = value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const ts = Date.parse(normalized);
  if (Number.isNaN(ts)) return value;
  const d = new Date(ts);
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
}

export function fmtClock(value: string | null | undefined): string {
  if (!value) return "-";
  const ts = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  if (Number.isNaN(ts)) return value;
  return new Date(ts).toLocaleTimeString("zh-CN", { hour12: false });
}

export function fmtDuration(start: string | null, end: string | null): string {
  if (!start || !end) return "";
  const a = Date.parse(start.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  const b = Date.parse(end.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  if (Number.isNaN(a) || Number.isNaN(b)) return "";
  const ms = Math.max(0, b - a);
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function parseEnvelope(raw: string | null | undefined): TaskResultEnvelope | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as TaskResultEnvelope;
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

export interface Reply {
  tone: "ok" | "error" | "muted";
  text: string;
  extra: string;
}

function pickText(data: Record<string, unknown> | undefined): string {
  if (!data) return "";
  const keys = ["stdout", "echo", "text", "output", "message", "result"];
  for (const key of keys) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  if (typeof data.stderr === "string" && data.stderr.trim()) return data.stderr.trim();
  return JSON.stringify(data, null, 2);
}

/** 把 task.result（字符串化 JSON）变成可读回复，失败保留错误原文 */
export function replyOfTask(task: Task): Reply {
  const env = parseEnvelope(task.result);
  const status = env?.status ?? (task.status === "failed" ? "error" : task.status);
  const elapsed = env?.elapsed_ms != null ? `${env.elapsed_ms} ms` : fmtDuration(task.started_at, task.ended_at);

  if (!env) {
    if (task.status === "failed") {
      return { tone: "error", text: task.result?.trim() || "任务失败（后端未返回结果）", extra: elapsed };
    }
    return { tone: "muted", text: "（无输出）", extra: elapsed };
  }

  if (status === "error") {
    const data = env.data ?? {};
    const errText =
      (typeof data.error === "string" && data.error) ||
      (typeof data.stderr === "string" && data.stderr) ||
      pickText(data) ||
      "执行失败";
    return { tone: "error", text: String(errText), extra: elapsed };
  }

  if (status === "canceled") {
    const reason = env.data && typeof env.data.reason === "string" ? env.data.reason : "task_canceled";
    return { tone: "muted", text: `已取消（${reason}）`, extra: elapsed };
  }

  return { tone: "ok", text: pickText(env.data), extra: elapsed };
}

/** 流里的 done 帧同样带 result，复用同一套摘要逻辑 */
export function replyOfDone(frame: SseFrame): Reply {
  let payload: { status?: string; result?: unknown; ended_at?: string } = {};
  try {
    payload = JSON.parse(frame.data) as typeof payload;
  } catch {
    return { tone: "muted", text: "（done 帧无法解析）", extra: "" };
  }
  const fake: Task = {
    task_id: "",
    session_id: "",
    device_id: null,
    instruction: "",
    status: String(payload.status ?? "completed"),
    result: typeof payload.result === "string" ? payload.result : JSON.stringify(payload.result ?? null),
    created_at: "",
    started_at: null,
    ended_at: payload.ended_at ?? null
  };
  return replyOfTask(fake);
}

export interface EventLine {
  key: string;
  label: string;
  detail: string;
  tone: "neutral" | "ok" | "error" | "warn";
}

/** 事件帧 → 一行可读的动态（plan / tool_call / observation / retry / error / status） */
export function lineOfFrame(frame: SseFrame, index: number): EventLine | null {
  const key = `e${index}`;
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(frame.data) as Record<string, unknown>;
  } catch {
    return { key, label: frame.event, detail: frame.data.slice(0, 200), tone: "neutral" };
  }

  switch (frame.event) {
    case "status":
      return { key, label: "状态", detail: String(data.status ?? ""), tone: "neutral" };
    case "plan": {
      const steps = Array.isArray(data.steps) ? (data.steps as { tool?: string }[]) : [];
      const tools = steps.map((s) => s.tool ?? "?").join(" → ");
      return { key, label: "计划", detail: `${steps.length} 步${tools ? `：${tools}` : ""}`, tone: "neutral" };
    }
    case "tool_call": {
      const args = data.args ? JSON.stringify(data.args) : "";
      return {
        key,
        label: "调用",
        detail: `${String(data.tool ?? "tool")} ${args.length > 120 ? `${args.slice(0, 120)}…` : args}`,
        tone: "neutral"
      };
    }
    case "observation": {
      const ok = data.status === "ok";
      const payload = (data.data ?? {}) as Record<string, unknown>;
      const text = pickText(payload).replace(/\s+\n/g, "\n");
      return {
        key,
        label: ok ? "结果" : "出错",
        detail: text.length > 240 ? `${text.slice(0, 240)}…` : text,
        tone: ok ? "ok" : "error"
      };
    }
    case "retry":
      return { key, label: "重试", detail: `第 ${String(data.attempt ?? "?")} 次 / 共 ${String(data.max ?? "?")} 次`, tone: "warn" };
    case "error":
      return { key, label: "错误", detail: String(data.message ?? frame.data), tone: "error" };
    case "done":
      return null;
    default:
      return { key, label: frame.event, detail: frame.data.slice(0, 200), tone: "neutral" };
  }
}

/** 平台角色白名单：只有这两类能进平台后台 */
export const PLATFORM_ROLES = ["platform_admin", "platform_ops"];

export function isPlatformRole(role: string | null | undefined): boolean {
  return Boolean(role && PLATFORM_ROLES.includes(role));
}

/** 从 JWT payload 里读 role（后台与前台共用同一 token） */
export function roleFromToken(token: string | null | undefined): string | null {
  if (!token) return null;
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const normalized = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const json = JSON.parse(decodeURIComponent(escape(atob(padded)))) as { role?: string };
    return typeof json.role === "string" ? json.role : null;
  } catch {
    return null;
  }
}

/** 把后端多种时间格式（+0800 / Z / 带毫秒）统一成毫秒数，用于排序 */
export function timeValue(value: string | null | undefined): number {
  if (!value) return 0;
  const ts = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isNaN(ts) ? 0 : ts;
}

/** 时间线同一秒内的定序：提问 → 回答 → 任务 */
export const TIMELINE_ROLE_RANK: Record<string, number> = { user: 0, assistant: 1, task: 2 };

/**
 * 时间线排序（store 与两端渲染层共用，别再各写一个）。
 * 排序键是「秒」：服务端 created_at 只到秒，且它把 assistant 行的 created_at 写成与 user 行同一秒
 * （实测 user 01:01:41 / assistant 01:01:41），而本地乐观行是 nowIso() 的毫秒值（…41.4xx）。
 * 若按毫秒升序，回答（.000）会排到提问（.4xx）前面 → 屏幕上「回答在提问上方」。
 * 同秒内按角色定序，同秒同角色再按 key（服务端 id 是 ULID，天然单调）兜底，保证顺序稳定。
 */
export function compareTimeline(
  a: { ts: string | null | undefined; role?: string | null; key?: string },
  b: { ts: string | null | undefined; role?: string | null; key?: string }
): number {
  const sa = Math.floor(timeValue(a.ts) / 1000);
  const sb = Math.floor(timeValue(b.ts) / 1000);
  if (sa !== sb) return sa - sb;
  const ra = TIMELINE_ROLE_RANK[a.role ?? ""] ?? 3;
  const rb = TIMELINE_ROLE_RANK[b.role ?? ""] ?? 3;
  if (ra !== rb) return ra - rb;
  return String(a.key ?? "").localeCompare(String(b.key ?? ""));
}

export interface SessionNode {
  session: Session;
  children: Session[];
}

/** 会话 ID ≠ Agent ID：
 *  - 会话 ID = sessions.id（一次对话线程，全局唯一、不可变）
 *  - Agent ID = agents.id（执行该会话的智能体 = 模型 + 技能集 + 工具权限 + 人设）
 *  后端尚未下发 agent 字段时统一回落 default / 默认助手，绝不空着。 */
export interface SessionAgent {
  id: string;
  name: string;
  model?: string | null;
}

export function sessionAgent(session: Pick<Session, "agent_id" | "agent_name" | "agent_model"> | null | undefined): SessionAgent {
  const id = (session?.agent_id ?? "").trim() || "default";
  const name = (session?.agent_name ?? "").trim() || "默认助手";
  return { id, name, model: session?.agent_model ?? null };
}

/** 会话 ID 取后 6 位显示，完整值放 title */
export function shortSessionId(id: string): string {
  const raw = (id ?? "").trim();
  if (!raw) return "#------";
  return `#${raw.slice(-6)}`;
}

/** 系统固定会话「随手问」：服务端 id 固定为 casual、is_system=1，
 *  不可删/不可改父/不可改标题，只作为上方导航入口，永远不进会话列表。 */
export const CASUAL_SESSION_ID = "casual";

export function isSystemSession(session: Pick<Session, "id"> & { is_system?: number }): boolean {
  return session.is_system === 1 || session.id === CASUAL_SESSION_ID;
}

export interface SessionGroups {
  pinned: SessionNode[];
  active: SessionNode[];
  archived: SessionNode[];
}

/** 服务端 pinned 返回布尔值；兼容历史 1/0 */
export function isSessionPinned(session: Pick<Session, "pinned">): boolean {
  const value = session.pinned as unknown;
  return value === true || value === 1 || value === "1";
}

/** 归档优先于置顶/进行中；archived 字段或 status=archived 都视为已归档 */
export function isSessionArchived(
  session: Pick<Session, "status"> & { archived?: boolean | number }
): boolean {
  const value = session.archived as unknown;
  return value === true || value === 1 || value === "1" || session.status === "archived";
}

export function sessionSort(a: Session, b: Session): number {
  const archivedDiff = Number(isSessionArchived(a)) - Number(isSessionArchived(b));
  if (archivedDiff !== 0) return archivedDiff;
  const pinnedDiff = Number(isSessionPinned(b)) - Number(isSessionPinned(a));
  if (pinnedDiff !== 0) return pinnedDiff;
  return (b.updated_at ?? "").localeCompare(a.updated_at ?? "");
}

type SessionGroupKey = "pinned" | "active" | "archived";

/** 按置顶 / 进行中 / 已归档三分类组装两级树，各组内保持父子缩进 */
export function buildSessionGroups(sessions: Session[], query = ""): SessionGroups {
  const q = query.trim().toLowerCase();
  const match = (s: Session) =>
    !q || (s.title ?? "").toLowerCase().includes(q) || (s.id ?? "").toLowerCase().includes(q);
  const sortTime = (a: Session, b: Session) => (b.updated_at ?? "").localeCompare(a.updated_at ?? "");
  /** 未归档子会话若父会话未归档且置顶，跟随父会话归入「置顶」，避免被拆到「进行中」顶层 */
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const classify = (session: Session): SessionGroupKey => {
    if (isSessionArchived(session)) return "archived";
    if (isSessionPinned(session)) return "pinned";
    const parent = session.parent_id && session.parent_id !== session.id ? byId.get(session.parent_id) : undefined;
    if (parent && !isSessionArchived(parent) && isSessionPinned(parent)) return "pinned";
    return "active";
  };

  const buckets: Record<SessionGroupKey, Session[]> = { pinned: [], active: [], archived: [] };
  for (const s of sessions) buckets[classify(s)].push(s);

  const result: SessionGroups = { pinned: [], active: [], archived: [] };
  for (const key of ["pinned", "active", "archived"] as const) {
    const list = buckets[key].slice().sort(sortTime);
    const inGroup = new Set(list.map((s) => s.id));
    const childrenOf = new Map<string, Session[]>();
    const roots: Session[] = [];
    for (const s of list) {
      // 父会话同组时挂在父下保持缩进；父会话在别的分组时子会话按自身归属独立展示，不丢失
      if (s.parent_id && s.parent_id !== s.id && inGroup.has(s.parent_id)) {
        const arr = childrenOf.get(s.parent_id) ?? [];
        arr.push(s);
        childrenOf.set(s.parent_id, arr);
      } else {
        roots.push(s);
      }
    }
    for (const arr of childrenOf.values()) arr.sort(sortTime);

    const nodes: SessionNode[] = [];
    for (const root of roots) {
      const children = childrenOf.get(root.id) ?? [];
      if (!q) {
        nodes.push({ session: root, children });
        continue;
      }
      const rootMatch = match(root);
      const keptChildren = rootMatch ? children : children.filter(match);
      if (!rootMatch && keptChildren.length === 0) continue;
      nodes.push({ session: root, children: keptChildren });
    }
    result[key] = nodes;
  }
  return result;
}
