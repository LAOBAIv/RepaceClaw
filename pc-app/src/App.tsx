import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { disable as autostartDisable, enable as autostartEnable, isEnabled as autostartIsEnabled } from "@tauri-apps/plugin-autostart";

import AccountSheet from "./components/AccountSheet";
import AvatarImage from "./components/AvatarImage";
import Conversation from "./components/Conversation";
import DeviceSheet from "./components/DeviceSheet";
import { FeatureHub, type FeatureKey } from "./components/FeatureHub";
import { IconMore, IconPanel, IconPencil, IconSidebar } from "./components/Icons";
import LibraryRail, { type LibraryKind } from "./components/LibraryRail";
import SessionFilesPanel from "./components/SessionFilesPanel";
import SessionRail, { type NavKind } from "./components/SessionRail";
import SettingsSheet from "./components/SettingsSheet";
import type { ArtifactItem, ArtifactView, ArtifactVisualState, ChatMsg, DeviceInfo, LogEntry, LogLevel, TaskItem, TaskStep } from "./components/types";
import { AgentChannel, type ConnState, type ToolCallMessage, type ToolResultMessage } from "./lib/channel";
import { ApiError, bindSessionFiles, chatStream, ChatNotReadyError, createSession, createTask, deleteAvatar, deleteSession, demoCredentials, downloadDataObject, getMe, getSubscription, listChatMessages, listDevices, listModels, listPlans, listSessionFiles, listSessions, login, patchSession, registerDevice, unbindSessionFile, uploadAvatar, uploadDataObject, type AuthMeResponse, type ConnectorInfo, type DataObjectInfo, type HostEnv, type ModelInfo, type ReasoningEffort, type SessionPatchPayload, type SessionRow, type SkillInfo } from "./lib/api";
import { avatarErrorText, clearProfileCache, publishAvatarChanged, readProfileCache, subscribeAvatarChanged, validateAvatarFile, writeProfileCache, type AvatarActionResult } from "./lib/avatar";
import { stripLocalPaths } from "./lib/pathSanitize";
import { sessionTitleOf } from "./lib/sessionTitle";
import { isPinnedSessionValue, isSessionArchivedValue } from "./lib/sessionGroups";
import { readPinnedIds, writePinnedIds } from "./lib/pinStore";
import { SERVER_HTTP_BASE } from "./lib/config";
import { composeComposerContent } from "./lib/composer";
import { dedupeByMid, isPrefixPair, mergeServerRows, newClientMsgId, normalizeText, stableSortByAt } from "./lib/dedup";
import { clearIdentity, hostName, loadIdentity, saveIdentity, type DeviceIdentity } from "./lib/storage";

const STATE_TEXT: Record<ConnState, string> = {
  idle: "未连接",
  connecting: "连接中",
  online: "已连接",
  reconnecting: "重连中",
  token_invalid: "token 失效",
  stopped: "已停止",
  error: "异常",
};

/** 三栏尺寸：左栏 ≥1440 为 352、1181~1439 为 336、≤1180 为 308（与 styles.css 档位一致）；右栏默认 322、可拖 240~560 */
const LEFT_W_DEFAULT = 352;
const LEFT_W_MID = 336;
const LEFT_W_COMPACT = 308;
const computeLeftWidth = (vp: number) => {
  if (vp >= 1440) return LEFT_W_DEFAULT;
  if (vp > 1180) return LEFT_W_MID;
  return LEFT_W_COMPACT;
};
const RIGHT_W_DEFAULT = 322;
const RIGHT_W_MIN = 240;
const RIGHT_W_MAX_PX = 560;
/** 会话表与折叠状态的本地存储键（折叠状态不上服务端） */
const SESSIONS_KEY = "repaceclaw.sessions.v1";
const EXPANDED_KEY = "repaceclaw.sessions.expanded.v1";
/** 归档联动记录（按用户隔离，仅用于在父会话取消归档时把服务端已解绑的直接子会话重新挂回父会话） */
const ARCHIVE_LINKS_PREFIX = "repaceclaw.sessions.archiveLinks.v1:";
function archiveLinksKey(uid: string): string {
  return `${ARCHIVE_LINKS_PREFIX}${uid || "default"}`;
}
function readArchiveLinks(uid: string): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(archiveLinksKey(uid));
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string[]> = {};
    for (const [parentId, ids] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof parentId !== "string" || !Array.isArray(ids)) continue;
      const clean = ids.filter((v): v is string => typeof v === "string" && Boolean(v));
      if (clean.length) out[parentId] = Array.from(new Set(clean));
    }
    return out;
  } catch {
    return {};
  }
}
function writeArchiveLinks(uid: string, links: Record<string, string[]>): void {
  try {
    localStorage.setItem(archiveLinksKey(uid), JSON.stringify(links));
  } catch {
    /* 隐私模式忽略持久化失败 */
  }
}
/** 当前选中会话 id 的本地持久化（按登录用户隔离）：刷新/重启优先恢复上次会话 */
const ACTIVE_SESSION_PREFIX = "repaceclaw.sessions.active.v1:";
function activeSessionKey(uid: string): string {
  return `${ACTIVE_SESSION_PREFIX}${uid || "default"}`;
}
function readStoredActiveSession(uid: string): string {
  try {
    const raw = localStorage.getItem(activeSessionKey(uid));
    if (!raw) return "";
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (typeof parsed === "string") return parsed.trim();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const sid = (parsed as { sessionId?: unknown }).sessionId;
      return typeof sid === "string" ? sid.trim() : "";
    }
    return "";
  } catch {
    return "";
  }
}
function writeStoredActiveSession(uid: string, sessionId: string): void {
  try {
    if (!sessionId) {
      localStorage.removeItem(activeSessionKey(uid));
      return;
    }
    localStorage.setItem(
      activeSessionKey(uid),
      JSON.stringify({ version: 1, sessionId, updatedAt: new Date().toISOString() })
    );
  } catch {
    /* 隐私模式忽略持久化失败 */
  }
}
/** 一次性清理（孤儿 shell.exec 行）的完成标记：值等于下面这条规则标识就不再扫 */
const ORPHAN_CLEANUP_KEY = "repaceclaw.cleanup.shellexec.v1";
const ORPHAN_CLEANUP_MARK = "shellexec-orphans-v2";

/** 模型选择按会话记忆：{ sessionId: modelId }。接口不可用时用下面三档兜底。 */
const MODEL_STORE_KEY = "repace_model_v1";
const BUILTIN_MODELS: ModelInfo[] = [
  { id: "deepseek-flash", name: "DeepSeek Flash", default: true },
  { id: "deepseek-chat", name: "DeepSeek Chat" },
  { id: "deepseek-reasoner", name: "DeepSeek Reasoner" },
];

/** 推理强度按会话记忆：{ sessionId: low|medium|high }，默认 medium */
const REASONING_STORE_KEY = "repace_reasoning_v1";
/** 最近使用过的技能名（输入区技能弹层「常用」分组） */
const RECENT_SKILLS_KEY = "repace_skill_recent_v1";
const REASONING_LABELS: Record<ReasoningEffort, string> = { low: "低", medium: "中", high: "高" };

/** 浮层：账号从头像行拉起、选择设备从输入区 chip 拉起；两都互斥 */
type SheetKind = "account" | "device";

/** 走到浏览器里跑（npm run dev）时没有 Tauri 运行时，本地命令一律不可用，先判掉免得抛错 */
const IS_TAURI =
  typeof window !== "undefined" &&
  Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

/** 预览参数：?device=<id> 用来在浏览器里标出「当前」设备，?devices=none 看空态 */
const PARAMS = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : new URLSearchParams();

/** 设备选择里的「对话」：与 AI 模型直连，不派发到任何电脑 */
const DIRECT_CHAT_DEVICE_ID = "__direct_chat__";
/** 真实服务端会话 id（排除空值 / 随手问 casual 等占位键） */
const isRealSessionId = (id: string): boolean =>
  Boolean(id) && id !== "casual" && id !== "__new__" && id !== DIRECT_CHAT_DEVICE_ID;
/** 旧版本地假子会话 id 形如 s_<16进制时间>_<6位16进制>（没有服务端持久化），拉到服务端列表后要清掉 */
const isLegacyLocalSessionId = (id: string): boolean => /^s_[0-9a-f]+_[0-9a-f]{6}$/i.test(id);

/** 服务端会话行 → 侧栏 TaskItem：parentId / title / pinned / archived 全部以服务端字段为准 */
function taskFromServerRow(row: SessionRow, inheritedWorkspaceId?: string | null): TaskItem {
  const sid = String(row.id ?? "").trim();
  const created = row.created_at ? Date.parse(row.created_at) : NaN;
  return {
    id: sid,
    runId: sid,
    tool: "chat",
    title: row.title || "新会话",
    status: (row.status === "running" ? "running" : "done") as "running" | "done",
    parentId: row.parent_id ?? row.parent_session_id ?? null,
    workspaceId: row.workspace_id ?? inheritedWorkspaceId ?? sid,
    startedAt: Number.isFinite(created) ? created : Date.now(),
    args: "",
    output: "",
    steps: [],
    agentId: row.agent_id ?? "agent_default",
    agentName: row.agent_name ?? "默认助手",
    isSystem: row.is_system === true || row.is_system === 1,
    pinned: isPinnedSessionValue(row.pinned),
    archived: isSessionArchivedValue(row),
    updatedAt: row.updated_at ?? new Date().toISOString(),
  };
}
const DEVICE_PREF_KEY = "repace_device_id_v1";
const DEVICE_PREF_USER_PREFIX = "repaceclaw.device.v1:";

function devicePrefUserKey(userId: string): string {
  return `${DEVICE_PREF_USER_PREFIX}${userId}`;
}

/** 读取设备选择：优先当前登录用户自己的 key，其次兼容旧版全局 key（旧数据首次登录时迁移）。 */
function readDevicePref(userId?: string): string {
  try {
    if (userId) {
      const scoped = window.localStorage.getItem(devicePrefUserKey(userId));
      if (scoped) return scoped;
    }
    return window.localStorage.getItem(DEVICE_PREF_KEY) || DIRECT_CHAT_DEVICE_ID;
  } catch {
    return DIRECT_CHAT_DEVICE_ID;
  }
}

/** 写入设备选择：同时写当前用户隔离 key 与旧版 key（旧 key 仅作兼容兜底，避免升级后丢失选择）。 */
function writeDevicePref(deviceId: string, userId?: string): void {
  try {
    window.localStorage.setItem(DEVICE_PREF_KEY, deviceId);
    if (userId) window.localStorage.setItem(devicePrefUserKey(userId), deviceId);
  } catch {
    /* 隐私模式忽略持久化失败 */
  }
}

let logSeq = 0;
let msgSeq = 0;

function stamp(): string {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** 落盘日志用 ISO 时间戳，方便和服务端日志比对 */
function isoNow(): string {
  return new Date().toISOString();
}

function prettyData(data: Record<string, unknown>): string {
  let text: string;
  try {
    text = JSON.stringify(data, null, 2);
  } catch {
    text = String(data);
  }
  const clipped = text.length > 1600 ? `${text.slice(0, 1600)}…` : text;
  return stripLocalPaths(clipped);
}

/** 产物元数据本地持久化：按登录用户隔离；只在本机保存文件索引，不上传服务器内容 */
const ARTIFACT_STORE_PREFIX = "repaceclaw.artifacts.v1:";
function artifactUserKey(uid: string): string {
  return `${ARTIFACT_STORE_PREFIX}${uid || "default"}`;
}
function readStoredArtifacts(uid: string): ArtifactItem[] {
  try {
    const raw = localStorage.getItem(artifactUserKey(uid));
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!Array.isArray(parsed)) return [];
    const out: ArtifactItem[] = [];
    for (const row of parsed) {
      if (!row || typeof row !== "object") continue;
      const r = row as Record<string, unknown>;
      if (typeof r.id !== "string" || typeof r.name !== "string") continue;
      out.push({
        id: r.id,
        name: r.name,
        size: typeof r.size === "number" && Number.isFinite(r.size) ? r.size : 0,
        at: typeof r.at === "number" && Number.isFinite(r.at) ? r.at : Date.now(),
        sessionId: typeof r.sessionId === "string" ? r.sessionId : "",
        path: typeof r.path === "string" ? r.path : "",
        deviceId: typeof r.deviceId === "string" ? r.deviceId : "",
        deviceName: typeof r.deviceName === "string" ? r.deviceName : "",
        cloudId: typeof r.cloudId === "string" && r.cloudId ? r.cloudId : undefined,
        cloudAt: typeof r.cloudAt === "number" ? r.cloudAt : undefined,
        missing: r.missing === true,
      });
    }
    return out.slice(0, 120);
  } catch {
    return [];
  }
}

function baseNameOf(p: string): string {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || "产物文件";
}

/** 从真实 tool_result 的结构化字段提取本地产物（只认明确的 path + bytes，不猜 stdout 里的文本） */
function extractLocalArtifacts(msg: ToolResultMessage): Array<{ path: string; name: string; size: number }> {
  if (msg.status !== "ok") return [];
  const data = (msg.data ?? {}) as Record<string, unknown>;
  const found: Array<{ path: string; name: string; size: number }> = [];
  const push = (p: unknown, b: unknown) => {
    if (typeof p !== "string" || !p.trim()) return;
    const path = p.trim();
    const size = typeof b === "number" && Number.isFinite(b) ? b : 0;
    const name = baseNameOf(path);
    if (!found.some((f) => f.path === path && f.name === name)) found.push({ path, name, size });
  };
  push(data.path, data.bytes);
  push(data.file_path, data.bytes);
  push(data.local_path, data.bytes);
  push(data.output_path, data.bytes);
  if (Array.isArray(data.files)) {
    for (const item of data.files) {
      if (typeof item === "string") push(item, 0);
      else if (item && typeof item === "object") {
        const it = item as Record<string, unknown>;
        push(it.path ?? it.file_path ?? it.local_path, it.bytes ?? it.size);
      }
    }
  }
  if (data.artifact && typeof data.artifact === "object") {
    const it = data.artifact as Record<string, unknown>;
    push(it.path ?? it.file_path ?? it.local_path, it.bytes ?? it.size);
  }
  return found;
}

function base64ToBlob(data: string, mime: string): Blob {
  const bin = atob(data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime || "application/octet-stream" });
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** 手机不是可执行设备：设备选择列表不展示手机/平板/移动端 */
function isExecutableDevice(d: DeviceInfo): boolean {
  const raw = `${d.kind ?? ""} ${d.os ?? ""}`.toLowerCase();
  return !/phone|mobile|android|ios|iphone|ipad|harmony|tablet/.test(raw);
}

/** 从 tool_call 的 args 里捞回原始指令文本（服务端帧不带 instruction 字段时兜底取命令） */
function instructionOf(msg: ToolCallMessage): string {
  const a = (msg.args ?? {}) as Record<string, unknown>;
  const pick = a.instruction ?? a.command ?? a.cmd ?? a.script ?? a.code;
  return typeof pick === "string" ? pick : "";
}

/** 结果气泡的正文：有 stdout 就展示正文，没有就展示状态与耗时；失败把退出码 / stderr 一起写出来 */
function replyTextOf(msg: ToolResultMessage): string {
  const data = (msg.data ?? {}) as Record<string, unknown>;
  const stdout = typeof data.stdout === "string" ? data.stdout.trim() : "";
  const stderr = typeof data.stderr === "string" ? data.stderr.trim() : "";
  const code = typeof data.code === "number" ? data.code : null;
  const timedOut = data.timed_out === true;
  if (msg.status === "ok") {
    if (stdout) return stripLocalPaths(stdout);
    const rest = JSON.stringify(data);
    return stripLocalPaths(`任务完成 · 耗时 ${msg.elapsed_ms} ms${rest && rest !== "{}" ? `\n${rest.slice(0, 600)}` : ""}`);
  }
  if (msg.status === "canceled") return `任务已取消 · 耗时 ${msg.elapsed_ms} ms`;
  const head = [
    `任务失败（status=${msg.status}`,
    code !== null ? ` · 退出码 ${code}` : "",
    timedOut ? " · 超时 20s" : "",
    `） · 耗时 ${msg.elapsed_ms} ms`,
  ].join("");
  const detail = stderr || JSON.stringify(data);
  return stripLocalPaths(`${head}${detail ? `\n${detail.slice(0, 600)}` : ""}`);
}

export default function App() {
  const [identity, setIdentity] = useState<DeviceIdentity | null>(null);
  const [identityFile, setIdentityFile] = useState("");
  const [host, setHost] = useState("");
  const [connState, setConnState] = useState<ConnState>("idle");
  const [stateDetail, setStateDetail] = useState("");
  const [deviceId, setDeviceId] = useState("");
  /** 输入区设备 chip 选中的设备；默认「对话」（与 AI 直连，不占用电脑） */
  const [activeDeviceId, setActiveDeviceId] = useState<string>(readDevicePref);
  /** 最新选中设备同步 ref：发送请求瞬间读取，避免极短时间内的陈旧闭包仍带上旧 device_id */
  const activeDeviceRef = useRef(activeDeviceId);
  useEffect(() => {
    activeDeviceRef.current = activeDeviceId;
  }, [activeDeviceId]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [hbAck, setHbAck] = useState("");
  /** 演示账号：挂载后由 demoCredentials() 读环境变量（未设置则回落服务器当前演示口令），不再硬编码 admin/admin */
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState("");
  const [autostart, setAutostart] = useState<boolean | null>(null);
  const [fatal, setFatal] = useState("");

  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [devicesNote, setDevicesNote] = useState("设备列表读取中…");
  /** 至少成功拉取过一次真实设备列表；用于校验本地设备偏好是否仍属于当前账号 */
  const [devicesLoaded, setDevicesLoaded] = useState(false);
  const [accountName, setAccountName] = useState("admin");
  /** 当前套餐名：来自 GET /api/v1/subscription（缺 plan_name 时按 plan_id 对照 /api/v1/plans），失败显示 —，不写死 */
  const [planName, setPlanName] = useState("—");
  /** 从右栏「筛选/查看文件/新建」进入资料库时递增，触发搜索框聚焦 */
  const [dataFocusToken, setDataFocusToken] = useState(0);

  const [tasks, setTasks] = useState<TaskItem[]>([]);
  /** 产物元数据（默认只留来源设备；按当前登录用户本地隔离持久化，内容不上传服务器） */
  const [artifacts, setArtifacts] = useState<ArtifactItem[]>([]);
  const artifactsRef = useRef<ArtifactItem[]>([]);
  /** 正在手动上传云端的产物 id 集合（防重复点击，上传成功即永久标记已存云端） */
  const [uploadingArtifactIds, setUploadingArtifactIds] = useState<string[]>([]);
  const uploadingArtifactRef = useRef<Set<string>>(new Set());
  const identityRef = useRef<DeviceIdentity | null>(null);
  const hostRef = useRef("");
  const [activeTaskId, setActiveTaskId] = useState("");
  const activeTaskIdRef = useRef("");
  useEffect(() => {
    activeTaskIdRef.current = activeTaskId;
  }, [activeTaskId]);
  useEffect(() => {
    identityRef.current = identity;
  }, [identity]);
  useEffect(() => {
    hostRef.current = host;
  }, [host]);
  /** 会话消息按会话 id 分开存：子会话与主会话各自独立对话，互不串台 */
  const [messagesBySession, setMessagesBySession] = useState<Record<string, ChatMsg[]>>({});
  /** 已收起子会话的主会话 id（本地持久化，不上服务端） */
  /** 已展开子会话的主会话 id（默认收起；本地持久化，不上服务端） */
  const [expandedParents, setExpandedParents] = useState<string[]>([]);
  /** 当前打开的浮层（互斥；null = 全关） */
  const [sheet, setSheet] = useState<SheetKind | null>(null);
  /** 模型清单：先内置三档，接口可用再覆盖 */
  const [models, setModels] = useState<ModelInfo[]>(BUILTIN_MODELS);
  /** 每个会话选中的模型：{ sessionId: modelId }，本地持久化 */
  const [modelBySession, setModelBySession] = useState<Record<string, string>>(() => {
    try {
      const raw = localStorage.getItem(MODEL_STORE_KEY);
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === "string" && v) out[k] = v;
        }
        return out;
      }
    } catch {
      /* 本地数据损坏就忽略，回到默认模型 */
    }
    return {};
  });
  const [modelOpen, setModelOpen] = useState(false);
  /** 推理强度：按会话记忆并本地持久化，默认中 */
  const [reasoningBySession, setReasoningBySession] = useState<Record<string, ReasoningEffort>>(() => {
    try {
      const raw = localStorage.getItem(REASONING_STORE_KEY);
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const out: Record<string, ReasoningEffort> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (v === "low" || v === "medium" || v === "high") out[k] = v;
        }
        return out;
      }
    } catch {
      /* 本地数据损坏就忽略，回到默认推理强度 */
    }
    return {};
  });
  const [reasoningOpen, setReasoningOpen] = useState(false);
  /** 本端正在流式生成的会话 id（状态驱动发送键双态，切换会话不串） */
  const [streamingSid, setStreamingSid] = useState("");
  /** 三栏常驻：左右栏各自可折叠成 0 宽，按钮留在中栏顶栏原位 */
  const [leftOpen, setLeftOpen] = useState(true);
  /** 1440×900 等较窄桌面默认收起右栏，保证主会话区约 1080px 可用；宽屏保留右栏 */
  const [rightOpen, setRightOpen] = useState(() => (typeof window !== "undefined" ? window.innerWidth : 1920) >= 1500);
  /** 视口宽度驱动左栏档位（≥1440 → 352；1181~1439 → 336；≤1180 → 308）；只在档位真正变化时更新，避免缩放时整树高频重渲染 */
  const [leftW, setLeftW] = useState(() =>
    computeLeftWidth(typeof window !== "undefined" ? window.innerWidth : 1440)
  );
  useEffect(() => {
    const onResize = () => {
      const next = computeLeftWidth(window.innerWidth);
      setLeftW((prev) => (prev === next ? prev : next));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  /** 右侧栏视图：快捷入口（rail）或当前会话全部文件管理面板（files） */
  const [rightView, setRightView] = useState<"rail" | "files">("rail");
  /** 右栏宽度：默认 322，可拖拽调宽（240 ~ 总宽 66%），双击复位 */
  const [rightW, setRightW] = useState(RIGHT_W_DEFAULT);
  /** 点「随手问」时给输入框发一次聚焦信号 */
  const [focusToken, setFocusToken] = useState(0);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // 标题显示不再读本地单独 state，统一由 sessionTitleOf(任务, 服务端行) 派生；setTitle 保留作兼容占位
  const [, setTitle] = useState("新会话");
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  /** 标题编辑会话锁 + 取消标记：防止 Enter/Esc 后卸载或切会话时 blur 又触发一次提交 */
  const titleEditingRef = useRef(false);
  const titleCancelRef = useRef(false);
  /** 会话头部「更多（…）」菜单：重命名 / 复制会话 ID / 复制 Agent ID */
  const [moreOpen, setMoreOpen] = useState(false);
  /** 对话（chat）失败或无接口时的红字提示；空串表示不显示 */
  const [chatNote, setChatNote] = useState("");
  /** 多端同步：服务端会话行（title/status/agent/generation_owner），15s 轮询 + 聚焦立即拉 */
  const [serverSessions, setServerSessions] = useState<Record<string, SessionRow>>({});
  /** 拉列表的请求序号：后发起的请求覆盖先发起的，旧响应晚到直接丢弃，避免重命名后被旧轮询回滚标题 */
  const pullSeqRef = useRef(0);
  /** 本端最后一条 message_id（增量拉取游标）与去重集合，按会话分开 */
  const lastMidRef = useRef<Record<string, string>>({});
  const seenMidRef = useRef<Record<string, Set<string>>>({});
  /**
   * 5s 增量拉取的互斥锁（按会话）：定时器与 focus 事件会并发触发，
   * 没有这把锁时两个 pull 会带着同一个 since 各拉一次、各自 append 一遍，
   * 这就是「同一条回复出现两条」的直接原因之一。游标推进也在锁内完成。
   */
  const pullLockRef = useRef<Record<string, boolean>>({});
  /**
   * 发送闸门：`inFlight` 期间（请求未返回）任何再次触发都丢弃；
   * 同一会话 800ms 内的第二次触发也丢弃 —— 防 Enter 连发 / 点击与回车双触发 / effect 重挂载。
   */
  const sendGateRef = useRef<{ sessionId: string; at: number; inFlight: boolean }>({
    sessionId: "",
    at: 0,
    inFlight: false,
  });
  /** 本端流式请求的中止句柄：另一端继续该会话时用它停掉本端流 */
  const chatAbortRef = useRef<AbortController | null>(null);
  /**
   * 本端正在流式生成的会话 id：pull 看到「这个会话有在途流」时跳过 assistant 行，
   * 只处理 user 行，避免把服务端那条完整文本追加成第二口气泡（半截 vs 完整的竞态）。
   */
  const streamingSidRef = useRef<string>("");
  /** 本端发出去的正文（按会话）：轮询回放时用它区分回声与「另一端发言」 */
  const localSentRef = useRef<Record<string, string[]>>({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** 左侧栏功能页：工作台 / 定时任务 / 插件 · 技能 / 资料库；null 表示显示聊天 */
  const [featureView, setFeatureView] = useState<FeatureKey | null>(null);
  const [toastMsg, setToastMsg] = useState("");
  const [input, setInput] = useState("");
  /** 输入区已选的技能 / 插件 / 文件（真实数据；发送时拼进 content/instruction，发送后清空） */
  const [selectedSkills, setSelectedSkills] = useState<SkillInfo[]>([]);
  const [selectedPlugins, setSelectedPlugins] = useState<ConnectorInfo[]>([]);
  const [selectedFiles, setSelectedFiles] = useState<DataObjectInfo[]>([]);
  /** 当前会话已关联文件：唯一来源 GET /api/v1/sessions/{id}/files；sessionFilesSid 标记归属会话，切换时不沿用 */
  const [sessionFiles, setSessionFiles] = useState<DataObjectInfo[]>([]);
  const [sessionFilesSid, setSessionFilesSid] = useState("");
  const sessionFilesRef = useRef<DataObjectInfo[]>([]);
  const sessionFilesSidRef = useRef("");
  /** 当前会话的消息视图；随手问落在 casual 键上 */
  const messages = messagesBySession[activeTaskId] ?? [];

  /** 唯一标题选择器：侧栏会话行与顶部标题共用 sessionTitleOf(任务, 服务端行)，不读独立 title 缓存 */
  const activeTaskForTitle = tasks.find((t) => t.id === activeTaskId) ?? null;
  const titleOf = (t: TaskItem) => sessionTitleOf(t, serverSessions[t.id]);
  const activeTitle = activeTaskId === "casual" ? "随手问" : sessionTitleOf(activeTaskForTitle, serverSessions[activeTaskId]);

  
  /** 凭据来源：REPACECLAW_DEMO_USER / REPACECLAW_DEMO_PASSWORD，未设置则回落内置演示口令 */
  useEffect(() => {
    let alive = true;
    void demoCredentials().then((c) => {
      if (!alive) return;
      setUsername(c.username);
      setPassword(c.password);
    });
    return () => {
      alive = false;
    };
  }, []);

  /* ---------------- 会话表本地持久化（服务端接口未就绪也不阻塞） ---------------- */
  useEffect(() => {
    tasksRef.current = tasks;
  }, [tasks]);

  useEffect(() => {
    activeIdRef.current = activeTaskId;
  }, [activeTaskId]);

  useEffect(() => {
    serverSessionsRef.current = serverSessions;
  }, [serverSessions]);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(SESSIONS_KEY);
      if (raw) {
        const saved = JSON.parse(raw) as TaskItem[];
        if (Array.isArray(saved) && saved.length > 0) {
          /* 一次性清理历史 bug 留下的孤儿行：标题正好是 shell.exec、没有用户消息（lastInstruction）、
             没有真正下发过任务（lastTaskId）、也没有任何会话气泡，且不是当前选中行。
             三条同时满足才删；output 只是旧时间线遗留的任务明细，不是会话回复，故不作为保留依据。
             不按时间或前缀批量动其它记录；清完写标记，之后不再扫。 */
          let cleaned = saved;
          if (localStorage.getItem(ORPHAN_CLEANUP_KEY) !== ORPHAN_CLEANUP_MARK) {
            const label = (s: TaskItem) => `${s.title}(${new Date(s.startedAt).toLocaleTimeString("zh-CN", { hour12: false })})`;
            const detail = (s: TaskItem) =>
              `${s.id} title=${s.title} lastTaskId=${s.lastTaskId ?? "-"} lastInstruction=${s.lastInstruction ? "有" : "-"} output=${s.output ? s.output.length + "字" : "-"} steps=${s.steps?.length ?? 0}`;
            const shellRows = saved.filter((s) => s.title === "shell.exec");
            if (shellRows.length > 0) {
              pushLog("info", `[cleanup] 标题为 shell.exec 的会话 ${shellRows.length} 条：${shellRows.map(detail).join(" | ")}`);
            }
            const isOrphan = (s: TaskItem) =>
              s.title === "shell.exec" &&
              !s.lastInstruction &&
              !s.lastTaskId &&
              s.id !== activeIdRef.current;
            const kept = saved.filter((s) => !isOrphan(s));
            if (kept.length !== saved.length) {
              pushLog("warn", `[cleanup] 一次性清理孤儿会话：${saved.length} 条 → ${kept.length} 条，删除 ${saved.length - kept.length} 条`);
              pushLog("info", `[cleanup] 清理前清单：${saved.map(label).join(" | ")}`);
              pushLog("info", `[cleanup] 清理后清单：${kept.map(label).join(" | ")}`);
              cleaned = kept;
              try {
                localStorage.setItem(SESSIONS_KEY, JSON.stringify(kept));
              } catch {
                /* 写入失败下轮启动会再试，标记照写以免反复扫 */
              }
            } else {
              pushLog("info", `[cleanup] 无需清理：${saved.length} 条会话均不满足孤儿条件`);
            }
            try {
              localStorage.setItem(ORPHAN_CLEANUP_KEY, ORPHAN_CLEANUP_MARK);
            } catch {
              /* 标记写不进就下次再试，不影响本次结果 */
            }
          }
          // 上次退出时还在跑的行，本次启动没有真实运行，落成已完成，避免假「进行中」
          const revived = cleaned.map((s) => (s.status === "running" ? { ...s, status: "done" as const } : s));
          setTasks((prev) => {
            const merged = revived.filter((s) => !prev.some((p) => p.id === s.id));
            return [...prev, ...merged];
          });
        }
      }
      const rc = localStorage.getItem(EXPANDED_KEY);
      if (rc) {
        const list = JSON.parse(rc) as unknown;
        if (Array.isArray(list)) setExpandedParents(list.filter((x): x is string => typeof x === "string"));
      }
    } catch {
      /* 本地数据损坏就丢弃，不阻塞启动 */
    }
    // 只在挂载时读一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(SESSIONS_KEY, JSON.stringify(tasks.slice(0, 80)));
    } catch {
      /* 配额满时忽略 */
    }
  }, [tasks]);

  useEffect(() => {
    try {
      localStorage.setItem(EXPANDED_KEY, JSON.stringify(expandedParents));
    } catch {
      /* 配额满时忽略 */
    }
  }, [expandedParents]);

  useEffect(() => {
    try {
      localStorage.setItem(MODEL_STORE_KEY, JSON.stringify(modelBySession));
    } catch {
      /* 配额满时忽略 */
    }
  }, [modelBySession]);

  useEffect(() => {
    try {
      localStorage.setItem(REASONING_STORE_KEY, JSON.stringify(reasoningBySession));
    } catch {
      /* 配额满时忽略 */
    }
  }, [reasoningBySession]);

  const channelRef = useRef<AgentChannel | null>(null);
  /** 已经为该 device_id 自动连接过，避免重复 start */
  const autoStartedRef = useRef<string>("");
  /** 左右栏与子会话判断要读最新的 tasks/activeTaskId，通道回调只建一次，用 ref 取当前值 */
  const tasksRef = useRef<TaskItem[]>([]);
  const activeIdRef = useRef("");
  /** 已完成「上次选中会话」恢复/回退的用户集合（每个用户每次页面加载只执行一次） */
  const activeRestoreDoneRef = useRef<Set<string>>(new Set());
  /** 最新服务端会话行同步 ref：新建会话后在 React 状态刷新前，右栏「新建子会话」也能立刻拿到父会话行 */
  const serverSessionsRef = useRef<Record<string, SessionRow>>({});
  /** 服务端步骤消息 id / run id → 实际承载它的会话 id（子会话就地执行时用） */
  const runOwnerRef = useRef<Record<string, string>>({});
  /**
   * 按会话重试：下发后服务端帧里不带 task_id（只有第一步的 msg_id），
   * 用一个短窗口把紧随其后的步骤帧归到这次重试的那个会话上，其它会话一律不动。
   */
  const retryPendingRef = useRef<{ sessionId: string; expires: number } | null>(null);
  /** 当前登录用户 id：置顶集合按用户隔离存储；由 /auth/login 的真实 user_id 填充 */
  const [authUserId, setAuthUserId] = useState("");
  /** 登录 token 缓存（按会话重试要 POST /api/v1/tasks） */
  const userTokenRef = useRef("");
  /** 最新登录用户 id 同步 ref（异步回调 / pullSessions 中读取，避免闭包滞后） */
  const authUserIdRef = useRef("");
  /** 当前用户本地持久化的置顶会话 id 集合（与服务端 pinned 合并恢复） */
  const pinnedIdsRef = useRef<Set<string>>(new Set());
  /** 当前账号头像（服务端 /auth/me 的 avatar_url；空串表示默认首字） */
  const [avatarUrl, setAvatarUrl] = useState("");
  const [avatarBusy, setAvatarBusy] = useState<"" | "uploading" | "deleting">("");
  /** 头像资料同步版本：每次权威同步/本地事件递增，用于重置图片失败态并重新加载（不永久缓存失败） */
  const [avatarSyncKey, setAvatarSyncKey] = useState(0);
  const avatarUrlRef = useRef("");
  const avatarSyncKeyRef = useRef(0);
  /** 本窗口标识：用于本地头像广播去重（忽略自己发出的事件，避免回环） */
  const avatarClientIdRef = useRef(`pc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  /** 同步/防重复提交锁：请求返回前拦住重复上传/删除 */
  const avatarBusyRef = useRef(false);
  /** 已从 /auth/me 同步过头像的用户 id，避免切换到其它用户时沿用旧头像 */
  const profileLoadedUidRef = useRef("");
  /** /auth/me 请求序号，避免较慢的拉取覆盖较新的上传/删除结果 */
  const meRequestSeqRef = useRef(0);
  /** /auth/me 单飞：同一时刻仅允许一个请求；焦点/可见性恢复按 2s 合并 */
  const meInFlightRef = useRef<Promise<AuthMeResponse | null> | null>(null);
  const meLastStartAtRef = useRef(0);

  /** 当前选中会话 id 按用户命名空间写入 localStorage（刷新/重启恢复依据） */
  useEffect(() => {
    if (!activeTaskId) return;
    if (activeTaskId !== "casual" && !isRealSessionId(activeTaskId)) return;
    const uid = authUserIdRef.current || authUserId || "default";
    writeStoredActiveSession(uid, activeTaskId);
  }, [activeTaskId, authUserId]);

  /** 写入产物元数据并同步保存到当前用户隔离的 localStorage（内容不上服务器） */
  const updateArtifacts = useCallback((fn: (prev: ArtifactItem[]) => ArtifactItem[]) => {
    const next = fn(artifactsRef.current).slice(0, 120);
    artifactsRef.current = next;
    setArtifacts(next);
    try {
      localStorage.setItem(artifactUserKey(authUserIdRef.current || "default"), JSON.stringify(next));
    } catch {
      /* localStorage 不可用时保持内存态，不阻塞主流程 */
    }
  }, []);

  /** 登录用户确定后加载该用户的产物元数据；旧版/未登录阶段暂存的 default 首次迁移到当前用户 key */
  useEffect(() => {
    if (!authUserId) return;
    try {
      let stored = readStoredArtifacts(authUserId);
      if (localStorage.getItem(artifactUserKey(authUserId)) === null) {
        const legacy = readStoredArtifacts("default");
        if (legacy.length) {
          stored = legacy;
          localStorage.setItem(artifactUserKey(authUserId), JSON.stringify(legacy));
        }
      }
      artifactsRef.current = stored;
      setArtifacts(stored);
    } catch {
      /* ignore */
    }
  }, [authUserId]);

  /** 本机产物探测：文件被删除/移走后标记不可用（云端已存的不受影响，也不拿别处文件兜底） */
  useEffect(() => {
    if (!IS_TAURI) return;
    const localId = identity?.device_id || "";
    const targets = artifacts.filter(
      (a) => !a.cloudId && Boolean(a.path) && (!a.deviceId || !localId || a.deviceId === localId)
    );
    if (!targets.length) return;
    let alive = true;
    void (async () => {
      const changes: Record<string, boolean> = {};
      for (const a of targets) {
        try {
          const st = await invoke<{ exists: boolean; is_file: boolean; size: number }>("artifact_stat", { path: a.path });
          const missing = !(st.exists && st.is_file);
          if (Boolean(a.missing) !== missing) changes[a.id] = missing;
        } catch {
          /* 探测失败不改状态，点击时再以真实读取结果为准 */
        }
      }
      if (!alive || Object.keys(changes).length === 0) return;
      updateArtifacts((prev) => prev.map((a) => (changes[a.id] === undefined ? a : { ...a, missing: changes[a.id] })));
    })();
    return () => {
      alive = false;
    };
  }, [artifacts, identity?.device_id, updateArtifacts]);

  /**
   * 当前登录用户确定后，仅把该用户本地置顶集合载入 UI 标记缓存；
   * 会话归组与 pinned 状态只认服务端会话行的 pinned 字段，绝不用本地集覆盖任务状态。
   */
  useEffect(() => {
    if (!authUserId) return;
    try {
      const stored = readPinnedIds(authUserId);
      pinnedIdsRef.current = new Set(stored ?? []);
    } catch {
      /* localStorage 不可用时保持内存状态，不阻塞启动 */
    }
  }, [authUserId]);

  /** 登录用户确定后先读本地资料缓存（首屏秒显）；权威结果始终由 /auth/me 覆盖，缓存不得遮蔽服务端 */
  useEffect(() => {
    if (!authUserId) return;
    if (profileLoadedUidRef.current === authUserId) return;
    const cached = readProfileCache(authUserId);
    const cachedRaw = cached && typeof cached.avatar_url === "string" ? cached.avatar_url.trim() : "";
    avatarUrlRef.current = cachedRaw;
    setAvatarUrl(cachedRaw);
    avatarSyncKeyRef.current += 1;
    setAvatarSyncKey(avatarSyncKeyRef.current);
  }, [authUserId]);

  /**
   * 界面发送出去的会话队列（FIFO）：服务端帧不带 task_id/session_id，
   * 用「谁发的这条任务」反查会话，绝不按当前选中项改写别的会话行。
   */
  const pendingSendsRef = useRef<Array<{ sessionId: string; taskId: string; at: number }>>([]);
  /** 会话 → 该会话最后一条结果气泡的消息 id（后续步骤/重试就地更新这条，不刷屏） */
  const replyMsgIdsRef = useRef<Record<string, number>>({});
  const capsRefreshedRef = useRef(false);
  const channelAliveRef = useRef(true);
  const toastTimerRef = useRef<number | null>(null);
  /** 首次发送时给一次「后端未接入」的说明气泡，避免每次都说一遍 */
  const stubNoticedRef = useRef(false);
  /** 正在创建中的新会话 Promise：拿到服务端真实 id 前，发送入口等待它，避免误发到旧会话或再建一条 */
  const creatingChatRef = useRef<Promise<string | null> | null>(null);

  const toast = useCallback((message: string) => {
    setToastMsg(message);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMsg(""), 1800);
  }, []);

  const pushLog = useCallback((level: LogLevel, message: string) => {
    const entry: LogEntry = { id: ++logSeq, at: stamp(), level, message };
    setLogs((prev) => (prev.length > 500 ? [...prev.slice(-400), entry] : [...prev, entry]));
    const line = `${isoNow()} [${level.toUpperCase()}] ${message}`;
    // eslint-disable-next-line no-console
    console.log(line);
    if (IS_TAURI) void invoke("write_log", { line }).catch(() => undefined);
  }, []);

  /**
   * 领一次发送权：成功后必须调用 releaseSend 释放（放在请求的 finally 里）。
   * 被拦下的情况两种：上一条还在飞（inFlight），或同一会话 800ms 内重复触发。
   * 两种都不建任务、不追加气泡，只留一行 [send] 日志便于取证。
   */
  const claimSend = (key: string): boolean => {
    const now = Date.now();
    const gate = sendGateRef.current;
    if (gate.inFlight) {
      pushLog("warn", `[send] 重复触发被拦下：上一条请求未返回（会话 ${key}）`);
      return false;
    }
    if (gate.sessionId === key && now - gate.at < 800) {
      pushLog("warn", `[send] 重复触发被拦下：会话 ${key} 距上次发送 ${now - gate.at}ms（<800ms）`);
      return false;
    }
    sendGateRef.current = { sessionId: key, at: now, inFlight: true };
    return true;
  };

  const releaseSend = (key: string) => {
    sendGateRef.current = { sessionId: key, at: Date.now(), inFlight: false };
  };

  /* ---------------- 初始化：本地身份 / 主机名 / 自启 ---------------- */
  useEffect(() => {
    let alive = true;
    (async () => {
      if (!IS_TAURI) {
        pushLog("warn", "浏览器预览模式：跳过本地身份、主机名与开机自启读取");
        return;
      }
      try {
        const [name, path, ident] = await Promise.all([hostName(), invoke<string>("identity_path"), loadIdentity()]);
        if (!alive) return;
        setHost(name);
        setIdentityFile(path);
        if (ident) {
          setIdentity(ident);
          setDeviceId(ident.device_id);
          pushLog("info", `读取到本地 device_token（device_id=${ident.device_id}，注册于 ${ident.registered_at}）`);
        } else {
          pushLog("info", `本地无 device_token，需要登录并注册（身份文件：${path}）`);
        }
      } catch (err) {
        if (alive) setFatal(`初始化失败：${String(err)}`);
      }
      try {
        const enabled = await autostartIsEnabled();
        if (alive) setAutostart(enabled);
      } catch {
        if (alive) setAutostart(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, [pushLog]);

  /* ---------------- 通道（只创建一次） ---------------- */
  useEffect(() => {
    channelAliveRef.current = true;
    const channel = new AgentChannel({
      onState: (state, detail) => {
        // 卸载时 stop() 也会回调 stopped，别把「界面卸载」写进界面
        if (!channelAliveRef.current) return;
        setConnState(state);
        setStateDetail(detail ?? "");
      },
      onRegistered: (id) => {
        if (!channelAliveRef.current) return;
        setDeviceId(id);
      },
      onToolCall: (msg: ToolCallMessage, taskId: string) => {
        const startedAt = Date.now();
        const owner = tasksRef.current.find((t) => t.id === activeIdRef.current);
        const steps: TaskStep[] = [
          { label: "收到指令", state: "done" },
          { label: `执行 ${msg.tool}`, state: "running" },
        ];
        /** 把这一步落到指定会话上（只改这一行；会话表里其它行的 steps/状态一律不动） */
        const bindRun = (sessionId: string) => {
          runOwnerRef.current[msg.msg_id] = sessionId;
          runOwnerRef.current[taskId] = sessionId;
          setTasks((prev) =>
            prev.map((t) =>
              t.id !== sessionId
                ? t
                : {
                    ...t,
                    runId: taskId,
                    tool: msg.tool,
                    status: "running",
                    startedAt,
                    args: prettyData(msg.args ?? {}),
                    output: "",
                    elapsedMs: undefined,
                    steps,
                    lastTaskId: t.lastTaskId || taskId,
                    lastInstruction: t.lastInstruction || instructionOf(msg),
                  }
            )
          );
        };
        // 1) 界面发送出去的会话优先按「谁发的」反查，不看当前选中项
        pendingSendsRef.current = pendingSendsRef.current.filter((p) => Date.now() - p.at < 120_000);
        const sent = pendingSendsRef.current[0];
        pushLog(
          "info",
          `[bind] msg_id=${msg.msg_id} queue=${pendingSendsRef.current.length} 队首=${sent ? sent.sessionId : "空"} 当前选中=${activeIdRef.current}`
        );
        if (sent) {
          bindRun(sent.sessionId);
          return;
        }
        // 2) 本次重试标记的会话：重试后的步骤帧只落在那个会话上
        const pending = retryPendingRef.current;
        if (pending && pending.expires > Date.now()) {
          const target = tasksRef.current.find((t) => t.id === pending.sessionId);
          if (target) {
            bindRun(target.id);
            return;
          }
        }
        // 3) 子会话里收到的任务就地跑在该子会话上：独立运行、独立停止，不另起一条主会话
        if (owner && owner.parentId) {
          bindRun(owner.id);
          return;
        }
        const task: TaskItem = {
          id: msg.msg_id,
          runId: taskId,
          tool: msg.tool,
          title: msg.tool,
          status: "running",
          parentId: null,
          workspaceId: msg.msg_id,
          startedAt,
          args: prettyData(msg.args ?? {}),
          output: "",
          steps,
        };
        setTasks((prev) => [task, ...prev].slice(0, 50));
        setActiveTaskId(msg.msg_id);
      },
      onToolResult: (msg: ToolResultMessage) => {
        const runOwner = runOwnerRef.current[msg.msg_id];
        const pending = retryPendingRef.current;
        if (pending && (pending.sessionId === msg.msg_id || pending.sessionId === runOwner)) {
          retryPendingRef.current = null;
        }
        // 界面发送的任务：结果写回「发起它的那个会话」的回复区，并把该会话移出「进行中」
        if (runOwner) {
          const text = replyTextOf(msg);
          setMessagesBySession((all) => {
            const list = all[runOwner] ?? [];
            const existing = replyMsgIdsRef.current[runOwner];
            // 取消只留一条提示：在途那步被杀 + 后续步骤跳过会连来多条 canceled
            if (
              msg.status === "canceled" &&
              list.some((m) => m.id === existing && m.text.includes("任务已取消"))
            ) {
              return all;
            }
            if (existing && list.some((m) => m.id === existing)) {
              // 同一任务的多步：在同一条气泡里换行追加，不丢前面几步的正文
              return {
                ...all,
                [runOwner]: list.map((m) =>
                  m.id === existing
                    ? { ...m, text: m.text.includes(text) ? m.text : `${m.text}\n\n${text}`, at: Date.now() }
                    : m
                ),
              };
            }
            const id = ++msgSeq;
            replyMsgIdsRef.current[runOwner] = id;
            return { ...all, [runOwner]: [...list, { id, role: "ai", text, at: Date.now() }] };
          });
          // 不在这里摘发送队列：一个任务可能有多步，后续步骤帧还要靠它反查会话；由 TTL 收敛
        }
        setTasks((prev) =>
          prev.map((t) =>
            t.id !== msg.msg_id && t.id !== runOwner
              ? t
              : {
                  ...t,
                  status: msg.status === "ok" ? "ok" : msg.status === "canceled" ? "canceled" : "error",
                  elapsedMs: msg.elapsed_ms,
                  output: prettyData(msg.data),
                  steps: [
                    { label: "收到指令", state: "done" },
                    {
                      label: msg.status === "canceled" ? `跳过 ${t.tool}` : `执行 ${t.tool}`,
                      state: msg.status === "ok" ? "done" : "fail",
                    },
                    {
                      label: "回传结果",
                      state: msg.status === "ok" ? "done" : "fail",
                      note:
                        msg.status === "canceled"
                          ? "已取消，本步未执行"
                          : `耗时 ${msg.elapsed_ms} ms`,
                    },
                  ],
                }
          )
        );
        const localArtifacts = extractLocalArtifacts(msg);
        if (localArtifacts.length) {
          const ownerSid = runOwner || activeTaskIdRef.current || "";
          const holderId = identityRef.current?.device_id || "local";
          const holderName = identityRef.current?.display_name || hostRef.current || "本机";
          const now = Date.now();
          updateArtifacts((prev) => {
            const next = [...prev];
            for (const f of localArtifacts) {
              const idx = next.findIndex((x) => x.sessionId === ownerSid && x.path === f.path);
              if (idx >= 0) {
                next[idx] = { ...next[idx], name: f.name, size: f.size || next[idx].size, at: now, missing: false };
              } else {
                next.unshift({
                  id: `art_${now}_${Math.random().toString(36).slice(2, 8)}`,
                  name: f.name,
                  size: f.size,
                  at: now,
                  sessionId: ownerSid,
                  path: f.path,
                  deviceId: holderId,
                  deviceName: holderName,
                  missing: false,
                });
              }
            }
            return next;
          });
          pushLog("ok", `检测到本地产物 ${localArtifacts.map((f) => f.name).join("、")}（默认仅保存在来源电脑）`);
        }
      },
      onHeartbeatAck: (ts) => setHbAck(ts),
      onLog: (level, message) => pushLog(level, message),
    });
    channelRef.current = channel;
    return () => {
      channelAliveRef.current = false;
      channel.stop("界面卸载");
    };
  }, [pushLog, updateArtifacts]);

  /* ---------------- 启动接管：先 register 换新 token，再用新 token 建通道 ----------------
     原先是「先拿盘上 token 建通道、再并行 register 换新 token」，新 token 只落盘不回灌通道，
     于是每启动一次就消耗一个旧 token、生产一个新 token（盘上越新、通道越旧）。
     这里把顺序反过来，register 结束才建通道；register 失败才退回盘上 token。 */
  useEffect(() => {
    const channel = channelRef.current;
    const ident = identity;
    if (!username || !password) return;
    if (!channel || !ident?.device_token) return;
    if (autoStartedRef.current === ident.device_id) return;
    autoStartedRef.current = ident.device_id;

    void (async () => {
      let token = ident.device_token;
      if (IS_TAURI && !capsRefreshedRef.current) {
        capsRefreshedRef.current = true;
        try {
          pushLog("info", `启动接管：先以 device_id=${ident.device_id} register 换取最新 device_token`);
          const ut = await login(username, password);
          const fresh = await doRegister(ut.token, ident.device_id);
          if (fresh) {
            token = fresh;
            pushLog("info", "启动接管：register 完成，改用最新 device_token 建通道");
          } else {
            pushLog("warn", "启动接管：register 未返回新 token，沿用盘上 device_token 建通道");
          }
        } catch (err) {
          pushLog("warn", `启动接管：register 失败，沿用盘上 device_token 建通道：${String(err)}`);
        }
      }
      pushLog("info", `启动连接 device_id=${ident.device_id}（无需手动点「连接」）`);
      channel.start(token);
    })();
    // doRegister 在每次渲染里都是新引用，故意不放进依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity, pushLog, username, password]);

  /* ---------------- 设备列表：走真实 /api/v1/devices ---------------- */
  useEffect(() => {
    let alive = true;
    if (!username || !password) {
      setDevicesNote("未登录，无法读取设备列表");
      return;
    }
    // 预览参数：?devices=none 用来看「拿不到服务端数据」时的空态，不造假数据
    if (PARAMS.get("devices") === "none") {
      setDevicesNote("未连接服务端，登录后可看到设备");
      return;
    }
    setDevicesNote("设备列表读取中…");
    (async () => {
      try {
        const auth = await login(username, password);
        const list = await listDevices(auth.token);
        if (!alive) return;
        const execDevices = list.devices.filter(isExecutableDevice);
        setDevices(execDevices);
        setDevicesLoaded(true);
        const uid = String(auth.user_id || username || "").trim();
        setAccountName(uid || auth.user_id || username);
        if (uid) {
          authUserIdRef.current = uid;
          setAuthUserId((prev) => (prev === uid ? prev : uid));
        }
        setDevicesNote(execDevices.length ? "" : "服务端暂无设备，先在设置里登录并注册本机。");
        pushLog("ok", `设备列表已同步：${execDevices.length} 台可执行设备（已过滤手机等非执行设备 ${list.devices.length - execDevices.length} 台，${SERVER_HTTP_BASE}）`);
      } catch (err) {
        if (!alive) return;
        setDevicesNote(`设备列表读取失败：${String(err)}`);
        pushLog("warn", `设备列表读取失败：${String(err)}`);
      }
    })();
    return () => {
      alive = false;
    };
    // 凭据就绪后拉一次（挂载时凭据还是空，靠 username/password 变化再触发）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [username, password]);

  /** 登录用户确定后加载该用户的设备偏好；旧版全局 key 首次迁移到当前用户命名空间 */
  useEffect(() => {
    if (!authUserId) return;
    try {
      const scoped = readDevicePref(authUserId);
      if (window.localStorage.getItem(devicePrefUserKey(authUserId)) === null) {
        writeDevicePref(scoped, authUserId);
      }
      activeDeviceRef.current = scoped;
      setActiveDeviceId((prev) => (prev === scoped ? prev : scoped));
    } catch {
      /* ignore */
    }
  }, [authUserId]);

  /** 设备列表成功加载后校验本地选中的设备是否仍属于当前账号；已删除/失效设备回退到本机或对话 */
  useEffect(() => {
    if (!devicesLoaded) return;
    const candidate = activeDeviceRef.current || DIRECT_CHAT_DEVICE_ID;
    if (!candidate || candidate === DIRECT_CHAT_DEVICE_ID) return;
    if (devices.some((d) => d.device_id === candidate)) return;
    const localId = identity?.device_id || "";
    const fallback =
      localId && devices.some((d) => d.device_id === localId) ? localId : DIRECT_CHAT_DEVICE_ID;
    activeDeviceRef.current = fallback;
    setActiveDeviceId(fallback);
    writeDevicePref(fallback, authUserIdRef.current || authUserId);
    pushLog(
      "warn",
      `本地选中的设备 ${candidate} 已不在当前账号设备列表中，已回退为 ${fallback === DIRECT_CHAT_DEVICE_ID ? "对话" : fallback}`
    );
  }, [devicesLoaded, devices, identity, authUserId]);

  /** 打开设备选择弹层时重新拉取真实设备列表，刷新在线态/新增设备并展示真实失败原因 */
  useEffect(() => {
    if (sheet !== "device") return;
    let alive = true;
    if (!username || !password) {
      setDevicesNote("未登录，无法读取设备列表");
      return;
    }
    void (async () => {
      try {
        const auth = await login(username, password);
        const list = await listDevices(auth.token);
        if (!alive) return;
        const execDevices = list.devices.filter(isExecutableDevice);
        setDevices(execDevices);
        setDevicesLoaded(true);
        setDevicesNote(execDevices.length ? "" : "服务端暂无设备，先在设置里登录并注册本机。");
        pushLog("ok", `设备列表已刷新：${execDevices.length} 台可执行设备（已过滤手机等非执行设备 ${list.devices.length - execDevices.length} 台）`);
      } catch (err) {
        if (!alive) return;
        setDevicesNote(`设备列表读取失败：${String(err)}`);
        pushLog("warn", `刷新设备列表失败：${String(err)}`);
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheet, username, password]);

  /* ---------------- 当前套餐：GET /api/v1/subscription，失败显示 —，不写死 ---------------- */
  useEffect(() => {
    let alive = true;
    if (!username || !password) return;
    setPlanName("—");
    void (async () => {
      try {
        const auth = await login(username, password);
        const sub = await getSubscription(auth.token);
        if (!alive) return;
        const direct = [sub?.plan_name, sub?.name, sub?.plan]
          .map((v) => (typeof v === "string" ? v.trim() : ""))
          .find(Boolean);
        if (direct) {
          setPlanName(direct);
          return;
        }
        const planId = typeof sub?.plan_id === "string" ? sub.plan_id.trim() : "";
        if (!planId) {
          setPlanName("—");
          return;
        }
        // 接口只返回 plan_id 时，对照 /api/v1/plans 解析真实套餐名；仍然拿不到就保留真实 plan_id
        try {
          const planRes = await listPlans(auth.token);
          if (!alive) return;
          const hit = (Array.isArray(planRes?.plans) ? planRes.plans : []).find(
            (p) => p && typeof p.id === "string" && p.id === planId
          );
          const hitName = hit && typeof hit.name === "string" ? hit.name.trim() : "";
          setPlanName(hitName || planId);
        } catch {
          if (alive) setPlanName(planId);
        }
      } catch (err) {
        if (!alive) return;
        setPlanName("—");
        pushLog("warn", `套餐读取失败：${String(err)}`);
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [username, password]);

  /* ---------------- 面板开合：三块互斥；Esc 依次关设置、关面板 ---------------- */
  const openSheet = (kind: SheetKind) => {
    // 打开底部弹层前先收起模型/推理浮层，避免旧浮层 scrim 或菜单残留遮挡/串层
    setModelOpen(false);
    setReasoningOpen(false);
    setSheet((cur) => (cur === kind ? null : kind));
  };
  const closeSheet = () => setSheet(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (settingsOpen) {
        setSettingsOpen(false);
        return;
      }
      if (sheet) {
        setSheet(null);
        return;
      }
      if (editingTitle) cancelTitleEdit();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen, sheet, editingTitle]);

  /* ---------------- 会话标题：单击标题/铅笔进入编辑；Enter 提交、Esc 取消、失焦保存 ---------------- */
  const startTitleEdit = () => {
    if (activeTaskId === "casual") return;
    titleCancelRef.current = false;
    titleEditingRef.current = true;
    setTitleDraft(activeTitle);
    setEditingTitle(true);
  };
  const cancelTitleEdit = () => {
    titleCancelRef.current = true;
    titleEditingRef.current = false;
    setEditingTitle(false);
    setTitleDraft("");
    // 把取消标记留到微任务之后再清，确保同一次 Esc 引发的 blur 不提交
    window.setTimeout(() => { titleCancelRef.current = false; }, 0);
  };
  const commitTitle = () => {
    if (!titleEditingRef.current) return;
    titleEditingRef.current = false;
    if (titleCancelRef.current) {
      titleCancelRef.current = false;
      return;
    }
    const next = titleDraft.trim();
    setEditingTitle(false);
    if (!next || next === activeTitle) return;
    const row = serverSessions[activeTaskId];
    if (activeTaskId === "casual" || row?.is_system === true || row?.is_system === 1) {
      pushLog("warn", "系统会话不允许改名");
      toast("系统会话不允许改名");
      return;
    }
    // 不做乐观改写：PATCH 成功后 patchSessionAndRefresh 同步 serverSessions + tasks，失败则 toast 并保持/恢复原标题
    void patchSessionAndRefresh(activeTaskId, { title: next });
  };

  /** 切换会话时立即退出标题编辑，避免把上一会话草稿留在新会话输入框里 */
  useEffect(() => {
    titleEditingRef.current = false;
    titleCancelRef.current = false;
    setEditingTitle(false);
    setTitleDraft("");
  }, [activeTaskId]);

  /* ---------------- 父子会话：只认服务端 parent_id（POST / PATCH / GET 列表为准，不造本地假会话） ---------------- */
  /** 新建子会话请求在途锁：避免双击重复 POST 出两条子会话 */
  const creatingSubRef = useRef(false);

  /**
   * 调用服务端创建真实会话（POST /api/v1/sessions），返回服务端行对应的会话项。
   * 子会话必须带 parent_id，且回包 parent_id 必须与请求一致，否则视为失败（不落本地、不假装成功）。
   */
  const createRealSession = async (title: string, parentId: string | null = null): Promise<TaskItem> => {
    const token = await ensureUserToken();
    const parent = parentId ? tasksRef.current.find((t) => t.id === parentId) ?? null : null;
    const parentRow = parentId ? serverSessionsRef.current[parentId] ?? serverSessions[parentId] ?? null : null;
    const parentWorkspaceId = parentId ? parentRow?.workspace_id ?? null : null;
    const row = await createSession(token, title, parentId, parentWorkspaceId);
    const sid = typeof row?.id === "string" ? row.id.trim() : "";
    if (!sid) throw new Error("POST /api/v1/sessions 未返回 session_id");
    if (parentId && row.parent_id !== parentId) {
      throw new Error(`服务端未保存父子关系（parent_id=${String(row.parent_id)}）`);
    }
    serverSessionsRef.current = { ...serverSessionsRef.current, [sid]: row };
    setServerSessions((prev) => ({ ...prev, [sid]: row }));
    const mapped = taskFromServerRow(row, row.workspace_id ?? parent?.workspaceId ?? sid);
    return {
      ...mapped,
      id: sid,
      runId: sid,
      title: row.title || title,
      parentId: row.parent_id ?? row.parent_session_id ?? null,
      workspaceId: row.workspace_id ?? parent?.workspaceId ?? sid,
      isSystem: false,
      updatedAt: row.updated_at ?? new Date().toISOString(),
    };
  };

  /* ---------------- 会话文件（严格单会话：只认当前会话服务端返回） ---------------- */
  const applySessionFiles = (sid: string, list: DataObjectInfo[]) => {
    sessionFilesSidRef.current = sid;
    sessionFilesRef.current = list;
    setSessionFilesSid(sid);
    setSessionFiles(list);
  };

  const clearSessionFilesState = () => {
    sessionFilesSidRef.current = "";
    sessionFilesRef.current = [];
    setSessionFilesSid("");
    setSessionFiles([]);
  };

  /** 切换 / 打开会话时重新拉取该会话已关联文件；同时清空上一个会话的临时选择，绝不沿用 */
  useEffect(() => {
    setSelectedFiles([]);
    clearSessionFilesState();
    const sid = activeTaskId;
    if (!isRealSessionId(sid)) return;
    let alive = true;
    void (async () => {
      try {
        const token = await ensureUserToken();
        const res = await listSessionFiles(token, sid);
        if (!alive || activeIdRef.current !== sid) return;
        const list = Array.isArray(res.files) ? res.files : [];
        applySessionFiles(sid, list);
        pushLog("info", `会话 ${sid} 已关联文件 ${list.length} 个（GET /api/v1/sessions/${sid}/files）`);
      } catch (err) {
        if (!alive) return;
        pushLog("warn", `读取会话 ${sid} 关联文件失败：${errTextOf(err)}`);
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTaskId]);

  const errTextOf = (err: unknown): string =>
    err instanceof Error ? err.message : String(err ?? "未知错误");

  /** 拉取指定会话（默认当前）文件并更新状态；返回服务端真实列表 */
  const refreshSessionFiles = async (sidArg?: string): Promise<DataObjectInfo[]> => {
    const sid = sidArg || activeIdRef.current;
    if (!isRealSessionId(sid)) return [];
    const token = await ensureUserToken();
    const res = await listSessionFiles(token, sid);
    const list = Array.isArray(res.files) ? res.files : [];
    if (sidArg || activeIdRef.current === sid) applySessionFiles(sid, list);
    return list;
  };

  /**
   * 把 data id 绑定到指定真实会话；409 等错误返回后端中文 message，不自动改绑、不假装成功。
   * 成功后刷新该会话文件列表（GET 为准）。
   */
  const bindDataIdsToSession = async (
    sid: string,
    dataIds: string[]
  ): Promise<{ ok: boolean; error?: string; files?: DataObjectInfo[] }> => {
    const ids = Array.from(new Set(dataIds.filter(Boolean)));
    if (ids.length === 0) {
      try {
        const list = await refreshSessionFiles(sid);
        return { ok: true, files: list };
      } catch (err) {
        return { ok: false, error: errTextOf(err) };
      }
    }
    try {
      const token = await ensureUserToken();
      await bindSessionFiles(token, sid, ids);
      let list: DataObjectInfo[];
      try {
        const res = await listSessionFiles(token, sid);
        list = Array.isArray(res.files) ? res.files : [];
      } catch {
        list = sessionFilesSidRef.current === sid ? sessionFilesRef.current : [];
      }
      applySessionFiles(sid, list);
      return { ok: true, files: list };
    } catch (err) {
      return { ok: false, error: errTextOf(err) };
    }
  };

  /** 从当前会话解绑文件；失败真实提示并抛出，不本地假移除 */
  const unbindSessionFileAndRefresh = async (sidArg: string, dataId: string): Promise<void> => {
    const sid = sidArg || activeIdRef.current;
    if (!isRealSessionId(sid)) return;
    try {
      const token = await ensureUserToken();
      await unbindSessionFile(token, sid, dataId);
      const list = await refreshSessionFiles(sid);
      setSelectedFiles((prev) => prev.filter((f) => f.id !== dataId));
      pushLog("ok", `已从会话 ${sid} 移除文件 ${dataId}（当前 ${list.length} 个）`);
      toast("已从本会话移除文件");
    } catch (err) {
      const msg = errTextOf(err);
      pushLog("error", `从会话 ${sid} 移除文件失败：${msg}`);
      toast(`移除失败：${msg}`);
      throw err;
    }
  };

  /** 文件弹层上传前确保存在真实会话：没有就新建（POST /sessions），失败返回 null 并真实提示 */
  const ensureSessionForFiles = async (titleHint = "新会话"): Promise<string | null> => {
    if (isRealSessionId(activeIdRef.current)) return activeIdRef.current;
    if (creatingChatRef.current) {
      const created = await creatingChatRef.current;
      return created || null;
    }
    try {
      const s = await createRealSession(titleHint, null);
      const sid = s.id;
      setTasks((prev) => (prev.some((t) => t.id === sid) ? prev : [s, ...prev]));
      setActiveTaskId(sid);
      setTitle(s.title);
      setMessagesBySession((all) => ({ ...all, [sid]: all[sid] ?? [] }));
      setModelBySession((prev) => (prev[""] ? { ...prev, [sid]: prev[""] } : prev));
      setReasoningBySession((prev) => (prev[""] ? { ...prev, [sid]: prev[""] } : prev));
      pushLog("ok", `为文件操作创建真实会话 ${sid}`);
      return sid;
    } catch (err) {
      const msg = errTextOf(err);
      setChatNote(`新建会话失败：${msg}`);
      pushLog("error", `文件操作前新建会话失败：${msg}`);
      toast(`新建会话失败：${msg}`);
      return null;
    }
  };

  /**
   * 新建会话（铅笔 / 左栏「新建会话」共用，对齐清单 §一）：
   * 点击即调用 POST /api/v1/sessions 拿真实 session_id → 设为当前会话并更新列表 →
   * 清空输入区 → 焦点落输入框。失败明确提示，不插入本地假会话；不弹改标题。
   */
  const startNewChat = () => {
    if (creatingChatRef.current) return;
    setSheet(null);
    setFeatureView(null);
    setMoreOpen(false);
    setEditingTitle(false);
    setModelOpen(false);
    setReasoningOpen(false);
    const promise = (async (): Promise<string | null> => {
      try {
        const s = await createRealSession("新会话", null);
        const sid = s.id;
        setTasks((prev) => (prev.some((t) => t.id === sid) ? prev : [s, ...prev]));
        setActiveTaskId(sid);
        setTitle(s.title);
        setInput("");
        setChatNote("");
        setEditingTitle(false);
        setMessagesBySession((all) => ({ ...all, [sid]: all[sid] ?? [] }));
        stubNoticedRef.current = false;
        setFocusToken((n) => n + 1);
        pushLog("ok", `新会话已创建 ${sid}（POST /api/v1/sessions，服务端真实 id）`);
        return sid;
      } catch (err) {
        setChatNote(`新建会话失败：${String(err)}`);
        pushLog("error", `新建会话失败，不创建本地假会话：${String(err)}`);
        toast("新建会话失败，请稍后重试");
        return null;
      } finally {
        creatingChatRef.current = null;
      }
    })();
    creatingChatRef.current = promise;
  };

  /** 主会话行尾 / 右栏「新建子会话」：必须 POST /api/v1/sessions 带 parent_id，服务端成功后才入列并选中 */
  const createSubSession = async (parentId: string) => {
    const pid = String(parentId ?? "").trim();
    // 1) 占位键 / 旧版本地假 id / casual / 直接对话：没有真实父会话，绝不新建普通会话
    if (!isRealSessionId(pid) || isLegacyLocalSessionId(pid)) {
      toast("请先选择或创建主会话后再新建子会话");
      pushLog("warn", `新建子会话被拒：当前没有真实主会话（active="${pid || "空"}"）`);
      return;
    }
    const parent = tasksRef.current.find((t) => t.id === pid) ?? null;
    const parentRow = serverSessionsRef.current[pid] ?? serverSessions[pid] ?? null;
    if (!parent && !parentRow) {
      toast("新建子会话失败：主会话不存在");
      pushLog("error", `新建子会话失败：父会话 ${pid} 不在已加载的真实会话列表`);
      return;
    }
    // 2) 系统会话（随手问）不是可挂子会话的主会话
    const isSystem = Boolean(parent?.isSystem) || parentRow?.is_system === true || parentRow?.is_system === 1;
    if (isSystem) {
      toast("请先选择或创建主会话后再新建子会话");
      pushLog("warn", `新建子会话被拒：${pid} 是系统会话（随手问），请选择主会话`);
      return;
    }
    // 3) 子会话下禁止再挂子会话；以服务端 parent_id / parent_session_id 与本地映射共同判定
    const existingParentId = parentRow?.parent_id ?? parentRow?.parent_session_id ?? parent?.parentId ?? null;
    if (existingParentId) {
      toast("子会话下不能再新建子会话，请选择主会话");
      pushLog("warn", `新建子会话被拒：${pid} 本身是子会话（parent_id=${existingParentId}）`);
      return;
    }
    if (creatingSubRef.current) return;
    creatingSubRef.current = true;
    try {
      setSheet(null);
      setFeatureView(null);
      setMoreOpen(false);
      const childCount = Math.max(
        tasksRef.current.filter((t) => t.parentId === pid).length,
        Number(parentRow?.children_count ?? 0) || 0
      );
      const title = `子会话 ${childCount + 1}`;
      setChatNote("");
      const s = await createRealSession(title, pid);
      setTasks((prev) => [s, ...prev.filter((t) => t.id !== s.id)]);
      setActiveTaskId(s.id);
      setTitle(s.title);
      setMessagesBySession((all) => ({ ...all, [s.id]: all[s.id] ?? [] }));
      // 新建子会话后自动展开父会话，保证新子行可见
      setExpandedParents((prev) => (prev.includes(pid) ? prev : [...prev, pid]));
      setFocusToken((n) => n + 1);
      pushLog(
        "ok",
        `新建子会话成功 ${s.id}，父会话 ${pid}（POST /api/v1/sessions parent_id 已持久化，workspace_id=${s.workspaceId}）`
      );
    } catch (err) {
      const msg = errTextOf(err);
      setChatNote(`新建子会话失败：${msg}`);
      pushLog("error", `新建子会话失败（父会话 ${pid}），不创建本地假会话：${msg}`);
      toast("新建子会话失败，请稍后重试");
      await pullSessions({ silent: true });
    } finally {
      creatingSubRef.current = false;
    }
  };

  /** 子会话行尾提升：必须 PATCH /api/v1/sessions/{id} { parent_id: null }，失败保持原父子关系并报错 */
  const promoteSubSession = async (id: string) => {
    const target = tasksRef.current.find((t) => t.id === id);
    if (!target) return;
    if (!target.parentId) {
      pushLog("info", `提升为主会话跳过：${id} 已经是主会话`);
      return;
    }
    const ok = await patchSessionAndRefresh(id, { parent_id: null });
    if (ok) pushLog("ok", `子会话 ${id} 已提升为主会话（PATCH parent_id=null 已持久化）`);
  };

  /** 折叠只影响这一组（默认收起，点一次展开），状态本地保存 */
  const toggleCollapse = (parentId: string) => {
    setExpandedParents((prev) =>
      prev.includes(parentId) ? prev.filter((id) => id !== parentId) : [...prev, parentId]
    );
  };

  /** 当前选中是子会话时自动展开其父会话，保证选中的子行在树里可见 */
  useEffect(() => {
    if (!activeTaskId) return;
    const active = tasks.find((t) => t.id === activeTaskId);
    const pid = active?.parentId;
    if (!pid) return;
    setExpandedParents((prev) => (prev.includes(pid) ? prev : [...prev, pid]));
  }, [activeTaskId, tasks]);

  /** 上方导航「随手问」：选中服务端 casual 会话（is_system=1，不新建、不改名、不删除） */
  const selectCasual = () => {
    setSheet(null);
    setFeatureView(null);
    setActiveTaskId("casual");
    setTitle("随手问");
    setMessagesBySession((all) => ({ ...all, casual: all["casual"] ?? [] }));
    stubNoticedRef.current = false;
    setFocusToken((n) => n + 1);
    pushLog("info", "选中系统会话 casual（随手问，is_system=1，不进会话列表）");
  };

  const selectSession = (id: string) => {
    const s = tasks.find((t) => t.id === id) ?? null;
    const row = serverSessions[id];
    setActiveTaskId(id);
    if (s) setTitle(s.title);
    else if (row?.title) setTitle(row.title);
    setFeatureView(null);
    setSheet(null);
  };

  /* ---------------- 运维动作 ---------------- */
  /** 注册/刷新设备；成功返回落盘的那一代 device_token（供调用方建通道用），失败或 id 不一致返回 null */
  const doRegister = async (token: string, reuseDeviceId: string | null = null): Promise<string | null> => {
    setBusy("register");
    try {
      const name = host || (await hostName());
      const env = await invoke<HostEnv>("host_env");
      pushLog("info", `注册设备 hostname=${env.hostname} os=${env.os} shell=${env.shell} ${env.shell_version}`);
      const res = await registerDevice(token, name, env, reuseDeviceId);
      pushLog("ok", `注册成功 device_id=${res.device_id}`);
      if (reuseDeviceId && res.device_id !== reuseDeviceId) {
        pushLog("warn", `服务端返回了新 device_id=${res.device_id}，与本地 ${reuseDeviceId} 不一致，丢弃并保持原身份`);
        return null;
      }
      const ident: DeviceIdentity = {
        device_id: res.device_id,
        device_token: res.device_token,
        display_name: name,
        server_base: SERVER_HTTP_BASE,
        registered_at: new Date().toISOString(),
      };
      await saveIdentity(ident);
      setIdentity(ident);
      setDeviceId(res.device_id);
      pushLog("ok", `device_token 已写入 ${identityFile}`);
      return res.device_token;
    } catch (err) {
      pushLog("error", `注册失败：${String(err)}`);
      return null;
    } finally {
      setBusy("");
    }
  };

  const handleLoginAndRegister = async () => {
    setBusy("login");
    pushLog("info", `登录 ${SERVER_HTTP_BASE} 用户=${username}`);
    try {
      const res = await login(username, password);
      pushLog("ok", `登录成功 user_id=${res.user_id} token=${res.token.slice(0, 12)}…`);
      setBusy("");
      await doRegister(res.token);
    } catch (err) {
      pushLog("error", `登录失败：${String(err)}`);
      setBusy("");
    }
  };

  const handleConnect = () => {
    const token = identity?.device_token;
    if (!token) {
      pushLog("warn", "本地没有 device_token，先登录并注册");
      toast("本地还没有身份，先在设置里登录并注册");
      return;
    }
    channelRef.current?.start(token);
  };

  const handleReconnect = () => {
    pushLog("info", "用户点击「重试」：重新连接通道");
    const token = identity?.device_token;
    if (!token) {
      toast("没有可用的 device_token");
      return;
    }
    channelRef.current?.start(token);
  };

  /** 取用户级 token（按会话重试要调 POST /api/v1/tasks），成功后缓存 */
  const ensureUserToken = async (): Promise<string> => {
    if (userTokenRef.current) return userTokenRef.current;
    const { username: u, password: p } = await demoCredentials();
    const res = await login(u, p);
    userTokenRef.current = res.token;
    const uid = String(res.user_id || u || "").trim();
    if (uid) {
      authUserIdRef.current = uid;
      setAuthUserId((prev) => (prev === uid ? prev : uid));
    }
    return res.token;
  };

  /** 统一写入头像状态 + 本地缓存 + 重置图片失败态；可选广播本地事件 */
  const applyAvatarValue = (
    nextRaw: string,
    opts?: { uid?: string; displayName?: string; reason?: string; publish?: "always" | "change"; logChange?: boolean }
  ) => {
    const raw = typeof nextRaw === "string" ? nextRaw.trim() : "";
    const uid = String(opts?.uid || authUserIdRef.current || authUserId || "default").trim() || "default";
    const prev = avatarUrlRef.current;
    const changed = prev !== raw;
    const prevCache = readProfileCache(uid);
    const nameChanged =
      opts?.displayName !== undefined &&
      Boolean(opts.displayName) &&
      opts.displayName !== (prevCache?.display_name ?? "");
    avatarUrlRef.current = raw;
    setAvatarUrl(raw);
    avatarSyncKeyRef.current += 1;
    setAvatarSyncKey(avatarSyncKeyRef.current);
    // 只在值变化/首次缓存时写 localStorage，避免 30s 轮询无意义刷新 updated_at
    if (changed || nameChanged || !prevCache) {
      if (opts?.displayName !== undefined) {
        writeProfileCache(uid, { display_name: opts.displayName, avatar_url: raw });
      } else {
        writeProfileCache(uid, { avatar_url: raw });
      }
    }
    const shouldPublish = opts?.publish === "always" || (opts?.publish === "change" && changed);
    if (shouldPublish && uid) publishAvatarChanged(uid, raw, avatarClientIdRef.current);
    if (opts?.logChange && changed) {
      const from = prev ? "原头像" : "默认头像";
      const to = raw ? "新头像" : "默认头像";
      pushLog("info", `${opts.reason || "头像同步"}：${from} → ${to}`);
    }
    return { uid, raw, changed };
  };

  /** 把 /auth/me 的权威结果同步到全局头像状态、所有头像位置与本地用户资料缓存 */
  const applyMeProfile = (me: AuthMeResponse, reason = "账号资料同步") => {
    const uid = String(me?.user_id || authUserIdRef.current || authUserId || "").trim();
    const raw = typeof me?.avatar_url === "string" ? me.avatar_url.trim() : "";
    if (uid) {
      profileLoadedUidRef.current = uid;
      authUserIdRef.current = uid;
      setAuthUserId((prev) => (prev === uid ? prev : uid));
    }
    return applyAvatarValue(raw, {
      uid: uid || "default",
      displayName: typeof me?.display_name === "string" ? me.display_name : "",
      reason,
      publish: "change",
      logChange: true,
    });
  };

  /** 本端上传/删除成功：更新所有头像位置与缓存，并广播本地事件给其它面/标签页 */
  const applyAvatarUrl = (nextRaw: string, reason: string) => {
    const uid = authUserIdRef.current || authUserId || "default";
    return applyAvatarValue(nextRaw, { uid, reason, publish: "always", logChange: false });
  };

  /**
   * 单飞 GET /auth/me：同一时刻只有一个请求。
   * force=true 用于启动/打开账号面板或设置（跳过 2s 合并）；coalesceMs=2000 用于 focus/可见性恢复合并。
   */
  const refreshMeProfile = (reason: string, opts?: { force?: boolean; coalesceMs?: number }): Promise<AuthMeResponse | null> => {
    if (avatarBusyRef.current) return Promise.resolve(null);
    const now = Date.now();
    if (!opts?.force && opts?.coalesceMs && now - meLastStartAtRef.current < opts.coalesceMs) {
      return Promise.resolve(null);
    }
    if (meInFlightRef.current) return meInFlightRef.current;
    const seq = ++meRequestSeqRef.current;
    meLastStartAtRef.current = now;
    const request = (async (): Promise<AuthMeResponse | null> => {
      try {
        const token = await ensureUserToken();
        const me = await getMe(token);
        if (seq !== meRequestSeqRef.current || avatarBusyRef.current) return null;
        const { uid, raw } = applyMeProfile(me, reason);
        if (reason === "启动") {
          pushLog("info", `账号资料已同步：${uid || "当前账号"}${raw ? "（已设置头像）" : "（默认头像）"}`);
        }
        return me;
      } catch (err) {
        if (seq === meRequestSeqRef.current) {
          pushLog("warn", `账号资料同步失败（${reason}），保留当前头像并稍后重试：${String(err)}`);
        }
        return null;
      }
    })();
    meInFlightRef.current = request;
    void request.then(() => {
      if (meInFlightRef.current === request) meInFlightRef.current = null;
    });
    return request;
  };

  /** 启动读取 GET /api/v1/auth/me（缓存只做首屏秒显，服务端结果必须覆盖） */
  useEffect(() => {
    void refreshMeProfile("启动", { force: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 每次打开账号面板 / 设置账号区强制刷新一次 /auth/me，同步其它端刚改过的头像 */
  useEffect(() => {
    if (sheet !== "account" && !settingsOpen) return;
    void refreshMeProfile(sheet === "account" ? "打开账号面板" : "打开设置账号区", { force: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheet, settingsOpen]);

  /** 焦点/可见性恢复刷新（2s 合并）+ 可见时 30s 单飞轮询（隐藏暂停） */
  useEffect(() => {
    const isVisible = () => document.visibilityState !== "hidden";
    let pollTimer: number | null = null;

    const stopPolling = () => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
    };
    const startPolling = () => {
      if (pollTimer !== null) return;
      pollTimer = window.setInterval(() => {
        if (document.visibilityState === "visible") {
          void refreshMeProfile("30s 可见轮询");
        }
      }, 30_000);
    };
    const refreshOnResume = (reason: string) => {
      if (!isVisible()) return;
      void refreshMeProfile(reason, { coalesceMs: 2000 });
    };
    const onFocus = () => refreshOnResume("窗口 focus 恢复");
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        refreshOnResume("页面恢复可见");
        startPolling();
      } else {
        stopPolling();
      }
    };
    const onPageShow = () => refreshOnResume("pageshow 恢复");

    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pageshow", onPageShow);
    if (isVisible()) startPolling();
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pageshow", onPageShow);
      stopPolling();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 同浏览器其它标签页/窗口头像变更（BroadcastChannel + localStorage + 自定义事件） */
  useEffect(() => {
    return subscribeAvatarChanged((payload) => {
      if (!payload || !payload.user_id) return;
      if (payload.source && payload.source === avatarClientIdRef.current) return;
      const currentUid = authUserIdRef.current;
      if (!currentUid || payload.user_id !== currentUid) return;
      const raw = typeof payload.avatar_url === "string" ? payload.avatar_url.trim() : "";
      applyAvatarValue(raw, { uid: payload.user_id, reason: "本地事件同步", publish: "change", logChange: true });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 更换头像：POST /api/v1/auth/me/avatar（multipart file），成功后同步全局状态与缓存 */
  const handleUploadAvatar = async (file: File): Promise<AvatarActionResult> => {
    const invalid = validateAvatarFile(file);
    if (invalid) return { ok: false, error: invalid };
    if (avatarBusyRef.current) return { ok: false, error: "头像正在处理中，请稍候" };
    avatarBusyRef.current = true;
    meRequestSeqRef.current += 1;
    setAvatarBusy("uploading");
    try {
      const token = await ensureUserToken();
      const res = await uploadAvatar(token, file);
      if (typeof res?.avatar_url !== "string") {
        return { ok: false, error: "服务端响应异常，请稍后重试" };
      }
      const next = res.avatar_url.trim();
      if (!next) return { ok: false, error: "服务端未返回头像地址，请稍后重试" };
      applyAvatarUrl(next, "头像上传成功");
      pushLog("ok", `头像已更新：${next}`);
      toast("头像已更新");
      return { ok: true };
    } catch (err) {
      const msg = avatarErrorText(err);
      pushLog("error", `头像上传失败：${msg}`);
      return { ok: false, error: msg };
    } finally {
      avatarBusyRef.current = false;
      setAvatarBusy("");
    }
  };

  /** 恢复默认头像：DELETE /api/v1/auth/me/avatar，成功后清空所有头像位置 */
  const handleDeleteAvatar = async (): Promise<AvatarActionResult> => {
    if (avatarBusyRef.current) return { ok: false, error: "头像正在处理中，请稍候" };
    avatarBusyRef.current = true;
    meRequestSeqRef.current += 1;
    setAvatarBusy("deleting");
    try {
      const token = await ensureUserToken();
      const res = await deleteAvatar(token);
      if (typeof res?.avatar_url !== "string") {
        return { ok: false, error: "服务端响应异常，请稍后重试" };
      }
      const next = res.avatar_url.trim();
      applyAvatarUrl(next, "恢复默认头像");
      pushLog("ok", next ? `头像已更新：${next}` : "已恢复默认头像");
      toast("已恢复默认头像");
      return { ok: true };
    } catch (err) {
      const msg = avatarErrorText(err);
      pushLog("error", `恢复默认头像失败：${msg}`);
      return { ok: false, error: msg };
    } finally {
      avatarBusyRef.current = false;
      setAvatarBusy("");
    }
  };

  /* ---------------- 模型清单：接口 404/超时就静默用内置三档，不报错 ---------------- */
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const token = await ensureUserToken();
        const res = await listModels(token);
        const list = Array.isArray(res?.models) ? res.models : [];
        const valid = list.filter((m) => m && typeof m.id === "string" && m.id.trim() !== "");
        if (alive && valid.length > 0) {
          setModels(
            valid.map((m) => ({
              ...m,
              id: m.id,
              name: m.name || m.id,
              default: m.default === true,
            }))
          );
        }
      } catch {
        /* 404 / 超时 / 网络异常：保持内置三档，不弹错误、不打断使用 */
      }
    })();
    return () => {
      alive = false;
    };
    // 只在挂载时试一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 新会话默认模型：服务端 default 优先，否则清单第一档 */
  const defaultModelId = (models.find((m) => m.default) ?? models[0] ?? BUILTIN_MODELS[0]).id;
  /** 取某会话的模型；没有记录就用默认（新会话即默认） */
  const modelIdOf = (sessionId: string): string => modelBySession[sessionId] ?? defaultModelId;
  /** 当前会话生效的模型（胶囊文案与发送字段都用它） */
  const activeModelId = modelIdOf(activeTaskId);
  const activeModelName = models.find((m) => m.id === activeModelId)?.name ?? activeModelId;
  /** 取某会话的推理强度；没有记录就用默认 medium */
  const reasoningIdOf = (sessionId: string): ReasoningEffort => reasoningBySession[sessionId] ?? "medium";
  const activeReasoning = reasoningIdOf(activeTaskId);
  /** 选模型：只写当前会话这一键，立即落盘并关浮层 */
  const pickModel = (id: string) => {
    const key = activeTaskId;
    setModelBySession((prev) => ({ ...prev, [key]: id }));
    setModelOpen(false);
    setReasoningOpen(false);
    pushLog("info", `模型切换：会话 ${key || "（未新建会话）"} → ${id}`);
  };
  /** 选推理强度：只写当前会话这一键，与模型/设备选择器互斥弹层 */
  const pickReasoning = (id: ReasoningEffort) => {
    const key = activeTaskId;
    setReasoningBySession((prev) => ({ ...prev, [key]: id }));
    setReasoningOpen(false);
    setModelOpen(false);
    pushLog("info", `推理强度切换：会话 ${key || "（未新建会话）"} → ${id}（${REASONING_LABELS[id]}）`);
  };
  const toggleModel = () => {
    setReasoningOpen(false);
    setModelOpen((v) => !v);
  };
  const toggleReasoning = () => {
    setModelOpen(false);
    setReasoningOpen((v) => !v);
  };

  /**
   * 按会话重发一条任务：只改这一个会话行（runId / running / 时间 / steps），
   * 其它会话（主会话、别的子会话）的状态与 steps 一律不动。
   */
  const dispatchSessionTask = async (sessionId: string, instruction: string): Promise<string> => {
    const sendDeviceId = activeDeviceRef.current || DIRECT_CHAT_DEVICE_ID;
    if (sendDeviceId === DIRECT_CHAT_DEVICE_ID) {
      toast("当前为对话模式，不能执行电脑任务；请先切换设备。");
      pushLog("warn", "对话模式下禁止派发任务");
      throw new Error("对话模式不能执行电脑任务");
    }
    const token = await ensureUserToken();
    const res = await createTask(token, {
      instruction,
      device_id: sendDeviceId || undefined,
      // 按会话真实归属下发：始终带 session_id，服务端据此定位父子会话与上下文，绝不发成无归属任务
      session_id: sessionId,
      model: modelIdOf(sessionId),
      reasoning_effort: reasoningIdOf(sessionId),
    });
    runOwnerRef.current[res.task_id] = sessionId;
    retryPendingRef.current = { sessionId, expires: Date.now() + 120_000 };
    const startedAt = Date.now();
    setTasks((prev) =>
      prev.map((t) =>
        t.id !== sessionId
          ? t
          : {
              ...t,
              runId: res.task_id,
              status: "running",
              startedAt,
              elapsedMs: undefined,
              args: instruction,
              output: "",
              lastTaskId: res.task_id,
              lastInstruction: instruction,
              steps: [
                { label: "按会话重试", state: "done" },
                { label: "等待设备执行", state: "running" },
              ],
            }
      )
    );
    pushLog("ok", `按会话重试：${sessionId} 重新下发 task_id=${res.task_id}`);
    toast("已按该会话重新下发任务");
    return res.task_id;
  };

  /** 会话最近一次用户输入（没有下发记录时用它当 instruction 兜底） */
  const lastUserTextOf = (sessionId: string): string => {
    const list = messagesBySession[sessionId] ?? [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i].role === "user") return list[i].text.trim();
    }
    return "";
  };

  /**
   * 界面发送：POST 一条任务，带上本会话 session_id 与当前 device_id。
   * 服务端若不认 session_id（非 2xx），去掉该字段重发一次，本地仍按会话归属。
   */
  const dispatchChatTask = async (
    sessionId: string,
    instruction: string,
    modelOverride?: string,
    reasoningOverride?: ReasoningEffort,
    fileIds: string[] = []
  ): Promise<string> => {
    const sendDeviceId = activeDeviceRef.current || DIRECT_CHAT_DEVICE_ID;
    if (sendDeviceId === DIRECT_CHAT_DEVICE_ID) {
      toast("当前为对话模式，不能执行电脑任务；请先切换设备。");
      pushLog("warn", "对话模式下禁止派发任务");
      throw new Error("对话模式不能执行电脑任务");
    }
    const token = await ensureUserToken();
    // 新会话的首条任务：模型/推理强度还没写进按会话表，用调用方传来的继承值，避免落回默认档
    const modelForTask = modelOverride ?? modelIdOf(sessionId);
    const reasoningForTask = reasoningOverride ?? reasoningIdOf(sessionId);
    const fileField = fileIds.length > 0 ? { file_ids: fileIds } : {};
    let res;
    try {
      res = await createTask(token, {
        instruction,
        device_id: sendDeviceId || undefined,
        session_id: sessionId,
        model: modelForTask,
        reasoning_effort: reasoningForTask,
        ...fileField,
      });
    } catch (err) {
      // 409（文件已属于其他会话等业务冲突）与其他失败都原样报错；绝不剥掉 session_id 重发，
      // 否则子会话任务会变成无归属任务、丢掉 parent_id 上下文。
      pushLog("error", `带 session_id=${sessionId} 下发任务失败，不剥离归属重发：${errTextOf(err)}`);
      throw err;
    }
    runOwnerRef.current[res.task_id] = sessionId;
    // 预留位（taskId 为空）先占队列，避免服务端帧比 POST 回包更快时找不到归属
    const slot = pendingSendsRef.current.find((p) => p.sessionId === sessionId && p.taskId === "");
    if (slot) slot.taskId = res.task_id;
    else pendingSendsRef.current.unshift({ sessionId, taskId: res.task_id, at: Date.now() });
    setTasks((prev) =>
      prev.map((t) => (t.id === sessionId ? { ...t, runId: res.task_id, lastTaskId: res.task_id } : t))
    );
    pushLog("ok", `已下发任务 task_id=${res.task_id}，归属会话 ${sessionId}${tasksRef.current.find((t) => t.id === sessionId)?.parentId ? `（子会话，parent_id=${tasksRef.current.find((t) => t.id === sessionId)?.parentId}）` : ""}`);
    return res.task_id;
  };

  /**
   * 「重试」按会话工作：
   * 1. 该会话有最近一次任务记录（lastTaskId / lastInstruction）或至少有一条用户输入 → 按同一 instruction 重新下发，
   *    只把该会话置 running，其它会话状态不变；
   * 2. 完全没有任务记录的会话，才回落到原来的通道重连逻辑。
   */
  const retrySession = (sessionId: string) => {
    const target = tasksRef.current.find((t) => t.id === sessionId) ?? null;
    const instruction = (target?.lastInstruction ?? "").trim() || lastUserTextOf(sessionId);
    if (target && instruction) {
      pushLog(
        "info",
        `用户点击「重试」：会话 ${sessionId} 有最近一次任务（task_id=${target.lastTaskId ?? "未记录"}），按同一 instruction 重新下发`
      );
      void dispatchSessionTask(sessionId, instruction).catch((err) => {
        pushLog("error", `按会话重试失败：${String(err)}`);
        toast("按会话重试失败，详见日志");
      });
      return;
    }
    pushLog("info", "该会话没有任务记录，回落到通道重连");
    handleReconnect();
  };

  const handleDisconnect = () => {
    channelRef.current?.stop("用户点击停止");
    toast("已停止当前连接");
  };

  /** 任务级停止：置位取消标志并杀掉在途命令的进程树，本步立刻返回 canceled，后续步骤跳过 */
  const handleCancelTask = async (taskId: string) => {
    try {
      const ok = await invoke<boolean>("cancel_task", { taskId });
      if (ok) {
        pushLog("warn", `已请求停止任务 ${taskId}：终止在途命令并跳过后续步骤`);
        toast("已停止：在途命令已终止");
      } else {
        pushLog("info", `任务 ${taskId} 已结束，无需停止`);
        toast("该任务已结束");
      }
    } catch (err) {
      pushLog("error", `停止任务失败：${String(err)}`);
      toast("停止失败，详见日志");
    }
  };

  const handleResetIdentity = async () => {
    await clearIdentity();
    setIdentity(null);
    setDeviceId("");
    channelRef.current?.stop("清除身份");
    pushLog("warn", "已清除本地 device_token，需要重新登录并注册");
  };

  /** 退出登录：只做前端登出（清本地 device_token + 停通道 + 打开登录入口），不调服务端接口 */
  const handleLogout = async () => {
    closeSheet();
    pushLog("warn", "用户点击「退出登录」：清除本地 device_token 并停止通道（仅前端登出）");
    await clearIdentity();
    setIdentity(null);
    setDeviceId("");
    const uid = authUserIdRef.current || authUserId;
    if (uid) clearProfileCache(uid);
    profileLoadedUidRef.current = "";
    meRequestSeqRef.current += 1;
    meInFlightRef.current = null;
    meLastStartAtRef.current = 0;
    userTokenRef.current = "";
    avatarUrlRef.current = "";
    setAvatarUrl("");
    avatarSyncKeyRef.current += 1;
    setAvatarSyncKey(avatarSyncKeyRef.current);
    setActiveDeviceId(DIRECT_CHAT_DEVICE_ID);
    writeDevicePref(DIRECT_CHAT_DEVICE_ID);
    channelRef.current?.stop("退出登录");
    setSettingsOpen(true);
    toast("已退出登录，请重新登录");
  };

  const handleAutostartToggle = async () => {
    const next = !(autostart ?? false);
    try {
      if (next) await autostartEnable();
      else await autostartDisable();
      const now = await autostartIsEnabled();
      setAutostart(now);
      pushLog("ok", `开机自启已${now ? "开启" : "关闭"}`);
    } catch (err) {
      pushLog("error", `切换开机自启失败：${String(err)}`);
    }
  };

  const copyLogs = async () => {
    const text = logs.map((l) => `${l.at} [${l.level}] ${l.message}`).join("\n");
    try {
      await navigator.clipboard.writeText(text);
      pushLog("ok", `已复制 ${logs.length} 条日志到剪贴板`);
    } catch (err) {
      pushLog("error", `复制失败：${String(err)}`);
    }
  };

  /** 把输入区的技能 / 插件上下文按约定拼进发送正文（技能 → 插件 → 原文）；文件改传 file_ids 由服务端读取 */
  const composeForSend = (raw: string): string =>
    composeComposerContent(raw, {
      skillNames: selectedSkills.map((s) => s.name),
      pluginNames: selectedPlugins.map((p) => p.name),
    });

  /** 发送成功进入请求流程后清空已选标签，并把用到的技能记入「最近使用」 */
  const resetComposerSelections = () => {
    const names = selectedSkills.map((s) => s.name).filter(Boolean);
    if (names.length > 0) {
      try {
        const rawPrev = window.localStorage.getItem(RECENT_SKILLS_KEY);
        const prev = rawPrev ? (JSON.parse(rawPrev) as unknown) : [];
        const prevList = Array.isArray(prev)
          ? prev.filter((x): x is string => typeof x === "string" && x.trim() !== "")
          : [];
        const next = [...names, ...prevList.filter((n) => !names.includes(n))].slice(0, 8);
        window.localStorage.setItem(RECENT_SKILLS_KEY, JSON.stringify(next));
      } catch {
        /* 本地记录失败不影响发送 */
      }
    }
    setSelectedSkills([]);
    setSelectedPlugins([]);
    setSelectedFiles([]);
  };

  /**
   * 发送：真下发一条任务（POST /api/v1/tasks），界面形态不变。
   * 用户这句话进本会话气泡；该会话置 running；结果由 ws 的 tool_result 写回同一会话。
   */
  const handleSend = async () => {
    const rawText = input.trim();
    if (rawText === "") return;
    // 技能 / 插件指令拼进任务 instruction（/run 任务同样生效）；文件改传 file_ids
    const text = composeForSend(rawText);
    const selectedFilesAtSend = [...selectedFiles];
    // 铅笔刚点下、服务端 session_id 还没回来时先等它，避免把首条消息误发到旧会话或再建一条
    let pendingSid = "";
    if (creatingChatRef.current) {
      const created = await creatingChatRef.current;
      if (!created) return;
      pendingSid = created;
    }
    // 发送闸门：同一动作只跑一次，锁在请求真正返回后释放
    const gateKey = pendingSid || activeTaskId || "__new__";
    if (!claimSend(gateKey)) return;
    // 没有当前会话（随手问）时先向服务端新建真实会话：任务必须带 session_id 才能落回会话行
    let sid = pendingSid || activeTaskId;
    // 新会话首条任务要用的模型（还没选会话时先挑的那档），下发时直接带上
    let modelOverride: string | undefined;
    let reasoningOverride: ReasoningEffort | undefined;
    if (!sid || (selectedFilesAtSend.length > 0 && !isRealSessionId(sid))) {
      let s: TaskItem;
      try {
        s = await createRealSession(rawText.slice(0, 16) || "新会话", null);
      } catch (err) {
        setChatNote(`新建会话失败：${errTextOf(err)}`);
        pushLog("error", `发送前新建会话失败，不创建本地假会话：${errTextOf(err)}`);
        toast("新建会话失败，请稍后重试");
        releaseSend(gateKey);
        return;
      }
      sid = s.id;
      // 还没选会话时先挑的模型/推理强度，随这条新会话一起生效
      modelOverride = modelBySession[""] ?? defaultModelId;
      setModelBySession((prev) => (prev[""] ? { ...prev, [sid]: prev[""] } : prev));
      reasoningOverride = reasoningBySession[""] ?? "medium";
      setReasoningBySession((prev) => (prev[""] ? { ...prev, [sid]: prev[""] } : prev));
      setTasks((prev) => (prev.some((t) => t.id === sid) ? prev : [s, ...prev]));
      setActiveTaskId(sid);
      setTitle(s.title);
      setMessagesBySession((all) => ({ ...all, [sid]: all[sid] ?? [] }));
    }
    // 先把本次新选文件真实绑定到当前会话；409 等失败展示后端中文错误并保留输入/选中标签，不绑定则不发送
    const boundBase = sessionFilesSidRef.current === sid ? sessionFilesRef.current : [];
    const pendingBindIds = selectedFilesAtSend
      .filter((f) => !boundBase.some((b) => b.id === f.id))
      .map((f) => f.id);
    let effectiveFiles = boundBase;
    if (pendingBindIds.length > 0) {
      const bind = await bindDataIdsToSession(sid, pendingBindIds);
      if (!bind.ok) {
        const msg = bind.error || "绑定文件失败";
        setChatNote(`发送失败：${msg}`);
        pushLog("error", `发送前绑定会话文件失败（会话 ${sid}）：${msg}`);
        toast(msg);
        setSelectedFiles(selectedFilesAtSend);
        releaseSend(gateKey);
        return;
      }
      effectiveFiles = bind.files ?? [];
    }
    const fileIds = Array.from(
      new Set([...effectiveFiles.map((f) => f.id), ...selectedFilesAtSend.map((f) => f.id)])
    );
    const at = Date.now();
    // 本地乐观消息带 clientMsgId：服务端回放同一条时按它/文本归并并补 message_id，绝不 push 新的
    const clientMsgId = newClientMsgId();
    setMessagesBySession((all) => {
      const localUser: ChatMsg & { clientId: string } = {
        id: ++msgSeq,
        role: "user",
        text,
        at,
        self: true,
        clientId: clientMsgId,
      };
      return { ...all, [sid]: [...(all[sid] ?? []), localUser] };
    });
    // 这条输入就是该会话最近一次指令：重试时原样重发，不借用别的会话的记录
    setTasks((prev) =>
      prev.map((t) =>
        t.id !== sid
          ? t
          : {
              ...t,
              status: "running",
              startedAt: at,
              elapsedMs: undefined,
              output: "",
              lastInstruction: text,
              steps: [
                { label: "发送指令", state: "done" },
                { label: "等待设备执行", state: "running" },
              ],
            }
      )
    );
    replyMsgIdsRef.current[sid] = 0;
    setInput("");
    resetComposerSelections();
    // 先占发送队列（taskId 留空），服务端帧可能比 POST 回包更早到，靠它按会话反查
    pendingSendsRef.current = pendingSendsRef.current.filter((p) => p.sessionId !== sid);
    pendingSendsRef.current.unshift({ sessionId: sid, taskId: "", at: Date.now() });
    pendingSendsRef.current = pendingSendsRef.current.slice(0, 5);
    void dispatchChatTask(sid, text, modelOverride, reasoningOverride, fileIds).catch((err) => {
      pendingSendsRef.current = pendingSendsRef.current.filter((p) => p.sessionId !== sid);
      const msg = errTextOf(err);
      pushLog("error", `发送失败：${msg}`);
      if (err instanceof ApiError && err.status === 409) {
        // 严格单会话：展示后端中文错误并恢复用户输入与已选标签，不假装成功
        setInput(rawText);
        setSelectedFiles(selectedFilesAtSend);
        setChatNote(`发送失败：${msg}`);
        toast(msg);
      } else {
        toast("发送失败，详见日志");
      }
      setTasks((prev) => prev.map((t) => (t.id === sid ? { ...t, status: "error" } : t)));
      setMessagesBySession((all) => ({
        ...all,
        [sid]: [
          ...(all[sid] ?? []),
          { id: ++msgSeq, role: "ai", text: `发送失败：${msg}`, at: Date.now() },
        ],
      }));
    }).finally(() => releaseSend(sid));
  };

  /* ---------------- 派生 ---------------- */
  const currentDeviceId = activeDeviceId || DIRECT_CHAT_DEVICE_ID;
  const isDirectChat = currentDeviceId === DIRECT_CHAT_DEVICE_ID;
  /**
   * 本机（identity.device_id 那台）的在线态以自己通道为准：/api/v1/devices 是启动时拉的快照，
   * 通道刚注册完时那里还写着 offline，直接用会让 chip 和账号面板显示「离线 · 通道已连接」。
   */
  const devicesView: DeviceInfo[] = devices.map((d) =>
    identity?.device_id && d.device_id === identity.device_id
      ? { ...d, status: connState === "online" ? "online" : "offline" }
      : d
  );
  const currentDevice = devicesView.find((d) => d.device_id === currentDeviceId) ?? null;
  /** 统一设备切换入口：同步 ref（发送立即生效）、写当前用户隔离偏好、离线设备给真实提示 */
  const selectDevice = (id: string) => {
    const normalized = id || DIRECT_CHAT_DEVICE_ID;
    activeDeviceRef.current = normalized;
    setActiveDeviceId(normalized);
    writeDevicePref(normalized, authUserIdRef.current || authUserId);
    const dev = devicesView.find((d) => d.device_id === normalized);
    if (normalized !== DIRECT_CHAT_DEVICE_ID && dev && dev.status !== "online") {
      toast(`已选择离线设备「${dev.display_name}」，任务会排队等待设备上线`);
      pushLog("warn", `选中离线设备 ${dev.display_name}（${normalized}），任务将排队等待上线`);
    } else {
      pushLog("info", `切换到设备 ${dev?.display_name || normalized}（${normalized}）`);
    }
  };
  /**
   * 产物卡片派生：三态一眼区分 —— 已存云端 > 文件不存在不可用 > 来源电脑离线 > 在线可下载。
   * 绝不在视图里暴露 path；卡片只拿文件名/来源设备/大小/时间。
   */
  const artifactHolderOnline = (a: ArtifactItem): boolean => {
    if (!a.deviceId || a.deviceId === "local") return connState === "online";
    if (identity?.device_id && a.deviceId === identity.device_id) return connState === "online";
    const d = devicesView.find((x) => x.device_id === a.deviceId);
    return d ? d.status === "online" : false;
  };
  const activeArtifactViews: ArtifactView[] = artifacts
    .filter((a) => a.sessionId === activeTaskId || !a.sessionId)
    .map((a) => {
      const online = artifactHolderOnline(a);
      const state: ArtifactVisualState = a.cloudId
        ? "cloud"
        : a.missing
          ? "missing"
          : online
            ? "online"
            : "offline";
      const deviceLabel =
        a.deviceName ||
        devicesView.find((d) => d.device_id === a.deviceId)?.display_name ||
        host ||
        "本机";
      return { ...a, state, deviceLabel, uploading: uploadingArtifactIds.includes(a.id) };
    });
  const markArtifactMissing = (id: string) => {
    updateArtifacts((prev) => prev.map((a) => (a.id === id ? { ...a, missing: true } : a)));
  };
  /** 点击产物卡片：云端从资料库下载；在线走设备直读直传；离线/不存在只给明确说明，不排队不重试 */
  const handleDownloadArtifact = async (a: ArtifactView) => {
    if (a.state === "cloud" && a.cloudId) {
      try {
        const token = await ensureUserToken();
        const { blob, filename } = await downloadDataObject(token, a.cloudId);
        const name = filename || a.name;
        triggerBlobDownload(blob, name);
        toast(`已从云端下载：${name}`);
        pushLog("ok", `云端下载产物 ${a.name}（${a.cloudId}）`);
      } catch (err) {
        toast(`云端下载失败：${errTextOf(err)}`);
        pushLog("error", `云端下载产物失败 ${a.name}：${errTextOf(err)}`);
      }
      return;
    }
    if (a.state === "missing") {
      toast(`文件「${a.name}」已不存在，无法下载`);
      pushLog("warn", `产物不可用：${a.name} 的文件已不存在`);
      return;
    }
    if (a.state === "offline") {
      toast(`文件所在电脑「${a.deviceLabel}」已离线，文件仍保存在该电脑上；请先让这台电脑上线再下载（不会排队，也不会自动重试）`);
      pushLog("warn", `产物离线：${a.name} 所在电脑 ${a.deviceLabel} 已离线，未排队未重试`);
      return;
    }
    if (!IS_TAURI || !a.path) {
      toast("当前环境不支持读取本机文件，请使用 PC 桌面端下载");
      return;
    }
    try {
      const st = await invoke<{ exists: boolean; is_file: boolean }>("artifact_stat", { path: a.path });
      if (!st.exists || !st.is_file) {
        markArtifactMissing(a.id);
        toast(`文件「${a.name}」已不存在，无法下载`);
        pushLog("warn", `产物不可用：${a.name} 的文件已不存在`);
        return;
      }
      const r = await invoke<{ name: string; size: number; mime: string; data: string }>("artifact_read", { path: a.path });
      triggerBlobDownload(base64ToBlob(r.data, r.mime), r.name || a.name);
      updateArtifacts((prev) =>
        prev.map((x) => (x.id === a.id ? { ...x, size: r.size || x.size, missing: false } : x))
      );
      toast(`已从电脑「${a.deviceLabel}」直接下载：${a.name}`);
      pushLog("ok", `设备直传下载产物 ${a.name}（来源 ${a.deviceLabel}）`);
    } catch (err) {
      const msg = errTextOf(err);
      if (/不存在|无法读取/.test(msg)) markArtifactMissing(a.id);
      toast(`下载失败：${msg}`);
      pushLog("error", `下载产物失败 ${a.name}：${msg}`);
    }
  };
  /** 手动上传到云端/资料库：默认关闭，只有点击才读本机文件上传一次；成功后永久标记「已存云端」 */
  const handleUploadArtifact = async (a: ArtifactView) => {
    const latest = artifactsRef.current.find((x) => x.id === a.id);
    if (a.cloudId || latest?.cloudId) {
      toast("该产物已存云端，无需重复上传");
      return;
    }
    if (uploadingArtifactRef.current.has(a.id)) return;
    if (a.state === "offline") {
      toast(`文件所在电脑「${a.deviceLabel}」已离线，无法上传到云端；请先让这台电脑上线后再手动上传`);
      pushLog("warn", `上传云端被拒：${a.name} 所在电脑 ${a.deviceLabel} 已离线`);
      return;
    }
    if (a.state === "missing") {
      toast(`文件「${a.name}」已不存在，无法上传到云端`);
      pushLog("warn", `上传云端被拒：${a.name} 的本地文件已不存在`);
      return;
    }
    if (!IS_TAURI || !a.path) {
      toast("当前环境不支持读取本机文件，请使用 PC 桌面端上传");
      return;
    }
    uploadingArtifactRef.current.add(a.id);
    setUploadingArtifactIds((prev) => (prev.includes(a.id) ? prev : [...prev, a.id]));
    try {
      const st = await invoke<{ exists: boolean; is_file: boolean }>("artifact_stat", { path: a.path });
      if (!st.exists || !st.is_file) {
        markArtifactMissing(a.id);
        throw new Error("文件已不存在");
      }
      const r = await invoke<{ name: string; size: number; mime: string; data: string }>("artifact_read", { path: a.path });
      const blob = base64ToBlob(r.data, r.mime);
      const file = new File([blob], a.name, { type: r.mime || "application/octet-stream" });
      const form = new FormData();
      form.append("file", file);
      form.append("title", a.name);
      form.append("kind", "file");
      form.append("visibility", "private");
      const token = await ensureUserToken();
      const res = await uploadDataObject(token, form);
      if (!res.id) throw new Error("上传接口未返回文件 id");
      updateArtifacts((prev) =>
        prev.map((x) =>
          x.id === a.id ? { ...x, cloudId: String(res.id), cloudAt: Date.now(), missing: false } : x
        )
      );
      toast(`已上传到云端：${a.name}，以后任意端都可下载`);
      pushLog("ok", `产物已手动上传云端资料库：${a.name}（${res.id}）`);
    } catch (err) {
      toast(`上传到云端失败：${errTextOf(err)}`);
      pushLog("error", `上传产物到云端失败 ${a.name}：${errTextOf(err)}`);
    } finally {
      uploadingArtifactRef.current.delete(a.id);
      setUploadingArtifactIds((prev) => prev.filter((id) => id !== a.id));
    }
  };
  /**
   * 连接态只在这里算一次，设备卡 / 底栏 chip / 右侧状态文案共用同一个对象，
   * 避免各字段各写各的（上一版副行出现「通道已连接 · 已连接」就是这么来的）。
   */
  const OS_TEXT: Record<string, string> = {
    windows: "Windows",
    linux: "Linux",
    macos: "macOS",
    darwin: "macOS",
  };
  const conn = (() => {
    if (isDirectChat) {
      return {
        online: false,
        name: "对话",
        os: "",
        caps: [],
        sub: "与 AI 直连，不使用电脑",
        reason: "",
      };
    }
    const online = currentDevice ? currentDevice.status === "online" : connState === "online";
    const name = currentDevice?.display_name || host || "未连接服务端";
    const os = currentDevice?.os ? OS_TEXT[currentDevice.os.toLowerCase()] || currentDevice.os : "";
    const caps = currentDevice?.capabilities ?? [];
    const reason = stateDetail ? `${STATE_TEXT[connState]} · ${stateDetail}` : STATE_TEXT[connState];
    // 在线：系统 + 能力事实，不含重复的「在线/已连接」；离线：只放原因。
    const sub = online ? [os, "已连接"].filter(Boolean).join(" · ") : `离线原因：${reason}`;
    return { online, name, os, caps, sub, reason };
  })();
  const online = conn.online;
  const activeTask = tasks.find((t) => t.id === activeTaskId) ?? tasks[0] ?? null;
  const canRetry = Boolean(identity?.device_token);
  /** 有任务在跑或本会话正在流式生成：发送键兼作停止键，重试行置灰 */
  const running = Boolean(
    activeTask && (activeTask.status === "running" || (streamingSid !== "" && streamingSid === activeTask.id))
  );
  /** 多端：另一台设备正在生成本会话（status=running 且生成归属不是本端） */
  const myDeviceId = identity?.device_id || deviceId || "";
  const activeServerSession = serverSessions[activeTaskId] ?? null;
  /** 服务端没有 generation_owner 字段时，用会话的 device_id 作为生成归属 */
  const activeOwner = activeServerSession
    ? activeServerSession.generation_owner || activeServerSession.device_id || ""
    : "";
  const otherDeviceBusy = Boolean(
    activeServerSession &&
      activeServerSession.status === "running" &&
      activeOwner &&
      activeOwner !== myDeviceId
  );
  /** 设置面板仍按「状态 · 细节」展示通道描述，来源同一个 conn 对象 */
  const connText = conn.reason;

  /** 左栏功能入口：工作台 / 定时任务 / 插件 · 技能 / 资料库，均打开对应真实功能页 */
  const NAV_TO_FEATURE: Record<NavKind, FeatureKey> = {
    工作台: "workbench",
    定时任务: "schedules",
    "插件 · 技能": "plugins",
    资料库: "data",
  };
  const handleNav = (kind: NavKind) => {
    setSheet(null);
    setMoreOpen(false);
    setFeatureView(NAV_TO_FEATURE[kind]);
  };

  /** 右栏动作：查看文件在右侧栏打开当前会话全部文件管理；筛选/新建进入文件管理页，技能插件进入插件页 */
  const handleLibrary = (kind: LibraryKind) => {
    setSheet(null);
    if (kind === "查看文件") {
      setRightOpen(true);
      setRightView("files");
      const sid = activeIdRef.current;
      if (isRealSessionId(sid)) {
        void refreshSessionFiles(sid).catch((err) => {
          pushLog("warn", `刷新当前会话文件失败：${errTextOf(err)}`);
          toast(`刷新文件失败：${errTextOf(err)}`);
        });
      }
      return;
    }
    if (kind === "筛选" || kind === "新建") {
      setDataFocusToken((n) => n + 1);
      setFeatureView("data");
      return;
    }
    if (kind === "技能插件") {
      setFeatureView("plugins");
      return;
    }
    if (kind === "新建子会话") {
      // 只以当前真实主会话为父会话；绝不 fallback 到 startNewChat() 生成普通新会话
      const currentId = String(activeTaskId ?? "").trim();
      if (isRealSessionId(currentId) && !isLegacyLocalSessionId(currentId)) {
        void createSubSession(currentId);
        return;
      }
      // 当前聊天正在创建真实会话（可提升为真实会话）：等它落库后以其为父会话新建子会话
      const pendingCreate = creatingChatRef.current;
      if (pendingCreate) {
        void (async () => {
          const sid = await pendingCreate.catch(() => null);
          if (sid && isRealSessionId(sid) && !isLegacyLocalSessionId(sid)) {
            await createSubSession(sid);
            return;
          }
          toast("请先选择或创建主会话后再新建子会话");
          pushLog("warn", `新建子会话被拒：当前聊天创建真实会话未完成（active="${currentId || "空"}"）`);
        })();
        return;
      }
      toast("请先选择或创建主会话后再新建子会话");
      pushLog("warn", `新建子会话被拒：当前聊天没有可用的真实主会话（active="${currentId || "空"}"）`);
      return;
    }
  };

  /** 复制类动作：会话 ID 与 Agent ID 口径必须分开（对齐清单 §二 / 验收断言 4） */
  const copyText = async (label: string, value: string) => {
    if (!value) {
      toast(`当前没有会话，${label} 无可复制内容`);
      return;
    }
    try {
      await navigator.clipboard.writeText(value);
      toast(`已复制${label}：${value}`);
      pushLog("ok", `已复制${label} ${value}`);
    } catch (err) {
      pushLog("error", `复制${label}失败：${String(err)}`);
      toast(`复制${label}失败，详见日志`);
    }
  };
  const copySessionId = (id: string) => void copyText("会话 ID", id);
  const copyAgentId = (id: string) => {
    const t = tasks.find((x) => x.id === id);
    void copyText("Agent ID", t?.agentId ?? "agent_default");
  };

  /**
   * 流结束后「以服务端为准」重建这个会话。
   *
   * 为什么必须有这一步：流式期间本地那口气泡的文本只是前几十个字，服务端同一时刻落库的
   * assistant 行是完整文本；只要全量拉取赶在流结束前返回（用户「点进会话立刻发」就是这个顺序），
   * 半截与完整就永远比不相等，会同屏出现两份。这里改成流结束那一刻全量 GET 一次，
   * role / 文本 / at / mid 全部以服务端为准 → 一条 DB 行只会产生一个气泡；
   * 本地还没有对应服务端行的气泡（乐观 user、刚流完但还没落库的 ai）保留在末尾按 at 排。
   * 复用本地 id，React 不重挂载、气泡不闪；重建后把 since 游标与 seen 集合按重建结果重置。
   */
  const reconcileSession = async (sessionId: string) => {
    try {
      const token = await ensureUserToken();
      const res = await listChatMessages(token, sessionId);
      const rows = (res.messages ?? [])
        .filter((r) => (r.role === "user" || r.role === "assistant") && String(r.content ?? "").trim() !== "")
        .map((r) => ({
          role: (r.role === "user" ? "user" : "ai") as "user" | "ai",
          text: r.content ?? "",
          mid: String(r.message_id ?? "").trim(),
          at: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
        }));
      if (rows.length === 0) {
        pushLog("warn", `[reconcile] 会话 ${sessionId} 服务端没有可用行，保留本地气泡`);
        return;
      }
      const stats = { rows: rows.length, reused: 0, kept: 0, total: 0 };
      setMessagesBySession((all) => {
        const local = all[sessionId] ?? [];
        const used = new Set<number>();
        // 计数器放局部、最后整体赋值：StrictMode 会把 updater 跑两次，用 += 会算成双倍
        let reused = 0;
        const built: ChatMsg[] = rows.map((row) => {
          const rowNorm = normalizeText(row.text);
          const rowMid = (row.mid ?? "").trim();
          // 先按 mid 认领本地那条，其次 role + 规范化文本 + 60s 窗口（乐观 user / 已流完的 ai
          // 在 reconcile 前没赶上 pull 归并、还没补上 mid 的情形），最后按 ai 前缀关系（半截 vs 完整）
          const hit =
            local.find((m) => !used.has(m.id) && (m.mid ?? "").trim() !== "" && (m.mid ?? "").trim() === row.mid) ??
            local.find(
              (m) =>
                !used.has(m.id) &&
                m.role === row.role &&
                normalizeText(m.text) === rowNorm &&
                Math.abs((Number(m.at) || row.at) - row.at) <= 60_000 &&
                !((m.mid ?? "").trim() && rowMid && (m.mid ?? "").trim() !== rowMid)
            ) ??
            local.find((m) => !used.has(m.id) && m.role === row.role && isPrefixPair(m, row));
          if (hit) {
            used.add(hit.id);
            reused += 1;
          }
          const msg: ChatMsg & { clientId?: string } = {
            id: hit ? hit.id : ++msgSeq,
            role: row.role,
            text: row.text,
            at: hit && hit.at ? Math.min(hit.at, row.at) : row.at,
            mid: row.mid || undefined,
            self: hit?.self,
            clientId: (hit as (ChatMsg & { clientId?: string }) | undefined)?.clientId,
          };
          return msg;
        });
        const leftovers = local.filter((m) => !used.has(m.id));
        // 合并后同一个 mid 可能重复，按 mid 再收一次（保留最早）
        const list = dedupeByMid(stableSortByAt([...built, ...leftovers]));
        stats.reused = reused;
        stats.kept = leftovers.length;
        stats.total = list.length;
        return { ...all, [sessionId]: list };
      });
      const mids = rows.map((r) => r.mid).filter(Boolean);
      const lastMid = [...mids].reverse()[0];
      if (lastMid) lastMidRef.current[sessionId] = lastMid;
      seenMidRef.current[sessionId] = new Set(mids);
      window.setTimeout(
        () =>
          pushLog(
            "info",
            `[reconcile] 会话 ${sessionId} 以服务端 ${stats.rows} 行为准重建：复用本地 ${stats.reused} 条、保留未落库 ${stats.kept} 条，共 ${stats.total} 条`
          ),
        0
      );
    } catch (err) {
      pushLog("warn", `[reconcile] 会话 ${sessionId} 重建失败：${String(err)}`);
    }
  };

  /**
   * 主按钮「发送」= 对话（POST /api/v1/chat，流式）。
   * `/run ` 前缀等价于点「执行」；chat 未上线时只出红字提示，绝不回退成派任务冒充回答。
   */
  const handleSendChat = async () => {
    const rawText = input.trim();
    if (rawText === "") return;
    const sendDeviceId = activeDeviceRef.current || currentDeviceId || DIRECT_CHAT_DEVICE_ID;
    if (rawText.startsWith("/run ")) {
      if (sendDeviceId === DIRECT_CHAT_DEVICE_ID) {
        setChatNote("当前为对话模式，不能执行电脑任务；请先切换到真实电脑设备。");
        pushLog("warn", "对话模式下 /run 被拦截：请先切换设备");
        toast("对话模式不能执行电脑任务");
        return;
      }
      await handleSend();
      return;
    }
    // 技能 / 插件上下文拼进 /api/v1/chat 的 content；文件改传 file_ids
    const text = composeForSend(rawText);
    const selectedFilesAtSend = [...selectedFiles];
    // 仅真实设备带 device_id；直连对话（__direct_chat__）不传
    const chatDeviceId =
      sendDeviceId && sendDeviceId !== DIRECT_CHAT_DEVICE_ID ? sendDeviceId : undefined;
    // 铅笔刚点下、服务端 session_id 还没回来时先等它，首条消息直接复用这个真实 id
    let pendingSid = "";
    if (creatingChatRef.current) {
      const created = await creatingChatRef.current;
      if (!created) return;
      pendingSid = created;
    }
    // 发送闸门：Enter（含连发 / 输入法回车上屏）与点击共用这一个入口，同一动作只跑一次
    const gateKey = pendingSid || activeTaskId || "__new__";
    if (!claimSend(gateKey)) return;
    let sid = pendingSid || activeTaskId;
    let reasoningForSend: ReasoningEffort;
    let modelForSend: string | undefined;
    if (!sid || (selectedFilesAtSend.length > 0 && !isRealSessionId(sid))) {
      let s: TaskItem;
      try {
        s = await createRealSession(rawText.slice(0, 16) || "新会话", null);
      } catch (err) {
        setChatNote(`新建会话失败：${errTextOf(err)}`);
        pushLog("error", `发送前新建会话失败，不创建本地假会话：${errTextOf(err)}`);
        toast("新建会话失败，请稍后重试");
        releaseSend(gateKey);
        return;
      }
      sid = s.id;
      modelForSend = modelBySession[""] ?? defaultModelId;
      setModelBySession((prev) => (prev[""] ? { ...prev, [sid]: prev[""] } : prev));
      reasoningForSend = reasoningBySession[""] ?? "medium";
      setReasoningBySession((prev) => (prev[""] ? { ...prev, [sid]: prev[""] } : prev));
      setTasks((prev) => (prev.some((t) => t.id === sid) ? prev : [s, ...prev]));
      setActiveTaskId(sid);
      setTitle(s.title);
      setMessagesBySession((all) => ({ ...all, [sid]: all[sid] ?? [] }));
    } else {
      reasoningForSend = reasoningIdOf(sid);
    }
    // 先绑定本次新选文件到当前会话并刷新（GET 为准）；失败展示后端中文错误、保留输入与标签，不发送
    const boundBase = sessionFilesSidRef.current === sid ? sessionFilesRef.current : [];
    const pendingBindIds = selectedFilesAtSend
      .filter((f) => !boundBase.some((b) => b.id === f.id))
      .map((f) => f.id);
    let effectiveFiles = boundBase;
    if (pendingBindIds.length > 0) {
      const bind = await bindDataIdsToSession(sid, pendingBindIds);
      if (!bind.ok) {
        const msg = bind.error || "绑定文件失败";
        setChatNote(`发送失败：${msg}`);
        pushLog("error", `发送前绑定会话文件失败（会话 ${sid}）：${msg}`);
        toast(msg);
        setSelectedFiles(selectedFilesAtSend);
        releaseSend(gateKey);
        return;
      }
      effectiveFiles = bind.files ?? [];
    }
    const fileIds = Array.from(
      new Set([...effectiveFiles.map((f) => f.id), ...selectedFilesAtSend.map((f) => f.id)])
    );
    const at = Date.now();
    // 本地乐观消息带 clientMsgId：5s 拉取回放同一条时归并到这条并补 message_id
    const clientMsgId = newClientMsgId();
    setMessagesBySession((all) => {
      const localUser: ChatMsg & { clientId: string } = {
        id: ++msgSeq,
        role: "user",
        text,
        at,
        self: true,
        clientId: clientMsgId,
      };
      return { ...all, [sid]: [...(all[sid] ?? []), localUser] };
    });
    setInput("");
    resetComposerSelections();
    setChatNote("");
    let replyId = 0;
    let acc = "";
    // 记下本端发出的正文，轮询回放时据此区分自家回声与另一端的消息
    const sentList = localSentRef.current[sid] ?? [];
    sentList.push(text.trim());
    localSentRef.current[sid] = sentList.slice(-20);
    const ac = new AbortController();
    chatAbortRef.current = ac;
    // 标记「本会话正在流式生成」：pull 见到它会跳过 assistant 行，只处理 user 行
    streamingSidRef.current = sid;
    // 发送键立即切到停止态；按会话绑定，切换会话不串状态
    setStreamingSid(sid);
    try {
      const token = await ensureUserToken();
      const modelId = modelForSend ?? modelIdOf(sid);
      await chatStream(token, {
        session_id: sid,
        content: text,
        model: modelId,
        reasoning_effort: reasoningForSend,
        ...(chatDeviceId ? { device_id: chatDeviceId } : {}),
        ...(fileIds.length > 0 ? { file_ids: fileIds } : {}),
      }, (piece) => {
        if (!replyId) {
          replyId = ++msgSeq;
          const rid = replyId;
          acc = piece;
          setMessagesBySession((all) => ({
            ...all,
            [sid]: [...(all[sid] ?? []), { id: rid, role: "ai", text: stripLocalPaths(piece), at: Date.now() }],
          }));
          return;
        }
        acc += piece;
        const rid = replyId;
        setMessagesBySession((all) => ({
          ...all,
          [sid]: (all[sid] ?? []).map((m) => (m.id === rid ? { ...m, text: stripLocalPaths(acc) } : m)),
        }));
      }, ac.signal);
      if (!acc) setChatNote("对话接口返回空内容 · POST /api/v1/chat");
      pushLog("ok", `对话完成：会话 ${sid}，${acc.length} 字`);
    } catch (err) {
      if (replyId) {
        const rid = replyId;
        setMessagesBySession((all) => ({ ...all, [sid]: (all[sid] ?? []).filter((m) => m.id !== rid) }));
      }
      if (err instanceof ChatNotReadyError) {
        setChatNote("对话接口未就绪 · POST /api/v1/chat");
        pushLog("warn", `对话接口 404：POST /api/v1/chat（会话 ${sid}），未回退成派任务`);
      } else if ((err as Error)?.name === "AbortError") {
        // 本端流被主动中止（另一端接管该会话）：只留接管提示，不冒充失败
        pushLog("warn", `本端流已中止（会话 ${sid}）`);
      } else {
        const msg = errTextOf(err);
        if (err instanceof ApiError && err.status === 409) {
          // 严格单会话：展示后端中文错误并恢复输入与已选标签，不自动改绑
          setInput(rawText);
          setSelectedFiles(selectedFilesAtSend);
          setChatNote(`对话失败：${msg}`);
          toast(msg);
        } else {
          setChatNote(`对话失败：${msg}`);
        }
        pushLog("error", `对话失败：${msg}`);
      }
    } finally {
      chatAbortRef.current = null;
      streamingSidRef.current = "";
      // 完成 / 失败 / 取消统一回到空闲箭头；仅清掉本会话自己的运行态
      setStreamingSid((cur) => (cur === sid ? "" : cur));
      // 流结束（含失败/中止）→ 以服务端为准重建该会话，一条 DB 行只留一个气泡
      void reconcileSession(sid);
      // 请求真正返回（含流结束 / 失败 / 中止）才放开闸门
      releaseSend(sid);
    }
  };

  /* ---------------- 多端同步：会话列表 15s + 聚焦立即拉（含已归档，三分类用真实状态） ---------------- */
  const pullSessions = async (opts: { silent?: boolean } = {}): Promise<boolean> => {
    const seq = ++pullSeqRef.current;
    try {
      const token = await ensureUserToken();
      const res = await listSessions(token);
      // 旧请求晚到：直接丢弃，不能把刚重命名/置顶的状态回滚成旧列表
      if (seq !== pullSeqRef.current) return true;
      const rows = Array.isArray(res.sessions) ? res.sessions : [];
      const map: Record<string, SessionRow> = {};
      for (const s of rows) if (s?.id) map[s.id] = s;
      serverSessionsRef.current = map;
      setServerSessions(map);
      // 置顶单一真源：只认服务端会话行 pinned / archived / is_system；
      // 本地按用户隔离的 pinned 集合仅同步为服务端状态的镜像缓存，不参与归组判定。
      const pinUid = authUserIdRef.current || "default";
      const serverPinned = new Set<string>();
      for (const row of rows) {
        if (!row || !row.id || row.id === "casual") continue;
        if (row.is_system === true || row.is_system === 1) continue;
        if (isSessionArchivedValue(row)) continue;
        if (isPinnedSessionValue(row.pinned)) serverPinned.add(row.id);
      }
      pinnedIdsRef.current = serverPinned;
      writePinnedIds(pinUid, serverPinned);
      // 另一端新建的子会话首次出现在本端列表时，自动展开其父会话，保证子行在父节点下缩进可见
      const knownBefore = new Set(tasksRef.current.map((t) => t.id));
      const newChildParentIds: string[] = [];
      for (const row of rows) {
        if (!row || !row.id || knownBefore.has(row.id)) continue;
        const pid = row.parent_id ?? row.parent_session_id ?? null;
        if (pid && !newChildParentIds.includes(pid)) newChildParentIds.push(pid);
      }
      if (newChildParentIds.length > 0) {
        setExpandedParents((prev) => {
          const missing = newChildParentIds.filter((pid) => !prev.includes(pid));
          return missing.length ? [...prev, ...missing] : prev;
        });
      }
      // 旧版本地假子会话（没有服务端行的 s_<hex>_<hex>）不能继续留在树里；若正选中它，切回真实父会话
      const activeId = activeIdRef.current;
      if (activeId && activeId !== "casual" && !map[activeId] && isLegacyLocalSessionId(activeId)) {
        const stale = tasksRef.current.find((t) => t.id === activeId);
        const parentId = stale?.parentId && map[stale.parentId] ? stale.parentId : "";
        const fallback =
          parentId ||
          Object.values(map)
            .filter((r) => r.id !== "casual" && !(r.is_system === true || r.is_system === 1))
            .sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")))[0]?.id ||
          "";
        if (fallback) {
          setActiveTaskId(fallback);
          setTitle(map[fallback]?.title || "新会话");
          pushLog("warn", `已清理本地假子会话 ${activeId}，切换到服务端真实会话 ${fallback}`);
        }
      }
      // 刷新/重启恢复上次选中会话（按登录用户命名空间）：仅在页面首次拉取且当前尚无选中项时执行；
      // 服务端行不存在（已删除）或已归档 → 回退首个可用会话（置顶优先、组内按更新时间倒序），无可用会话则回退空白新会话。
      const restoreUid = authUserIdRef.current || "default";
      if (!activeIdRef.current && !activeRestoreDoneRef.current.has(restoreUid)) {
        activeRestoreDoneRef.current.add(restoreUid);
        const storedActive = readStoredActiveSession(restoreUid);
        const activeRows = Object.values(map).filter(
          (r) =>
            r?.id &&
            r.id !== "casual" &&
            !(r.is_system === true || r.is_system === 1) &&
            !isSessionArchivedValue(r)
        );
        activeRows.sort((a, b) => {
          const pinDiff = Number(isPinnedSessionValue(b.pinned)) - Number(isPinnedSessionValue(a.pinned));
          if (pinDiff !== 0) return pinDiff;
          return String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? ""));
        });
        const storedRow = storedActive && storedActive !== "casual" ? map[storedActive] : null;
        const storedUsable =
          storedActive === "casual" ||
          Boolean(
            storedRow &&
              !isSessionArchivedValue(storedRow) &&
              !(storedRow.is_system === true || storedRow.is_system === 1)
          );
        const restoreId = storedActive && storedUsable ? storedActive : activeRows[0]?.id || "";
        if (restoreId) {
          const restoreTitle =
            restoreId === "casual"
              ? "随手问"
              : String(map[restoreId]?.title ?? "").trim() ||
                tasksRef.current.find((t) => t.id === restoreId)?.title ||
                "新会话";
          setActiveTaskId(restoreId);
          setTitle(restoreTitle);
          writeStoredActiveSession(restoreUid, restoreId);
          if (storedActive && storedActive !== restoreId) {
            pushLog("warn", `上次选中会话 ${storedActive} 已删除/归档或不可用，已回退到 ${restoreId}`);
          } else if (!storedActive) {
            pushLog("info", `无本地选中记录，默认恢复首个可用会话 ${restoreId}`);
          } else {
            pushLog("info", `已恢复刷新前选中的会话 ${restoreId}`);
          }
        } else if (storedActive) {
          writeStoredActiveSession(restoreUid, "");
          pushLog("warn", `上次选中会话 ${storedActive} 已删除/归档且无可用会话，回退空白新会话`);
        }
      }
      // 标题 / Agent / pinned / archived / parent_id / updated_at 变化即时反映；另一端新建的会话也出现在左栏
      setTasks((prev) => {
        const base = prev.filter(
          (t) =>
            t.id === "casual" ||
            Boolean(map[t.id]) ||
            (t.id === activeIdRef.current && !isLegacyLocalSessionId(t.id))
        );
        const known = new Set(base.map((t) => t.id));
        const sys = (row: SessionRow) => {
          const v = row.is_system;
          return v === true || v === 1;
        };
        const updated = base.map((t) => {
          const row = map[t.id];
          if (!row) return t;
          const serverTitle = typeof row.title === "string" ? row.title.trim() : "";
          // 服务端行标题是唯一真源；仅当服务端标题为空时才保留本地兜底，避免刷新列表把已改名跳回旧标题
          const nextTitle = serverTitle || t.title || "新会话";
          const nextAgent = row.agent_name ?? row.agent_id ?? t.agentName;
          const nextSys = sys(row);
          const nextArchived = isSessionArchivedValue(row);
          const nextPinned = !nextArchived && isPinnedSessionValue(row.pinned);
          const nextUpdatedAt = row.updated_at ?? t.updatedAt;
          // 父子关系单一真源：只认服务端行的 parent_id / parent_session_id，不再回落旧本地 parentId
          const nextParentId = row.parent_id ?? row.parent_session_id ?? null;
          const nextWorkspaceId = row.workspace_id ?? t.workspaceId;
          if (
            nextTitle === t.title &&
            nextAgent === t.agentName &&
            nextSys === Boolean(t.isSystem) &&
            nextPinned === Boolean(t.pinned) &&
            nextArchived === Boolean(t.archived) &&
            nextUpdatedAt === t.updatedAt &&
            nextParentId === t.parentId &&
            nextWorkspaceId === t.workspaceId
          ) {
            return t;
          }
          return {
            ...t,
            title: nextTitle,
            agentName: nextAgent,
            agentId: row.agent_id ?? t.agentId,
            isSystem: nextSys,
            pinned: nextPinned,
            archived: nextArchived,
            updatedAt: nextUpdatedAt,
            parentId: nextParentId,
            workspaceId: nextWorkspaceId,
          };
        });
        // 系统会话（casual 随手问）只在上方导航出现，绝不作为列表行插入
        const added = Object.values(map)
          .filter((row) => !known.has(row.id) && !sys(row) && row.id !== "casual")
          .sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")))
          .map((row) => {
            const parentWs = row.parent_id
              ? base.find((p) => p.id === row.parent_id)?.workspaceId ??
                map[row.parent_id ?? ""]?.workspace_id ??
                null
              : null;
            const task = taskFromServerRow(row, parentWs);
            return task;
          });
        return added.length === 0 ? updated : [...added, ...updated];
      });
      return true;
    } catch (err) {
      /* 接口未上线（404）时静默跳过，不打扰界面 */
      if (!opts.silent) pushLog("warn", `会话列表刷新失败：${String(err)}`);
      return false;
    }
  };

  const patchSessionAndRefresh = async (
    id: string,
    payload: SessionPatchPayload
  ): Promise<boolean> => {
    const action =
      payload.parent_id !== undefined
        ? payload.parent_id === null
          ? "提升为主会话"
          : "设为子会话"
        : payload.archived === true
          ? "归档"
          : payload.archived === false
            ? "取消归档"
            : payload.pinned === true
              ? "置顶"
              : payload.pinned === false
                ? "取消置顶"
                : payload.title
                  ? "重命名"
                  : "更新";
    try {
      const token = await ensureUserToken();
      const archiveUid = authUserIdRef.current || "default";
      // 服务端既有语义：PATCH 父会话 archived=true 会把其直接子会话的 parent_id 置空并保持子会话 active。
      // 为满足「父归档则子跟随归档」，归档父会话前先通过既有 PATCH 把直接子会话逐个归档；
      // 记录被联动归档的子会话 id，取消归档父会话时再通过既有 PATCH 恢复它们的 archived=false + parent_id。
      let cascadeChildIds: string[] = [];
      let updated: SessionRow | null = null;
      if (payload.archived === true) {
        const childSet = new Set<string>();
        for (const t of tasksRef.current) {
          if (t.parentId === id && t.id !== id) childSet.add(t.id);
        }
        for (const row of Object.values(serverSessionsRef.current)) {
          if (!row?.id || row.id === id) continue;
          const pid = row.parent_id ?? row.parent_session_id ?? null;
          if (pid === id) childSet.add(row.id);
        }
        cascadeChildIds = Array.from(childSet);
        const archivedChildren: string[] = [];
        try {
          for (const cid of cascadeChildIds) {
            await patchSession(token, cid, { archived: true });
            archivedChildren.push(cid);
          }
          updated = await patchSession(token, id, payload);
        } catch (archiveErr) {
          // 父会话归档失败时尽量回滚已归档的子会话，避免留下半归档状态
          for (const cid of archivedChildren) {
            try {
              await patchSession(token, cid, { archived: false });
            } catch {
              /* 回滚失败时交给后续列表刷新展示真实服务端状态 */
            }
          }
          throw archiveErr;
        }
        if (cascadeChildIds.length > 0) {
          const links = readArchiveLinks(archiveUid);
          links[id] = cascadeChildIds;
          writeArchiveLinks(archiveUid, links);
        }
      } else {
        updated = await patchSession(token, id, payload);
        if (payload.archived === false) {
          const links = readArchiveLinks(archiveUid);
          const linkedChildren = links[id] ?? [];
          if (linkedChildren.length > 0) {
            const remain: string[] = [];
            for (const cid of linkedChildren) {
              try {
                await patchSession(token, cid, { archived: false });
                await patchSession(token, cid, { parent_id: id });
              } catch (restoreErr) {
                remain.push(cid);
                pushLog("warn", `子会话 ${cid} 随父会话取消归档失败：${String(restoreErr)}`);
              }
            }
            if (remain.length > 0) links[id] = remain;
            else delete links[id];
            writeArchiveLinks(archiveUid, links);
          }
        }
      }
      // 以 PATCH 返回的服务端真实行为准立即回写列表与选中态：左栏/顶部标题/父子关系同一拍更新，不依赖后续列表是否已刷新
      if (updated && typeof updated === "object") {
        setServerSessions((prev) => ({
          ...prev,
          [id]: { ...(prev[id] ?? ({} as SessionRow)), ...updated },
        }));
      }
      // 置顶/取消置顶：同步更新按当前登录用户隔离的本地持久化集合 + 任务状态，
      // 不依赖紧随其后的列表刷新，避免刷新/重启后置顶丢失。
      if (payload.pinned !== undefined) {
        const pinUid = authUserIdRef.current || "default";
        const canonicalPinned =
          updated && "pinned" in (updated as object)
            ? isPinnedSessionValue((updated as SessionRow).pinned)
            : payload.pinned === true;
        const nextSet = new Set(pinnedIdsRef.current);
        if (canonicalPinned) nextSet.add(id);
        else nextSet.delete(id);
        pinnedIdsRef.current = nextSet;
        writePinnedIds(pinUid, nextSet);
        setTasks((prev) =>
          prev.map((t) =>
            t.id === id ? { ...t, pinned: canonicalPinned && !t.archived } : t
          )
        );
      }
      // 归档优先于置顶：归档时立即从本地置顶集合移除该会话（保留其它置顶会话）
      if (payload.archived === true) {
        if (pinnedIdsRef.current.has(id)) {
          const pinUid = authUserIdRef.current || "default";
          const nextSet = new Set(pinnedIdsRef.current);
          nextSet.delete(id);
          pinnedIdsRef.current = nextSet;
          writePinnedIds(pinUid, nextSet);
        }
        setTasks((prev) =>
          prev.map((t) => (t.id === id ? { ...t, archived: true, pinned: false } : t))
        );
      } else if (payload.archived === false) {
        setTasks((prev) =>
          prev.map((t) => (t.id === id ? { ...t, archived: false } : t))
        );
      }
      if (payload.title) {
        const canonical = typeof updated?.title === "string" && updated.title ? updated.title : payload.title;
        // 同一拍写入 serverSessions + tasks：列表与顶部共用 sessionTitleOf，任一端读取都立即得到新标题
        setServerSessions((prev) => ({
          ...prev,
          [id]: { ...(prev[id] ?? ({} as SessionRow)), ...((updated ?? {}) as Partial<SessionRow>), title: canonical },
        }));
        setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, title: canonical } : t)));
        if (activeIdRef.current === id) setTitle(canonical);
      }
      if (payload.parent_id !== undefined) {
        const canonicalParent =
          updated && "parent_id" in updated
            ? (updated.parent_id ?? (updated as { parent_session_id?: string | null }).parent_session_id ?? null)
            : payload.parent_id;
        setTasks((prev) =>
          prev.map((t) =>
            t.id === id
              ? {
                  ...t,
                  parentId: canonicalParent,
                  // 提升为主会话后拥有自己的目录；保持为子会话时继承父会话目录，目录字段由服务端行兜底
                  workspaceId:
                    canonicalParent === null
                      ? updated?.workspace_id ?? t.id
                      : updated?.workspace_id ?? t.workspaceId,
                }
              : t
          )
        );
      }
      await pullSessions({ silent: true });
      pushLog("ok", `会话 ${id} ${action}成功（PATCH /api/v1/sessions/${id}）`);
      return true;
    } catch (err) {
      toast(`${action}失败，请稍后重试`);
      pushLog("error", `会话 ${id} ${action}失败：${String(err)}`);
      await pullSessions({ silent: true });
      return false;
    }
  };

  const deleteSessionAndRefresh = async (id: string): Promise<boolean> => {
    try {
      const token = await ensureUserToken();
      await deleteSession(token, id);
      if (pinnedIdsRef.current.has(id)) {
        const pinUid = authUserIdRef.current || "default";
        const nextSet = new Set(pinnedIdsRef.current);
        nextSet.delete(id);
        pinnedIdsRef.current = nextSet;
        writePinnedIds(pinUid, nextSet);
      }
      await pullSessions({ silent: true });
      pushLog("ok", `会话 ${id} 已删除（DELETE /api/v1/sessions/${id}，服务端既有语义标记归档）`);
      return true;
    } catch (err) {
      toast("删除会话失败，请稍后重试");
      pushLog("error", `会话 ${id} 删除失败：${String(err)}`);
      await pullSessions({ silent: true });
      return false;
    }
  };

  useEffect(() => {
    let alive = true;
    const pull = async () => {
      if (alive) await pullSessions({ silent: true });
    };
    void pull();
    const timer = window.setInterval(() => {
      if (document.hasFocus()) void pull();
    }, 15_000);
    const onFocus = () => void pull();
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---------------- 多端同步：当前会话消息 5s 增量拉，按 message_id 归并 ---------------- */
  useEffect(() => {
    const sid = activeTaskId;
    if (!sid) return;
    let alive = true;
    const pull = async () => {
      // 互斥：定时器与 focus 事件会并发，没这把锁时两轮会带同一个 since 各拉一遍、各 append 一遍
      if (pullLockRef.current[sid]) {
        pushLog("info", `[sync] 会话 ${sid} 上一轮未结束，本轮跳过`);
        return;
      }
      pullLockRef.current[sid] = true;
      try {
        const token = await ensureUserToken();
        const since = lastMidRef.current[sid];
        const res = await listChatMessages(token, sid, since);
        if (!alive) return;
        const rows = res.messages ?? [];
        pushLog("info", `[sync] 会话 ${sid} since=${since ?? "-"} 返回 ${rows.length} 条`);
        if (rows.length === 0) return;
        const seen = seenMidRef.current[sid] ?? new Set<string>();
        // 服务端会先落一条空的 assistant 行、再填内容：空行既不进 seen 也不推进游标，
        // 否则等内容填上来时游标已经越过它，这条回复就永远拉不到了
        const usable = (r: { message_id?: string; content?: string }) =>
          Boolean(r.message_id) && String(r.content ?? "").trim() !== "";
        // 没有 message_id 的行不参与游标推进，但仍交给下面按文本归并（服务端偶发缺 id）
        const fresh = rows.filter(
          (r) => (r.role === "user" || r.role === "assistant") && (!r.message_id || !seen.has(r.message_id))
        );
        if (fresh.length === 0) {
          pushLog("info", `[sync] 会话 ${sid} 无新行（已按 message_id 全部见过）`);
          return;
        }
        /**
         * 本会话正在流式生成时，只处理 user 行，assistant 一律跳过：
         * 此刻本地那口气泡只有前几十个字，服务端行是完整文本，精确比对必然不相等，
         * 一旦放进来就会追加成第二口气泡。assistant 交给流结束后的 reconcileSession 以服务端为准重建。
         */
        const streaming = streamingSidRef.current === sid && Boolean(chatAbortRef.current);
        const skippedAssistant = streaming ? fresh.filter((r) => r.role === "assistant").length : 0;
        const consumed = streaming ? fresh.filter((r) => r.role !== "assistant") : fresh;
        if (consumed.length === 0) {
          pushLog(
            "info",
            `[sync] 会话 ${sid} 流式生成中：跳过 ${skippedAssistant} 条 assistant 行，等流结束按服务端重建`
          );
          return;
        }
        if (skippedAssistant > 0) {
          pushLog(
            "info",
            `[sync] 会话 ${sid} 流式生成中：只处理 user 行，跳过 ${skippedAssistant} 条 assistant 行`
          );
        }
        // 游标与已见集合都在锁内推进：同一批 rows 不会被下一轮再吃一次
        consumed.forEach((r) => {
          if (usable(r)) seen.add(r.message_id as string);
        });
        seenMidRef.current[sid] = seen;
        const newest = [...consumed].reverse().find(usable);
        if (newest?.message_id) lastMidRef.current[sid] = newest.message_id;
        // 本端刚发出去的 user 消息会被服务端回放，不算「另一端继续」
        const mineSent = localSentRef.current[sid] ?? [];
        const isOwnEcho = (content?: string) => mineSent.includes((content ?? "").trim());
        /**
         * 本端生成中收到另一端的 user 消息才掐流，且必须满足两条：
         * 1) 这是增量拉取（since 有值）。since 为空时拉的是整段历史，历史 user 消息一律不算「另一端刚说话」——
         *    点进会话立刻发送时，全量拉取会与本端流并发落地，旧逻辑会把满屏历史当成远端消息把刚发的流 abort 掉，
         *    服务端那边连接被掐断，落库成一条空 assistant 行（「一条回复显示两遍/空回复」的另一半根因）。
         * 2) 该行不是本端刚发出去的那条（文本归一化后比对）。
         */
        const remoteUser =
          Boolean(since) && consumed.some((r) => r.role === "user" && !isOwnEcho(r.content));
        if (remoteUser && chatAbortRef.current) {
          chatAbortRef.current.abort();
          chatAbortRef.current = null;
          streamingSidRef.current = "";
          setChatNote("已在另一台设备继续此会话");
          pushLog("warn", `会话 ${sid} 拉到另一端的 user 消息，已终止本端流`);
        }
        const incoming = consumed.map((r) => ({
          role: (r.role === "user" ? "user" : "ai") as "user" | "ai",
          text: r.content ?? "",
          mid: r.message_id,
          at: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
        }));
        let stats = { added: 0, merged: 0, total: 0 };
        setMessagesBySession((all) => {
          const cur = all[sid] ?? [];
          // 双向归并：mid 优先，其次 role + 规范化文本 + 60s 窗口（本地乐观消息在此补上 message_id）
          const res2 = mergeServerRows(cur, incoming, { windowMs: 60_000, nextId: () => ++msgSeq });
          stats = { added: res2.added, merged: res2.merged, total: res2.list.length };
          if (res2.added === 0 && res2.merged === 0) return all;
          return { ...all, [sid]: res2.list };
        });
        // 日志放到本轮提交之后（宏任务），避免在 updater 里产生副作用；updater 里的 stats 此时已写好
        window.setTimeout(
          () =>
            pushLog(
              "info",
              `[sync] 会话 ${sid} 归并 ${stats.merged} 条、新增 ${stats.added} 条，去重后共 ${stats.total} 条`
            ),
          0
        );
      } catch (err) {
        /* 接口未上线（404）时静默跳过；其它错误留日志便于排查 */
        pushLog("warn", `[sync] 会话 ${sid} 拉取失败：${String(err)}`);
      } finally {
        pullLockRef.current[sid] = false;
      }
    };
    void pull();
    const timer = window.setInterval(() => {
      if (document.hasFocus()) void pull();
    }, 5_000);
    const onFocus = () => void pull();
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTaskId]);

  /** 拖拽分隔条调右栏宽度；中栏被挤到 300 以下时自动收起左栏（左栏宽度随档位 leftW 同步） */
  const onSplitterDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const el = e.currentTarget;
    const startX = e.clientX;
    const startW = rightW;
    const total = bodyRef.current?.getBoundingClientRect().width ?? window.innerWidth;
    const maxW = Math.min(RIGHT_W_MAX_PX, total * 0.66);
    el.setPointerCapture(e.pointerId);
    document.body.classList.add("col-resizing");
    const onMove = (ev: PointerEvent) => {
      const next = Math.min(Math.max(startW - (ev.clientX - startX), RIGHT_W_MIN), maxW);
      setRightW(next);
      if (total - leftW - next < 300) setLeftOpen(false);
    };
    const onUp = () => {
      document.body.classList.remove("col-resizing");
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onUp);
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onUp);
  };

  return (
    <div className="app">
      {fatal && <div className="banner">{fatal}</div>}
      {connState === "token_invalid" && (
        <div className="banner">
          <span>device_token 已失效（关闭码 4401），已停止重连。请在设置里清除身份后重新登录注册。</span>
          <button className="btn-sm" onClick={handleResetIdentity}>
            清除身份
          </button>
        </div>
      )}

      <div className="body" ref={bodyRef}>
        <aside
          className={`pane left ${leftOpen ? "" : "off"}`}
          style={{ flexBasis: leftOpen ? leftW : 0 }}
          aria-label="会话与功能"
          aria-hidden={!leftOpen}
        >
          <SessionRail
            titleOf={titleOf}
            tasks={tasks}
            activeTaskId={activeTaskId}
            activeFeature={featureView}
            getToken={ensureUserToken}
            onNewChat={startNewChat}
            onSelectTask={selectSession}
            onSelectCasual={selectCasual}
            onNav={handleNav}
            onFocusComposer={() => setFocusToken((n) => n + 1)}
            expanded={expandedParents}
            onToggleCollapse={toggleCollapse}
            onNewSub={createSubSession}
            onPromote={promoteSubSession}
            onCopySessionId={copySessionId}
            onCopyAgentId={copyAgentId}
            onPatchSession={patchSessionAndRefresh}
            onDeleteSession={deleteSessionAndRefresh}
          />
        </aside>

        <section className="pane mid" aria-label="对话">
          {featureView ? (
            <FeatureHub
              view={featureView}
              getToken={ensureUserToken}
              onSelectSession={selectSession}
              dataFocusToken={dataFocusToken}
            />
          ) : (
            <>
          <div className="midbar">
            <button
              className={`pane-toggle ${leftOpen ? "is-open" : ""}`}
              aria-label={leftOpen ? "折叠左栏" : "展开左栏"}
              aria-pressed={leftOpen}
              title={leftOpen ? "折叠左栏" : "展开左栏"}
              onClick={() => setLeftOpen((v) => !v)}
            >
              <IconSidebar size={18} />
            </button>

            <button
              className="avatar-btn"
              aria-label="账户与设备"
              aria-haspopup="dialog"
              aria-expanded={sheet === "account"}
              title="账号"
              onClick={() => openSheet("account")}
            >
              <span className={`avatar ${sheet === "account" ? "is-open" : ""}`}>
                <AvatarImage name={accountName} avatarUrl={avatarUrl} syncKey={avatarSyncKey} />
                <span className={`dot ${online ? "is-online" : ""}`} />
              </span>
            </button>

            <div className="tt-wrap">
              {editingTitle ? (
                <input
                  className="top-title-edit"
                  value={titleDraft}
                  autoFocus
                  aria-label="会话标题"
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onBlur={commitTitle}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitTitle();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      cancelTitleEdit();
                    }
                  }}
                />
              ) : (
                <div className={`top-title-shell ${activeTaskId === "casual" ? "is-readonly" : ""}`}>
                  <button
                    className="top-title"
                    title={activeTaskId === "casual" ? "系统会话不可重命名" : "点击编辑会话标题"}
                    aria-label={`会话标题 ${activeTitle}（点击编辑）`}
                    onClick={startTitleEdit}
                  >
                    {activeTitle}
                  </button>
                  {activeTaskId !== "casual" && (
                    <button
                      type="button"
                      className="top-title-edit-btn"
                      aria-label="编辑会话标题"
                      title="编辑标题"
                      onClick={(e) => {
                        e.stopPropagation();
                        startTitleEdit();
                      }}
                    >
                      <IconPencil size={14} />
                    </button>
                  )}
                </div>
              )}
            </div>

            <button className="icon-btn" aria-label="新建会话" title="新建会话" onClick={startNewChat}>
              <IconPencil size={18} />
            </button>

            <div className="hmore">
              <button
                className={`icon-btn ${moreOpen ? "is-open" : ""}`}
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                aria-label="会话操作"
                title="会话操作"
                onClick={() => setMoreOpen((v) => !v)}
              >
                <IconMore size={18} />
              </button>
              {moreOpen && (
                <>
                  <button className="hmenu-scrim" aria-label="关闭会话操作菜单" onClick={() => setMoreOpen(false)} />
                  <div className="hmenu" role="menu" aria-label="会话操作菜单">
                    <button
                      type="button"
                      className="hmenu-item"
                      role="menuitem"
                      aria-label="重命名"
                      onClick={() => {
                        setMoreOpen(false);
                        startTitleEdit();
                      }}
                    >
                      重命名
                    </button>
                    <button
                      type="button"
                      className="hmenu-item"
                      role="menuitem"
                      aria-label="复制会话 ID"
                      onClick={() => {
                        setMoreOpen(false);
                        copySessionId(activeTaskId);
                      }}
                    >
                      复制会话 ID
                    </button>
                    <button
                      type="button"
                      className="hmenu-item"
                      role="menuitem"
                      aria-label="复制 Agent ID"
                      onClick={() => {
                        setMoreOpen(false);
                        copyAgentId(activeTaskId);
                      }}
                    >
                      复制 Agent ID
                    </button>
                  </div>
                </>
              )}
            </div>

            <button
              className={`pane-toggle ${rightOpen ? "is-open" : ""}`}
              aria-label={rightOpen ? "折叠右栏" : "展开右栏"}
              aria-pressed={rightOpen}
              title={rightOpen ? "折叠右栏" : "展开右栏"}
              onClick={() => setRightOpen((v) => !v)}
            >
              <IconPanel size={18} />
            </button>
          </div>

          {otherDeviceBusy && (
            <div className="remote-banner" role="status">
              另一台设备正在生成…
            </div>
          )}

          <Conversation
            messages={messages}
            sessionKey={activeTaskId}
            sendBlocked={otherDeviceBusy}
            input={input}
            onInput={setInput}
            onSend={handleSendChat}
            chatNote={chatNote}
            onPick={setInput}
            deviceName={conn.name}
            chipOnline={conn.online}
            onOpenDeviceSheet={() => openSheet("device")}
            sheetOpen={sheet !== null}
            modelName={activeModelName}
            models={models.map((m) => ({
              id: m.id,
              name: m.name,
              context: m.context,
              priceIn: m.price_in,
              priceOut: m.price_out,
            }))}
            modelId={activeModelId}
            modelOpen={modelOpen}
            onToggleModel={toggleModel}
            onPickModel={pickModel}
            reasoningEffort={activeReasoning}
            reasoningOpen={reasoningOpen}
            onToggleReasoning={toggleReasoning}
            onPickReasoning={pickReasoning}
            running={running}
            onStop={() => {
              // 对话流式：优先中止本会话的流（完成后自动回箭头）
              if (streamingSid && streamingSid === activeTaskId && chatAbortRef.current) {
                chatAbortRef.current.abort();
                pushLog("warn", `用户点击停止：中止本端流（会话 ${activeTaskId}）`);
                return;
              }
              // 任务执行：终止本会话当前 runId，并立即回箭头（等待服务端帧收尾）
              const id = activeTask?.runId;
              if (!id) return;
              setTasks((prev) =>
                prev.map((t) => (t.id === activeTaskId ? { ...t, status: "canceled" } : t))
              );
              void handleCancelTask(id);
            }}
            onRetry={() => retrySession(activeTaskId)}
            canRetry={canRetry}
            focusToken={focusToken}
            getToken={ensureUserToken}
            selectedSkills={selectedSkills}
            onChangeSkills={setSelectedSkills}
            selectedPlugins={selectedPlugins}
            onChangePlugins={setSelectedPlugins}
            selectedFiles={selectedFiles}
            onChangeFiles={setSelectedFiles}
            sessionId={isRealSessionId(activeTaskId) ? activeTaskId : ""}
            sessionFiles={
              sessionFilesSid === activeTaskId && isRealSessionId(activeTaskId) ? sessionFiles : []
            }
            onEnsureSessionForFiles={ensureSessionForFiles}
            onBindSessionFiles={bindDataIdsToSession}
            onRefreshSessionFiles={refreshSessionFiles}
            onUnbindSessionFile={(dataId) => unbindSessionFileAndRefresh(activeTaskId, dataId)}
            onBeforeEntryOpen={() => {
              setModelOpen(false);
              setReasoningOpen(false);
              setSheet(null);
            }}
            onManagePlugins={() => handleLibrary("技能插件")}
            onToast={toast}
            artifacts={activeArtifactViews}
            onDownloadArtifact={handleDownloadArtifact}
            onUploadArtifact={handleUploadArtifact}
          />
            </>
          )}
        </section>

        <div
          className={`splitter ${rightOpen && !featureView ? "" : "hide"}`}
          role="separator"
          aria-label="拖动调整右栏宽度"
          title="拖动调整右栏宽度，双击复位"
          onPointerDown={onSplitterDown}
          onDoubleClick={() => setRightW(RIGHT_W_DEFAULT)}
        />

        <aside
          className={`pane right ${rightOpen && !featureView ? "" : "off"}`}
          style={{ flexBasis: rightOpen && !featureView ? rightW : 0 }}
          aria-label="文件与会话文件"
          aria-hidden={!rightOpen || Boolean(featureView)}
        >
          {rightView === "files" ? (
            <SessionFilesPanel
              sessionId={isRealSessionId(activeTaskId) ? activeTaskId : ""}
              files={sessionFilesSid === activeTaskId && isRealSessionId(activeTaskId) ? sessionFiles : []}
              getToken={ensureUserToken}
              onRefresh={async () => refreshSessionFiles(activeTaskId)}
              onUnbind={(dataId) => unbindSessionFileAndRefresh(activeTaskId, dataId)}
              onBack={() => setRightView("rail")}
              onToast={toast}
            />
          ) : (
            <LibraryRail onAction={handleLibrary} />
          )}
        </aside>
      </div>

      {sheet && <button className="scrim" aria-label="关闭面板" onClick={closeSheet} />}

      {sheet === "account" && (
        <AccountSheet
          account={accountName}
          plan={planName}
          avatarUrl={avatarUrl}
          avatarSyncKey={avatarSyncKey}
          avatarBusy={avatarBusy}
          devices={devicesView}
          currentDeviceId={currentDeviceId}
          devicesNote={devicesNote}
          onUploadAvatar={handleUploadAvatar}
          onDeleteAvatar={handleDeleteAvatar}
          onSelectDevice={(id) => {
            selectDevice(id);
            closeSheet();
          }}
          onOpenSessions={() => {
            closeSheet();
            setLeftOpen(true);
          }}
          onOpenSettings={() => {
            closeSheet();
            setSettingsOpen(true);
          }}
          onLogout={() => {
            void handleLogout();
          }}
          onClose={closeSheet}
        />
      )}

      {sheet === "device" && (
        <DeviceSheet
          devices={devicesView}
          currentDeviceId={currentDeviceId}
          devicesNote={devicesNote}
          onSelect={(id) => {
            selectDevice(id);
            closeSheet();
          }}
          onClose={closeSheet}
        />
      )}

      <SettingsSheet
        open={settingsOpen}
        tauri={IS_TAURI}
        account={accountName}
        plan={planName}
        avatarUrl={avatarUrl}
        avatarSyncKey={avatarSyncKey}
        avatarBusy={avatarBusy}
        host={host}
        deviceId={deviceId}
        identityFile={identityFile}
        registeredAt={identity?.registered_at ?? ""}
        connText={connText}
        hbAck={hbAck}
        autostart={autostart}
        username={username}
        password={password}
        busy={busy}
        canConnect={Boolean(identity?.device_token) && connState !== "online"}
        canDisconnect={connState !== "idle" && connState !== "stopped"}
        logs={logs}
        onUploadAvatar={handleUploadAvatar}
        onDeleteAvatar={handleDeleteAvatar}
        onUsername={setUsername}
        onPassword={setPassword}
        onLoginRegister={handleLoginAndRegister}
        onConnect={handleConnect}
        onReconnect={handleReconnect}
        onDisconnect={handleDisconnect}
        onToggleAutostart={handleAutostartToggle}
        onResetIdentity={handleResetIdentity}
        onCopyLogs={copyLogs}
        onClearLogs={() => setLogs([])}
        onClose={() => setSettingsOpen(false)}
      />

      {toastMsg && <div className="toast">{toastMsg}</div>}
    </div>
  );
}
