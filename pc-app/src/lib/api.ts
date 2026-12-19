import { invoke } from "@tauri-apps/api/core";
import { APP_VERSION, SERVER_HTTP_BASE } from "./config";

export interface LoginResponse {
  token: string;
  user_id: string;
}

export interface DeviceInfo {
  device_id: string;
  display_name: string;
  kind: string;
  os?: string;
  capabilities: string[];
  last_seen_at?: string;
  status: "online" | "offline";
}

export interface RegisterResponse {
  device_id: string;
  device_token: string;
  device?: DeviceInfo;
}

export class ApiError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, message: string, body: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

function backendMessageOf(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const b = body as Record<string, unknown>;
  const err = b.error;
  if (err && typeof err === "object") {
    const msg = (err as Record<string, unknown>).message;
    if (typeof msg === "string" && msg.trim()) return msg.trim();
  }
  if (typeof b.message === "string" && b.message.trim()) return b.message.trim();
  if (typeof b.detail === "string" && b.detail.trim()) return b.detail.trim();
  return "";
}

async function request<T>(
  path: string,
  init: RequestInit & { userToken?: string } = {}
): Promise<T> {
  const headers: Record<string, string> = {};
  // multipart 上传由浏览器自己带 boundary，不能手动写 Content-Type
  if (!(init.body instanceof FormData)) headers["Content-Type"] = "application/json";
  Object.assign(headers, (init.headers as Record<string, string>) ?? {});
  if (init.userToken) headers["Authorization"] = `Bearer ${init.userToken}`;

  const res = await fetch(`${SERVER_HTTP_BASE}${path}`, { ...init, headers });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const backendMsg = backendMessageOf(body);
    const detail = backendMsg || (typeof body === "string" ? body : JSON.stringify(body));
    const msg = backendMsg || `HTTP ${res.status} ${path} → ${detail}`;
    throw new ApiError(res.status, msg, body);
  }
  return body as T;
}

/** 契约 1：登录拿用户 Bearer token */
export function login(username: string, password: string): Promise<LoginResponse> {
  return request<LoginResponse>("/api/v1/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
}

/** 当前账号资料（含头像）：GET /api/v1/auth/me */
export interface AuthMeResponse {
  user_id: string;
  display_name?: string;
  avatar_url?: string | null;
  dept_id?: string;
  dept_name?: string;
  role?: string;
  is_primary?: boolean;
}

export interface AvatarResponse {
  avatar_url: string;
}

export function getMe(userToken: string): Promise<AuthMeResponse> {
  return request<AuthMeResponse>("/api/v1/auth/me", { userToken });
}

/** 上传/替换头像：multipart 字段名固定为 file */
export function uploadAvatar(userToken: string, file: File): Promise<AvatarResponse> {
  const form = new FormData();
  form.append("file", file, file.name);
  return request<AvatarResponse>("/api/v1/auth/me/avatar", {
    method: "POST",
    userToken,
    body: form,
  });
}

/** 删除头像并恢复默认首字 */
export function deleteAvatar(userToken: string): Promise<AvatarResponse> {
  return request<AvatarResponse>("/api/v1/auth/me/avatar", {
    method: "DELETE",
    userToken,
  });
}

/** 当前账号套餐（真实读取 /api/v1/subscription；套餐名缺失时再按 plan_id 对照 /api/v1/plans） */
export interface SubscriptionInfo {
  plan_id?: string | null;
  plan_name?: string | null;
  name?: string | null;
  plan?: string | null;
  status?: string | null;
  renew_at?: string | null;
  seats?: number | null;
  used_seats?: number | null;
  quota?: { used?: number; limit?: number; unit?: string } | null;
  [key: string]: unknown;
}

export interface PlanInfo {
  id: string;
  name: string;
  [key: string]: unknown;
}

export interface PlanListResponse {
  plans?: PlanInfo[];
  current_plan_id?: string | null;
}

export function getSubscription(userToken: string): Promise<SubscriptionInfo> {
  return request<SubscriptionInfo>("/api/v1/subscription", { userToken });
}

export function listPlans(userToken: string): Promise<PlanListResponse> {
  return request<PlanListResponse>("/api/v1/plans", { userToken });
}

/**
 * 演示账号凭据。取值顺序：
 * 1. 构建期 `import.meta.env.REPACECLAW_DEMO_USER / REPACECLAW_DEMO_PASSWORD`；
 * 2. 运行期进程环境同名变量（Tauri 命令 `demo_credentials` 读 std::env）；
 * 3. 都没有时不内置口令；由部署环境显式提供演示账号凭据。
 */
const FALLBACK_DEMO_USER = "admin";
const FALLBACK_DEMO_PASSWORD = "";

let demoCache: { username: string; password: string } | null = null;

export async function demoCredentials(): Promise<{ username: string; password: string }> {
  if (demoCache) return demoCache;
  const env =
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
  let username = (env.REPACECLAW_DEMO_USER ?? "").trim();
  let password = (env.REPACECLAW_DEMO_PASSWORD ?? "").trim();
  const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  if (inTauri) {
    try {
      const [u, p] = await invoke<[string | null, string | null]>("demo_credentials");
      username = (u ?? username).trim();
      password = (p ?? password).trim();
    } catch {
      /* 旧版本地壳没有该命令时忽略，走兜底 */
    }
  }
  demoCache = {
    username: username || FALLBACK_DEMO_USER,
    password: password || FALLBACK_DEMO_PASSWORD,
  };
  return demoCache;
}

/** Rust 侧采集的宿主环境（src-tauri/src/lib.rs::host_env） */
export interface HostEnv {
  os: string;
  platform: string;
  os_version: string;
  arch: string;
  shell: string;
  shell_version: string;
  hostname: string;
  agent_version: string;
}

/** 注册载荷：必须让服务端知道目标机是 Windows + PowerShell 5.1，planner 才不会生成 bash 语法 */
export function buildRegisterPayload(
  displayName: string,
  env: HostEnv,
  deviceId: string | null
): Record<string, unknown> {
  return {
    device_id: deviceId,
    display_name: displayName,
    kind: "local",
    os: env.os,
    platform: env.platform,
    os_version: env.os_version,
    arch: env.arch,
    shell: env.shell,
    shell_version: env.shell_version,
    hostname: env.hostname,
    capabilities: ["shell", "browser", "cdp"],
    agent_version: env.agent_version || APP_VERSION,
  };
}

/** 契约 2：注册设备（首次注册 deviceId=null；能力刷新时传已有 device_id，服务端复用同一 id） */
export function registerDevice(
  userToken: string,
  displayName: string,
  env: HostEnv,
  deviceId: string | null = null
): Promise<RegisterResponse> {
  return request<RegisterResponse>("/api/v1/devices/register", {
    method: "POST",
    userToken,
    body: JSON.stringify(buildRegisterPayload(displayName, env, deviceId)),
  });
}

/** 契约 2：设备列表，用于验收时确认 status=online */
export function listDevices(userToken: string): Promise<{ devices: DeviceInfo[] }> {
  return request<{ devices: DeviceInfo[] }>("/api/v1/devices", { userToken });
}

/** 契约：模型清单（服务端未上线时由调用方静默回落内置三档） */
export interface ModelInfo {
  id: string;
  name: string;
  /** 服务端标记的默认模型，新会话用它 */
  default?: boolean;
  /** 服务端真实返回的上下文/价格/启用字段（按接口原样保留，缺失时为 undefined） */
  context?: number | string | null;
  price_in?: number | null;
  price_out?: number | null;
  enabled?: boolean | null;
}

export function listModels(userToken: string): Promise<{ models: ModelInfo[] }> {
  return request<{ models: ModelInfo[] }>("/api/v1/models", { userToken });
}

/** 工作台：模型详细字段（context / price / enabled / default） */
export interface ModelInfoDetail extends ModelInfo {
  context?: number | string | null;
  price_in?: number | null;
  price_out?: number | null;
  enabled?: boolean | null;
}

export interface ModelListDetailResponse {
  models: ModelInfoDetail[];
  default_id?: string | null;
  default?: string | null;
}

export function listModelsDetailed(userToken: string): Promise<ModelListDetailResponse> {
  return request<ModelListDetailResponse>("/api/v1/models", { userToken });
}

/** 工作台：当前账号模型用量配额 */
export interface ModelQuotaResponse {
  used: number;
  limit: number;
  unit: string;
  by_model: { id: string; used: number }[];
}

export function getModelQuota(userToken: string): Promise<ModelQuotaResponse> {
  return request<ModelQuotaResponse>("/api/v1/models/quota", { userToken });
}

/** 插件 · 技能：连接器列表与启停 */
export interface ConnectorInfo {
  id: string;
  name: string;
  kind?: string;
  status: "enabled" | "disabled" | string;
  version?: string;
  desc?: string;
  /** 底座系统级连接器（New API / Casdoor / 数据授权单）：仅管理员可见，前端一律不渲染 */
  is_system?: number | boolean;
  system?: boolean | number;
}

export interface ConnectorListResponse {
  connectors: ConnectorInfo[];
}

/** 前端兜底：带 is_system / system: true 的系统级连接器一律不进入插件列表。 */
export function isSystemConnector(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const rec = item as Record<string, unknown>;
  const sys = rec.is_system;
  const flag = rec.system;
  return (
    sys === true || sys === 1 || sys === "1" || sys === "true" ||
    flag === true || flag === 1 || flag === "1" || flag === "true"
  );
}

export async function listConnectors(userToken: string): Promise<ConnectorListResponse> {
  const res = await request<ConnectorListResponse>("/api/v1/connectors", { userToken });
  return { ...res, connectors: (res.connectors ?? []).filter((c) => !isSystemConnector(c)) };
}

export function patchConnector(
  userToken: string,
  id: string,
  status: "enabled" | "disabled"
): Promise<ConnectorListResponse | { status?: string }> {
  return request<ConnectorListResponse | { status?: string }>(
    `/api/v1/connectors/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      userToken,
      body: JSON.stringify({ status }),
    }
  );
}

export interface SkillInfo {
  id: string;
  name: string;
  description?: string | null;
  desc?: string | null;
  status?: string | null;
  enabled?: boolean | null;
  version?: string | null;
  [key: string]: unknown;
}

/** 返回原始对象：skills 为空数组时服务端会带真实 reason / sources_checked */
export function listSkills(userToken: string): Promise<unknown> {
  return request<unknown>("/api/v1/skills", { userToken });
}

/** 定时任务 */
export interface ScheduleInfo {
  id: string;
  title: string;
  cron: string;
  prompt: string;
  device_id?: string | null;
  enabled: boolean;
  last_run_at?: string | null;
  next_run_at?: string | null;
  last_run?: string | null;
  next_run?: string | null;
  last_task_id?: string | null;
  last_error?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  [key: string]: unknown;
}

export interface SchedulePayload {
  title: string;
  cron: string;
  prompt: string;
  device_id?: string | null;
  enabled: boolean;
}

export function listSchedules(userToken: string): Promise<unknown> {
  return request<unknown>("/api/v1/schedules", { userToken });
}

export function createSchedule(userToken: string, payload: SchedulePayload): Promise<unknown> {
  return request<unknown>("/api/v1/schedules", {
    method: "POST",
    userToken,
    body: JSON.stringify(payload),
  });
}

export function patchSchedule(
  userToken: string,
  id: string,
  payload: Record<string, unknown>
): Promise<unknown> {
  return request<unknown>(`/api/v1/schedules/${encodeURIComponent(id)}`, {
    method: "PATCH",
    userToken,
    body: JSON.stringify(payload),
  });
}

export function deleteSchedule(userToken: string, id: string): Promise<unknown> {
  return request<unknown>(`/api/v1/schedules/${encodeURIComponent(id)}`, {
    method: "DELETE",
    userToken,
  });
}

export function runSchedule(userToken: string, id: string): Promise<unknown> {
  return request<unknown>(`/api/v1/schedules/${encodeURIComponent(id)}/run`, {
    method: "POST",
    userToken,
  });
}

/** 资料库 */
export interface DataObjectInfo {
  id: string;
  title: string;
  kind: string;
  size_bytes?: number | null;
  size?: number | null;
  visibility?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  mime?: string | null;
  type?: string | null;
  ext?: string | null;
  filename?: string | null;
  tags?: string[] | string | null;
  owner_dept_id?: string | null;
  owner_user_id?: string | null;
  sha256?: string | null;
  /** 单会话文件归属（以服务端返回为准）：未绑定为 null */
  session_id?: string | null;
  session_title?: string | null;
  bound_at?: string | null;
  sessions?: { id: string; title?: string | null }[] | null;
}

export interface SessionFileListResponse {
  session_id: string;
  files: DataObjectInfo[];
  total?: number;
  limit?: number | null;
  sort?: string;
}

export interface DataObjectListResponse {
  items: DataObjectInfo[];
  total?: number;
  [key: string]: unknown;
}

export function listData(
  userToken: string,
  opts: { limit?: number; kind?: string; q?: string } = {}
): Promise<DataObjectListResponse> {
  const qs = new URLSearchParams();
  if (opts.limit != null) qs.set("limit", String(opts.limit));
  if (opts.kind) qs.set("kind", opts.kind);
  if (opts.q) qs.set("q", opts.q);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return request<DataObjectListResponse>(`/api/v1/data${suffix}`, { userToken });
}

/** 当前会话已关联文件（唯一可信来源） */
export function listSessionFiles(userToken: string, sessionId: string): Promise<SessionFileListResponse> {
  return request<SessionFileListResponse>(
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/files`,
    { userToken }
  );
}

/** 批量把 data 绑定到会话；文件已属于其他会话时服务端返回 409（ApiError.message 为中文原因） */
export function bindSessionFiles(
  userToken: string,
  sessionId: string,
  dataIds: string[]
): Promise<{ session_id: string; files: DataObjectInfo[] }> {
  return request<{ session_id: string; files: DataObjectInfo[] }>(
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/files`,
    {
      method: "POST",
      userToken,
      body: JSON.stringify({ data_ids: dataIds }),
    }
  );
}

/** 从会话解绑文件（文件恢复为未绑定） */
export function unbindSessionFile(
  userToken: string,
  sessionId: string,
  dataId: string
): Promise<{ ok?: boolean }> {
  return request<{ ok?: boolean }>(
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(dataId)}`,
    { method: "DELETE", userToken }
  );
}

export function deleteDataObject(userToken: string, id: string): Promise<{ status?: string }> {
  return request<{ status?: string }>(`/api/v1/data/${encodeURIComponent(id)}`, {
    method: "DELETE",
    userToken,
  });
}

export function uploadDataObject(
  userToken: string,
  form: FormData
): Promise<Partial<DataObjectInfo> & { id?: string }> {
  return request<Partial<DataObjectInfo> & { id?: string }>("/api/v1/data", {
    method: "POST",
    userToken,
    body: form,
  });
}

export function patchDataObject(
  userToken: string,
  id: string,
  payload: { title?: string; tags?: string[]; visibility?: string }
): Promise<Partial<DataObjectInfo>> {
  return request<Partial<DataObjectInfo>>(`/api/v1/data/${encodeURIComponent(id)}`, {
    method: "PATCH",
    userToken,
    body: JSON.stringify(payload),
  });
}

export async function downloadDataObject(
  userToken: string,
  id: string
): Promise<{ blob: Blob; filename: string; contentType: string }> {
  const headers: Record<string, string> = { Accept: "*/*" };
  if (userToken) headers["Authorization"] = `Bearer ${userToken}`;
  const res = await fetch(`${SERVER_HTTP_BASE}/api/v1/data/${encodeURIComponent(id)}/download`, {
    headers,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} /api/v1/data/${encodeURIComponent(id)}/download → ${detail.slice(0, 300)}`);
  }
  const blob = await res.blob();
  const cd = res.headers.get("Content-Disposition") ?? "";
  let filename = "";
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(cd);
  if (star) {
    try {
      filename = decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
    } catch {
      filename = star[1].trim().replace(/^"|"$/g, "");
    }
  }
  if (!filename) {
    const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(cd);
    if (plain) filename = plain[1].trim();
  }
  return { blob, filename, contentType: res.headers.get("Content-Type") ?? "" };
}

/** 推理强度：随发送/执行请求上送，按会话记忆（默认 medium） */
export type ReasoningEffort = "low" | "medium" | "high";

/** 契约 3：下发任务（按会话重试用：服务端把这条 instruction 派给指定设备执行） */
export interface CreateTaskResponse {
  task_id: string;
  status?: string;
}

export function createTask(
  userToken: string,
  body: {
    instruction: string;
    device_id?: string;
    session_id?: string;
    model?: string;
    reasoning_effort?: ReasoningEffort;
    file_ids?: string[];
  }
): Promise<CreateTaskResponse> {
  return request<CreateTaskResponse>("/api/v1/tasks", {
    method: "POST",
    userToken,
    body: JSON.stringify(body),
  });
}

/** 会话里的消息（多端同步按 message_id 去重） */
export interface ChatMessageRow {
  message_id: string;
  session_id?: string;
  role: "user" | "assistant" | string;
  content: string;
  created_at?: string;
}

/** 会话列表行（多端同步：title / status / agent 变化即时反映） */
export interface SessionRow {
  id: string;
  title?: string;
  status?: string;
  parent_id?: string | null;
  /** 服务端父子会话真实字段：parent_title / children_count / depth 只读，用于核对归属 */
  parent_title?: string | null;
  parent_session_id?: string | null;
  children_count?: number;
  depth?: number;
  workspace_id?: string | null;
  created_at?: string | null;
  agent_name?: string;
  agent_id?: string;
  /** 服务端有 generation_owner 就用它；没有时退回 device_id 作为生成归属 */
  generation_owner?: string | null;
  device_id?: string | null;
  /** 系统会话（casual 随手问）：is_system=1，不删除 / 不改名 / 不移动，且不进会话列表 */
  is_system?: boolean | number | null;
  /** 置顶 */
  pinned?: boolean | number | null;
  /** 已归档（后端 archived=true 且 status=archived） */
  archived?: boolean | number | null;
  updated_at?: string | null;
}

/** 服务端登记会话：拿到服务端 id 后 /api/v1/chat 才有会话可写 */
export async function createSession(
  userToken: string,
  title: string,
  parentId: string | null,
  workspaceId?: string | null
): Promise<SessionRow> {
  const res = await fetch(`${SERVER_HTTP_BASE}/api/v1/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${userToken}` },
    body: JSON.stringify({
      title,
      parent_id: parentId,
      ...(workspaceId ? { workspace_id: workspaceId } : {}),
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    let parsed: unknown = null;
    try { parsed = detail ? JSON.parse(detail) : null; } catch { parsed = detail; }
    const backendMsg = backendMessageOf(parsed);
    throw new ApiError(
      res.status,
      backendMsg || `HTTP ${res.status} /api/v1/sessions → ${detail.slice(0, 300)}`,
      parsed
    );
  }
  return (await res.json()) as SessionRow;
}

/** 增量拉会话消息：since = 本端最后一条 message_id。服务端未上线（404）由调用方静默跳过。 */
export function listChatMessages(
  userToken: string,
  sessionId: string,
  since?: string
): Promise<{ messages: ChatMessageRow[] }> {
  const q = new URLSearchParams({ session_id: sessionId });
  if (since) q.set("since", since);
  return request<{ messages: ChatMessageRow[] }>(`/api/v1/chat/messages?${q.toString()}`, { userToken });
}

/** 会话列表（15s 轮询 + 窗口聚焦立即拉）；侧栏要展示已归档分组，必须带 include_archived=true */
export function listSessions(userToken: string): Promise<{ sessions: SessionRow[] }> {
  return request<{ sessions: SessionRow[] }>("/api/v1/sessions?include_archived=true", { userToken });
}

export interface SessionPatchPayload {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  parent_id?: string | null;
}

/** 会话更新：置顶/取消置顶、归档/取消归档、重命名等，返回服务端真实落库行 */
export function patchSession(
  userToken: string,
  sessionId: string,
  payload: SessionPatchPayload
): Promise<SessionRow> {
  return request<SessionRow>(`/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    userToken,
    body: JSON.stringify(payload),
  });
}

/** 删除会话（后端既有语义：DELETE 标记 archived，返回归档后的会话行） */
export function deleteSession(userToken: string, sessionId: string): Promise<SessionRow> {
  return request<SessionRow>(`/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
    userToken,
  });
}

/** 对话接口未上线（404）时抛这个：调用方只红字提示，绝不回退成派任务冒充回答 */
export class ChatNotReadyError extends Error {
  constructor() {
    super("对话接口未就绪 · POST /api/v1/chat");
    this.name = "ChatNotReadyError";
  }
}

/**
 * 契约：对话（四端对齐清单 §三 主按钮）。服务端按 SSE 推增量；返回 JSON 时整段当一段。
 * 未上线（404）抛 ChatNotReadyError；其它失败抛普通 Error。
 */
export async function chatStream(
  userToken: string,
  body: {
    session_id?: string;
    content: string;
    model?: string;
    reasoning_effort?: ReasoningEffort;
    /** 当前选中的真实设备；直连对话（__direct_chat__）不传 */
    device_id?: string;
    /** 会话已关联 / 本次新绑定的 data id 数组，服务端读取文件内容注入模型上下文 */
    file_ids?: string[];
  },
  onDelta: (text: string) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await fetch(`${SERVER_HTTP_BASE}/api/v1/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      Authorization: `Bearer ${userToken}`,
    },
    body: JSON.stringify(body),
    signal,
  });
  if (res.status === 404) throw new ChatNotReadyError();
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    let parsed: unknown = null;
    try { parsed = detail ? JSON.parse(detail) : null; } catch { parsed = detail; }
    const backendMsg = backendMessageOf(parsed);
    throw new ApiError(
      res.status,
      backendMsg || `HTTP ${res.status} /api/v1/chat → ${detail.slice(0, 300)}`,
      parsed
    );
  }
  const ctype = res.headers.get("content-type") ?? "";
  if (ctype.includes("text/event-stream") && res.body) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const obj = JSON.parse(payload) as { delta?: string; content?: string; text?: string; done?: boolean };
          const piece = obj.delta ?? obj.content ?? obj.text ?? "";
          if (piece) onDelta(piece);
        } catch {
          onDelta(payload);
        }
      }
    }
    return;
  }
  const text = await res.text();
  let piece = "";
  try {
    const obj = JSON.parse(text) as { reply?: string; content?: string; text?: string; message?: string };
    piece = obj.reply ?? obj.content ?? obj.text ?? obj.message ?? "";
  } catch {
    piece = text;
  }
  if (piece) onDelta(piece);
}
