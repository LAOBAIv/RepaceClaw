import type {
  AddMemberRequest,
  AddMemberResponse,
  AuditListResponse,
  CancelTaskResponse,
  CreateTaskRequest,
  CreateTaskResponse,
  CreateGrantRequest,
  DataKind,
  DataListResponse,
  DataObject,
  DataVisibility,
  DeleteGrantResponse,
  DepartmentListResponse,
  DeptMemberListResponse,
  DeviceListResponse,
  Grant,
  GrantListResponse,
  LoginResponse,
  RemoveMemberResponse,
  SessionListResponse,
  SystemInfo,
  Task,
  TaskListResponse
} from "./types";
import type { ModelCreateRequest, ModelInfoDetail, ModelListDetailResponse, ModelQuotaResponse, PortListResponse } from "../shared/types";

export const API_BASE: string =
  (import.meta.env.VITE_API_BASE ?? "").replace(/\/+$/, "") || "https://agent.repaceclaw.com";

export const TOKEN_KEY = "ai_token";
export const USER_KEY = "ai_user_id";

export class ApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string) {
    super(`HTTP ${status}${body ? `: ${body.slice(0, 300)}` : ""}`);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

/** 全局 401 回调，由 auth store 注册，避免请求层依赖 React */
let unauthorizedHandler: (() => void) | null = null;
export function onUnauthorized(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  // multipart 由浏览器自己带 boundary，绝不能手写 Content-Type
  if (init.body && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const token = getToken();
  if (token && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { ...init, headers });
  } catch (err) {
    throw new Error(`网络请求失败：${(err as Error).message}`);
  }

  const text = await res.text();
  if (!res.ok) {
    if (res.status === 401 && token) {
      unauthorizedHandler?.();
    }
    throw new ApiError(res.status, text);
  }
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`响应不是合法 JSON：${text.slice(0, 200)}`);
  }
}

/* ---------- 网页端账号接口（设置浮层用） ----------
   网页端（src/web）与平台后台用的是两套登录态：网页端 token 存在 ai_token，
   接口一律同源相对路径（生产 /api 反代到后端），所以这里单独走一个 request 变体，
   既不改后台既有的 TOKEN_KEY，也不让网页端依赖绝对域名。 */
export const WEB_TOKEN_KEY = "ai_token";

export interface AuthMeResponse {
  user_id: string;
  display_name?: string | null;
  /** 头像同源相对路径；无头像时服务端返回 "" */
  avatar_url?: string | null;
  tenant_id?: string | null;
  dept_id?: string | null;
  dept_name?: string | null;
  /** 平台角色判定用：platform_admin / platform_ops 才允许进平台后台 */
  role?: string | null;
}

/* ---------- 平台后台 · 用户管理（契约由服务器线提供，未就绪时页面标红） ---------- */

export type AdminUserKind = "enterprise" | "personal" | "platform";

/** 服务端 /admin/users 原始行（扁平 user_id / tenant_id 形态），在 client 里归一成 AdminUser */
interface AdminUserRaw {
  user_id: string;
  display_name?: string | null;
  tenant_id?: string | null;
  tenant_name?: string | null;
  tenant_type?: string | null;
  role?: string | null;
  status?: string | null;
  phone?: string | null;
  email?: string | null;
  last_login_at?: string | null;
  created_at?: string | null;
  device_count?: number | null;
  devices?: AdminUserDevice[];
  deleted_at?: string | null;
  deleted_by?: string | null;
}

/** 后端统一包了一层 { ok, data }，这里剥掉；已是扁平结构时原样返回 */
function unwrapData(payload: unknown): unknown {
  const boxed = payload as { data?: unknown };
  return boxed && typeof boxed === "object" && boxed.data !== undefined ? boxed.data : payload;
}

function userKind(raw: AdminUserRaw): AdminUserKind {
  const role = raw.role ?? "";
  if (role.startsWith("platform_")) return "platform";
  if (!raw.tenant_id) return "personal";
  return "enterprise";
}

function toAdminUser(raw: AdminUserRaw): AdminUser {
  const kind = userKind(raw);
  const user: AdminUser = {
    id: raw.user_id,
    account: raw.user_id,
    name: raw.display_name ?? null,
    kind,
    enterprise: kind === "enterprise" ? (raw.tenant_name ?? raw.tenant_id ?? null) : null,
    role: raw.role ?? "member",
    status: (raw.status === "disabled" || raw.status === "invited" ? raw.status : "active") as AdminUser["status"],
    device_count: raw.device_count ?? (Array.isArray(raw.devices) ? raw.devices.length : null),
    last_login_at: raw.last_login_at ?? null,
    created_at: raw.created_at ?? null,
    tenant_id: raw.tenant_id ?? null,
    deleted_at: raw.deleted_at ?? null
  };
  if (Array.isArray(raw.devices)) (user as AdminUser & { devices?: AdminUserDevice[] }).devices = raw.devices;
  return user;
}


export interface AdminUser {
  id: string;
  account: string;
  name?: string | null;
  kind: AdminUserKind;
  enterprise?: string | null;
  role: string;
  status: "active" | "disabled" | "invited";
  device_count?: number | null;
  last_login_at?: string | null;
  created_at?: string | null;
  tenant_id?: string | null;
  deleted_at?: string | null;
}

export interface AdminUserListResponse {
  users: AdminUser[];
  total?: number;
  page?: number;
  size?: number;
}

export interface AdminTenant {
  id: string;
  name: string;
  type: string;
  status: string;
  seats: number;
  used_seats: number;
}

export interface AdminUserDevice {
  device_id: string;
  display_name: string;
  os?: string | null;
  platform?: string | null;
  status: string;
  last_seen_at?: string | null;
}

export interface AdminUserSession {
  id: string;
  title: string;
  status: string;
  updated_at: string;
  agent_id?: string | null;
  agent_name?: string | null;
}

export interface AdminStats {
  enterprises?: number | null;
  personal_users?: number | null;
  month_tokens?: number | null;
  online_devices?: number | null;
}

export interface AdminDashboardKpis {
  tenants_total: number;
  tenants_enterprise: number;
  tenants_personal: number;
  tenants_active: number;
  seats_total: number;
  seats_used: number;
  users_total: number;
  users_active: number;
  users_disabled: number;
  users_inactive: number;
  personal_users: number;
  devices_total: number;
  devices_online: number;
  devices_offline: number;
  sessions_total: number;
  sessions_active: number;
  sessions_archived: number;
  sessions_today: number;
  tasks_total: number;
  tasks_today: number;
  tasks_week: number;
  tasks_failed_week: number;
  tokens_total: number;
  tokens_in_total: number;
  tokens_out_total: number;
  month_tokens: number;
  chat_messages_total: number;
  data_assets_total: number;
  data_assets_bytes: number;
  data_assets_bytes_human: string;
  skills_total: number;
  skills_enabled: number;
  connectors_total: number;
  connectors_system: number;
  audit_total: number;
  audit_denied_24h: number;
}

export interface AdminDashboardDistRow {
  key: string;
  count: number;
  seats?: number;
  used_seats?: number;
}

export interface AdminDashboardTrend {
  date: string;
  label: string;
  sessions: number;
  tasks: number;
  tasks_failed: number;
  messages: number;
  tokens_in: number;
  tokens_out: number;
  tokens_total: number;
}

export interface AdminDashboardTokenModel {
  model: string;
  messages: number;
  tokens_in: number;
  tokens_out: number;
  tokens_total: number;
}

export interface AdminDashboardDevice {
  device_id: string;
  display_name: string;
  owner_id?: string | null;
  owner_name?: string | null;
  os?: string | null;
  platform?: string | null;
  status: string;
  last_seen_at?: string | null;
}

export interface AdminDashboardAlert {
  key: string;
  title: string;
  count: number;
  severity: string;
  to: string;
}

export interface AdminDashboardAuditRow {
  id: string;
  ts: string;
  actor: string;
  action: string;
  object_type?: string | null;
  object_id?: string | null;
  result?: string | null;
}

export interface AdminDashboardTaskRow {
  task_id: string;
  session_id?: string | null;
  device_id?: string | null;
  device_name: string;
  instruction: string;
  status: string;
  created_at?: string | null;
  owner_user_id?: string | null;
}

export interface AdminDashboardSessionRow {
  id: string;
  title: string;
  status: string;
  owner_user_id?: string | null;
  owner_name?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface AdminDashboardData {
  generated_at: string;
  today: string;
  days: number;
  kpis: AdminDashboardKpis;
  distributions: {
    tenants_by_type: AdminDashboardDistRow[];
    tenants_by_status: AdminDashboardDistRow[];
    users_by_role: AdminDashboardDistRow[];
    users_by_status: AdminDashboardDistRow[];
    users_by_kind: AdminDashboardDistRow[];
    sessions_by_status: AdminDashboardDistRow[];
    tasks_by_status: AdminDashboardDistRow[];
  };
  trends: AdminDashboardTrend[];
  token_by_model: AdminDashboardTokenModel[];
  devices: AdminDashboardDevice[];
  alerts: AdminDashboardAlert[];
  recent: {
    audit: AdminDashboardAuditRow[];
    tasks: AdminDashboardTaskRow[];
    sessions: AdminDashboardSessionRow[];
  };
}

export interface AdminAuditRow {
  id: string;
  actor: string;
  action: string;
  object_type?: string | null;
  object_id?: string | null;
  result?: string | null;
  created_at: string;
}

export interface AdminWorkbenchTodo {
  key: string;
  title: string;
  count: number;
  severity: "ok" | "info" | "warn" | "danger" | string;
  description: string;
  items: { id: string; label: string; sub?: string }[];
  action: { label: string; to: string };
}

export interface AdminWorkbench {
  generated_at: string;
  today: string;
  kpis: Record<string, number>;
  todos: AdminWorkbenchTodo[];
  top_owners: { owner_user_id?: string | null; owner_name?: string | null; file_count: number; bytes: number; bytes_human: string }[];
}

export interface AdminDataAsset {
  id: string;
  title: string;
  filename?: string | null;
  kind: string;
  visibility: string;
  size_bytes: number;
  size_human: string;
  mime?: string | null;
  tags?: string | null;
  owner_user_id?: string | null;
  owner_name?: string | null;
  tenant_id?: string | null;
  tenant_name?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface AdminDataAssetsResponse {
  total: number;
  page: number;
  size: number;
  items: AdminDataAsset[];
  summary: {
    filtered_total: number;
    filtered_bytes: number;
    filtered_bytes_human: string;
    total: number;
    total_bytes: number;
    total_bytes_human: string;
    top_owners: AdminWorkbench["top_owners"];
  };
  filters: Record<string, string>;
}

export interface AdminCatalog {
  skills: { id: string; name: string; description: string; version: string; source: string; enabled: boolean; install_path: string }[];
  connectors: { id: string; name: string; kind: string; status: string; desc: string; built_in: boolean; is_system: number; transport?: string; version?: string }[];
  summary: { skills_total: number; skills_enabled: number; connectors_total: number; connectors_system: number };
}

export interface AdminAssistantResult {
  kind: "result" | "proposal" | "unsupported" | string;
  intent: string;
  title: string;
  answer: string;
  columns: { key: string; label: string }[];
  rows: Record<string, unknown>[];
  total: number;
  actions: { label: string; to: string }[];
  examples?: string[];
  requires_confirmation?: boolean;
  proposal?: {
    id: string;
    action: string;
    target_user_id: string;
    target_name: string;
    summary: string;
    warning: string;
    expires_at: string;
    maps_to: string;
  };
  export?: { report: string; format: string; filename: string; endpoint: string };
  summary?: Record<string, unknown>;
  filters?: Record<string, unknown>;
}

export interface AdminAuditPageResponse {
  total: number;
  page: number;
  size: number;
  items: Record<string, unknown>[];
}
export interface PasswordChangeRequest {
  old_password: string;
  new_password: string;
}

async function webRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  const isForm = typeof FormData !== "undefined" && init.body instanceof FormData;
  if (init.body && !isForm && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  let token: string | null = null;
  try {
    token = localStorage.getItem(WEB_TOKEN_KEY);
  } catch {
    token = null;
  }
  if (token && !headers.has("Authorization")) headers.set("Authorization", `Bearer ${token}`);

  let res: Response;
  try {
    res = await fetch(path, { ...init, headers });
  } catch (err) {
    throw new Error(`网络请求失败：${(err as Error).message}`);
  }
  const text = await res.text();
  if (!res.ok) throw new ApiError(res.status, text);
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`响应不是合法 JSON：${text.slice(0, 200)}`);
  }
}

/** /auth/me 同一时刻仅允许一个在途请求（single-flight）；不再用 5 秒缓存遮蔽强制刷新结果 */
let meInflight: { token: string | null; promise: Promise<AuthMeResponse> } | null = null;
let meCache: { token: string | null; at: number; data: AuthMeResponse } | null = null;

function currentWebToken(): string | null {
  try {
    return localStorage.getItem(WEB_TOKEN_KEY);
  } catch {
    return null;
  }
}

function getMeShared(): Promise<AuthMeResponse> {
  const token = currentWebToken();
  if (meInflight && meInflight.token === token) return meInflight.promise;
  let promise: Promise<AuthMeResponse>;
  promise = webRequest<AuthMeResponse>("/api/v1/auth/me", { cache: "no-store" })
    .then((data) => {
      meCache = { token, at: Date.now(), data };
      return data;
    })
    .finally(() => {
      if (meInflight && meInflight.promise === promise) meInflight = null;
    });
  meInflight = { token, promise };
  return promise;
}

export const api = {
  login(username: string, password: string): Promise<LoginResponse> {
    return request<LoginResponse>("/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password })
    });
  },

  listDevices(): Promise<DeviceListResponse> {
    return request<DeviceListResponse>("/api/v1/devices");
  },

  createTask(payload: CreateTaskRequest): Promise<CreateTaskResponse> {
    return request<CreateTaskResponse>("/api/v1/tasks", {
      method: "POST",
      body: JSON.stringify(payload)
    });
  },

  getTask(taskId: string): Promise<Task> {
    return request<Task>(`/api/v1/tasks/${encodeURIComponent(taskId)}`);
  },

  cancelTask(taskId: string): Promise<CancelTaskResponse> {
    return request<CancelTaskResponse>(`/api/v1/tasks/${encodeURIComponent(taskId)}/cancel`, {
      method: "POST"
    });
  },

  /* ---------- 平台管理后台 ---------- */

  listTasks(limit = 10, deviceId?: string): Promise<TaskListResponse> {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (deviceId) qs.set("device_id", deviceId);
    return request<TaskListResponse>(`/api/v1/tasks?${qs.toString()}`);
  },

  /** 事件条数：直接读 SSE 事件流数 frame，收到 done 就断开（后端会 keepalive 长挂，不能等 EOF） */
  async countTaskEvents(
    taskId: string,
    opts: { timeLimitMs?: number } = {}
  ): Promise<{ count: number; events: string[]; stoppedBy: "done" | "timeout" | "eof"; timeLimitMs: number }> {
    const timeLimitMs = opts.timeLimitMs ?? 3000;
    const token = getToken();
    const headers = new Headers({ Accept: "text/event-stream" });
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeLimitMs);
    const events: string[] = [];
    let buffer = "";
    let stoppedBy: "done" | "timeout" | "eof" = "eof";

    try {
      const res = await fetch(`${API_BASE}/api/v1/tasks/${encodeURIComponent(taskId)}/events`, {
        headers,
        signal: controller.signal
      });
      if (!res.ok) throw new ApiError(res.status, await res.text());
      const reader = res.body?.getReader();
      if (!reader) return { count: 0, events, stoppedBy, timeLimitMs };
      const decoder = new TextDecoder();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const chunks = buffer.split(/\r?\n\r?\n/);
        buffer = chunks.pop() ?? "";
        for (const chunk of chunks) {
          const nameLine = chunk.split(/\r?\n/).find((l) => l.startsWith("event:"));
          if (!nameLine) continue;
          const name = nameLine.slice(6).trim();
          events.push(name);
          if (name === "done") {
            stoppedBy = "done";
            await reader.cancel();
            return { count: events.length, events, stoppedBy, timeLimitMs };
          }
        }
      }
    } catch (err) {
      if ((err as Error).name === "AbortError") stoppedBy = "timeout";
      else if (err instanceof ApiError) throw err;
      else if (events.length === 0) throw err;
    } finally {
      clearTimeout(timer);
    }
    return { count: events.length, events, stoppedBy, timeLimitMs };
  },

  listSessions(): Promise<SessionListResponse> {
    return request<SessionListResponse>("/api/v1/sessions");
  },

  listDepartments(): Promise<DepartmentListResponse> {
    return request<DepartmentListResponse>("/api/v1/departments");
  },

  listDeptMembers(deptId: string): Promise<DeptMemberListResponse> {
    return request<DeptMemberListResponse>(
      `/api/v1/departments/${encodeURIComponent(deptId)}/members`
    );
  },

  addDeptMember(deptId: string, payload: AddMemberRequest): Promise<AddMemberResponse> {
    return request<AddMemberResponse>(`/api/v1/departments/${encodeURIComponent(deptId)}/members`, {
      method: "POST",
      body: JSON.stringify(payload)
    });
  },

  removeDeptMember(deptId: string, userId: string): Promise<RemoveMemberResponse> {
    return request<RemoveMemberResponse>(
      `/api/v1/departments/${encodeURIComponent(deptId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" }
    );
  },

  listGrants(): Promise<GrantListResponse> {
    return request<GrantListResponse>("/api/v1/grants");
  },

  createGrant(payload: CreateGrantRequest): Promise<Grant> {
    return request<Grant>("/api/v1/grants", {
      method: "POST",
      body: JSON.stringify(payload)
    });
  },

  deleteGrant(id: string): Promise<DeleteGrantResponse> {
    return request<DeleteGrantResponse>(`/api/v1/grants/${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
  },

  listAudit(limit = 100): Promise<AuditListResponse> {
    return request<AuditListResponse>(`/api/v1/audit?limit=${encodeURIComponent(String(limit))}`);
  },

  /* ---------- 数据与知识 ---------- */

  /**
   * 服务端参数：limit / kind / q（q 匹配 title 与 tags，中文必须 encodeURIComponent，否则 400）。
   * 服务端没有 visibility 参数，可见范围只能前端本地过滤。
   */
  listData(opts: { limit?: number; kind?: DataKind; q?: string } = {}): Promise<DataListResponse> {
    const limit = opts.limit ?? 200;
    const qs = new URLSearchParams({ limit: String(limit) });
    if (opts.kind) qs.set("kind", opts.kind);
    const q = opts.q?.trim();
    if (q) qs.set("q", q); // URLSearchParams 负责 percent-encode，中文不会打穿请求行
    return request<DataListResponse>(`/api/v1/data?${qs.toString()}`);
  },

  getData(id: string): Promise<DataObject> {
    return request<DataObject>(`/api/v1/data/${encodeURIComponent(id)}`);
  },

  updateDataVisibility(id: string, visibility: DataVisibility): Promise<DataObject> {
    return request<DataObject>(`/api/v1/data/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ visibility })
    });
  },

  deleteData(id: string): Promise<{ id: string }> {
    return request<{ id: string }>(`/api/v1/data/${encodeURIComponent(id)}`, { method: "DELETE" });
  },

  uploadData(form: FormData): Promise<DataObject> {
    return request<DataObject>("/api/v1/data", { method: "POST", body: form });
  },

  /** 下载要鉴权，只能走 fetch + blob，不能用裸 <a href> */
  async downloadData(id: string): Promise<{ blob: Blob; filename: string }> {
    const token = getToken();
    const headers = new Headers();
    if (token) headers.set("Authorization", `Bearer ${token}`);
    let res: Response;
    try {
      res = await fetch(`${API_BASE}/api/v1/data/${encodeURIComponent(id)}/download`, { headers });
    } catch (err) {
      throw new Error(`网络请求失败：${(err as Error).message}`);
    }
    if (!res.ok) {
      const text = await res.text();
      if (res.status === 401 && token) unauthorizedHandler?.();
      throw new ApiError(res.status, text);
    }
    const disposition = res.headers.get("Content-Disposition") ?? "";
    const utf8 = /filename\*=utf-8''([^;]+)/i.exec(disposition);
    const plain = /filename="?([^";]+)"?/i.exec(disposition);
    let filename = "download";
    if (utf8) {
      try {
        filename = decodeURIComponent(utf8[1]);
      } catch {
        filename = utf8[1];
      }
    } else if (plain) {
      filename = plain[1];
    }
    return { blob: await res.blob(), filename };
  },

  /* ---------- 系统信息（只读） ---------- */

  systemInfo(): Promise<SystemInfo> {
    return request<SystemInfo>("/api/v1/system/info");
  },

  /* ---------- 网页端账号（设置浮层：资料 / 密码 / 只读信息） ---------- */

  getMe(): Promise<AuthMeResponse> {
    return getMeShared();
  },

  updateMe(displayName: string): Promise<AuthMeResponse> {
    return webRequest<AuthMeResponse>("/api/v1/auth/me", {
      method: "PATCH",
      body: JSON.stringify({ display_name: displayName })
    }).then((data) => {
      meCache = { token: currentWebToken(), at: Date.now(), data };
      return data;
    });
  },

  uploadAvatar(file: File): Promise<{ avatar_url: string }> {
    const form = new FormData();
    form.append("file", file);
    return webRequest<{ avatar_url: string }>("/api/v1/auth/me/avatar", {
      method: "POST",
      body: form
    }).then((data) => {
      const avatarUrl = typeof data?.avatar_url === "string" ? data.avatar_url.trim() : "";
      if (meCache && meCache.token === currentWebToken()) {
        meCache = {
          token: meCache.token,
          at: Date.now(),
          data: { ...meCache.data, avatar_url: avatarUrl }
        };
      }
      return { avatar_url: avatarUrl };
    });
  },

  deleteAvatar(): Promise<{ avatar_url: string }> {
    return webRequest<{ avatar_url: string }>("/api/v1/auth/me/avatar", {
      method: "DELETE"
    }).then((data) => {
      const avatarUrl = typeof data?.avatar_url === "string" ? data.avatar_url.trim() : "";
      if (meCache && meCache.token === currentWebToken()) {
        meCache = {
          token: meCache.token,
          at: Date.now(),
          data: { ...meCache.data, avatar_url: avatarUrl }
        };
      }
      return { avatar_url: avatarUrl };
    });
  },

  changePassword(payload: PasswordChangeRequest): Promise<{ status?: string }> {
    return webRequest<{ status?: string }>("/api/v1/auth/password", {
      method: "POST",
      body: JSON.stringify(payload)
    });
  },

  /* ---------- 模型 / 额度 / 端口（后台 ModelsPage、DeployPage 用真数据） ---------- */

  modelsDetailed(): Promise<ModelListDetailResponse> {
    return request<ModelListDetailResponse>("/api/v1/models");
  },

  createModel(payload: ModelCreateRequest): Promise<ModelInfoDetail> {
    return request<ModelInfoDetail>("/api/v1/models", {
      method: "POST",
      body: JSON.stringify(payload)
    });
  },

  deleteModel(id: string): Promise<{ ok?: boolean; deleted?: string }> {
    return request<{ ok?: boolean; deleted?: string }>(`/api/v1/models/${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
  },

  modelQuota(): Promise<ModelQuotaResponse> {
    return request<ModelQuotaResponse>("/api/v1/models/quota");
  },

  systemPorts(): Promise<PortListResponse> {
    return request<PortListResponse>("/api/v1/system/ports");
  },

  /* ---------- 平台后台 · 当前登录人与用户管理 ---------- */

  me(): Promise<AuthMeResponse> {
    return request<AuthMeResponse>("/api/v1/auth/me");
  },

  adminStats(): Promise<AdminStats> {
    return request<AdminStats>("/api/v1/admin/stats");
  },

  adminDashboard(days = 7): Promise<AdminDashboardData> {
    return request<{ ok?: boolean; data?: AdminDashboardData } | AdminDashboardData>(
      `/api/v1/admin/dashboard?days=${encodeURIComponent(String(days))}`
    ).then((payload) => unwrapData(payload) as AdminDashboardData);
  },

  adminUsers(
    query: {
      q?: string;
      type?: string;
      tenant_id?: string;
      role?: string;
      status?: string;
      inactive?: boolean | string;
      page?: number;
      size?: number;
    } = {}
  ): Promise<AdminUserListResponse> {
    const search = new URLSearchParams();
    Object.entries(query).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== "") search.set(k, String(v));
    });
    const qs = search.toString();
    return request<
      | { ok?: boolean; data?: { total?: number; page?: number; size?: number; items?: AdminUserRaw[] } }
      | AdminUserListResponse
    >(`/api/v1/admin/users${qs ? `?${qs}` : ""}`).then((payload) => {
      const data = unwrapData(payload) as {
        items?: AdminUserRaw[];
        total?: number;
        page?: number;
        size?: number;
        users?: AdminUser[];
      };
      if (Array.isArray(data?.items)) {
        return {
          users: data.items.map(toAdminUser),
          total: data.total ?? data.items.length,
          page: data.page,
          size: data.size
        };
      }
      return {
        users: Array.isArray(data?.users) ? data.users : [],
        total: data?.total ?? 0,
        page: data?.page,
        size: data?.size
      };
    });
  },

  adminTenants(): Promise<AdminTenant[]> {
    return request<{ ok?: boolean; data?: { items?: AdminTenant[] } } | { items?: AdminTenant[] }>(
      "/api/v1/admin/tenants?type=&size=100"
    ).then((payload) => {
      const data = unwrapData(payload) as { items?: AdminTenant[] };
      return Array.isArray(data?.items) ? data.items : [];
    });
  },

  createAdminUser(body: {
    account: string;
    display_name: string;
    password: string;
    role: string;
    tenant_id?: string | null;
  }): Promise<AdminUser> {
    return request<{ ok?: boolean; data?: AdminUserRaw } | AdminUserRaw>("/api/v1/admin/users", {
      method: "POST",
      body: JSON.stringify(body)
    }).then((payload) => toAdminUser(unwrapData(payload) as AdminUserRaw));
  },

  updateAdminUser(
    id: string,
    body: { display_name?: string; role?: string; status?: string; tenant_id?: string | null }
  ): Promise<AdminUser> {
    return request<{ ok?: boolean; data?: AdminUserRaw } | AdminUserRaw>(
      `/api/v1/admin/users/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify(body) }
    ).then((payload) => toAdminUser(unwrapData(payload) as AdminUserRaw));
  },

  deleteAdminUser(id: string): Promise<{ deleted?: string; deleted_at?: string; revoked_sessions?: number }> {
    return request<{ ok?: boolean; data?: { deleted?: string; deleted_at?: string; revoked_sessions?: number } }>(
      `/api/v1/admin/users/${encodeURIComponent(id)}`,
      { method: "DELETE" }
    ).then((payload) => unwrapData(payload) as { deleted?: string; deleted_at?: string; revoked_sessions?: number });
  },

  adminUser(id: string): Promise<AdminUser> {
    return request<{ ok?: boolean; data?: AdminUserRaw } | AdminUser>(`/api/v1/admin/users/${encodeURIComponent(id)}`).then((payload) => {
      const data = unwrapData(payload) as Partial<AdminUserRaw> & Partial<AdminUser>;
      if (typeof data?.user_id === "string") return toAdminUser(data as AdminUserRaw);
      return data as AdminUser;
    });
  },

  adminUserDevices(id: string): Promise<{ devices: AdminUserDevice[] }> {
    return request<{ ok?: boolean; data?: { devices?: AdminUserDevice[] } } | { devices: AdminUserDevice[] }>(
      `/api/v1/admin/users/${encodeURIComponent(id)}/devices`
    ).then((payload) => {
      const data = unwrapData(payload) as { devices?: AdminUserDevice[] };
      return { devices: Array.isArray(data?.devices) ? data.devices : [] };
    });
  },

  adminUserSessions(id: string): Promise<{ sessions: AdminUserSession[] }> {
    return request<{ ok?: boolean; data?: { sessions?: AdminUserSession[] } } | { sessions: AdminUserSession[] }>(
      `/api/v1/admin/users/${encodeURIComponent(id)}/sessions`
    ).then((payload) => {
      const data = unwrapData(payload) as { sessions?: AdminUserSession[] };
      return { sessions: Array.isArray(data?.sessions) ? data.sessions : [] };
    });
  },

  adminUserAudit(id: string): Promise<{ logs: AdminAuditRow[] }> {
    return request<{ ok?: boolean; data?: { logs?: AdminAuditRow[] } } | { logs: AdminAuditRow[] }>(
      `/api/v1/admin/users/${encodeURIComponent(id)}/audit`
    ).then((payload) => {
      const data = unwrapData(payload) as { logs?: AdminAuditRow[] };
      return { logs: Array.isArray(data?.logs) ? data.logs : [] };
    });
  },

  disableAdminUser(id: string): Promise<{ status?: string; revoked_sessions?: number }> {
    return request<{ ok?: boolean; data?: { status?: string; revoked_sessions?: number } }>(
      `/api/v1/admin/users/${encodeURIComponent(id)}/disable`,
      { method: "POST" }
    ).then((payload) => unwrapData(payload) as { status?: string; revoked_sessions?: number });
  },

  enableAdminUser(id: string): Promise<{ status?: string }> {
    return request<{ ok?: boolean; data?: { status?: string } }>(
      `/api/v1/admin/users/${encodeURIComponent(id)}/enable`,
      { method: "POST" }
    ).then((payload) => unwrapData(payload) as { status?: string });
  },

  resetAdminUserPassword(
    id: string
  ): Promise<{ status?: string; temp_password?: string; revoked_sessions?: number }> {
    return request<{ ok?: boolean; data?: { status?: string; temp_password?: string; revoked_sessions?: number } }>(
      `/api/v1/admin/users/${encodeURIComponent(id)}/reset-password`,
      { method: "POST" }
    ).then((payload) => unwrapData(payload) as { status?: string; temp_password?: string; revoked_sessions?: number });
  },

  adminWorkbench(): Promise<AdminWorkbench> {
    return request<{ ok?: boolean; data?: AdminWorkbench } | AdminWorkbench>("/api/v1/admin/workbench").then(
      (payload) => unwrapData(payload) as AdminWorkbench
    );
  },

  adminDataAssets(
    query: { q?: string; kind?: string; visibility?: string; owner?: string; sort?: string; page?: number; size?: number } = {}
  ): Promise<AdminDataAssetsResponse> {
    const search = new URLSearchParams();
    Object.entries(query).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== "") search.set(k, String(v));
    });
    const qs = search.toString();
    return request<{ ok?: boolean; data?: AdminDataAssetsResponse }>(`/api/v1/admin/data-assets${qs ? `?${qs}` : ""}`).then(
      (payload) => unwrapData(payload) as AdminDataAssetsResponse
    );
  },

  adminCatalog(): Promise<AdminCatalog> {
    return request<{ ok?: boolean; data?: AdminCatalog }>("/api/v1/admin/catalog").then(
      (payload) => unwrapData(payload) as AdminCatalog
    );
  },

  adminAssistantQuery(message: string): Promise<AdminAssistantResult> {
    return request<{ ok?: boolean; data?: AdminAssistantResult }>("/api/v1/admin/assistant/query", {
      method: "POST",
      body: JSON.stringify({ message })
    }).then((payload) => unwrapData(payload) as AdminAssistantResult);
  },

  adminAssistantConfirm(proposalId: string): Promise<Record<string, unknown>> {
    return request<{ ok?: boolean; data?: Record<string, unknown> }>("/api/v1/admin/assistant/confirm", {
      method: "POST",
      body: JSON.stringify({ proposal_id: proposalId })
    }).then((payload) => unwrapData(payload) as Record<string, unknown>);
  },

  adminAssistantCancel(proposalId: string): Promise<Record<string, unknown>> {
    return request<{ ok?: boolean; data?: Record<string, unknown> }>("/api/v1/admin/assistant/cancel", {
      method: "POST",
      body: JSON.stringify({ proposal_id: proposalId })
    }).then((payload) => unwrapData(payload) as Record<string, unknown>);
  },

  async adminAssistantExport(report: string): Promise<{ blob: Blob; filename: string }> {
    const token = getToken();
    const headers = new Headers();
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const res = await fetch(`${API_BASE}/api/v1/admin/assistant/export?report=${encodeURIComponent(report)}`, { headers });
    if (!res.ok) throw new ApiError(res.status, await res.text());
    return { blob: await res.blob(), filename: `inactive_users.csv` };
  },

  adminAudit(
    query: { page?: number; size?: number; actor?: string; action?: string; result?: string; from?: string; to?: string } = {}
  ): Promise<AdminAuditPageResponse> {
    const search = new URLSearchParams();
    Object.entries(query).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== "") search.set(k, String(v));
    });
    const qs = search.toString();
    return request<{ ok?: boolean; data?: AdminAuditPageResponse }>(`/api/v1/admin/audit${qs ? `?${qs}` : ""}`).then(
      (payload) => unwrapData(payload) as AdminAuditPageResponse
    );
  },
};
export function taskEventsUrl(taskId: string): string {
  return `${API_BASE}/api/v1/tasks/${encodeURIComponent(taskId)}/events`;
}
