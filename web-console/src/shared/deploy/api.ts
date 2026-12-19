/**
 * Phase 1 执行控制 API 客户端（Web / H5 共用）。
 *
 * 约束：
 * - 仅走同源 /api/v1 相对路径，使用现有登录 token（localStorage ai_token），不新增任何登录态。
 * - 不把 approval_token / token 等敏感字段写入日志、UI 或本地存储；响应/SSE 先做白名单清洗。
 * - 后端缺少 Phase1 路由（404/405/501）时抛出 routeMissing，由 UI 显示“不可用”，绝不回退假数据。
 */
import { API_PREFIX, getToken } from "../api";

const PHASE1_BASE = `${API_PREFIX}`;
/** 归一化键名（小写、去除 _ 和 -）后比较，覆盖 camelCase / snake_case / kebab-case */
const SENSITIVE_KEYS = new Set([
  "approvaltoken",
  "token",
  "accesstoken",
  "refreshtoken",
  "devicetoken",
  "brokergrant",
  "granttoken",
  "authorization",
  "authtoken",
  "idtoken",
  "sessiontoken",
  "xapikey",
  "apikey",
  "clientsecret"
]);
const SENSITIVE_KEY_RE = /(?:approval|access|refresh|device|grant|auth|id|session)?token$|^authorization$/;

export class DeployApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly routeMissing: boolean;
  constructor(status: number, code: string, message: string, routeMissing = false) {
    super(message || code || `HTTP ${status}`);
    this.name = "DeployApiError";
    this.status = status;
    this.code = code;
    this.routeMissing = routeMissing;
  }
}

/** 递归移除敏感 token 字段；返回新对象，不修改原始输入 */
export function sanitizePayload<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => sanitizePayload(item)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (SENSITIVE_KEYS.has(normalized) || SENSITIVE_KEY_RE.test(normalized)) continue;
      out[key] = sanitizePayload(val);
    }
    return out as T;
  }
  return value;
}

interface Envelope<T> {
  ok?: boolean;
  data?: T;
  error?: { code?: string; message?: string };
}

const ROUTE_MISSING_CODES = new Set(["", "http_error", "not_found", "method_not_allowed", "route_not_found"]);

function extractDetailMessage(detail: unknown): string {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    return detail
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          const msg = rec.msg ?? rec.message ?? rec.detail;
          if (typeof msg !== "string") return "";
          const loc = Array.isArray(rec.loc)
            ? rec.loc.filter((part): part is string | number => typeof part === "string" || typeof part === "number").join(".")
            : "";
          return loc ? `${loc}: ${msg}` : msg;
        }
        return "";
      })
      .filter(Boolean)
      .join("; ")
      .slice(0, 300);
  }
  if (detail && typeof detail === "object") {
    const rec = detail as Record<string, unknown>;
    const msg = rec.message ?? rec.msg ?? rec.detail ?? rec.error;
    if (typeof msg === "string") return msg;
  }
  return "";
}

/** 解析服务端错误体：兼容统一 envelope、FastAPI detail 字符串/对象/校验数组（422） */
export function parseEnvelopeError(
  status: number,
  text: string
): { code: string; message: string; routeMissing: boolean } {
  let code = "";
  let message = "";
  try {
    const json = JSON.parse(text) as {
      error?: unknown;
      detail?: unknown;
      message?: unknown;
      code?: unknown;
    };
    if (json.error && typeof json.error === "object") {
      const err = json.error as { code?: unknown; message?: unknown; detail?: unknown };
      if (typeof err.code === "string") code = err.code;
      if (typeof err.message === "string") message = err.message;
      if (!message) message = extractDetailMessage(err.detail);
    } else if (typeof json.error === "string" && !message) {
      message = json.error;
    }
    if (!code && typeof json.code === "string") code = json.code;
    if (!message) message = extractDetailMessage(json.detail);
    if (!message && typeof json.message === "string") message = json.message;
    if (!code && status === 422) code = "validation_error";
    if (!message) message = text.slice(0, 200);
  } catch {
    message = text.slice(0, 200);
  }
  const routeMissing =
    (status === 404 || status === 405 || status === 501) &&
    ROUTE_MISSING_CODES.has(code.toLowerCase());
  return { code: code || (routeMissing ? "route_unavailable" : "http_error"), message, routeMissing };
}

async function phase1Request<T>(path: string, init: RequestInit = {}, legacy = false): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const token = getToken();
  if (token && !headers.has("Authorization")) headers.set("Authorization", `Bearer ${token}`);
  let res: Response;
  try {
    res = await fetch(`${PHASE1_BASE}${path}`, { ...init, headers });
  } catch (err) {
    throw new DeployApiError(0, "network_error", `网络请求失败：${(err as Error).message}`);
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    const parsed = parseEnvelopeError(res.status, text);
    throw new DeployApiError(res.status, parsed.code, parsed.message, parsed.routeMissing);
  }
  if (!text) return undefined as T;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new DeployApiError(res.status, "invalid_response", "响应不是合法 JSON");
  }
  if (legacy) return sanitizePayload(json as T);
  const env = json as Envelope<T>;
  if (env && typeof env === "object" && "ok" in env) {
    if (env.ok === false) {
      throw new DeployApiError(res.status, env.error?.code ?? "request_failed", env.error?.message ?? "请求失败");
    }
    return sanitizePayload(env.data as T);
  }
  return sanitizePayload(json as T);
}

/* ---------------- 原始 DTO（仅保留前端需要的字段） ---------------- */

export interface Phase1RuntimeStatusDto {
  runtime_enabled: boolean;
  server_executor_enabled?: boolean;
  server_executor_hard_disabled?: boolean;
  protocol_epoch?: number;
  phase?: string;
}

export interface Phase1ProviderDto {
  provider: string;
  display_name?: string;
  execution_side?: string;
  implemented?: boolean;
  enabled?: boolean;
  available?: boolean;
  selectable?: boolean;
  reason?: string | null;
  hard_disabled?: boolean;
  online_approved_devices?: number;
}

export interface Phase1DeviceDto {
  device_id: string;
  display_name?: string;
  provider?: string;
  mode?: string;
  os?: string;
  approved?: number | boolean;
  runtime_enabled?: number | boolean;
  disabled_at?: string | null;
  busy?: number | boolean;
  last_seen?: number | null;
  last_seen_at?: string | null;
  capabilities?: string[];
  agent_version?: string;
  runtime_version?: string;
  owner_id?: string;
  owner_scope?: string;
}

export interface Phase1TaskDto {
  task_id: string;
  session_id?: string | null;
  device_id?: string | null;
  instruction?: string;
  status?: string;
  runtime?: string | null;
  provider?: string | null;
  worker_id?: string | null;
  lease_id?: string | null;
  attempt?: number | null;
  queue_pos?: number | null;
  error_code?: string | null;
  cancel_reason?: string | null;
  cancel_deadline?: number | string | null;
  connection_state?: string | null;
  owner_user_id?: string | null;
  owner_dept_id?: string | null;
  created_at?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
  updated_at?: string | null;
  result?: unknown;
}

export interface Phase1LeaseDto {
  lease_id: string;
  task_id: string;
  device_id?: string;
  worker_id?: string;
  attempt?: number;
  state?: string;
  issued_at?: number;
  expires_at?: number;
  renewed_at?: number | null;
  grace_deadline?: number | null;
  offline_at?: number | null;
}

export interface Phase1ApprovalDto {
  approval_id: string;
  task_id: string;
  step_id?: string | null;
  action: string;
  action_digest: string;
  risk_level?: string;
  status?: string;
  version?: number;
  expires_at?: number;
  decided_by?: string | null;
  decided_at?: string | null;
  target_json?: string | null;
  summary?: string | null;
  created_at?: string | null;
  /** 同决定幂等重放时服务端标记（200），不重复生效 */
  already_decided?: boolean;
}

export interface Phase1TaskEventDto {
  event_id?: string;
  task_id?: string;
  task_seq?: number;
  event_type?: string;
  payload?: Record<string, unknown>;
  created_at?: string;
}

/* ---------------- Phase1 API ---------------- */

export const phase1Api = {
  getRuntimeStatus(): Promise<Phase1RuntimeStatusDto> {
    return phase1Request<Phase1RuntimeStatusDto>("/runtime/status", { cache: "no-store" });
  },
  listProviders(): Promise<{ providers: Phase1ProviderDto[] }> {
    return phase1Request<{ providers: Phase1ProviderDto[] }>("/executor-providers", { cache: "no-store" });
  },
  listDevices(): Promise<{ devices: Phase1DeviceDto[] }> {
    return phase1Request<{ devices: Phase1DeviceDto[] }>("/runtime/devices", { cache: "no-store" });
  },
  getTask(taskId: string): Promise<Phase1TaskDto> {
    return phase1Request<Phase1TaskDto>(`/runtime/tasks/${encodeURIComponent(taskId)}`, { cache: "no-store" });
  },
  createTask(
    body: { device_id: string; instruction: string; runtime?: "resident"; provider?: "device_local" },
    idempotencyKey: string
  ): Promise<Phase1TaskDto> {
    return phase1Request<Phase1TaskDto>("/runtime/tasks", {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({ ...body, runtime: "resident", provider: body.provider ?? "device_local" })
    });
  },
  cancelTask(taskId: string, reason = "user_canceled"): Promise<Phase1TaskDto> {
    return phase1Request<Phase1TaskDto>(`/runtime/tasks/${encodeURIComponent(taskId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ reason })
    });
  },
  getLease(leaseId: string): Promise<Phase1LeaseDto> {
    return phase1Request<Phase1LeaseDto>(`/runtime/leases/${encodeURIComponent(leaseId)}`, { cache: "no-store" });
  },
  getApproval(approvalId: string): Promise<Phase1ApprovalDto> {
    return phase1Request<Phase1ApprovalDto>(`/runtime/approvals/${encodeURIComponent(approvalId)}`, {
      cache: "no-store"
    });
  },
  decideApproval(approvalId: string, decision: "allow" | "deny"): Promise<Phase1ApprovalDto> {
    return phase1Request<Phase1ApprovalDto>(`/runtime/approvals/${encodeURIComponent(approvalId)}/decision`, {
      method: "POST",
      body: JSON.stringify({ decision })
    });
  },
  /** 旧 native 任务列表（只读兼容展示） */
  listLegacyTasks(limit = 20): Promise<{ tasks?: Phase1TaskDto[]; total?: number }> {
    return phase1Request<{ tasks?: Phase1TaskDto[]; total?: number }>(`/tasks?limit=${limit}`, { cache: "no-store" }, true);
  }
};

/* ---------------- 任务 SSE（fetch 流式读取，Authorization 走 Header，不进 URL） ---------------- */

export interface DeploySseHandlers {
  onOpen?: () => void;
  onEvent: (eventName: string, data: Phase1TaskEventDto, seq: number | null) => void;
  onError?: (err: DeployApiError) => void;
  onClosed?: () => void;
}

/**
 * 订阅 /api/v1/runtime/tasks/{id}/events?since_seq=...
 * 返回取消函数。断线自动带游标重连；终态 done 或 401/403/404 时停止。
 */
export function subscribePhase1TaskEvents(taskId: string, initialSeq: number, handlers: DeploySseHandlers): () => void {
  let stopped = false;
  let cursor = initialSeq;
  let controller: AbortController | null = null;
  let retryTimer: number | null = null;

  const connect = async () => {
    if (stopped) return;
    controller = new AbortController();
    const headers = new Headers({ Accept: "text/event-stream" });
    const token = getToken();
    if (token) headers.set("Authorization", `Bearer ${token}`);
    if (cursor > 0) headers.set("Last-Event-ID", String(cursor));
    const url = `${PHASE1_BASE}/runtime/tasks/${encodeURIComponent(taskId)}/events?since_seq=${cursor}`;
    let res: Response;
    try {
      res = await fetch(url, { headers, cache: "no-store", signal: controller.signal });
    } catch (err) {
      if (stopped || (err as Error).name === "AbortError") return;
      handlers.onError?.(new DeployApiError(0, "sse_network_error", `事件流连接失败：${(err as Error).message}`));
      scheduleReconnect();
      return;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const parsed = parseEnvelopeError(res.status, text);
      const err = new DeployApiError(res.status, parsed.code, parsed.message, parsed.routeMissing);
      handlers.onError?.(err);
      if (res.status === 401 || res.status === 403 || res.status === 404 || parsed.routeMissing) {
        stopped = true;
        handlers.onClosed?.();
        return;
      }
      scheduleReconnect();
      return;
    }
    handlers.onOpen?.();
    const reader = res.body?.getReader();
    if (!reader) {
      scheduleReconnect();
      return;
    }
    const decoder = new TextDecoder();
    let buffer = "";
    let closedByServer = false;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let sep = buffer.indexOf("\n\n");
        while (sep >= 0) {
          const block = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          sep = buffer.indexOf("\n\n");
          const lines = block.split("\n");
          let eventName = "message";
          let dataLine = "";
          let seq: number | null = null;
          for (const line of lines) {
            if (!line || line.startsWith(":")) continue;
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
            else if (line.startsWith("id:")) {
              const parsed = Number(line.slice(3).trim());
              if (Number.isFinite(parsed)) seq = parsed;
            }
          }
          if (seq != null) cursor = Math.max(cursor, seq);
          if (!dataLine) continue;
          let data: Phase1TaskEventDto;
          try {
            data = sanitizePayload(JSON.parse(dataLine) as Phase1TaskEventDto);
          } catch {
            data = {};
          }
          if (data.task_seq != null && Number.isFinite(Number(data.task_seq))) {
            cursor = Math.max(cursor, Number(data.task_seq));
          }
          if (typeof data.event_type === "string" && data.event_type) eventName = data.event_type;
          handlers.onEvent(eventName, data, seq);
          if (eventName === "done") {
            closedByServer = true;
            break;
          }
        }
        if (closedByServer) break;
      }
    } catch (err) {
      if (stopped || (err as Error).name === "AbortError") return;
      handlers.onError?.(new DeployApiError(0, "sse_stream_error", `事件流中断：${(err as Error).message}`));
    }
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
    if (closedByServer || stopped) {
      stopped = true;
      handlers.onClosed?.();
      return;
    }
    scheduleReconnect();
  };

  const scheduleReconnect = () => {
    if (stopped) return;
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      void connect();
    }, 1500);
  };

  void connect();

  return () => {
    stopped = true;
    if (retryTimer != null) window.clearTimeout(retryTimer);
    controller?.abort();
  };
}

/** 浏览器原生 EventSource 不可带 Authorization Header，因此本模块统一使用 fetch SSE；禁止把 token 放进 URL */
export const PHASE1_SSE_AUTH_NOTE = "SSE 使用 Authorization Header（fetch stream），token 不出现在 URL/日志/本地存储。";