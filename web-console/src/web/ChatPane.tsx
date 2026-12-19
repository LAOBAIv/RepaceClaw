import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { DIRECT_CHAT_DEVICE_ID, useApp } from "../shared/store";
import type { ModelInfo, ReasoningEffort, Task } from "../shared/types";
import { lineOfFrame, replyOfTask, sessionDisplayTitle } from "../shared/util";
import type { ChatMessage } from "../shared/chat";
import { api } from "../api/client";
import { api as sharedApi } from "../shared/api";
import { matchesShortcut, usePrefsSnapshot } from "../shared/prefs";
import { DEFAULT_MODEL_KEY, LAST_MODEL_KEY, MODEL_PREF_EVENT, readModelMap, writeModelMap } from "../shared/modelPrefs";
import { normalizeAvatarUrl, readProfileCache, useAvatarFallback, writeProfileCache } from "../shared/profile";
import { useAvatarSync } from "../shared/avatarSync";
import { compareTimeline } from "../shared/util";
import { useChatScroll } from "../shared/useChatScroll";
import { useSessionSync } from "../shared/useSessionSync";
import {
  IcChevDown,
  IcCopy,
  IcDownload,
  IcEdit,
  IcPencil,
  IcRedo,
  IcSend,
  IcStop,
  IcToggleLeft,
  IcToggleRight
} from "./icons";
import { SettingsModal } from "./SettingsModal";
import { useComposerAttachments } from "../shared/composerAttachments";
import { ComposerEntryIcon, ComposerTags, FilesPanel, PluginsPanel, SkillsPanel } from "../shared/ComposerPanels";
import { WecomConnectModal } from "../shared/WecomConnectModal";
import { AssistantContent, exportReplyAsFile, sanitizeAssistant, scrubLocalPaths } from "../shared/markdown";
import { ArtifactCards } from "../shared/ArtifactCards";
import type { FeatureKey } from "../shared/features/FeatureHub";

const RECS = [
  "把采访速记整理成要点，按人物和结论分两段",
  "多个 AI agent 如何实现跨任务自主协作？",
  "创作一份高质量的短视频脚本"
];

/** 推理强度与模型同样按会话记忆：JSON 里 sessionId → low/medium/high */
const REASONING_KEY = "repace_reasoning_v1";
const LAST_REASONING_KEY = "__last";
const REASONING_OPTIONS: { value: ReasoningEffort; label: string }[] = [
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" }
];

/** 后端未启用 /api/v1/models 时的内置兜底：只列本账号已接入的模型（顺序即浮层顺序） */
const FALLBACK_MODELS: ModelInfo[] = [
  { id: "deepseek-flash", name: "DeepSeek Flash", default: true },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" }
];

/** 多行输入框随内容增高，触顶后交给内部滚动（PC 最多 7 行 = 44 + 6×28 = 212px） */
function autoGrowTextarea(el: HTMLTextAreaElement | null): void {
  if (!el) return;
  const max = parseFloat(getComputedStyle(el).maxHeight) || 212;
  const atEnd = el.selectionStart === el.value.length && el.selectionEnd === el.value.length;
  const prevTop = el.scrollTop;
  el.style.height = "auto";
  const next = Math.min(el.scrollHeight, max);
  el.style.height = `${next}px`;
  const scrollable = el.scrollHeight > max;
  el.style.overflowY = scrollable ? "auto" : "hidden";
  if (!scrollable) el.scrollTop = 0;
  else if (atEnd) el.scrollTop = el.scrollHeight;
  else el.scrollTop = prevTop;
}

function readReasoningMap(): Record<string, ReasoningEffort> {
  try {
    const raw = localStorage.getItem(REASONING_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : {};
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, ReasoningEffort> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value === "low" || value === "medium" || value === "high") out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeReasoningMap(map: Record<string, ReasoningEffort>): void {
  try {
    localStorage.setItem(REASONING_KEY, JSON.stringify(map));
  } catch {
    /* 隐私模式写不进去时忽略，不影响本次发送 */
  }
}

/** 稿件顶栏标题：没有会话、或当前会话没有任何消息时用这句欢迎语 */
const WELCOME_TITLE = "有什么我能帮你的吗？";

/** 稿件里气泡下时间是「今天 HH:MM」，只到分钟 */
function hm(value: string): string {
  const ts = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  if (Number.isNaN(ts)) return "";
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 稿件里的「共用时 N 秒」：优先用后端 elapsed_ms，缺省时用 started/ended 差值 */
function secondsOf(task: Task): string {
  let ms: number | null = null;
  try {
    const parsed = JSON.parse(task.result ?? "") as { elapsed_ms?: number };
    if (typeof parsed?.elapsed_ms === "number") ms = parsed.elapsed_ms;
  } catch {
    ms = null;
  }
  if (ms == null && task.started_at && task.ended_at) {
    const a = Date.parse(task.started_at.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
    const b = Date.parse(task.ended_at.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
    if (!Number.isNaN(a) && !Number.isNaN(b)) ms = Math.max(0, b - a);
  }
  if (ms == null) return "";
  const sec = ms / 1000;
  return sec < 10 ? sec.toFixed(1) : String(Math.round(sec));
}

interface Props {
  leftOpen: boolean;
  rightOpen: boolean;
  onToggleLeft: () => void;
  onToggleRight: () => void;
  onOpenFeature: (view: FeatureKey) => void;
}

export function ChatPane({
  leftOpen,
  rightOpen,
  onToggleLeft,
  onToggleRight,
  onOpenFeature
}: Props) {
  const activeId = useApp((s) => s.activeId);
  const sessions = useApp((s) => s.sessions);
  const tasks = useApp((s) => (s.activeId ? s.tasks[s.activeId] ?? [] : []));
  const tasksError = useApp((s) => s.tasksError);
  const live = useApp((s) => s.live);
  const devices = useApp((s) => s.devices);
  const deviceId = useApp((s) => s.deviceId);
  const setDevice = useApp((s) => s.setDevice);
  const send = useApp((s) => s.send);
  const runTask = useApp((s) => s.runTask);
  const stop = useApp((s) => s.stop);
  const messages = useApp((s) => (s.activeId ? s.messages[s.activeId] ?? [] : []));
  const messagesError = useApp((s) => s.messagesError);
  const remoteGenerating = useApp((s) => s.remoteGenerating);
  const syncNotice = useApp((s) => s.syncNotice);
  const clearSyncNotice = useApp((s) => s.clearSyncNotice);
  const renameSession = useApp((s) => s.renameSession);
  const createSession = useApp((s) => s.createSession);
  const loadSessions = useApp((s) => s.loadSessions);
  const userId = useApp((s) => s.userId);
  const actionError = useApp((s) => s.actionError);
  const clearActionError = useApp((s) => s.clearActionError);

  const session = sessions.find((s) => s.id === activeId) ?? null;
  const liveHere = live && live.sessionId === activeId ? live : null;

  const [draft, setDraft] = useState("");
  const [devOpen, setDevOpen] = useState(false);
  /** 模型胶囊：点开底部上方浮层选择，选择按会话记忆到 repace_model_v1 */
  const [models, setModels] = useState<ModelInfo[]>(FALLBACK_MODELS);
  const [modelPick, setModelPick] = useState<Record<string, string>>(readModelMap);
  const [modelOpen, setModelOpen] = useState(false);
  const [reasonPick, setReasonPick] = useState<Record<string, ReasoningEffort>>(readReasoningMap);
  const [reasonOpen, setReasonOpen] = useState(false);
  /** 输入区三个真实入口：技能 / 插件 / 文件（真实接口 + 会话文件关联） */
  const wecomIdsRef = useRef<string[]>([]);
  const attach = useComposerAttachments(
    activeId,
    async () => {
      const ids = wecomIdsRef.current;
      const created = await createSession(null, ids.length ? ids : undefined);
      return created?.id ?? null;
    },
    session?.plugin_ids,
    () => loadSessions()
  );
  wecomIdsRef.current = attach.selectedWecomIds;
  const [wecomOpen, setWecomOpen] = useState(false);
  const [skillOpen, setSkillOpen] = useState(false);
  const [pluginOpen, setPluginOpen] = useState(false);
  const [fileOpen, setFileOpen] = useState(false);

  const openEntryFeature = (view: FeatureKey) => {
    setDevOpen(false);
    setModelOpen(false);
    setReasonOpen(false);
    setSkillOpen(false);
    setPluginOpen(false);
    setFileOpen(false);
    onOpenFeature(view);
  };

  /** 设置里修改「新对话默认模型」后即时同步到当前聊天页 */
  useEffect(() => {
    const onModelPrefs = (event: Event) => {
      const detail = (event as CustomEvent).detail as unknown;
      if (detail && typeof detail === "object") setModelPick(detail as Record<string, string>);
      else setModelPick(readModelMap());
    };
    window.addEventListener(MODEL_PREF_EVENT, onModelPrefs as EventListener);
    window.addEventListener("storage", onModelPrefs);
    return () => {
      window.removeEventListener(MODEL_PREF_EVENT, onModelPrefs as EventListener);
      window.removeEventListener("storage", onModelPrefs);
    };
  }, []);
  /** 设置浮层：点顶栏头像打开 */
  const [setOpen, setSetOpen] = useState(false);
  /** 真实昵称/头像来自 GET /auth/me；先读本地缓存秒显，未取到时用登录态 userId 兜底 */
  const [displayName, setDisplayName] = useState<string | null>(() => {
    const cached = readProfileCache(userId);
    return cached?.display_name || null;
  });
  const [avatarUrl, setAvatarUrl] = useState<string>(() => readProfileCache(userId)?.avatar_url ?? "");
  const avatar = useAvatarFallback(avatarUrl);
  /** 头像同步：启动/焦点恢复/可见 30s 轮询 + 跨标签页广播，统一写回本地 profile 缓存 */
  useAvatarSync({
    userId,
    enabled: Boolean(userId),
    fetcher: () => api.getMe(),
    onMe: (res) => {
      const name = (res?.display_name ?? "").trim() || (res?.user_id ?? "").trim();
      const nextAvatar = normalizeAvatarUrl(res?.avatar_url);
      if (name) setDisplayName(name);
      setAvatarUrl(nextAvatar);
      avatar.reset();
    },
    onAvatar: (payload) => {
      setAvatarUrl(normalizeAvatarUrl(payload.avatar_url));
      avatar.reset();
    }
  });
  /** 标题只认 sessions store 一份数据源（左栏重命名 / 顶部改名 / 刷新自动一致），不再单独维护 override */
  /** 顶部标题点击或右侧铅笔进入内联 input 编辑；Enter 提交、Esc 取消 */
  const [titleEdit, setTitleEdit] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const titleCancelRef = useRef(false);

  const avatarRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);

  useLayoutEffect(() => {
    autoGrowTextarea(inputRef.current);
  }, [draft, activeId]);

  useEffect(() => {
    const onResize = () => autoGrowTextarea(inputRef.current);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const avatarName = (displayName ?? userId ?? "A").trim() || "A";
  const avatarInitial = avatarName.charAt(0).toUpperCase();

  useEffect(() => {
    setDraft("");
    setDevOpen(false);
    setModelOpen(false);
    setReasonOpen(false);
    setSkillOpen(false);
    setPluginOpen(false);
    setFileOpen(false);
    attach.clearAll();
    setTitleEdit(false);
    setTitleDraft("");
    titleCancelRef.current = false;
  }, [activeId]);

  // 顶部标题与左栏列表共用同一份 session.title（仅无会话的首页展示欢迎语）
  const titleText = session ? sessionDisplayTitle(session) : WELCOME_TITLE;

  useLayoutEffect(() => {
    if (!titleEdit) return;
    const el = titleInputRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.select();
  }, [titleEdit]);

  useEffect(() => {
    const closePops = () => {
      setDevOpen(false);
      setModelOpen(false);
      setReasonOpen(false);
      setSkillOpen(false);
      setPluginOpen(false);
      setFileOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closePops();
    };
    window.addEventListener("click", closePops);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", closePops);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  /** 模型清单：只保留本次真正接入且启用的模型；后端未启用 /api/v1/models 时保持内置兜底 */
  useEffect(() => {
    let alive = true;
    sharedApi
      .listModelsDetailed()
      .then((res) => {
        const list: ModelInfo[] = (res?.models ?? [])
          .filter((m) => m && m.id && m.enabled !== false)
          .map((m) => ({ id: m.id, name: m.name, default: m.default }));
        if (alive && list.length) setModels(list);
      })
      .catch(() => {
        /* 404/未启用时静默回落到内置兜底 */
      });
    return () => {
      alive = false;
    };
  }, []);

  
  const running = Boolean(liveHere && (liveHere.phase === "running" || liveHere.phase === "connecting"));
  const isDirectChat = deviceId === DIRECT_CHAT_DEVICE_ID || !deviceId;
  const current = devices.find((d) => d.device_id === deviceId) ?? null;
  const hasOnline = devices.some((d) => d.status === "online");
  /* 工作模式：只读时发送禁用并给原因；每步确认时在输入区提示 */
  const prefs = usePrefsSnapshot();
  const readonly = prefs.work_mode === "readonly";

  /* 模型：选了就按会话记忆；没有会话时记在 __last，新建的第一个会话继承它 */
  const defaultModelId = models.find((m) => m.default)?.id ?? models[0]?.id ?? "deepseek-flash";
  /** 存量的旧模型（已下线/未接入）不能继续生效，回落到清单默认项 */
  const pickedModelId = modelPick[activeId ?? LAST_MODEL_KEY] ?? modelPick[DEFAULT_MODEL_KEY];
  const modelId =
    pickedModelId && models.some((m) => m.id === pickedModelId) ? pickedModelId : defaultModelId;
  const modelName = models.find((m) => m.id === modelId)?.name ?? "DeepSeek Flash";

  const chooseModel = (id: string) => {
    const key = activeId ?? LAST_MODEL_KEY;
    const next: Record<string, string> = { ...modelPick, [key]: id };
    setModelPick(next);
    writeModelMap(next);
    setModelOpen(false);
  };

  /* 推理强度：默认中；同样按会话记忆，没有会话时记在 __last */
  const storedReason = reasonPick[activeId ?? LAST_REASONING_KEY];
  const reasoning: ReasoningEffort = storedReason ?? "medium";
  const reasoningLabel = REASONING_OPTIONS.find((o) => o.value === reasoning)?.label ?? "中";

  const chooseReasoning = (value: ReasoningEffort) => {
    const key = activeId ?? LAST_REASONING_KEY;
    const next: Record<string, ReasoningEffort> = { ...reasonPick, [key]: value };
    setReasonPick(next);
    writeReasoningMap(next);
    setReasonOpen(false);
  };

  /** 发送 = 对话（模型流式回答）；执行 = 派设备任务，两件事不混 */
  const submit = async () => {
    const raw = draft.trim();
    if (!raw || running || readonly || remoteHere) return;
    const isRun = raw.startsWith("/run ");
    if (isRun && isDirectChat) {
      useApp.setState({ actionError: "当前为对话模式，不能执行电脑任务。请先切换到真实电脑设备。" });
      return;
    }
    const text = isRun ? raw.slice(5).trim() : raw;
    if (!text) return;
    const pluginIds = attach.selectedWecomIds;
    // 选中企业微信但未连接：拦截发送并打开连接弹窗，绝不假装工具可用/假成功
    if (pluginIds.includes("wecom")) {
      const fresh = await attach.loadWecomStatus();
      if (!fresh?.connected) {
        if (fresh) {
          attach.setWecomNotice("企业微信未连接：请先完成扫码授权后再发送。");
        } else {
          useApp.setState({ actionError: "无法确认企业微信连接状态，请稍后重试或重新连接。" });
        }
        setWecomOpen(true);
        return;
      }
    }
    // 选中技能/插件按统一规则拼装；文件不拼纯文本，改由 file_ids 交给后端按会话归属校验并注入
    const pendingFiles = attach.selectedFiles.filter(
      (f) => !(f.session_id && f.session_id !== activeId)
    );
    const fileIds = pendingFiles.map((f) => f.id);
    const outgoing = attach.compose(text);
    setDraft("");
    attach.clearAll();
    scroll.toBottom();
    const restoreOnConflict = (detail?: string) => {
      setDraft(raw);
      attach.restoreSelectedFiles(pendingFiles);
      if (detail) useApp.setState({ actionError: detail });
    };
    // 没有任何会话时先建一个再发，避免发送键点了没反应
    if (!activeId) {
      const created = await createSession(null, pluginIds.length ? pluginIds : undefined);
      if (!created || useApp.getState().activeId !== created.id) {
        restoreOnConflict();
        return;
      }
      const res = isRun
        ? await runTask(outgoing, reasoning, fileIds, pluginIds)
        : await send(outgoing, modelId, reasoning, fileIds, pluginIds);
      if (res.status === 409) {
        restoreOnConflict(res.detail);
        return;
      }
      if (res.ok) void attach.refreshSessionFiles(created.id);
      return;
    }
    const res = isRun
      ? await runTask(outgoing, reasoning, fileIds, pluginIds)
      : await send(outgoing, modelId, reasoning, fileIds, pluginIds);
    if (res.status === 409) {
      restoreOnConflict(res.detail);
      return;
    }
    if (res.ok) void attach.refreshSessionFiles(activeId);
  };

  /** 铅笔 = 新建会话（不是改标题）：点击即调用 POST /sessions 建真实会话，成功后再清空并聚焦 */
  const startNewSession = () => {
    setDraft("");
    void createSession(null).then((created) => {
      if (!created) return;
      setDraft("");
      inputRef.current?.focus();
    });
  };

  const startTitleEdit = () => {
    if (!session || !activeId) return;
    titleCancelRef.current = false;
    setTitleDraft(titleText);
    setTitleEdit(true);
  };

  const commitTitleEdit = () => {
    if (titleCancelRef.current) {
      titleCancelRef.current = false;
      setTitleEdit(false);
      return;
    }
    const next = titleDraft.trim();
    setTitleEdit(false);
    if (!activeId || !next || next === titleText) return;
    // store 乐观更新 sessions.title，成功后以 PATCH 返回行为准，失败回滚并提示
    void renameSession(activeId, next);
  };

  const renderTask = (task: Task) => {
    const reply = replyOfTask(task);
    const secs = secondsOf(task);
    const toneClass = reply.tone === "error" ? " is-error" : reply.tone === "muted" ? " is-muted" : "";
    return (
      <Fragment key={task.task_id}>
        <div className="msg user">{scrubLocalPaths(task.instruction)}</div>
        <div className="umeta">
          <span className="t">今天 {hm(task.created_at)}</span>
          <button
            type="button"
            className="ic"
            title="复制"
            onClick={() => void navigator.clipboard?.writeText(scrubLocalPaths(task.instruction))}
          >
            <IcCopy />
          </button>
          <button type="button" className="ic" title="编辑" onClick={() => setDraft(task.instruction)}>
            <IcEdit />
          </button>
        </div>
        <div className="msg ai">
          <div className="dur">
            {secs ? `共用时 ${secs} 秒` : "已完成"}
          </div>
          <div className={`abody plain${toneClass}`}>{scrubLocalPaths(reply.text) || "（无输出）"}</div>
        </div>
        {reply.tone !== "ok" && (
          <div className="msgacts">
            <button type="button" onClick={() => setDraft(task.instruction)} title="按原指令重试">
              <IcRedo />
              重试
            </button>
          </div>
        )}
      </Fragment>
    );
  };

  /** 红条重试：历史接口重拉；对话接口把最后一句用户消息重发一次 */
  const retryHistory = () => {
    if (!activeId) return;
    if (messagesError?.endpoint.endsWith("/chat")) {
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      if (lastUser) {
        void send(lastUser.content, modelId, undefined, undefined, attach.selectedWecomIds);
        return;
      }
    }
    void useApp.getState().loadMessages(activeId);
  };

  /** 对话消息（user / assistant / task）与设备任务输出按时间穿插，共用同一个 session_id */
  const renderMessage = (m: ChatMessage) => {
    if (m.role === "user") {
      return (
        <Fragment key={m.id}>
          <div className="msg user" data-role="user" data-mid={m.id} data-at={m.created_at ?? ""}>
            {scrubLocalPaths(m.content)}
          </div>
          <div className="umeta">
            <span className="t">今天 {hm(m.created_at)}</span>
            <button type="button" className="ic" title="复制" onClick={() => void navigator.clipboard?.writeText(scrubLocalPaths(m.content))}>
              <IcCopy />
            </button>
          </div>
        </Fragment>
      );
    }
    if (m.role === "task") {
      return (
        <div className="taskblock" key={m.id} data-role="task">
          <div className="thd">
            <b>本机执行</b>
            <i>{m.status ?? "执行完成"}</i>
          </div>
          <pre className="tout">{scrubLocalPaths(m.content)}</pre>
        </div>
      );
    }
    const plainText = sanitizeAssistant(m.content).text || m.content;
    return (
      <Fragment key={m.id}>
        <div className="msg ai" data-role="assistant" data-model={m.model ?? ""} data-mid={m.id} data-at={m.created_at ?? ""}>
          <div className="dur">
            <span data-testid="assistant-model">{m.model ?? modelName}</span>
          </div>
          <div className="abody">
            <AssistantContent content={m.content} />
          </div>
        </div>
        <div className="ameta">
          <span className="t">今天 {hm(m.created_at)}</span>
          <button type="button" className="ic" title="复制" onClick={() => void navigator.clipboard?.writeText(plainText)}>
            <IcCopy />
          </button>
          <button
            type="button"
            className="ic"
            data-testid="export-reply"
            title="导出本条回复为文件"
            aria-label="导出本条回复为文件"
            onClick={() => void exportReplyAsFile(m.content)}
          >
            <IcDownload />
          </button>
        </div>
      </Fragment>
    );
  };

  const timeline: { key: string; ts: string; role: string; node: ReactNode }[] = [
    ...messages.map((m) => ({ key: `m-${m.id}`, ts: m.created_at ?? "", role: m.role, node: renderMessage(m) })),
    // 已落成 role=task 消息的任务不再重复渲染成任务事件块
    ...tasks
      .filter((t) => !messages.some((m) => m.role === "task" && m.taskId === t.task_id))
      .map((t) => ({ key: `t-${t.task_id}`, ts: t.created_at ?? "", role: "task", node: renderTask(t) }))
  ].sort(compareTimeline);

  /** 多端同步：5 秒增量拉消息 / 15 秒拉列表 / focus 立即拉 */
  useSessionSync(activeId);
  const remoteHere = remoteGenerating && remoteGenerating.sessionId === activeId ? remoteGenerating : null;
  const scroll = useChatScroll({
    sessionId: activeId,
    count: timeline.length + (liveHere ? 1 : 0),
    tail: `${messages.length}:${messages[messages.length - 1]?.id ?? ""}:${liveHere?.text.length ?? 0}`
  });

  const renderTaskLive = () => {
    if (!liveHere || liveHere.kind !== "task") return null;
    return (
      <Fragment>
        <div className="msg user" data-role="user">
          {scrubLocalPaths(liveHere.instruction)}
        </div>
        <div className="taskblock" data-role="task" data-testid="task-live">
          <div className="thd">
            <b>本机执行</b>
            <i>{liveHere.phase === "finished" ? "已完成" : liveHere.phase === "aborted" ? "已中断" : "执行中"}</i>
            {liveHere.phase !== "finished" && (
              <button type="button" className="tstop" title="停止任务" aria-label="停止任务" onClick={() => void stop()}>
                停止
              </button>
            )}
          </div>
          <pre className="tout">
            {scrubLocalPaths(
              liveHere.frames
                .map((frame, index) => lineOfFrame(frame, index))
                .filter((line): line is NonNullable<typeof line> => Boolean(line))
                .map((line) => `[${line.label}] ${line.detail}`)
                .join("\n") || (liveHere.phase === "connecting" ? "正在派发到设备…" : "")
            )}
          </pre>
          {liveHere.error && <div className="terr">{liveHere.error}</div>}
        </div>
      </Fragment>
    );
  };

  return (
    <section className="pane mid" aria-label="会话">
      <div className="midbar">
        <button
          type="button"
          className={`pane-toggle${leftOpen ? " is-open" : ""}`}
          onClick={onToggleLeft}
          title={leftOpen ? "收起侧栏" : "展开侧栏"}
          aria-label="左栏开合"
        >
          <IcToggleLeft />
        </button>

        <button
          ref={avatarRef}
          type="button"
          className="avatar-btn"
          aria-label="账户设置"
          aria-haspopup="dialog"
          aria-expanded={setOpen}
          onClick={(event) => {
            event.stopPropagation();
            setSetOpen(true);
          }}
        >
          <span className="avatar">
            {avatar.src ? (
              <img className="avatar-img" src={avatar.src} alt="" onError={avatar.onError} />
            ) : (
              avatarInitial
            )}
            <span className="dot" />
          </span>
        </button>
        <SettingsModal
          open={setOpen}
          onClose={() => setSetOpen(false)}
          returnFocusRef={avatarRef}
          onProfileSaved={(name, nextAvatarUrl) => {
            setDisplayName(name);
            setAvatarUrl(nextAvatarUrl);
            writeProfileCache(userId, { display_name: name, avatar_url: nextAvatarUrl });
          }}
        />

        <div className="tt-wrap">
          {titleEdit ? (
            <input
              ref={titleInputRef}
              className="top-title-input"
              data-testid="title-edit-input"
              type="text"
              value={titleDraft}
              onChange={(event) => setTitleDraft(event.target.value)}
              onBlur={commitTitleEdit}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.currentTarget.blur();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  titleCancelRef.current = true;
                  event.currentTarget.blur();
                }
              }}
              aria-label="编辑会话标题"
              placeholder="输入会话标题"
              maxLength={200}
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="done"
            />
          ) : (
            <div className="title-edit-wrap">
              <div
                className={`top-title${session ? " is-editable" : ""}`}
                onClick={startTitleEdit}
                title={session ? "点击编辑标题" : undefined}
              >
                {titleText}
              </div>
              {session && (
                <button
                  type="button"
                  className="title-edit-btn"
                  data-testid="title-edit-btn"
                  aria-label="编辑标题"
                  title="编辑标题"
                  onClick={(event) => {
                    event.stopPropagation();
                    startTitleEdit();
                  }}
                >
                  <IcPencil />
                </button>
              )}
            </div>
          )}
        </div>

        <button
          type="button"
          className="icon-btn"
          title="新建会话"
          aria-label="新建会话"
          onClick={startNewSession}
        >
          <IcPencil />
        </button>

        <button
          type="button"
          className={`pane-toggle${rightOpen ? " is-open" : ""}`}
          onClick={onToggleRight}
          title={rightOpen ? "收起文件管理" : "展开文件管理"}
          aria-label="右栏开合"
        >
          <IcToggleRight />
        </button>
      </div>

      <main className="card-main" ref={scroll.ref} data-testid="chat-scroll">
        {actionError && (
          <div className="pcerr" onClick={clearActionError} title="点击关闭">
            {actionError}
          </div>
        )}
        {syncNotice && (
          <div className="pcerr" role="status" onClick={clearSyncNotice} title="点击关闭">
            {syncNotice}
          </div>
        )}
        {remoteHere && (
          <div className="pcsync" role="status" data-testid="remote-generating">
            <span className="blink" />
            另一台设备正在生成…
          </div>
        )}
        {tasksError && <div className="pcerr">{tasksError}</div>}

        {timeline.length === 0 && !liveHere ? (
          <div>
            <div className="label">为你推荐</div>
            {RECS.map((text) => (
              <button key={text} type="button" className="rec" onClick={() => setDraft(text)}>
                {text}
              </button>
            ))}
          </div>
        ) : (
          <div className="chat">
            {messagesError && messagesError.sessionId === activeId && (
              <div className="pcerr" role="alert" data-testid="history-error">
                {messagesError.endpoint.includes("/chat/messages") ? "历史加载失败" : "对话接口未就绪"} ·{" "}
                {messagesError.endpoint.startsWith("/api/v1/chat/messages") ? "GET" : "POST"} {messagesError.endpoint}（HTTP{" "}
                {messagesError.status || "网络错误"}）
                <button type="button" className="retry" onClick={retryHistory}>
                  重试
                </button>
              </div>
            )}

            {timeline.map((item) => item.node)}

            {liveHere?.kind === "chat" && (
              <div className="msg ai" data-role="assistant" data-streaming="1" data-testid="assistant-live">
                <div className="dur">
                  <span data-testid="assistant-model">{liveHere.model ?? modelName}</span>
                </div>
                <div className="abody">
                  <AssistantContent content={liveHere.text} streaming />
                  {liveHere.phase !== "aborted" && <span className="blink" />}
                </div>
                {liveHere.error && <div className="abody is-error">{liveHere.error}</div>}
              </div>
            )}

            {renderTaskLive()}
          </div>
        )}
        <ArtifactCards sessionId={activeId} />
      </main>

      {!scroll.follow && (
        <button type="button" className="tobottom" onClick={scroll.toBottom} data-testid="to-bottom">
          回到底部{scroll.unseen > 0 ? ` · ${scroll.unseen} 条` : ""}
        </button>
      )}

      <div className="composer">
        {isDirectChat && draft.trim().startsWith("/run ") && (
          <div className="pcerr" style={{ marginBottom: 8 }}>
            当前为对话模式，不能执行电脑任务；请先切换到真实电脑设备。
          </div>
        )}
        <div className={`inputbar${attach.hasAny ? " has-tags" : ""}`}>
            <ComposerTags a={attach} />
            <textarea
              ref={inputRef}
              className="composer-input"
              rows={1}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229) return;
                if (!matchesShortcut(event, prefs.shortcuts.send || "Enter")) return;
                event.preventDefault();
                void submit();
              }}
              placeholder="发消息与 AI 对话"
              aria-label="输入指令"
            />
            <div className="inputbar-bottom">
        <div className="composer-bar" data-online={hasOnline ? "1" : "0"}>
            <div className="devwrap devwrap-device">
              <button
                type="button"
                className="chip"
                onClick={(event) => {
                  event.stopPropagation();
                  const next = !devOpen;
                  setDevOpen(next);
                  if (next) {
                    setModelOpen(false);
                    setReasonOpen(false);
                    setSkillOpen(false);
                    setPluginOpen(false);
                    setFileOpen(false);
                  }
                }}
              >
                <span className={`st${!isDirectChat && current?.status === "online" ? " on" : ""}`} />
                <span>{isDirectChat ? "对话" : current?.display_name ?? "未选择设备"}</span>
                <IcChevDown />
              </button>
              <div className={`devpop devpop-device${devOpen ? " on" : ""}`} onClick={(event) => event.stopPropagation()}>
                <div className="dph">选择设备</div>
                <div
                  className={`devrow${isDirectChat ? " sel" : ""}`}
                  data-testid="device-direct-chat"
                  onClick={() => {
                    setDevice(DIRECT_CHAT_DEVICE_ID);
                    setDevOpen(false);
                  }}
                >
                  <span className="st" />
                  <div className="dn">
                    <b>对话</b>
                    <i>与 AI 直连，不使用电脑</i>
                  </div>
                  {isDirectChat && (
                    <svg
                      className="ck"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M5 12.5l4.5 4.5L19 7" />
                    </svg>
                  )}
                </div>
                <div className="dph">电脑设备</div>
                {devices.length === 0 && <div className="dph">暂无可用设备</div>}
                {devices.map((d) => (
                  <div
                    key={d.device_id}
                    className={`devrow${!isDirectChat && d.device_id === deviceId ? " sel" : ""}`}
                    onClick={() => {
                      setDevice(d.device_id);
                      setDevOpen(false);
                    }}
                  >
                    <span className={`st${d.status === "online" ? " on" : ""}`} />
                    <div className="dn">
                      <b>{d.display_name}</b>
                      <i>
                        {d.os} · {d.kind}
                        {d.status === "online" ? "" : " · 离线"}
                      </i>
                    </div>
                    <svg
                      className="ck"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M5 12.5l4.5 4.5L19 7" />
                    </svg>
                  </div>
                ))}
              </div>
            </div>
            <div className="devwrap devwrap-model">
              <button
                type="button"
                className="chip chip-model"
                aria-label="选择模型"
                onClick={(event) => {
                  event.stopPropagation();
                  const next = !modelOpen;
                  setModelOpen(next);
                  if (next) {
                    setDevOpen(false);
                    setReasonOpen(false);
                    setSkillOpen(false);
                    setPluginOpen(false);
                    setFileOpen(false);
                  }
                }}
              >
                <span className="mname">{modelName}</span>
                <IcChevDown />
              </button>
              <div className={`devpop devpop-model${modelOpen ? " on" : ""}`} onClick={(event) => event.stopPropagation()}>
                <div className="dph">选择模型</div>
                <div className="dplist">
                  {models.map((m) => (
                    <div
                      key={m.id}
                      className={`devrow${m.id === modelId ? " sel" : ""}`}
                      data-model={m.id}
                      onClick={() => chooseModel(m.id)}
                    >
                      <span className="mi" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
                          <path d="M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z" />
                        </svg>
                      </span>
                      <div className="dn">
                        <b>{m.name}</b>
                        <i>{m.id}</i>
                      </div>
                      <svg
                        className="ck"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M5 12.5l4.5 4.5L19 7" />
                      </svg>
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  className="dp-footrow"
                  data-testid="model-reason-entry"
                  onClick={(event) => {
                    event.stopPropagation();
                    setModelOpen(false);
                    setDevOpen(false);
                    setReasonOpen(true);
                  }}
                >
                  <span>推理强度</span>
                  <span className="dp-footval">{reasoningLabel}</span>
                </button>
              </div>
            </div>
            <div className="devwrap devwrap-reasoning">
              <button
                type="button"
                className="chip chip-reasoning"
                aria-label="选择推理强度"
                data-testid="reasoning-chip"
                onClick={(event) => {
                  event.stopPropagation();
                  const next = !reasonOpen;
                  setReasonOpen(next);
                  if (next) {
                    setDevOpen(false);
                    setModelOpen(false);
                    setSkillOpen(false);
                    setPluginOpen(false);
                    setFileOpen(false);
                  }
                }}
              >
                <span>推理强度：{reasoningLabel}</span>
                <IcChevDown />
              </button>
              <div className={`devpop devpop-reason${reasonOpen ? " on" : ""}`} onClick={(event) => event.stopPropagation()}>
                <div className="dph">选择推理强度</div>
                <div className="dplist">
                  {REASONING_OPTIONS.map((opt) => (
                    <div
                      key={opt.value}
                      className={`devrow${reasoning === opt.value ? " sel" : ""}`}
                      data-reasoning={opt.value}
                      onClick={() => chooseReasoning(opt.value)}
                    >
                      <div className="dn">
                        <b>{opt.label}</b>
                        <i>{opt.value}</i>
                      </div>
                      <svg
                        className="ck"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M5 12.5l4.5 4.5L19 7" />
                      </svg>
                    </div>
                  ))}
                </div>
              </div>
            </div>
        <div className="devwrap devwrap-entry devwrap-skill">
              <button
                type="button"
                className="chip chip-entry chip-skill"
                data-testid="composer-chip-skill"
                aria-label="选择技能"
                aria-expanded={skillOpen}
                onClick={(event) => {
                  event.stopPropagation();
                  const next = !skillOpen;
                  setSkillOpen(next);
                  if (next) {
                    setDevOpen(false);
                    setModelOpen(false);
                    setReasonOpen(false);
                    setPluginOpen(false);
                    setFileOpen(false);
                    void attach.loadSkills();
                  }
                }}
              >
                <ComposerEntryIcon kind="skill" />
                <span>技能{attach.selectedSkills.length ? `·${attach.selectedSkills.length}` : ""}</span>
              </button>
              <div
                className={`devpop entrypop${skillOpen ? " on" : ""}`}
                data-testid="composer-pop-skills"
                onClick={(event) => event.stopPropagation()}
              >
                <SkillsPanel a={attach} active={skillOpen} />
              </div>
            </div>
            <div className="devwrap devwrap-entry devwrap-plugin">
              <button
                type="button"
                className="chip chip-entry chip-plugin"
                data-testid="composer-chip-plugin"
                aria-label="选择插件"
                aria-expanded={pluginOpen}
                onClick={(event) => {
                  event.stopPropagation();
                  const next = !pluginOpen;
                  setPluginOpen(next);
                  if (next) {
                    setDevOpen(false);
                    setModelOpen(false);
                    setReasonOpen(false);
                    setSkillOpen(false);
                    setFileOpen(false);
                    void attach.loadConnectors();
                  }
                }}
              >
                <ComposerEntryIcon kind="plugin" />
                <span>插件{attach.selectedPlugins.length ? `·${attach.selectedPlugins.length}` : ""}</span>
              </button>
              <div
                className={`devpop entrypop${pluginOpen ? " on" : ""}`}
                data-testid="composer-pop-plugins"
                onClick={(event) => event.stopPropagation()}
              >
                <PluginsPanel
                  a={attach}
                  active={pluginOpen}
                  onOpenPlugins={() => openEntryFeature("plugins")}
                  onOpenWecomConnect={() => setWecomOpen(true)}
                />
              </div>
            </div>
            <div className="devwrap devwrap-entry devwrap-file">
              <button
                type="button"
                className="chip chip-entry chip-file"
                data-testid="composer-chip-file"
                aria-label="选择文件"
                aria-expanded={fileOpen}
                onClick={(event) => {
                  event.stopPropagation();
                  const next = !fileOpen;
                  setFileOpen(next);
                  if (next) {
                    setDevOpen(false);
                    setModelOpen(false);
                    setReasonOpen(false);
                    setSkillOpen(false);
                    setPluginOpen(false);
                    void attach.loadFiles();
                  }
                }}
              >
                <ComposerEntryIcon kind="file" />
                <span>文件{attach.selectedFiles.length ? `·${attach.selectedFiles.length}` : ""}</span>
              </button>
              <div
                className={`devpop entrypop${fileOpen ? " on" : ""}`}
                data-testid="composer-pop-files"
                onClick={(event) => event.stopPropagation()}
              >
                <FilesPanel a={attach} active={fileOpen} />
              </div>
            </div>
        </div>
              <div className="input-actions">
              <div className="actions-right">
                {running ? (
                  <button type="button" className="send stop" onClick={() => void stop()} title="停止" aria-label="停止">
                    <IcStop />
                  </button>
                ) : (
                  <button
                    type="button"
                    className={`send${draft.trim() && !readonly && !remoteHere ? "" : " off"}`}
                    onClick={() => void submit()}
                    disabled={!draft.trim() || readonly || Boolean(remoteHere)}
                    title={
                      remoteHere ? "另一台设备正在生成，暂不可发送" : readonly ? "只读模式下不允许发送" : "发送"
                    }
                    aria-label="发送"
                  >
                    <IcSend />
                  </button>
                )}
              </div>
            </div>
            </div>
        </div>
      </div>
      <WecomConnectModal
        open={wecomOpen}
        onClose={() => setWecomOpen(false)}
        onChanged={async () => {
          await attach.loadConnectors();
        }}
      />
    </section>
  );
}
