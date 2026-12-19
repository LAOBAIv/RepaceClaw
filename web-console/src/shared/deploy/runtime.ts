/**
 * Phase 1 服务端 DTO -> Web/H5 共用视图模型适配（纯函数，无 React/网络）。
 * 同时提供错误码 -> 中文提示映射与事件分类，避免 UI 展示原始 token/堆栈。
 */
import { DeployApiError } from "./api";
import type {
  Phase1ApprovalDto,
  Phase1DeviceDto,
  Phase1LeaseDto,
  Phase1ProviderDto,
  Phase1TaskDto
} from "./api";
import type {
  DeployApproval,
  DeployApprovalStatus,
  DeployDevice,
  DeployDeviceMode,
  DeployErrorInfo,
  DeployEvidenceState,
  DeployProvider,
  DeployProviderId,
  DeployStep,
  DeployTask,
  DeployTaskPhase
} from "./types";

export const RECENT_TASK_IDS_KEY_PREFIX = "deploy_phase1_recent_task_ids_v2:";
/** 旧版本全局 key（未按用户隔离），读取/保存时清理，避免账号间残留 */
export const LEGACY_RECENT_TASK_IDS_KEY = "deploy_phase1_recent_task_ids_v1";

function recentTaskStorageKey(userId: string | null | undefined): string {
  const uid = (userId ?? "").trim();
  if (!uid) return "";
  const safe = uid.replace(/[^A-Za-z0-9_@.-]/g, "_").slice(0, 80);
  return `${RECENT_TASK_IDS_KEY_PREFIX}${safe}`;
}

/** 仅记录任务 ID（无 token、无审批 token、无敏感原文），按 user_id 隔离，用于刷新后恢复任务详情订阅 */
export function loadRecentTaskIds(userId: string | null | undefined): string[] {
  const key = recentTaskStorageKey(userId);
  if (!key) return [];
  try {
    localStorage.removeItem(LEGACY_RECENT_TASK_IDS_KEY);
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr.filter((x): x is string => typeof x === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(x)).slice(0, 20);
  } catch {
    return [];
  }
}

export function saveRecentTaskIds(userId: string | null | undefined, ids: string[]): void {
  const key = recentTaskStorageKey(userId);
  if (!key) return;
  try {
    localStorage.removeItem(LEGACY_RECENT_TASK_IDS_KEY);
    const clean = Array.from(new Set(ids.filter((x) => /^[A-Za-z0-9_-]{1,80}$/.test(x)))).slice(0, 20);
    localStorage.setItem(key, JSON.stringify(clean));
  } catch {
    /* localStorage 不可用时仅存内存 */
  }
}

export function newIdempotencyKey(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return `web-${crypto.randomUUID()}`;
  } catch {
    /* fallback */
  }
  return `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function toMs(value: string | number | null | undefined, fallback = 0): number {
  if (value == null) return fallback;
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  const raw = String(value).trim();
  if (!raw) return fallback;
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    return raw.length >= 13 ? n : n * 1000;
  }
  const ts = Date.parse(raw.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isNaN(ts) ? fallback : ts;
}

export function formatRelativeMs(at: number | null | undefined, now: number): string {
  if (!at) return "—";
  const diff = Math.max(0, now - at);
  if (diff < 10_000) return "刚刚";
  if (diff < 60_000) return `${Math.floor(diff / 1000)} 秒前`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  try {
    return new Date(at).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return new Date(at).toISOString();
  }
}

/** 白名单 fail-closed：仅明确 device_local 才视为本地执行器，未知 provider 一律按 server_reserved 硬禁用 */
function normalizeProviderId(raw?: string | null): DeployProviderId {
  return raw === "device_local" ? "device_local" : "server_reserved";
}

function normalizeMode(raw?: string | null): DeployDeviceMode {
  if (raw === "always_on") return "always_on";
  if (raw === "local" || raw == null || raw === "") return "local";
  /* 未知 mode（含 server_reserved）一律按保留模式处理，防止脏数据被当成可选本地设备 */
  return "server_reserved";
}

export function mapProvider(dto: Phase1ProviderDto): DeployProvider {
  const id = normalizeProviderId(dto.provider);
  const hard = id === "server_reserved" ? true : dto.hard_disabled === true;
  return {
    id,
    label: dto.display_name || (id === "device_local" ? "常驻设备执行器（本地 Windows）" : "服务器执行器（预留占位）"),
    execution_side: id === "server_reserved" ? "control_plane_reserved" : "resident_device",
    implemented: id === "server_reserved" ? false : dto.implemented !== false,
    enabled: id === "server_reserved" ? false : dto.enabled === true,
    available: id === "server_reserved" ? false : dto.available === true,
    selectable: id === "server_reserved" ? false : dto.selectable === true,
    reason: dto.reason ?? "",
    hard_disabled: hard
  };
}

export function mapDevice(dto: Phase1DeviceDto, now: number): DeployDevice {
  const lastSeenMs = toMs(dto.last_seen ?? dto.last_seen_at, 0);
  const approvedRaw = dto.approved;
  const approved = approvedRaw === true || approvedRaw === 1;
  const runtimeOn = dto.runtime_enabled === true || dto.runtime_enabled === 1 || dto.runtime_enabled === undefined;
  const disabled = Boolean(dto.disabled_at);
  const online = lastSeenMs > 0 && now - lastSeenMs <= 45_000 && !disabled;
  const provider = normalizeProviderId(dto.provider);
  return {
    device_id: dto.device_id,
    display_name: dto.display_name || dto.device_id,
    provider,
    mode: provider === "server_reserved" ? "server_reserved" : normalizeMode(dto.mode),
    os: dto.os || "—",
    status: online ? "online" : "offline",
    approved: approved && runtimeOn && !disabled,
    busy: dto.busy === true || dto.busy === 1,
    last_seen_at: formatRelativeMs(lastSeenMs, now),
    capabilities: Array.isArray(dto.capabilities) ? dto.capabilities.filter((x): x is string => typeof x === "string") : [],
    runtime_version: dto.runtime_version || dto.agent_version || "—",
    owner_scope: "personal"
  };
}

export function taskPhaseFromDto(dto: Phase1TaskDto): DeployTaskPhase {
  const status = (dto.status || "").toLowerCase();
  const conn = (dto.connection_state || "").toLowerCase();
  if (status === "queued" || status === "submitted" || status === "pending") return "queued";
  if (status === "running" || status === "leased") return conn === "disconnected" ? "grace" : "lease_active";
  if (status === "waiting_approval") return "waiting_approval";
  if (status === "canceling") return "canceling";
  if (status === "canceled") return "canceled";
  if (status === "completed" || status === "done") return "completed";
  if (status === "failed") return dto.error_code === "device_offline" ? "offline" : "failed";
  return "queued";
}

export function taskTitleFromInstruction(instruction: string, fallback: string): string {
  const line = (instruction || "").split(/\r?\n/).map((x) => x.trim()).find(Boolean) || fallback;
  return line.length > 32 ? `${line.slice(0, 32)}…` : line;
}

export function mapTask(dto: Phase1TaskDto, now: number, platformLabel: string, deviceName?: string): DeployTask {
  const runtime = dto.runtime === "resident" || dto.provider === "device_local" ? "phase1" : "native";
  const phase = runtime === "native" ? legacyTaskPhase(dto.status) : taskPhaseFromDto(dto);
  const created = toMs(dto.created_at, now);
  const updated = toMs(dto.updated_at ?? dto.started_at ?? dto.created_at, created);
  const leaseState: DeployTask["lease_state"] =
    runtime === "native"
      ? null
      : phase === "grace"
        ? "grace"
        : phase === "lease_active" || phase === "waiting_approval" || phase === "canceling"
          ? "active"
          : phase === "offline"
            ? "expired"
            : null;
  const errorCode = dto.error_code ?? null;
  return {
    task_id: dto.task_id,
    session_id: dto.session_id ?? "—",
    title: runtime === "native" ? `旧 native 任务 · ${taskTitleFromInstruction(dto.instruction || "", dto.task_id)}` : taskTitleFromInstruction(dto.instruction || "", dto.task_id),
    instruction: dto.instruction ?? "",
    runtime,
    provider: runtime === "native" ? null : normalizeProviderId(dto.provider),
    device_id: dto.device_id ?? null,
    device_name_snapshot: deviceName || dto.device_id || "—",
    phase,
    status: dto.status || phase,
    connection_state: dto.connection_state === "connected" ? "connected" : dto.connection_state === "disconnected" ? "disconnected" : "unknown",
    lease_id: dto.lease_id ?? null,
    lease_state: leaseState,
    lease_expires_at_ms: null,
    grace_deadline_ms: null,
    cancel_deadline_ms: toMs(dto.cancel_deadline, 0) || null,
    queue_position: dto.queue_pos ?? null,
    worker_id: dto.worker_id ?? null,
    attempt: dto.attempt ?? null,
    error_code: errorCode,
    cancel_reason: dto.cancel_reason ?? null,
    created_by: dto.owner_user_id ?? "—",
    created_by_name: dto.owner_user_id ?? "—",
    created_from: platformLabel === "H5(WAP)" ? "H5(WAP)" : "PC Web",
    created_at_ms: created,
    updated_at_ms: updated,
    evidence_state: runtime === "native" ? "unavailable" : ("unavailable" as DeployEvidenceState),
    approval: null,
    steps: [],
    note: runtime === "native" ? "兼容旧 native 会话/任务：只读展示历史摘要，不提供 Phase 1 取消或审批入口。" : undefined
  };
}

/** 旧 native 只读兼容：保留真实状态语义，未知状态不得默认成 completed */
export function legacyTaskPhase(status?: string): DeployTaskPhase {
  const s = (status || "").trim().toLowerCase();
  if (s === "failed" || s === "error") return "failed";
  if (s === "canceled" || s === "cancelled" || s === "stopped") return "canceled";
  if (s === "queued" || s === "submitted" || s === "pending" || s === "created") return "queued";
  if (s === "running" || s === "in_progress" || s === "leased") return "lease_active";
  if (s === "canceling" || s === "cancelling") return "canceling";
  if (s === "waiting_approval") return "waiting_approval";
  if (s === "completed" || s === "done" || s === "succeeded" || s === "success") return "completed";
  if (s === "offline") return "offline";
  return "unknown";
}

export function mapLeaseIntoTask(task: DeployTask, lease: Phase1LeaseDto | null): DeployTask {
  if (!lease) return task;
  const state = (lease.state || "").toLowerCase();
  if (task.runtime === "native") return task;
  let next: DeployTask = {
    ...task,
    lease_state: state === "active" || state === "grace" || state === "expired" || state === "revoked" || state === "released" ? (state as DeployTask["lease_state"]) : task.lease_state,
    lease_expires_at_ms: lease.expires_at != null ? Number(lease.expires_at) : task.lease_expires_at_ms,
    grace_deadline_ms: lease.grace_deadline != null ? Number(lease.grace_deadline) : null,
    worker_id: task.worker_id ?? lease.worker_id ?? null,
    attempt: task.attempt ?? lease.attempt ?? null
  };
  // 运行中任务以 lease 状态精细区分 lease_active / grace（仅在未终态时）
  if (next.phase === "lease_active" || next.phase === "grace") {
    if (state === "grace") next = { ...next, phase: "grace", connection_state: "disconnected" };
    else if (state === "active") next = { ...next, phase: "lease_active", connection_state: "connected" };
  }
  return next;
}

function normalizeRisk(raw?: string): "low" | "medium" | "high" {
  if (raw === "medium" || raw === "high") return raw;
  return "low";
}

function normalizeApprovalStatus(raw?: string): DeployApprovalStatus {
  const s = (raw || "").toLowerCase();
  if (s === "allowed" || s === "approved") return "allowed";
  if (s === "denied" || s === "rejected") return "denied";
  if (s === "expired") return "expired";
  if (s === "canceled" || s === "cancelled") return "canceled";
  return "pending";
}

function targetText(raw?: string | null): string {
  if (!raw) return "—";
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "string") return parsed;
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      const pick = record.url ?? record.target ?? record.origin ?? record.host;
      if (typeof pick === "string" && pick) return pick;
      return JSON.stringify(parsed).slice(0, 200);
    }
    return String(parsed).slice(0, 200);
  } catch {
    return raw.slice(0, 200);
  }
}

/** 白名单映射，服务端任何 approval_token/token 字段都不会进入 UI 状态 */
export function mapApproval(dto: Phase1ApprovalDto, task: DeployTask | undefined): DeployApproval {
  const expires = Number(dto.expires_at ?? 0) || 0;
  return {
    approval_id: dto.approval_id,
    task_id: dto.task_id,
    step_id: dto.step_id || "—",
    action: dto.action || "—",
    target: targetText(dto.target_json),
    action_digest: dto.action_digest || "—",
    summary: dto.summary || "（无脱敏摘要）",
    risk_level: normalizeRisk(dto.risk_level),
    status: normalizeApprovalStatus(dto.status),
    expires_at_ms: expires,
    initiated_by: task?.created_by ?? "—",
    initiated_by_name: task?.created_by_name ?? "—",
    decided_by: dto.decided_by ?? null,
    decided_by_name: dto.decided_by ?? null,
    decided_at_ms: toMs(dto.decided_at, 0) || null,
    decision_source: null
  };
}

/** 从 approval_required 事件载荷构造待确认审批（仅白名单字段，不携带 token） */
export function mapApprovalFromEvent(
  payload: Record<string, unknown>,
  task: DeployTask | undefined
): DeployApproval | null {
  const approvalId = typeof payload.approval_id === "string" ? payload.approval_id : "";
  if (!approvalId) return null;
  const taskId = typeof payload.task_id === "string" ? payload.task_id : task?.task_id ?? "";
  const expiresRaw = payload.expires_at;
  const expires = typeof expiresRaw === "number" ? expiresRaw : Number(expiresRaw ?? 0) || 0;
  return {
    approval_id: approvalId,
    task_id: taskId,
    step_id: typeof payload.step_id === "string" ? payload.step_id : "—",
    action: typeof payload.action === "string" ? payload.action : "—",
    target: typeof payload.target === "string" ? payload.target : "—",
    action_digest: typeof payload.action_digest === "string" ? payload.action_digest : "—",
    summary: typeof payload.summary === "string" ? payload.summary : "（无脱敏摘要）",
    risk_level: normalizeRisk(typeof payload.risk_level === "string" ? payload.risk_level : undefined),
    status: "pending",
    expires_at_ms: expires,
    initiated_by: task?.created_by ?? "—",
    initiated_by_name: task?.created_by_name ?? "—",
    decided_by: null,
    decided_by_name: null,
    decided_at_ms: null,
    decision_source: null
  };
}

/** 客户端收到的事件类型分类：未知事件只忽略并计数，不改变任务状态 */
export const SERVER_RUNTIME_EVENTS = new Set([
  "observe",
  "heartbeat",
  "log",
  "runtime_result",
  "approval_required",
  "approval_result",
  "done",
  "task.created",
  "task.queued",
  "lease.acquired",
  "lease.renewed",
  "lease.grace",
  "runtime_status",
  "approval.required",
  "approval.resolved",
  "task.canceling",
  "task.canceled",
  "task.completed",
  "task.failed"
]);

export interface RuntimeEventSummary {
  known: boolean;
  type: string;
  label: string;
  detail: string;
  tone: "neutral" | "ok" | "warn" | "danger";
}

export function summarizeRuntimeEvent(eventName: string, payload: Record<string, unknown>, seq: number | null): RuntimeEventSummary {
  const type = eventName || "(empty)";
  if (!SERVER_RUNTIME_EVENTS.has(type)) {
    return {
      known: false,
      type,
      label: `已忽略未知事件 ${type}`,
      detail: `event_type=${type}${seq != null ? ` · task_seq=${seq}` : ""}（不影响任务状态）`,
      tone: "neutral"
    };
  }
  const brief = (() => {
    if (type === "approval_required") return `approval_id=${typeof payload.approval_id === "string" ? payload.approval_id : "—"} · ${typeof payload.action === "string" ? payload.action : "动作"}`;
    if (type === "approval_result") return `status=${typeof payload.status === "string" ? payload.status : "—"} · decision=${typeof payload.decision === "string" ? payload.decision : "—"}`;
    if (type === "done") return `status=${typeof payload.status === "string" ? payload.status : "—"}${typeof payload.error_code === "string" ? ` · error_code=${payload.error_code}` : ""}${typeof payload.reason === "string" ? ` · reason=${payload.reason}` : ""}`;
    if (type === "runtime_result") return "任务结果回报（已脱敏展示）";
    if (type === "observe") return "执行节点观察回报";
    if (type === "heartbeat") return "执行节点心跳";
    if (type === "log") return "执行节点日志";
    return "已接收事件";
  })();
  const tone: RuntimeEventSummary["tone"] =
    type === "done"
      ? payload.status === "completed"
        ? "ok"
        : "danger"
      : type === "approval_required" || type === "approval_result" || type === "heartbeat" || type === "log"
        ? "warn"
        : type === "observe" || type === "runtime_result"
          ? "ok"
          : "neutral";
  const label =
    type === "done"
      ? "任务结束"
      : type === "approval_required"
        ? "等待审批"
        : type === "approval_result"
          ? "审批结果"
          : type === "runtime_result"
            ? "结果回报"
            : type === "observe"
              ? "观察"
              : type === "heartbeat"
                ? "心跳"
                : type;
  return {
    known: true,
    type,
    label,
    detail: brief,
    tone
  };
}

export function stepFromEvent(seq: number, eventName: string, payload: Record<string, unknown>, at: number): DeployStep {
  const summary = summarizeRuntimeEvent(eventName, payload, seq);
  return {
    seq,
    type: summary.type,
    label: summary.label,
    detail: summary.detail,
    at_ms: at,
    tone: summary.tone
  };
}

const ERROR_TEXT: Record<string, string> = {
  runtime_disabled: "执行 runtime 当前已关闭（服务端返回 409 runtime_disabled）：任务未创建，不重试、不绕过。",
  provider_unavailable: "执行 provider 不可用（仅 device_local 可用；server_reserved 硬禁用）。",
  device_required: "请先选择可用的本地设备（device_local）。",
  instruction_required: "请填写任务指令。",
  instruction_too_long: "任务指令过长（最多 20000 字符）。",
  device_not_found: "设备不存在或已解绑。",
  device_not_approved: "设备尚未批准或未启用 runtime。",
  device_disabled: "设备已被禁用。",
  device_offline: "设备离线，当前不可派发。",
  forbidden_device: "当前账号无权操作该设备。",
  forbidden: "当前账号无权访问或操作该任务。",
  task_not_found: "任务不存在。",
  task_terminal: "任务已处于终态，不能取消或重复操作。",
  task_canceling: "任务正在取消中。",
  approval_not_found: "审批不存在或已被清理。",
  approval_not_pending: "审批已处理，不能重复决策。",
  approval_already_decided: "审批已被处理（409 approval_already_decided）：页面将刷新为最新审批与任务状态。",
  approval_expired: "审批已过期（409 approval_expired），该动作不会执行。",
  approval_self_not_allowed: "不能自审批：任务发起人不能审批自己发起的任务，需由另一位有权限成员处理。",
  no_online_device: "当前没有在线且已批准的本地设备。",
  route_unavailable: "后端未提供 Phase1 执行控制路由（404），当前不可用。",
  network_error: "无法连接后端服务，请检查网络或稍后重试。",
  sse_network_error: "任务事件流连接失败，将自动重试。",
  sse_stream_error: "任务事件流中断，将自动重试。",
  unauthorized: "登录态无效或已过期，请重新登录后再试。"
};

export function deployErrorInfo(err: unknown, context?: string): DeployErrorInfo {
  if (err instanceof DeployApiError) {
    return {
      http: err.status,
      code: err.code,
      message: ERROR_TEXT[err.code] || (err.message ? `请求失败：${err.message}` : "请求失败"),
      context
    };
  }
  if (err instanceof Error) {
    return { http: 0, code: "unknown_error", message: err.message || "未知错误", context };
  }
  return { http: 0, code: "unknown_error", message: "未知错误", context };
}

export function isRouteUnavailable(err: unknown): boolean {
  return err instanceof DeployApiError && (err.routeMissing || err.status === 404 || err.status === 405 || err.status === 501);
}

export function isUnauthorized(err: unknown): boolean {
  return err instanceof DeployApiError && err.status === 401;
}

/** 审批决策失败后需要立即刷新审批与任务详情的错误码（含服务端并发/已处理冲突） */
export function shouldRefreshAfterApprovalError(code?: string | null): boolean {
  return code === "approval_expired" || code === "approval_not_pending" || code === "approval_already_decided";
}
