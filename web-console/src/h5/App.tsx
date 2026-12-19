import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { api, ApiError } from "../shared/api";
import { DIRECT_CHAT_DEVICE_ID, useApp } from "../shared/store";
import { matchesShortcut, usePrefsSnapshot } from "../shared/prefs";
import { DEFAULT_MODEL_KEY, LAST_MODEL_KEY, MODEL_PREF_EVENT, readModelMap, writeModelMap } from "../shared/modelPrefs";
import { normalizeAvatarUrl, readProfileCache, useAvatarFallback, writeProfileCache } from "../shared/profile";
import { useAvatarSync } from "../shared/avatarSync";
import { LoginView } from "../shared/ui/LoginView";
import type { MeResponse, ModelInfo, ReasoningEffort, Session, Task } from "../shared/types";
import type { ChatMessage } from "../shared/chat";
import { CASUAL_SESSION_ID, compareTimeline, isSessionArchived, isSessionPinned, isSystemSession, lineOfFrame, replyOfTask, sessionDisplayTitle } from "../shared/util";
import { buildH5SessionGroups } from "./sessionGroups";
import { useChatScroll } from "../shared/useChatScroll";
import { useSessionSync } from "../shared/useSessionSync";
import { SettingsPage } from "./SettingsPage";
import { SearchSheet } from "./SearchSheet";
import { FeatureHub, type FeatureKey } from "../shared/features/FeatureHub";
import { useComposerAttachments } from "../shared/composerAttachments";
import { ComposerEntryIcon, ComposerTags, FilesPanel, PluginsPanel, SkillsPanel } from "../shared/ComposerPanels";
import { WecomConnectModal } from "../shared/WecomConnectModal";
import { SessionFilesPanel } from "../shared/SessionFilesPanel";
import { AssistantContent, exportReplyAsFile, sanitizeAssistant, scrubLocalPaths } from "../shared/markdown";
import { ArtifactCards } from "../shared/ArtifactCards";
import {
  IcArchive,
  IcBubbleLine,
  IcChat,
  IcCheck,
  IcChevDown,
  IcChevRight,
  IcClock,
  IcClose,
  IcCopy,
  IcDeploy,
  IcDoc,
  IcDownload,
  IcEdit,
  IcGrid,
  IcLayers,
  IcModel,
  IcMore,
  IcPencil,
  IcPin,
  IcRedo,
  IcSearch,
  IcSend,
  IcSidebar,
  IcStack,
  IcStop
} from "./icons";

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

function readReasoningMap(): Record<string, ReasoningEffort> {
  try {
    const raw = localStorage.getItem(REASONING_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, ReasoningEffort> = {};
    for (const [key, value] of Object.entries(parsed ?? {})) {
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
    /* 隐私模式写不进去就算了 */
  }
}

/** 四条推荐：逐字、顺序照搬确认版-移动端.html 第 277-280 行 */
const RECS = [
  "设计一个独特的修仙世界观",
  "多个 AI agent 如何实现跨任务自主协作？",
  "创作一份高质量的短视频脚本",
  "和 work buddy 相处有哪些注意事项？"
];

/** 稿件顶栏标题：没有会话、或当前会话没有任何消息时用这句欢迎语 */
const WELCOME_TITLE = "有什么我能帮你的吗？";

/** 抽屉里「展开的父会话」：默认全收起，刷新/重新登录都保持（H5 独立键） */
const H5_EXPANDED_KEY = "h5_session_collapsed_v1";

function readH5Expanded(): Set<string> {
  try {
    const raw = JSON.parse(window.localStorage.getItem(H5_EXPANDED_KEY) ?? "[]");
    return new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

/** 稿件里气泡下时间是「今天 HH:MM」，只到分钟 */
/** 多行输入框随内容增高，触顶后交给内部滚动（H5 最多 6 行 = 36 + 5×26 = 166px） */
function autoGrowTextarea(el: HTMLTextAreaElement | null): void {
  if (!el) return;
  const max = parseFloat(getComputedStyle(el).maxHeight) || 166;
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

function hm(value: string): string {
  const ts = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  if (Number.isNaN(ts)) return "";
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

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

const COMPOSER_ENTRY_ORDER = ["device", "model", "reasoning", "skill", "plugin", "file"] as const;
type ComposerEntryKey = (typeof COMPOSER_ENTRY_ORDER)[number];

function Mobile() {
  const sessions = useApp((s) => s.sessions);
  const activeId = useApp((s) => s.activeId);
  const tasks = useApp((s) => (s.activeId ? s.tasks[s.activeId] ?? [] : []));
  const tasksError = useApp((s) => s.tasksError);
  const live = useApp((s) => s.live);
  const devices = useApp((s) => s.devices);
  const deviceId = useApp((s) => s.deviceId);
  const setDevice = useApp((s) => s.setDevice);
  const selectSession = useApp((s) => s.selectSession);
  const createSession = useApp((s) => s.createSession);
  const setSessionArchived = useApp((s) => s.setSessionArchived);
  const renameSession = useApp((s) => s.renameSession);
  const pinSession = useApp((s) => s.pinSession);
  const send = useApp((s) => s.send);
  const runTask = useApp((s) => s.runTask);
  const stop = useApp((s) => s.stop);
  const messages = useApp((s) => (s.activeId ? s.messages[s.activeId] ?? [] : []));
  const messagesError = useApp((s) => s.messagesError);
  const remoteGenerating = useApp((s) => s.remoteGenerating);
  const syncNotice = useApp((s) => s.syncNotice);
  const clearSyncNotice = useApp((s) => s.clearSyncNotice);
  const logout = useApp((s) => s.logout);
  const actionError = useApp((s) => s.actionError);
  const clearActionError = useApp((s) => s.clearActionError);
  const userId = useApp((s) => s.userId);
  const loadSessions = useApp((s) => s.loadSessions);
  const loadDevices = useApp((s) => s.loadDevices);

  const session = sessions.find((s) => s.id === activeId) ?? null;
  const liveHere = live && live.sessionId === activeId ? live : null;
  const running = Boolean(liveHere && (liveHere.phase === "running" || liveHere.phase === "connecting"));
  const hasOnline = devices.some((d) => d.status === "online");
  /* 工作模式：只读时发送禁用并给原因（与 Web 一致） */
  const prefs = usePrefsSnapshot();
  const readonly = prefs.work_mode === "readonly";

  const [drawer, setDrawer] = useState(false);
  const [filter, setFilter] = useState("");
  /** 抽屉里展开的父会话集合（默认全收起，存 h5_session_collapsed_v1） */
  const [expanded, setExpanded] = useState<Set<string>>(readH5Expanded);

  useEffect(() => {
    try {
      window.localStorage.setItem(H5_EXPANDED_KEY, JSON.stringify([...expanded]));
    } catch {
      /* 隐私模式写不进去就退化成内存态 */
    }
  }, [expanded]);
  const [sheet, setSheet] = useState(false);
  /** 整屏搜索弹层 */
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** 侧栏功能页：workbench / schedules / plugins / data；null = 聊天页，返回不丢当前会话 */
  const [featureView, setFeatureView] = useState<FeatureKey | null>(null);
  const [modelSheet, setModelSheet] = useState(false);
  const [reasonSheet, setReasonSheet] = useState(false);
  const wecomIdsRef = useRef<string[]>([]);
  /** 输入区三个真实入口：技能 / 插件 / 文件（真实接口 + 会话文件关联） */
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
  const [skillSheet, setSkillSheet] = useState(false);
  const [pluginSheet, setPluginSheet] = useState(false);
  const [fileSheet, setFileSheet] = useState(false);
  const [filesSheet, setFilesSheet] = useState(false);
  /** 移动端功能条溢出菜单：优先保留主入口，其余真实入口收进「⋯ 更多功能」 */
  const [moreSheet, setMoreSheet] = useState(false);
  const [visibleEntryCount, setVisibleEntryCount] = useState(6);
  const [barTick, setBarTick] = useState(0);
  const composerBarRef = useRef<HTMLDivElement>(null);
  const entryBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const moreProbeRef = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState("");
  /** 会话行操作条：重命名 / 置顶 / 归档与恢复 / 复制会话 ID / 新建子会话 */
  const [rowSheet, setRowSheet] = useState<Session | null>(null);
  /** 长按计时器与手势标记：长按只作用于当前手势，绝不能吞掉下一次普通单击 */
  const pressTimer = useRef<number | null>(null);
  const pressMoved = useRef(false);
  const suppressClickUntil = useRef(0);
  const pressAt = useRef({ x: 0, y: 0 });
  const drScrollRef = useRef<HTMLDivElement>(null);
  /** 重命名：{ id, value }，null 表示未在改名 */
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  /** 轻提示（分享链接已复制等） */
  const [toast, setToast] = useState<string | null>(null);
  /** 当前账号（/auth/me）；先用本地缓存秒显，再由接口真实值覆盖 */
  const [me, setMe] = useState<MeResponse | null>(() => {
    const cached = readProfileCache(userId);
    if (!cached || (!cached.display_name && !cached.avatar_url)) return null;
    return {
      user_id: userId ?? "",
      display_name: cached.display_name || null,
      avatar_url: cached.avatar_url
    };
  });
  const onMeUpdated = (next: MeResponse) => {
    setMe(next);
    writeProfileCache(next.user_id || userId, {
      display_name: (next.display_name ?? "").trim(),
      avatar_url: normalizeAvatarUrl(next.avatar_url)
    });
  };
  const [meError, setMeError] = useState<string | null>(null);
  const avatarUrl = normalizeAvatarUrl(me?.avatar_url);
  const avatar = useAvatarFallback(avatarUrl);
  /** 头像同步：启动/焦点恢复/可见 30s 轮询 + 跨标签页广播，统一写回本地 profile 缓存 */
  useAvatarSync({
    userId,
    enabled: Boolean(userId),
    fetcher: () => api.getMe(),
    onMe: (res) => {
      setMe(res);
      setMeError(null);
    },
    onAvatar: (payload) => {
      setMe((prev) => ({
        ...(prev ?? { user_id: payload.user_id, display_name: null }),
        avatar_url: payload.avatar_url
      }));
      avatar.reset();
    },
    onError: (err) => {
      const notReady = err instanceof ApiError && (err.status === 404 || err.status === 501);
      setMeError(notReady ? "服务端尚未启用该接口" : (err as Error)?.message ?? "账号信息读取失败");
    }
  });
  /** 模型清单与按会话记忆的选择 */
  const [models, setModels] = useState<ModelInfo[]>(FALLBACK_MODELS);
  const [modelPick, setModelPick] = useState<Record<string, string>>(readModelMap);
  /** 设置里修改「新对话默认模型」后即时同步到 H5 */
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
  const [reasonPick, setReasonPick] = useState<Record<string, ReasoningEffort>>(readReasoningMap);
  /** 用户手动切过的设备（页面层偏好，不改 store 口径） */
  const [devicePick, setDevicePick] = useState<string | null>(null);
  /** 标题只认 sessions store 同一字段 session.title（左栏重命名 / 顶部改名 / 刷新自动一致） */
  /** 顶部标题点击/轻触或右侧铅笔进入内联 input 编辑；Enter 提交、Esc 取消 */
  const [titleEdit, setTitleEdit] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const titleCancelRef = useRef(false);
  const titleSubmittingRef = useRef(false);
  const titleTouchGuard = useRef(0);

  /** 默认设备：没有历史选择时默认「对话」（与 AI 直连，不占用任何电脑） */
  const shownDeviceId = devicePick ?? deviceId ?? DIRECT_CHAT_DEVICE_ID;
  const isDirectChat = shownDeviceId === DIRECT_CHAT_DEVICE_ID || !shownDeviceId;
  const current = devices.find((d) => d.device_id === shownDeviceId) ?? null;

  /** 当前会话的模型：优先按会话记忆；还没开会话时用首页上次选的，再退回清单默认项 */
  const defaultModelId = models.find((m) => m.default)?.id ?? models[0]?.id ?? "deepseek-flash";
  /** 存量的旧模型（已下线/未接入）不能继续生效，回落到清单默认项 */
  const pickedModelId = modelPick[activeId ?? LAST_MODEL_KEY] ?? modelPick[DEFAULT_MODEL_KEY];
  const modelId =
    pickedModelId && models.some((m) => m.id === pickedModelId) ? pickedModelId : defaultModelId;
  const modelName = models.find((m) => m.id === modelId)?.name ?? "DeepSeek Flash";
  /* 推理强度：默认中；按会话记忆，无会话时记在 __last，与 PC 保持一致 */
  const storedReason = reasonPick[activeId ?? LAST_REASONING_KEY];
  const reasoning: ReasoningEffort = storedReason ?? "medium";
  const reasoningLabel = REASONING_OPTIONS.find((o) => o.value === reasoning)?.label ?? "中";
  const avatarLetter = (me?.display_name || userId || "A").trim().charAt(0) || "A";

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

  /* 移动端功能条：根据真实可用宽度计算可容纳入口，余下入口进入「更多功能」 */
  useEffect(() => {
    const el = composerBarRef.current;
    if (!el) return;
    const refresh = () => setBarTick((v) => v + 1);
    refresh();
    const ro = new ResizeObserver(refresh);
    ro.observe(el);
    window.addEventListener("resize", refresh);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", refresh);
    };
  }, [activeId]);

  useLayoutEffect(() => {
    const bar = composerBarRef.current;
    if (!bar) return;
    const widths = COMPOSER_ENTRY_ORDER.map((key) => entryBtnRefs.current[key]?.offsetWidth ?? 0);
    if (widths.some((w) => w === 0)) return;
    const style = getComputedStyle(bar);
    const horizontalPadding =
      (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    const gap = parseFloat(style.columnGap || style.gap) || 10;
    const available = bar.clientWidth - horizontalPadding;
    const total = widths.reduce((sum, w) => sum + w, 0) + gap * (widths.length - 1);
    if (total <= available) {
      setVisibleEntryCount(widths.length);
      return;
    }
    const moreWidth = moreProbeRef.current?.offsetWidth ?? 58;
    let used = 0;
    let count = 0;
    for (let i = 0; i < widths.length; i += 1) {
      const needed = widths[i] + (count > 0 ? gap : 0);
      if (used + needed + gap + moreWidth <= available) {
        used += needed;
        count += 1;
      } else {
        break;
      }
    }
    setVisibleEntryCount(Math.max(1, Math.min(widths.length - 1, count)));
  }, [
    barTick,
    current?.display_name,
    isDirectChat,
    modelName,
    reasoningLabel,
    attach.selectedSkills.length,
    attach.selectedPlugins.length,
    attach.selectedFiles.length,
    attach.sessionFiles.length,
    hasOnline
  ]);

  const showMoreEntries = visibleEntryCount < COMPOSER_ENTRY_ORDER.length;
  const hiddenEntryKeys = COMPOSER_ENTRY_ORDER.slice(visibleEntryCount);
  const isEntryHidden = (key: ComposerEntryKey) =>
    COMPOSER_ENTRY_ORDER.indexOf(key) >= visibleEntryCount;
  const closeOtherSheets = () => {
    setSheet(false);
    setModelSheet(false);
    setReasonSheet(false);
    setSkillSheet(false);
    setPluginSheet(false);
    setFileSheet(false);
  };
  const openOverflowEntry = (key: ComposerEntryKey) => {
    setMoreSheet(false);
    if (key === "device") setSheet(true);
    else if (key === "model") setModelSheet(true);
    else if (key === "reasoning") setReasonSheet(true);
    else if (key === "skill") {
      setSkillSheet(true);
      void attach.loadSkills();
    } else if (key === "plugin") {
      setPluginSheet(true);
      void attach.loadConnectors();
    } else if (key === "file") {
      setFileSheet(true);
      void attach.loadFiles();
    }
  };
  const entryLabel = (key: ComposerEntryKey): string => {
    if (key === "device") return isDirectChat ? "对话" : current?.display_name ?? "未选择设备";
    if (key === "model") return modelName;
    if (key === "reasoning") return `推理强度：${reasoningLabel}`;
    if (key === "skill") {
      return `技能${attach.selectedSkills.length ? `·${attach.selectedSkills.length}` : ""}`;
    }
    if (key === "plugin") {
      return `插件${attach.selectedPlugins.length ? `·${attach.selectedPlugins.length}` : ""}`;
    }
    return `文件${attach.selectedFiles.length ? `·${attach.selectedFiles.length}` : ""}`;
  };
  /** 随手问 = 服务端的系统固定会话（id=casual / is_system=1），只做抽屉导航入口 */
  const casual = sessions.find((s) => s.id === CASUAL_SESSION_ID || s.is_system === 1) ?? null;
  // 系统会话绝不进下面的列表（随手问单独在导航区）
  const groups = buildH5SessionGroups(sessions.filter((s) => !isSystemSession(s)), filter);
  const groupTotal = groups.pinned.length + groups.active.length + groups.archived.length;
  const isRunningItem = (item: Session) =>
    item.status === "running" ||
    (live?.sessionId === item.id && (live.phase === "running" || live.phase === "connecting"));

  /** 刷新后回到上次打开的会话（含随手问），与 Web 的落点行为一致 */
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || !sessions.length) return;
    restored.current = true;
    if (activeId) return;
    let saved: string | null = null;
    try {
      saved = window.localStorage.getItem("h5_last_session_v1");
    } catch {
      saved = null;
    }
    if (saved && sessions.some((s) => s.id === saved)) void selectSession(saved);
  }, [sessions, activeId, selectSession]);
  useEffect(() => {
    if (!activeId) return;
    try {
      window.localStorage.setItem("h5_last_session_v1", activeId);
    } catch {
      /* 隐私模式写不进去就退化成内存态 */
    }
  }, [activeId]);

  // 顶部标题与左栏列表共用同一份 session.title（仅无会话的首页展示欢迎语）
  const titleText = session ? sessionDisplayTitle(session) : WELCOME_TITLE;

  useEffect(() => {
    setDraft("");
    // 点标题会直接进入会话，抽屉随选中关闭（折叠改由行首图标按钮单独触发）
    setDrawer(false);
    setModelSheet(false);
    setReasonSheet(false);
    setSkillSheet(false);
    setPluginSheet(false);
    setFileSheet(false);
    setFilesSheet(false);
    attach.clearAll();
    setTitleEdit(false);
    setTitleDraft("");
    titleCancelRef.current = false;
  }, [activeId]);

  // 带着 token 刷新时（store 是内存态）自动补一次会话/设备：刷新后仍能继续对话，模型也能按会话记忆取回
  useEffect(() => {
    if (!useApp.getState().sessions.length) void loadSessions();
    if (!useApp.getState().devices.length) void loadDevices();
  }, [loadSessions, loadDevices]);

  
  // 模型清单：只保留本次真正接入且启用的模型（enabled=false 的死选项不再出现）；404 / 超时静默回落内置兜底
  useEffect(() => {
    let alive = true;
    api
      .listModelsDetailed()
      .then((res) => {
        if (!alive) return;
        const list: ModelInfo[] = (res?.models ?? [])
          .filter((m) => m && m.id && m.enabled !== false)
          .map((m) => ({ id: m.id, name: m.name, default: m.default }));
        if (list.length) setModels(list);
      })
      .catch(() => {
        /* 保持内置兜底 */
      });
    return () => {
      alive = false;
    };
  }, []);

  // 设置页打开时锁背景滚动
  useEffect(() => {
    if (!settingsOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [settingsOpen]);

  // Esc：逐层关闭已打开的弹层（改名 > 行操作条 > 底部弹层 > 搜索/抽屉 > 设置），一次只关一层
  useEffect(() => {
    if (!settingsOpen && !modelSheet && !reasonSheet && !sheet && !skillSheet && !pluginSheet && !fileSheet && !filesSheet && !moreSheet && !rowSheet && !renaming && !drawer && !searchOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (renaming) { setRenaming(null); return; }
      if (rowSheet) { setRowSheet(null); return; }
      if (filesSheet) { setFilesSheet(false); return; }
      if (skillSheet) { setSkillSheet(false); return; }
      if (pluginSheet) { setPluginSheet(false); return; }
      if (fileSheet) { setFileSheet(false); return; }
      if (reasonSheet) { setReasonSheet(false); return; }
      if (modelSheet) { setModelSheet(false); return; }
      if (sheet) { setSheet(false); return; }
      if (moreSheet) { setMoreSheet(false); return; }
      if (searchOpen) { setSearchOpen(false); return; }
      if (drawer) { setDrawer(false); return; }
      setSettingsOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen, modelSheet, reasonSheet, sheet, skillSheet, pluginSheet, fileSheet, filesSheet, moreSheet, rowSheet, renaming, drawer, searchOpen]);

  // 设备选择统一由 store 持久化：默认「对话」，没有历史选择时不自动占用云电脑
  useEffect(() => {
    autoGrowTextarea(inputRef.current);
  }, [shownDeviceId]);

  useLayoutEffect(() => {
    if (!titleEdit) return;
    const el = titleInputRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.select();
  }, [titleEdit]);

  // 抽屉打开：锁住页面滚动、滚动体回到顶部（首屏停在列表上方、无被裁剪半行）；关闭即恢复。
  // html/body 本来就是 overflow:hidden（滚动在消息区里），所以真正要锁的是消息区自身。
  useEffect(() => {
    if (!drawer) return;
    const chat = document.querySelector<HTMLElement>('[data-testid="chat-scroll"]');
    const prevBody = document.body.style.overflow;
    const prevChat = chat?.style.overflow ?? "";
    document.body.style.overflow = "hidden";
    if (chat) chat.style.overflow = "hidden";
    if (drScrollRef.current) drScrollRef.current.scrollTop = 0;
    return () => {
      document.body.style.overflow = prevBody;
      if (chat) chat.style.overflow = prevChat;
    };
  }, [drawer]);

  // 长按计时器在卸载时清掉，避免关抽屉后还弹操作条
  useEffect(
    () => () => {
      if (pressTimer.current) window.clearTimeout(pressTimer.current);
    },
    []
  );

  // 顶栏保护 + 软键盘 / 切回前台适配：visualViewport 是 iOS Safari / 微信里唯一可靠的可见区域。
  // iOS 26 Safari/WebKit 在键盘收起或从其它 App 切回时，visualViewport.offsetTop/height 可能残留
  // 为非 0 / 被键盘缩小，fixed 元素会被整体顶出屏幕（顶栏消失且页面不可滚动）。
  // 兜底分四层：
  // 1) 可见视口写 CSS 变量 + .screen 行内样式，忽略无输入焦点时的“幽灵键盘”高度（WebKit 323321）；
  // 2) visibilitychange/pageshow/focus 后分段校准 + 可见态 800ms 看门狗，发现几何不一致立即恢复；
  // 3) 恢复异常时改写 viewport meta 触发 WebKit 重新布局（WebKit 300523/322083 workaround）并重建合成层；
  // 4) 页面上滑到顶时向下拉/触摸可主动触发恢复，不再“无法下滑恢复”。
  useEffect(() => {
    const root = document.documentElement;
    const META_BASE =
      "width=device-width, initial-scale=1.0, maximum-scale=1.0, interactive-widget=resizes-content";
    let settleTimers: number[] = [];
    let checkTimers: number[] = [];
    let syncRaf = 0;
    let healthTimer = 0;
    let lastAppliedKey = "";
    let lastKickAt = 0;
    let recoverAttempts = 0;
    let touchStartY: number | null = null;
    let touchStartX = 0;
    let lastPullRecoverAt = 0;

    const cancelSettle = () => {
      settleTimers.forEach((id) => window.clearTimeout(id));
      settleTimers = [];
      if (syncRaf) {
        window.cancelAnimationFrame(syncRaf);
        syncRaf = 0;
      }
    };
    const cancelChecks = () => {
      checkTimers.forEach((id) => window.clearTimeout(id));
      checkTimers = [];
    };

    const isEditableActive = () => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return false;
      return el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.isContentEditable;
    };

    const blurEditableOnHide = () => {
      // 切后台先把输入框失焦：避免 Safari 回来后 activeElement 仍停在输入框、被误判成键盘打开，
      // 也避免系统残留的键盘 inset 一直作用在已失焦的页面上（草稿在 React state 中保留）。
      if (!isEditableActive()) return;
      try {
        (document.activeElement as HTMLElement).blur();
      } catch {
        /* ignore */
      }
    };

    const viewportTarget = () => {
      const vv = window.visualViewport;
      const innerH = Math.round(window.innerHeight || document.documentElement.clientHeight || 0);
      const innerW = Math.round(window.innerWidth || document.documentElement.clientWidth || 0);
      const editable = isEditableActive();
      let top = Math.round(vv?.offsetTop ?? 0);
      let left = Math.round(vv?.offsetLeft ?? 0);
      if (!Number.isFinite(top) || top < 0) top = 0;
      if (!Number.isFinite(left) || left < 0) left = 0;
      if (innerH > 0) top = Math.min(top, Math.floor(innerH * 0.5));
      if (innerW > 0) left = Math.min(left, Math.floor(innerW * 0.5));
      let width = Math.round(vv?.width ?? innerW);
      let height = Math.round(vv?.height ?? innerH);
      if (!Number.isFinite(width) || width <= 0) width = innerW || 1;
      if (!Number.isFinite(height) || height <= 0) height = innerH || 1;
      if (!editable && innerH > 0) {
        // 无输入焦点却比 window.innerHeight 矮 120px 以上：iOS 26 后台恢复后的幽灵键盘 inset
        // （WebKit 323321，实测可残留约 350px 并跨刷新存在），直接按真实窗口高度铺满，避免底部悬空。
        if (height < innerH - 120) height = Math.max(200, innerH - top);
        // 无输入焦点时宽度也不应被异常缩窄
        if (width < innerW - 120) width = innerW || width;
        // 避免 top + height 超出窗口底部产生空白带
        if (top + height > innerH + 1) height = Math.max(200, innerH - top);
      }
      return { top, left, width, height, innerH, innerW, editable };
    };

    const syncViewport = (force = false) => {
      const t = viewportTarget();
      const screenEl = document.querySelector<HTMLElement>(".screen");
      const key = `${t.top}|${t.left}|${t.width}|${t.height}`;
      const stylesOk =
        !!screenEl &&
        screenEl.style.top === `${t.top}px` &&
        screenEl.style.left === `${t.left}px` &&
        screenEl.style.width === `${t.width}px` &&
        screenEl.style.height === `${t.height}px` &&
        screenEl.style.maxHeight === `${t.height}px`;
      if (!force && key === lastAppliedKey && stylesOk) return;
      lastAppliedKey = key;
      root.style.setProperty("--app-height", `${t.height}px`);
      root.style.setProperty("--app-width", `${t.width}px`);
      root.style.setProperty("--app-top", `${t.top}px`);
      root.style.setProperty("--app-left", `${t.left}px`);
      // iOS 26 Safari/WebKit 的原生 fixed 布局在键盘收起/切回前台时不一定跟随 visualViewport；
      // 这里除 CSS 变量外再直接同步到 .screen 的行内样式（与 WebKit 工单验证过的 workaround 一致）。
      if (screenEl) {
        screenEl.style.top = `${t.top}px`;
        screenEl.style.left = `${t.left}px`;
        screenEl.style.width = `${t.width}px`;
        screenEl.style.height = `${t.height}px`;
        screenEl.style.maxHeight = `${t.height}px`;
      }
    };

    const resetDocScroll = () => {
      try {
        if (window.scrollY !== 0 || window.scrollX !== 0) window.scrollTo(0, 0);
        const doc = document.documentElement;
        if (doc.scrollTop !== 0) doc.scrollTop = 0;
        if (doc.scrollLeft !== 0) doc.scrollLeft = 0;
        if (document.body.scrollTop !== 0) document.body.scrollTop = 0;
        if (document.body.scrollLeft !== 0) document.body.scrollLeft = 0;
        const screenEl = document.querySelector<HTMLElement>(".screen");
        if (screenEl && screenEl.scrollTop !== 0) screenEl.scrollTop = 0;
      } catch {
        /* iOS 极端状态下 scrollTo 可能抛错，忽略 */
      }
    };

    const pinTop = () => {
      syncViewport();
      resetDocScroll();
      // 滚动复位 / 视口落定后 WebKit 可能才更新 visualViewport，下一帧再同步一次。
      if (syncRaf) window.cancelAnimationFrame(syncRaf);
      syncRaf = window.requestAnimationFrame(() => {
        syncRaf = 0;
        syncViewport();
      });
    };

    const viewportLooksBroken = () => {
      const screenEl = document.querySelector<HTMLElement>(".screen");
      const header = document.querySelector<HTMLElement>("header.top");
      if (!screenEl || !header) return false;
      const t = viewportTarget();
      const sr = screenEl.getBoundingClientRect();
      const hr = header.getBoundingClientRect();
      if (!Number.isFinite(sr.top) || !Number.isFinite(sr.height) || sr.height <= 0) return true;
      if (Math.abs(sr.top - t.top) > 3 || Math.abs(sr.height - t.height) > 3) return true;
      if (hr.width <= 0 || hr.height <= 0) return true;
      if (hr.top < t.top - 2 || hr.bottom > sr.bottom + 2) return true;
      if (window.scrollY < -1 || window.scrollY > 1) return true;
      const vv = window.visualViewport;
      if (vv && ((vv.offsetTop ?? 0) < -1 || (vv.pageTop ?? 0) < -1)) return true;
      // WebKit 322083：布局视口 clientHeight 比 innerHeight 少一大截时页面被顶出/出现空白带
      if (
        window.innerHeight > 0 &&
        document.documentElement.clientHeight > 0 &&
        document.documentElement.clientHeight < window.innerHeight - 80
      ) {
        return true;
      }
      return false;
    };

    // 强制 WebKit 重新布局/重绘：改写 viewport meta 50ms 再恢复（WebKit 322083 验证过的办法），
    // 同时给 .screen 一帧 transform 重建合成层，修正切后台回来 fixed 层不重绘的“看起来卡死”。
    const kickViewport = () => {
      const now = performance.now();
      if (now - lastKickAt < 350) return;
      lastKickAt = now;
      const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
      if (meta) {
        meta.setAttribute("content", `${META_BASE}, viewport-fit=cover`);
        window.setTimeout(() => {
          meta.setAttribute("content", META_BASE);
          pinTop();
        }, 50);
      }
      const screenEl = document.querySelector<HTMLElement>(".screen");
      if (screenEl) {
        screenEl.style.transform = "translate3d(0,0,0)";
        void screenEl.offsetHeight;
        window.requestAnimationFrame(() => {
          if (screenEl.isConnected) screenEl.style.transform = "";
          pinTop();
        });
      }
      resetDocScroll();
      syncViewport(true);
    };

    const checkAndRecover = () => {
      if (document.visibilityState !== "visible") return;
      pinTop();
      if (!viewportLooksBroken()) {
        recoverAttempts = 0;
        return;
      }
      recoverAttempts += 1;
      kickViewport();
      if (recoverAttempts >= 2) {
        window.setTimeout(() => {
          if (document.visibilityState === "visible" && viewportLooksBroken()) kickViewport();
        }, 220);
      }
    };

    const settlePin = (delays: number[]) => {
      cancelSettle();
      pinTop();
      settleTimers = delays.map((delay) => window.setTimeout(pinTop, delay));
    };

    const onResume = () => {
      recoverAttempts = 0;
      settlePin([80, 200, 420, 760, 1100]);
      // 若 WebKit 报了一个无焦点时的幽灵键盘高度，先尝试一次布局 kick 清掉它；清不掉由目标计算兜底
      const vv = window.visualViewport;
      if (
        vv &&
        !isEditableActive() &&
        window.innerHeight > 0 &&
        vv.height < window.innerHeight - 120
      ) {
        kickViewport();
      }
      cancelChecks();
      checkTimers = [
        window.setTimeout(checkAndRecover, 320),
        window.setTimeout(checkAndRecover, 1360)
      ];
    };

    const onFocus = (event: FocusEvent) => {
      const el = event.target as HTMLElement | null;
      if (!el) return;
      if (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.isContentEditable) {
        // 聚焦输入框：键盘弹出前后多次同步，保证 composer 在键盘上方且顶栏不被顶走
        settlePin([120, 360, 720]);
      }
    };
    const onOrientation = () => settlePin([120, 360]);
    const onResize = () => pinTop();
    const onVvViewport = () => pinTop();
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        onResume();
      } else {
        cancelSettle();
        cancelChecks();
        blurEditableOnHide();
      }
    };
    const onPageShow = () => onResume();
    const onWindowFocus = () => onResume();

    // 任意触摸/点击先同步一次视口：从后台恢复后首次交互是最可靠的自愈时机
    const onPointerDown = () => {
      pinTop();
      if (viewportLooksBroken()) kickViewport();
    };
    const pullRecover = () => {
      kickViewport();
      window.setTimeout(() => {
        if (document.visibilityState !== "visible" || !viewportLooksBroken()) return;
        kickViewport();
        window.setTimeout(() => {
          if (document.visibilityState !== "visible" || !viewportLooksBroken()) return;
          // 连续两次下拉 + 布局 kick 仍异常：10 分钟内最多自动重载一次做最终兜底
          try {
            const last = Number(sessionStorage.getItem("h5_resume_hard_reload_at") || "0");
            if (Date.now() - last > 10 * 60 * 1000) {
              sessionStorage.setItem("h5_resume_hard_reload_at", String(Date.now()));
              window.location.reload();
            }
          } catch {
            /* 隐私模式读写失败就只保留样式兜底 */
          }
        }, 260);
      }, 160);
    };
    // 首页/会话顶部向下下拉：主动触发视口恢复，解决“无法下滑恢复”
    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        touchStartY = null;
        return;
      }
      touchStartY = event.touches[0].clientY;
      touchStartX = event.touches[0].clientX;
    };
    const onTouchMove = (event: TouchEvent) => {
      if (touchStartY == null || event.touches.length !== 1) return;
      const dy = event.touches[0].clientY - touchStartY;
      const dx = Math.abs(event.touches[0].clientX - touchStartX);
      if (dy < 36 || dx > Math.abs(dy) * 0.8) return;
      if (document.querySelector(".settings.on, .drawer.on, .sheet.on")) return;
      const main = document.querySelector<HTMLElement>('[data-testid="chat-scroll"]');
      if (main && main.scrollTop > 2) return;
      touchStartY = null;
      const now = performance.now();
      if (now - lastPullRecoverAt < 500) return;
      lastPullRecoverAt = now;
      pullRecover();
    };
    const onTouchEnd = () => {
      touchStartY = null;
    };

    syncViewport(true);
    settlePin([120, 420, 860]);
    document.addEventListener("focusin", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("focus", onWindowFocus);
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onOrientation);
    window.visualViewport?.addEventListener("resize", onVvViewport);
    window.visualViewport?.addEventListener("scroll", onVvViewport);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
    document.addEventListener("touchmove", onTouchMove, { capture: true, passive: true });
    document.addEventListener("touchend", onTouchEnd, true);
    document.addEventListener("touchcancel", onTouchEnd, true);
    // 可见态看门狗：即使 Safari 回来不派发 visibilitychange/focus，也会在 800ms 内自动校准/恢复
    healthTimer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      const t = viewportTarget();
      const key = `${t.top}|${t.left}|${t.width}|${t.height}`;
      const screenEl = document.querySelector<HTMLElement>(".screen");
      const stylesOk =
        !!screenEl &&
        screenEl.style.top === `${t.top}px` &&
        screenEl.style.left === `${t.left}px` &&
        screenEl.style.width === `${t.width}px` &&
        screenEl.style.height === `${t.height}px` &&
        screenEl.style.maxHeight === `${t.height}px`;
      if (!stylesOk || key !== lastAppliedKey) {
        pinTop();
        return;
      }
      if (viewportLooksBroken()) kickViewport();
    }, 800);

    return () => {
      cancelSettle();
      cancelChecks();
      if (healthTimer) window.clearInterval(healthTimer);
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("focus", onWindowFocus);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onOrientation);
      window.visualViewport?.removeEventListener("resize", onVvViewport);
      window.visualViewport?.removeEventListener("scroll", onVvViewport);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("touchstart", onTouchStart, true);
      document.removeEventListener("touchmove", onTouchMove, true);
      document.removeEventListener("touchend", onTouchEnd, true);
      document.removeEventListener("touchcancel", onTouchEnd, true);
    };
  }, []);

  // 切回前台/恢复页面时检查线上 H5 是否已发布新构建：Safari 会把旧页面留在内存/bfcache 里，
  // 即使线上已经修复，老标签页不刷新就一直在跑旧代码。发现资源 hash 变化时自动重载一次。
  useEffect(() => {
    let disposed = false;
    let checking = false;
    let timers: number[] = [];

    const currentScript = () => {
      const scripts = Array.from(document.querySelectorAll<HTMLScriptElement>("script[src]"));
      const own = scripts
        .map((s) => s.getAttribute("src") || "")
        .find((src) => /assets\/index-[^/]+\.js(?:[?#]|$)/.test(src));
      if (!own) return "";
      return new URL(own, window.location.href);
    };

    const checkForNewBuild = async () => {
      if (disposed || checking || document.visibilityState !== "visible") return;
      const ownUrl = currentScript();
      if (!ownUrl) return;
      const mine = ownUrl.pathname.split("/").pop() || "";
      if (!mine) return;
      const now = Date.now();
      try {
        const last = Number(sessionStorage.getItem("h5_build_check_at") || "0");
        if (now - last < 15000) return;
        sessionStorage.setItem("h5_build_check_at", String(now));
      } catch {
        /* 隐私模式不持久化，但仍可检查 */
      }
      checking = true;
      try {
        const indexUrl = new URL("../", ownUrl).href;
        const res = await fetch(`${indexUrl}?_h5v=${now}`, {
          cache: "no-store",
          headers: { "cache-control": "no-cache" }
        });
        if (!res.ok) return;
        const html = await res.text();
        const match = html.match(/assets\/index-[A-Za-z0-9_-]+\.js/);
        if (!match) return;
        const live = match[0].split("/").pop() || "";
        if (!live || live === mine) return;
        // 正在输入时先不打断（避免丢草稿）；等下一次 focus/可见再查
        const composer = document.querySelector<HTMLTextAreaElement>(".composer textarea");
        if (composer && composer.value.trim()) return;
        try {
          const raw = sessionStorage.getItem("h5_build_auto_reload");
          if (raw) {
            const guard = JSON.parse(raw) as { to?: string; at?: number };
            if (guard.to === live && now - (guard.at || 0) < 60000) return;
          }
          sessionStorage.setItem("h5_build_auto_reload", JSON.stringify({ from: mine, to: live, at: now }));
        } catch {
          /* ignore */
        }
        if (!disposed) window.location.reload();
      } catch {
        /* 离线/网络失败静默忽略 */
      } finally {
        checking = false;
      }
    };

    const schedule = (delay: number) => {
      timers.push(window.setTimeout(() => void checkForNewBuild(), delay));
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") schedule(260);
    };
    const onPageShow = () => schedule(260);
    const onFocus = () => schedule(420);

    schedule(3000);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("focus", onFocus);
    return () => {
      disposed = true;
      timers.forEach((id) => window.clearTimeout(id));
      timers = [];
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  // 切换会话 / 标题更新后同样把整屏滚动复位，顶栏不会跟随滚动离屏
  useEffect(() => {
    window.scrollTo(0, 0);
    const doc = document.documentElement;
    if (doc.scrollTop !== 0) doc.scrollTop = 0;
    if (document.body.scrollTop !== 0) document.body.scrollTop = 0;
    const screenEl = document.querySelector<HTMLElement>(".screen");
    if (screenEl && screenEl.scrollTop !== 0) screenEl.scrollTop = 0;
  }, [activeId, titleText]);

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
    // 选中企业微信但未连接：拦截发送并打开真实连接弹窗，不伪造可用或假成功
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
    // 首页直接发：先建一个会话，再把首页选的模型带到这个新会话上，最后发送
    if (!activeId) {
      const created = await createSession(null, pluginIds.length ? pluginIds : undefined);
      if (!created || useApp.getState().activeId !== created.id) {
        restoreOnConflict();
        return;
      }
      const id = created.id;
      const picked = modelPick[LAST_MODEL_KEY] ?? modelPick[DEFAULT_MODEL_KEY];
      const pickedReason = reasonPick[LAST_REASONING_KEY] ?? reasoning;
      if (picked) {
        const next = { ...modelPick, [id]: picked };
        setModelPick(next);
        writeModelMap(next);
      }
      const nextReason = { ...reasonPick, [id]: pickedReason };
      setReasonPick(nextReason);
      writeReasoningMap(nextReason);
      const res = isRun
        ? await runTask(outgoing, pickedReason, fileIds, pluginIds)
        : await send(outgoing, picked || defaultModelId, pickedReason, fileIds, pluginIds);
      if (res.status === 409) {
        restoreOnConflict(res.detail);
        return;
      }
      if (res.ok) void attach.refreshSessionFiles(id);
      return;
    }
    // 发送时带上当前会话的模型与推理强度；重试走同一条路径，等同「沿用该会话上次档位」
    const res = isRun
      ? await runTask(outgoing, reasoning, fileIds, pluginIds)
      : await send(outgoing, modelId, reasoning, fileIds, pluginIds);
    if (res.status === 409) {
      restoreOnConflict(res.detail);
      return;
    }
    if (res.ok) void attach.refreshSessionFiles(activeId);
  };

  /** 铅笔 = 新建会话（与 Web 逐字同义）：点击即 POST /sessions 建真实会话，成功后清空输入并聚焦 */
  const startNewSession = () => {
    setDraft("");
    void createSession(null).then((created) => {
      if (!created) return;
      setDraft("");
      inputRef.current?.focus();
    });
  };

  const chooseModel = (id: string) => {
    // 没有会话时记到「首页默认」这一档，新会话创建后自动继承
    const key = activeId ?? LAST_MODEL_KEY;
    const next: Record<string, string> = { ...modelPick, [key]: id };
    setModelPick(next);
    writeModelMap(next);
    setModelSheet(false);
  };

  const chooseReasoning = (value: ReasoningEffort) => {
    const key = activeId ?? LAST_REASONING_KEY;
    const next: Record<string, ReasoningEffort> = { ...reasonPick, [key]: value };
    setReasonPick(next);
    writeReasoningMap(next);
    setReasonSheet(false);
  };

  const startTitleEdit = () => {
    if (!session || !activeId) return;
    titleCancelRef.current = false;
    titleSubmittingRef.current = false;
    setTitleDraft(titleText);
    setTitleEdit(true);
  };

  /** 触摸端点按即进入编辑：同步触发 commit，移动端浏览器可在用户手势内稳定聚焦并弹起键盘 */
  const startTitleEditFromPointer = (event: ReactPointerEvent) => {
    if (event.pointerType === "mouse") return;
    if (!session || !activeId) return;
    event.preventDefault();
    event.stopPropagation();
    titleTouchGuard.current = performance.now() + 700;
    startTitleEdit();
  };
  const startTitleEditFromClick = () => {
    // 触摸已在 pointerup 启动，拦住随后补发的 click，避免重复进入/失焦
    if (performance.now() < titleTouchGuard.current) return;
    startTitleEdit();
  };

  const commitTitleEdit = async () => {
    if (titleSubmittingRef.current) return;
    titleSubmittingRef.current = true;
    if (titleCancelRef.current) {
      titleCancelRef.current = false;
      setTitleEdit(false);
      return;
    }
    const next = titleDraft.trim();
    setTitleEdit(false);
    if (!activeId || !next || next === titleText) return;
    // store 乐观更新 sessions.title，成功后以 PATCH 返回行为准，失败回滚并提示
    const ok = await renameSession(activeId, next);
    flash(ok ? "已重命名" : "重命名失败，已恢复原标题");
  };

  /** 轻提示自动消失 */
  const flash = (text: string) => {
    setToast(text);
    window.setTimeout(() => setToast((cur) => (cur === text ? null : cur)), 1800);
  };

  const copyText = async (text: string, okText: string) => {
    try {
      await navigator.clipboard.writeText(text);
      flash(okText);
    } catch {
      // 非安全上下文或用户拒绝授权时的兜底
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const done = document.execCommand("copy");
      document.body.removeChild(area);
      flash(done ? okText : "复制失败，请手动复制");
    }
  };

  const submitRename = () => {
    if (!renaming) return;
    const next = renaming.value.trim();
    const target = renaming.id;
    setRenaming(null);
    if (!next) {
      flash("标题不能为空");
      return;
    }
    void renameSession(target, next).then((ok) => flash(ok ? "已重命名" : "重命名失败"));
  };

  const renderTask = (task: Task) => {
    const reply = replyOfTask(task);
    const secs = secondsOf(task);
    const tone = reply.tone === "error" ? " is-error" : reply.tone === "muted" ? " is-muted" : "";
    return (
      <Fragment key={task.task_id}>
        <div className="msg user">{scrubLocalPaths(task.instruction)}</div>
        <div className="umeta">
          <span className="t">今天 {hm(task.created_at)}</span>
          <button type="button" className="ic" onClick={() => void navigator.clipboard?.writeText(scrubLocalPaths(task.instruction))}>
            <IcCopy />
          </button>
          <button type="button" className="ic" onClick={() => setDraft(task.instruction)}>
            <IcEdit />
          </button>
        </div>
        <div className="ai">
          <div className="dur">
            {secs ? `共用时 ${secs} 秒` : "已完成"}
          </div>
          <div className={`abody plain${tone}`}>{scrubLocalPaths(reply.text) || "（无输出）"}</div>
          {reply.tone !== "ok" && (
            <button type="button" className="retry" onClick={() => setDraft(task.instruction)}>
              <IcRedo />
              重试
            </button>
          )}
        </div>
      </Fragment>
    );
  };

  const retryHistory = () => {
    if (!activeId) return;
    if (messagesError?.endpoint.endsWith("/chat")) {
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      if (lastUser) {
        void send(lastUser.content, modelId, reasoning, undefined, attach.selectedWecomIds);
        return;
      }
    }
    void useApp.getState().loadMessages(activeId);
  };

  const renderMessage = (m: ChatMessage) => {
    if (m.role === "user") {
      return (
        <Fragment key={m.id}>
          <div className="msg user" data-role="user" data-mid={m.id} data-at={m.created_at ?? ""}>
            {scrubLocalPaths(m.content)}
          </div>
          <div className="umeta">
            <span className="t">今天 {hm(m.created_at)}</span>
            <button type="button" className="ic" title="复制" onClick={() => void copyText(scrubLocalPaths(m.content), "已复制")}>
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
        <div className="ai" data-role="assistant" data-model={m.model ?? ""} data-mid={m.id} data-at={m.created_at ?? ""}>
          <div className="dur">
            <span data-testid="assistant-model">{m.model ?? modelName}</span>
          </div>
          <div className="abody">
            <AssistantContent content={m.content} />
          </div>
        </div>
        <div className="ameta">
          <span className="t">今天 {hm(m.created_at)}</span>
          <button type="button" className="ic" title="复制" onClick={() => void copyText(plainText, "已复制")}>
            <IcCopy />
          </button>
          <button
            type="button"
            className="ic"
            data-testid="export-reply"
            title="导出本条回复为文件"
            aria-label="导出本条回复为文件"
            onClick={() => {
              const file = exportReplyAsFile(m.content);
              flash(`已导出 ${file.filename}`);
            }}
          >
            <IcDownload />
          </button>
        </div>
      </Fragment>
    );
  };

  const timeline: { key: string; ts: string; role: string; node: ReactNode }[] = [
    ...messages.map((m) => ({ key: `m-${m.id}`, ts: m.created_at ?? "", role: m.role, node: renderMessage(m) })),
    ...tasks
      .filter((t) => !messages.some((m) => m.role === "task" && m.taskId === t.task_id))
      .map((t) => ({ key: `t-${t.task_id}`, ts: t.created_at ?? "", role: "task", node: renderTask(t) }))
  ].sort(compareTimeline);

  useSessionSync(activeId);
  const remoteHere = remoteGenerating && remoteGenerating.sessionId === activeId ? remoteGenerating : null;
  const scroll = useChatScroll({
    sessionId: activeId,
    count: timeline.length + (liveHere ? 1 : 0),
    tail: `${messages.length}:${messages[messages.length - 1]?.id ?? ""}:${liveHere?.text.length ?? 0}`
  });

  /** 行：行首会话图标（有子会话时为「图标+箭头」按钮）+ 标题按钮 + 置顶图钉；长按仍出操作条
   *  点图标按钮：只展开/收起子会话（stopPropagation），不选中、不关抽屉；
   *  点标题按钮：直接选中并进入该会话，抽屉关闭；子行不再嵌套展开（两级上限）。 */
  const renderRow = (item: Session, opts: { child?: boolean; children?: Session[] } = {}) => {
    const kids = opts.children ?? [];
    const hasKids = !opts.child && kids.length > 0;
    const isManualOpen = expanded.has(item.id);
    // 搜索时自动展开命中的子会话（即使父会话本身未命中标题关键字），但不改变手动展开状态/底色
    const isOpen = (isManualOpen || !!filter.trim()) && hasKids;
    const toggleExpanded = () => {
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(item.id)) next.delete(item.id);
        else next.add(item.id);
        return next;
      });
    };
    const clearPress = () => {
      if (pressTimer.current) window.clearTimeout(pressTimer.current);
      pressTimer.current = null;
    };
    const activateRow = () => {
      void selectSession(item.id);
      setDrawer(false);
    };
    /** 鼠标/键盘点击走 click（touch 在 pointerup 已处理，靠 suppressClickUntil 防止补发 click 二次触发） */
    const onRowClick = () => {
      if (performance.now() < suppressClickUntil.current) return;
      activateRow();
    };
    /** 行级首次 tap 即在 pointerup 切换并关抽屉；与长按互斥，且不依赖移动端可能延迟/被吞的 click */
    const onRowPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "mouse") {
        clearPress();
        return;
      }
      const target = event.target as HTMLElement;
      const interactive = !!target.closest(".ico-toggle, .row-actions");
      const isLongPress = pressMoved.current;
      const hasPendingTap = pressTimer.current !== null;
      if (isLongPress) {
        // 只手势松手瞬间可能补发的 click；随后用户点操作条/遮罩完全正常
        suppressClickUntil.current = performance.now() + 120;
      }
      clearPress();
      if (interactive || isLongPress || !hasPendingTap) return;
      // 仅拦截本次手势随后补发的 click；新一次 pointerdown 会清零，绝不会吞掉下一次单击
      suppressClickUntil.current = performance.now() + 700;
      activateRow();
    };
    const archived = isSessionArchived(item);
    const pinned = isSessionPinned(item);
    const rowRunning = isRunningItem(item);
    const isSelected = item.id === activeId;
    // 激活态=当前选中行（亮色白底 / 暗色 #30303C），不依赖焦点、窗口或抽屉状态；aria-current 保留给读屏/自动化
    return (
      <div
        key={item.id}
        className={`drow${isSelected ? " on" : ""}${opts.child ? " drow-child" : ""}${isManualOpen ? " expanded" : ""}${archived ? " drow-archived" : ""}`}
        data-session-id={item.id}
        data-pinned={pinned ? "1" : "0"}
        data-archived={archived ? "1" : "0"}
        data-running={rowRunning ? "1" : "0"}
        data-expanded={isOpen ? "1" : "0"}
        data-has-kids={kids.length > 0 ? "1" : "0"}
        aria-current={isSelected ? "true" : undefined}
        onClick={onRowClick}
        onPointerDown={(event) => {
          if (event.pointerType === "mouse" && event.button !== 0) return;
          clearPress();
          pressMoved.current = false;
          suppressClickUntil.current = 0;
          pressAt.current = { x: event.clientX, y: event.clientY };
          pressTimer.current = window.setTimeout(() => {
            pressTimer.current = null;
            pressMoved.current = true;
            // 手指仍按住期间禁止任何补发 click 命中新渲染的操作条；松手时再缩短为极短窗口
            suppressClickUntil.current = Number.POSITIVE_INFINITY;
            setRowSheet(item);
          }, 500);
        }}
        onPointerMove={(event) => {
          // 手指滑走就不算点击/长按，避免滚动列表时误触
          const dx = Math.abs(event.clientX - pressAt.current.x);
          const dy = Math.abs(event.clientY - pressAt.current.y);
          if (dx > 8 || dy > 8) {
            pressMoved.current = true;
            clearPress();
          }
        }}
        onPointerUp={onRowPointerUp}
        onPointerCancel={() => { pressMoved.current = true; suppressClickUntil.current = 0; clearPress(); }}
        onPointerLeave={() => { if (pressTimer.current !== null) { pressMoved.current = true; suppressClickUntil.current = 0; clearPress(); } }}
        onContextMenu={(event) => event.preventDefault()}
      >
        {hasKids ? (
          <button
            type="button"
            className="ico-toggle"
            data-testid="collapse-toggle"
            aria-expanded={isOpen}
            aria-label={isOpen ? "收起子会话" : "展开子会话"}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              clearPress();
              pressMoved.current = false;
              suppressClickUntil.current = 0;
              toggleExpanded();
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
          >
            <span className={`ico-toggle-face${isOpen ? " open" : ""}`} aria-hidden="true">
              <IcStack />
              <span className="ico-arrow">
                <IcChevRight size={8} color="currentColor" />
              </span>
            </span>
          </button>
        ) : (
          <span className="ico" aria-hidden="true">
            <IcBubbleLine />
          </span>
        )}
        <button type="button" className="row-title">
          <b className="ttl">{sessionDisplayTitle(item)}</b>
        </button>
        {pinned && (
          <span className="pinflag" aria-label="已置顶">
            <IcPin />
          </span>
        )}
        {rowRunning && <span className="row-spin" data-testid="session-running-spin" aria-label="运行中" />}
        <div className="row-actions" data-testid="row-actions">
          <button
            type="button"
            className="row-archive"
            data-testid={archived ? "row-restore" : "row-archive"}
            aria-label={archived ? `恢复 ${sessionDisplayTitle(item)}` : `归档 ${sessionDisplayTitle(item)}`}
            title={archived ? "恢复会话" : "归档会话"}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              clearPress();
              pressMoved.current = false;
              suppressClickUntil.current = 0;
              void setSessionArchived(item.id, !archived).then((ok) => {
                flash(ok ? (archived ? "已恢复" : "已归档") : archived ? "恢复失败，请重试" : "归档失败，请重试");
              });
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
          >
            <IcArchive />
          </button>
          <button
            type="button"
            className="row-more"
            data-testid="row-more"
            aria-label={`${sessionDisplayTitle(item)} 的操作菜单`}
            title="会话操作"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              clearPress();
              pressMoved.current = false;
              suppressClickUntil.current = 0;
              setRowSheet(item);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
          >
            <IcMore />
          </button>
        </div>
      </div>
    );
  };


  return (
    <div className="screen">
      <header className="top">
        <button
          type="button"
          className={`icon-btn nav-drawer${drawer ? " is-on" : ""}`}
          aria-label="会话列表"
          onClick={() => setDrawer((v) => !v)}
        >
          <IcSidebar />
        </button>
        <button
          type="button"
          className="avatar-btn"
          aria-label="账户与设置"
          onClick={(event) => {
            event.stopPropagation();
            setSettingsOpen(true);
          }}
        >
          <span className="avatar">
            {avatar.src ? (
              <img key={avatar.src} className="avatar-img" src={avatar.src} alt="" onError={avatar.onError} />
            ) : (
              avatarLetter
            )}
            <span className="dot" />
          </span>
        </button>

        <div className="tt-wrap">
          {titleEdit ? (
            <div className="title-edit-wrap is-editing">
              <input
                ref={titleInputRef}
                className="top-title-input"
                data-testid="title-edit-input"
                type="text"
                value={titleDraft}
                onChange={(event) => setTitleDraft(event.target.value)}
                onBlur={() => void commitTitleEdit()}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    titleCancelRef.current = false;
                    void commitTitleEdit();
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
              <button
                type="button"
                className="title-save-btn"
                data-testid="title-edit-save"
                aria-label="保存标题"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  titleCancelRef.current = false;
                  void commitTitleEdit();
                }}
              >
                保存
              </button>
            </div>
          ) : (
            <div className="title-edit-wrap">
              <div
                className={`top-title${session ? " is-editable" : ""}`}
                onPointerUp={startTitleEditFromPointer}
                onClick={startTitleEditFromClick}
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
                  onPointerUp={startTitleEditFromPointer}
                  onClick={(event) => {
                    event.stopPropagation();
                    startTitleEditFromClick();
                  }}
                >
                  <IcPencil />
                </button>
              )}
            </div>
          )}
        </div>

        <button type="button" className="icon-btn" title="新建会话" aria-label="新建会话" onClick={startNewSession}>
          <IcPencil />
        </button>
      </header>

      {(actionError || tasksError) && (
        <div className="h5err" onClick={clearActionError}>
          {actionError ?? tasksError}
        </div>
      )}
      <main ref={scroll.ref} data-testid="chat-scroll">
        {syncNotice && (
          <div className="h5err" role="status" onClick={clearSyncNotice}>
            {syncNotice}
          </div>
        )}
        {remoteHere && (
          <div className="h5sync" role="status" data-testid="remote-generating">
            <span className="blink" />
            另一台设备正在生成…
          </div>
        )}
        {timeline.length === 0 && !liveHere ? (
          <>
            <div className="label">为你推荐</div>
            {RECS.map((text) => (
              <button key={text} type="button" className="rec" onClick={() => setDraft(text)}>
                {text}
              </button>
            ))}
          </>
        ) : (
          <div className="chat">
            {messagesError && messagesError.sessionId === activeId && (
              <div className="h5err" role="alert" data-testid="history-error">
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
              <div className="ai" data-role="assistant" data-streaming="1" data-testid="assistant-live">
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

            {liveHere?.kind === "task" && (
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
            )}
          </div>
        )}
        <ArtifactCards sessionId={activeId} />
      </main>

      {!scroll.follow && (
        <button type="button" className="tobottom" onClick={scroll.toBottom} data-testid="to-bottom">
          回到底部{scroll.unseen > 0 ? ` · ${scroll.unseen} 条` : ""}
        </button>
      )}

      <footer className="composer">
        <div className={`inputbar${attach.hasAny ? " has-tags" : ""}`}>
          <ComposerTags a={attach} />
          {isDirectChat && draft.trim().startsWith("/run ") && (
            <div className="h5err" style={{ margin: "0 0 6px" }}>
              当前为对话模式，不能执行电脑任务；请先切换到真实电脑设备。
            </div>
          )}
          <div className="input-row">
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
          </div>
          <div className="composer-bottom-row">
            <div className="composer-bar-shell">
            <div className="composer-bar" data-online={hasOnline ? "1" : "0"} ref={composerBarRef}>
            <button
              ref={(el) => { entryBtnRefs.current.device = el; }}
              type="button"
              className={`chip chip-device${isEntryHidden("device") ? " chip-hidden" : ""}`}
              aria-hidden={isEntryHidden("device") || undefined}
              tabIndex={isEntryHidden("device") ? -1 : undefined}
              onClick={() => {
                closeOtherSheets();
                setMoreSheet(false);
                setSheet(true);
              }}
            >
              <span className={`st${!isDirectChat && current?.status === "online" ? " on" : ""}`} />
              <span>{isDirectChat ? "对话" : current?.display_name ?? "未选择设备"}</span>
              <IcChevDown />
            </button>
            <button
              ref={(el) => { entryBtnRefs.current.model = el; }}
              type="button"
              className={`chip chip-model${isEntryHidden("model") ? " chip-hidden" : ""}`}
              aria-hidden={isEntryHidden("model") || undefined}
              tabIndex={isEntryHidden("model") ? -1 : undefined}
              onClick={() => {
                closeOtherSheets();
                setMoreSheet(false);
                setModelSheet(true);
              }}
              aria-label="选择模型"
            >
              <IcModel />
              <span className="mname">{modelName}</span>
              <IcChevDown />
            </button>
            <button
              ref={(el) => { entryBtnRefs.current.reasoning = el; }}
              type="button"
              className={`chip chip-reasoning${isEntryHidden("reasoning") ? " chip-hidden" : ""}`}
              aria-hidden={isEntryHidden("reasoning") || undefined}
              tabIndex={isEntryHidden("reasoning") ? -1 : undefined}
              data-testid="reasoning-chip"
              data-reasoning={reasoning}
              onClick={() => {
                closeOtherSheets();
                setMoreSheet(false);
                setReasonSheet(true);
              }}
              aria-label="选择推理强度"
            >
              <span>推理：{reasoningLabel}</span>
              <IcChevDown />
            </button>
            <button
              ref={(el) => { entryBtnRefs.current.skill = el; }}
              type="button"
              className={`chip chip-entry chip-skill${isEntryHidden("skill") ? " chip-hidden" : ""}`}
              aria-hidden={isEntryHidden("skill") || undefined}
              tabIndex={isEntryHidden("skill") ? -1 : undefined}
              data-testid="composer-chip-skill"
              aria-label="选择技能"
              aria-expanded={skillSheet}
              onClick={() => {
                const next = !skillSheet;
                closeOtherSheets();
                setMoreSheet(false);
                setSkillSheet(next);
                if (next) void attach.loadSkills();
              }}
            >
              <ComposerEntryIcon kind="skill" />
              <span>技能{attach.selectedSkills.length ? `·${attach.selectedSkills.length}` : ""}</span>
            </button>
            <button
              ref={(el) => { entryBtnRefs.current.plugin = el; }}
              type="button"
              className={`chip chip-entry chip-plugin${isEntryHidden("plugin") ? " chip-hidden" : ""}`}
              aria-hidden={isEntryHidden("plugin") || undefined}
              tabIndex={isEntryHidden("plugin") ? -1 : undefined}
              data-testid="composer-chip-plugin"
              aria-label="选择插件"
              aria-expanded={pluginSheet}
              onClick={() => {
                const next = !pluginSheet;
                closeOtherSheets();
                setMoreSheet(false);
                setPluginSheet(next);
                if (next) void attach.loadConnectors();
              }}
            >
              <ComposerEntryIcon kind="plugin" />
              <span>插件{attach.selectedPlugins.length ? `·${attach.selectedPlugins.length}` : ""}</span>
            </button>
            <button
              ref={(el) => { entryBtnRefs.current.file = el; }}
              type="button"
              className={`chip chip-entry chip-file${isEntryHidden("file") ? " chip-hidden" : ""}`}
              aria-hidden={isEntryHidden("file") || undefined}
              tabIndex={isEntryHidden("file") ? -1 : undefined}
              data-testid="composer-chip-file"
              aria-label="选择文件"
              aria-expanded={fileSheet}
              onClick={() => {
                const next = !fileSheet;
                closeOtherSheets();
                setMoreSheet(false);
                setFileSheet(next);
                if (next) void attach.loadFiles();
              }}
            >
              <ComposerEntryIcon kind="file" />
              <span>文件{attach.selectedFiles.length ? `·${attach.selectedFiles.length}` : ""}</span>
            </button>
            {showMoreEntries && (
              <button
                type="button"
                className="chip chip-more"
                data-testid="composer-more-btn"
                aria-label="更多功能"
                aria-haspopup="dialog"
                aria-expanded={moreSheet}
                onClick={() => {
                  const next = !moreSheet;
                  closeOtherSheets();
                  setMoreSheet(next);
                }}
              >
                ⋯
              </button>
            )}
            </div>
            </div>
            {running ? (
              <button type="button" className="send stop" onClick={() => void stop()} aria-label="停止">
                <IcStop />
              </button>
            ) : (
              <button
                type="button"
                className={`send${draft.trim() && !readonly && !remoteHere ? "" : " off"}`}
                onClick={() => void submit()}
                disabled={!draft.trim() || readonly || Boolean(remoteHere)}
                title={remoteHere ? "另一台设备正在生成，暂不可发送" : readonly ? "只读模式下不允许发送" : "发送"}
                aria-label="发送"
              >
                <IcSend />
              </button>
            )}
          </div>
          <button
            ref={moreProbeRef}
            type="button"
            className="chip chip-more composer-probe"
            tabIndex={-1}
            aria-hidden="true"
          >
            ⋯
          </button>
        </div>
      </footer>

      <div className={`scrim${drawer ? " on" : ""}`} onClick={() => setDrawer(false)} />

      <aside className={`drawer${drawer ? " on" : ""}`} aria-label="会话抽屉" aria-hidden={!drawer}>
        {/* 固定头：只有 logo 与搜索键，不参与滚动 */}
        <div className="dr-head">
          <div className="dr-top">
            {/* 纯静态字标：不点、不跳、无箭头，点它没有任何交互 */}
            <div className="brand">
              <b>RepaceClaw</b>
            </div>
            <button type="button" className="dr-searchbtn" data-testid="nav-search" aria-label="搜索" onClick={() => setSearchOpen(true)}>
              <IcSearch />
            </button>
          </div>
        </div>

        {/* 滚动体：固定头以下的全部内容（随手问 / 次级导航 / 会话列表）都在这一个容器里滚 */}
        <div className="dr-scroll" data-testid="dr-scroll" ref={drScrollRef}>
          {/* 导航区只放「随手问」；新建会话收到聊天页顶部的铅笔，工作台等留在下面的次级导航块 */}
          <nav className="dr-nav">
            {/* 随手问：真实的系统会话（casual），只在这一列，不进下面的列表 */}
            <button
              type="button"
              className={`nv nv-casual${casual && casual.id === activeId ? " is-on" : ""}`}
              data-testid="nav-casual"
              data-session-id={casual?.id ?? ""}
              aria-current={casual && casual.id === activeId ? "page" : undefined}
              disabled={!casual}
              onClick={() => {
                if (!casual) return;
                void selectSession(casual.id);
                setDrawer(false);
              }}
              onContextMenu={(event) => {
                // 系统会话：长按不出任何菜单，更不能出现删除/改名/新建子会话
                event.preventDefault();
                event.stopPropagation();
              }}
            >
              <span className="nvpin" aria-hidden="true">
                <IcPin />
              </span>
              <span>{casual ? "随手问" : "随手问（未连接）"}</span>
            </button>
          </nav>

          <nav className="dr-nav-sub">
            <button
              type="button"
              className={`nv${featureView === "workbench" ? " is-on" : ""}`}
              data-testid="nav-workbench"
              onClick={() => {
                setDrawer(false);
                setFeatureView("workbench");
              }}
            >
              <IcGrid />
              <span>工作台</span>
            </button>
            <button
              type="button"
              className={`nv${featureView === "deploy" ? " is-on" : ""}`}
              data-testid="nav-deploy"
              onClick={() => {
                setDrawer(false);
                setFeatureView("deploy");
              }}
            >
              <IcDeploy />
              <span>执行控制</span>
            </button>
            <button
              type="button"
              className={`nv${featureView === "schedules" ? " is-on" : ""}`}
              data-testid="nav-schedules"
              onClick={() => {
                setDrawer(false);
                setFeatureView("schedules");
              }}
            >
              <IcClock />
              <span>定时任务</span>
            </button>
            <button
              type="button"
              className={`nv${featureView === "plugins" ? " is-on" : ""}`}
              data-testid="nav-plugins"
              onClick={() => {
                setDrawer(false);
                setFeatureView("plugins");
              }}
            >
              <IcLayers />
              <span>插件 · 技能</span>
            </button>
            <button
              type="button"
              className={`nv${featureView === "data" ? " is-on" : ""}`}
              data-testid="nav-data"
              onClick={() => {
                setDrawer(false);
                setFeatureView("data");
              }}
            >
              <IcDoc />
              <span>文件管理</span>
            </button>
          </nav>

          {/* 会话列表：顶部本地搜索 + 置顶 / 进行中 / 已归档 三分类 */}
          <div className="dr-list">
            <div className="dr-filter">
              <IcSearch />
              <input
                type="text"
                value={filter}
                data-testid="session-filter"
                aria-label="搜索会话"
                placeholder="搜索会话"
                onChange={(event) => setFilter(event.target.value)}
              />
              {filter && (
                <button
                  type="button"
                  className="dr-filter-x"
                  data-testid="session-filter-clear"
                  aria-label="清空会话搜索"
                  onClick={() => setFilter("")}
                >
                  ×
                </button>
              )}
            </div>
            {filter.trim() && groupTotal === 0 ? (
              <div className="dr-session-empty" data-testid="session-search-empty">
                没有匹配的会话
              </div>
            ) : (
              [
                { key: "pinned", label: "置顶", testid: "session-group-pinned", empty: "暂无置顶会话", nodes: groups.pinned },
                { key: "active", label: "进行中", testid: "session-group-active", empty: "暂无进行中的会话", nodes: groups.active },
                { key: "archived", label: "已归档", testid: "session-group-archived", empty: "暂无已归档会话", nodes: groups.archived }
              ].map((group) => (
                <div key={group.key} className="dr-session-group" data-testid={group.testid} data-group={group.key}>
                  <div className="dr-glabel">{group.label}</div>
                  {group.nodes.length === 0 ? (
                    <div className="dr-session-empty">{group.empty}</div>
                  ) : (
                    group.nodes.map((node) => (
                      <div key={node.session.id}>
                        {renderRow(node.session, { children: node.children })}
                        {(expanded.has(node.session.id) || !!filter.trim()) && node.children.map((child) => renderRow(child, { child: true }))}
                      </div>
                    ))
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      </aside>

      {sheet && (
        <>
          <div className="scrim on" style={{ zIndex: 48 }} onClick={() => setSheet(false)} />
          <div className="sheet on device-sheet" data-testid="device-sheet">
            <div className="sh-head">
              <span>选择设备</span>
              <button type="button" aria-label="关闭" onClick={() => setSheet(false)}>
                <IcClose />
              </button>
            </div>
            <button
              type="button"
              className={`dev${isDirectChat ? " sel" : ""}`}
              data-testid="device-direct-chat"
              onClick={() => {
                setDevicePick(DIRECT_CHAT_DEVICE_ID);
                setDevice(DIRECT_CHAT_DEVICE_ID);
                setSheet(false);
              }}
            >
              <span className="st" />
              <span className="dn">
                <b>对话</b>
                <i>与 AI 直连，不使用电脑</i>
              </span>
              {isDirectChat && (
                <span className="tick">
                  <IcCheck />
                </span>
              )}
            </button>
            {devices.length === 0 && <div className="dev">暂无可用设备</div>}
            {devices.map((d) => (
              <button
                key={d.device_id}
                type="button"
                className={`dev${!isDirectChat && d.device_id === shownDeviceId ? " sel" : ""}`}
                onClick={() => {
                  setDevicePick(d.device_id);
                  setDevice(d.device_id);
                  setSheet(false);
                }}
              >
                <span className={`st${d.status === "online" ? " on" : ""}`} />
                <span className="dn">
                  <b>{d.display_name}</b>
                  <i>
                    {d.os} · {d.kind}
                  </i>
                </span>
                {!isDirectChat && d.device_id === shownDeviceId && (
                  <span className="tick">
                    <IcCheck />
                  </span>
                )}
              </button>
            ))}
          </div>
        </>
      )}

      {modelSheet && (
        <>
          <div className="scrim on" style={{ zIndex: 48 }} onClick={() => setModelSheet(false)} />
          <div className="sheet on model-sheet">
            <div className="sh-head">
              <span>选择模型</span>
              <button type="button" aria-label="关闭" onClick={() => setModelSheet(false)}>
                <IcClose />
              </button>
            </div>
            {models.length > 0 ? (
              <div className="dplist">
                {models.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`dev mrow${m.id === modelId ? " on" : ""}`}
                    onClick={() => chooseModel(m.id)}
                  >
                    <span className="mi" aria-hidden="true">
                      <IcModel />
                    </span>
                    <span className="dn">
                      <b>{m.name}</b>
                      <i>{m.id}</i>
                    </span>
                    {m.id === modelId && (
                      <span className="tick">
                        <IcCheck />
                      </span>
                    )}
                  </button>
                ))}
              </div>
            ) : (
              <div className="dev">暂无可用模型</div>
            )}
            <button
              type="button"
              className="dp-footrow"
              data-testid="model-reason-entry"
              onClick={() => {
                setModelSheet(false);
                setReasonSheet(true);
              }}
            >
              <span>推理强度</span>
              <span className="dp-footval">{reasoningLabel}</span>
            </button>
            <div className="ms-note">切换只影响当前会话后续发送</div>
          </div>
        </>
      )}

      {reasonSheet && (
        <>
          <div className="scrim on" style={{ zIndex: 48 }} onClick={() => setReasonSheet(false)} />
          <div className="sheet on model-sheet reason-sheet" data-testid="reasoning-sheet">
            <div className="sh-head">
              <span>选择推理强度</span>
              <button type="button" aria-label="关闭" onClick={() => setReasonSheet(false)}>
                <IcClose />
              </button>
            </div>
            <div className="dplist">
              {REASONING_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className={`dev mrow${option.value === reasoning ? " on" : ""}`}
                  data-reasoning={option.value}
                  onClick={() => chooseReasoning(option.value)}
                >
                  <span className="dn">
                    <b>{option.label}</b>
                    <i>{option.value}</i>
                  </span>
                  {option.value === reasoning && (
                    <span className="tick">
                      <IcCheck />
                    </span>
                  )}
                </button>
              ))}
            </div>
            <div className="ms-note">切换只影响当前会话后续发送</div>
          </div>
        </>
      )}

      {skillSheet && (
        <>
          <div className="scrim on" style={{ zIndex: 48 }} onClick={() => setSkillSheet(false)} />
          <div className="sheet on entry-sheet" data-testid="composer-sheet-skills">
            <div className="sh-head">
              <span>选择技能</span>
              <button type="button" aria-label="关闭" onClick={() => setSkillSheet(false)}>
                <IcClose />
              </button>
            </div>
            <SkillsPanel a={attach} />
          </div>
        </>
      )}

      {pluginSheet && (
        <>
          <div className="scrim on" style={{ zIndex: 48 }} onClick={() => setPluginSheet(false)} />
          <div className="sheet on entry-sheet" data-testid="composer-sheet-plugins">
            <div className="sh-head">
              <span>选择插件</span>
              <button type="button" aria-label="关闭" onClick={() => setPluginSheet(false)}>
                <IcClose />
              </button>
            </div>
            <PluginsPanel
              a={attach}
              onOpenPlugins={() => {
                setPluginSheet(false);
                setFeatureView("plugins");
              }}
              onOpenWecomConnect={() => setWecomOpen(true)}
            />
          </div>
        </>
      )}

      {fileSheet && (
        <>
          <div className="scrim on" style={{ zIndex: 48 }} onClick={() => setFileSheet(false)} />
          <div className="sheet on entry-sheet" data-testid="composer-sheet-files">
            <div className="sh-head">
              <span>选择文件</span>
              <button type="button" aria-label="关闭" onClick={() => setFileSheet(false)}>
                <IcClose />
              </button>
            </div>
            <FilesPanel a={attach} active={fileSheet} />
          </div>
        </>
      )}

      {moreSheet && (
        <>
          <div className="scrim on" style={{ zIndex: 48 }} onClick={() => setMoreSheet(false)} />
          <div className="sheet on more-sheet" data-testid="composer-more-sheet">
            <div className="sh-head">
              <span>更多功能</span>
              <button type="button" aria-label="关闭" onClick={() => setMoreSheet(false)}>
                <IcClose />
              </button>
            </div>
            <div className="more-sheet-list">
              {hiddenEntryKeys.map((key) => (
                <button
                  key={key}
                  type="button"
                  className="more-item"
                  data-testid={`composer-more-item-${key}`}
                  onClick={() => openOverflowEntry(key)}
                >
                  <span className={`more-ico${key === "device" ? " more-ico-device" : ""}`} aria-hidden="true">
                    {key === "device" ? (
                      <span className={`st${!isDirectChat && current?.status === "online" ? " on" : ""}`} />
                    ) : key === "model" ? (
                      <IcModel />
                    ) : key === "reasoning" ? (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                        <path d="M5 18V10M12 18V6M19 18v-5" />
                      </svg>
                    ) : (
                      <ComposerEntryIcon kind={key} />
                    )}
                  </span>
                  <span className="more-name">{entryLabel(key)}</span>
                  <IcChevRight />
                </button>
              ))}
            </div>
          </div>
        </>
      )}

      {filesSheet && (
        <>
          <div className="scrim on" style={{ zIndex: 48 }} onClick={() => setFilesSheet(false)} />
          <div className="sheet on sfp-sheet" data-testid="h5-session-files-sheet">
            <div className="sh-head">
              <span>查看文件</span>
              <button type="button" aria-label="关闭" onClick={() => setFilesSheet(false)}>
                <IcClose />
              </button>
            </div>
            <div className="sfp-sheet-body">
              <SessionFilesPanel sessionId={activeId} />
            </div>
          </div>
        </>
      )}

      {rowSheet && (
        <>
          <div
            className="rowsheet-scrim"
            onClick={() => {
              // 长按松手后的补发 click 不能把刚弹出的操作条立刻关掉
              if (performance.now() < suppressClickUntil.current) return;
              setRowSheet(null);
            }}
          />
          <div
            className="rowsheet"
            role="dialog"
            aria-label="会话操作"
            data-testid="row-sheet"
            onClickCapture={(event) => {
              if (performance.now() < suppressClickUntil.current) {
                event.preventDefault();
                event.stopPropagation();
              }
            }}
          >
            <div className="rs-head">
              <b>{sessionDisplayTitle(rowSheet)}</b>
            </div>
            <button
              type="button"
              role="menuitem"
              data-testid="session-menu-rename"
              onClick={() => {
                const target = rowSheet;
                setRowSheet(null);
                setRenaming({ id: target.id, value: target.title });
              }}
            >
              <IcPencil />
              <span>重命名</span>
            </button>
            {!isSessionArchived(rowSheet) && (
              <button
                type="button"
                role="menuitem"
                data-testid="session-menu-pin"
                onClick={() => {
                  const target = rowSheet;
                  const wasPinned = isSessionPinned(target);
                  setRowSheet(null);
                  void pinSession(target.id, !wasPinned).then((ok) => {
                    flash(ok ? (wasPinned ? "已取消置顶" : "已置顶") : wasPinned ? "取消置顶失败，请重试" : "置顶失败，请重试");
                  });
                }}
              >
                <IcPin />
                <span>{isSessionPinned(rowSheet) ? "取消置顶" : "置顶"}</span>
              </button>
            )}
            {!isSessionArchived(rowSheet) ? (
              <button
                type="button"
                role="menuitem"
                data-testid="session-menu-archive"
                onClick={() => {
                  const target = rowSheet;
                  setRowSheet(null);
                  if (!window.confirm(`归档「${target.title}」？归档后进入「已归档」，可随时恢复。`)) return;
                  void setSessionArchived(target.id, true).then((ok) => {
                    flash(ok ? "已归档" : "归档失败，请重试");
                  });
                }}
              >
                <IcArchive />
                <span>归档</span>
              </button>
            ) : (
              <button
                type="button"
                role="menuitem"
                data-testid="session-menu-restore"
                onClick={() => {
                  const target = rowSheet;
                  setRowSheet(null);
                  void setSessionArchived(target.id, false).then((ok) => {
                    flash(ok ? "已恢复" : "恢复失败，请重试");
                  });
                }}
              >
                <IcArchive />
                <span>恢复会话</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const target = rowSheet;
                setRowSheet(null);
                void copyText(target.id, "会话 ID 已复制");
              }}
            >
              <IcCopy />
              <span>复制会话 ID</span>
            </button>
            {!isSessionArchived(rowSheet) && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = rowSheet;
                  setRowSheet(null);
                  if (target.parent_id) {
                    flash("最多两级会话");
                    return;
                  }
                  // 新子会话会被 store 选中，抽屉随选中关闭
                  setExpanded((prev) => new Set(prev).add(target.id));
                  setDrawer(false);
                  void createSession(target.id).then((created) => {
                    if (!created) flash("新建子会话失败，请重试");
                  });
                }}
              >
                <IcChat />
                <span>新建子会话</span>
              </button>
            )}
            <button type="button" className="rs-cancel" onClick={() => setRowSheet(null)}>
              取消
            </button>
          </div>
        </>
      )}

      {renaming && (
        <>
          <div className="dlg-scrim" onClick={() => setRenaming(null)} />
          <div className="renamedlg" role="dialog" aria-label="重命名会话">
            <div className="rd-title">重命名会话</div>
            <input
              className="rd-input"
              value={renaming.value}
              autoFocus
              maxLength={80}
              aria-label="会话标题"
              onChange={(event) => setRenaming({ ...renaming, value: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === "Enter") submitRename();
                if (event.key === "Escape") setRenaming(null);
              }}
            />
            <div className="rd-actions">
              <button type="button" className="rd-cancel" onClick={() => setRenaming(null)}>
                取消
              </button>
              <button type="button" className="rd-ok" onClick={submitRename}>
                保存
              </button>
            </div>
          </div>
        </>
      )}

      {toast && <div className="toast">{toast}</div>}

      {featureView && (
        <FeatureHub
          view={featureView}
          onBack={() => setFeatureView(null)}
          showSwitcher
          onSwitch={(next) => setFeatureView(next)}
          platform="h5"
        />
      )}

      <SettingsPage
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onNewTopic={() => {
          setSettingsOpen(false);
          startNewSession();
        }}
        onLogout={() => {
          setSettingsOpen(false);
          logout();
        }}
        me={me}
        meError={meError}
        onMeUpdated={onMeUpdated}
        userId={userId}
      />

      <SearchSheet
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onNavigate={() => {
          setSearchOpen(false);
          setDrawer(false);
        }}
        onNewTask={() => {
          setSearchOpen(false);
          setDrawer(false);
          startNewSession();
        }}
        onOpenFeature={(view) => {
          setSearchOpen(false);
          setDrawer(false);
          setFeatureView(view);
        }}
      />

      <WecomConnectModal
        open={wecomOpen}
        onClose={() => setWecomOpen(false)}
        onChanged={async () => {
          await attach.loadConnectors();
        }}
      />
    </div>
  );
}

export default function App() {
  const token = useApp((s) => s.token);
  if (!token) return <LoginView title="登录 RepaceClaw" subtitle="用你的账号登录，随时让设备替你干活。" />;
  return <Mobile />;
}

