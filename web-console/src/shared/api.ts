import type {
  ArtifactInfo,
  ArtifactListResponse,
  AvatarUploadResponse,
  CancelTaskResponse,
  ConnectorListResponse,
  CreateTaskRequest,
  CreateTaskResponse,
  DataObjectInfo,
  DataObjectListResponse,
  DeviceListResponse,
  LoginResponse,
  LoginSessionListResponse,
  MeResponse,
  ModelListDetailResponse,
  ModelListResponse,
  ModelQuotaResponse,
  PasswordChangeRequest,
  PlanListResponse,
  PortListResponse,
  PrefsResponse,
  Session,
  SessionCreateRequest,
  SessionDeleteResponse,
  SessionFilesResponse,
  SessionListResponse,
  SessionPatchRequest,
  SubscriptionInfo,
  TaskListResponse,
  WecomAuthSession,
  WecomDisconnectResult,
  WecomStatus,
  WecomTestResult
} from "./types";
import { isSystemConnector } from "./types";

// 一律同源相对路径：生产由 ai.repaceclaw.com 的 /api 反代到后端，
// 本地自查由 _verify/serve-ai.mjs 反代，不写死域名。
export const API_PREFIX = "/api/v1";
export const TOKEN_KEY = "ai_token";
export const USER_KEY = "ai_user";

export class ApiError extends Error {
  readonly status: number;
  readonly detail: string;
  readonly code: string;

  constructor(status: number, detail: string, code = "") {
    super(detail ? `HTTP ${status} · ${detail}` : `HTTP ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
    this.code = code;
  }
}

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function getUserId(): string | null {
  try {
    return localStorage.getItem(USER_KEY);
  } catch {
    return null;
  }
}

/** 401 时通知上层清登录态 */
let unauthorizedHandler: (() => void) | null = null;
export function onUnauthorized(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

async function parseErrorBody(res: Response): Promise<{ detail: string; code: string }> {
  const text = await res.text().catch(() => "");
  if (!text) return { detail: res.statusText || "请求失败", code: "" };
  try {
    const body = JSON.parse(text) as {
      code?: unknown;
      detail?: unknown;
      message?: unknown;
      error?: { code?: unknown; message?: unknown; detail?: unknown };
    };
    const nested = body.error;
    let code = "";
    if (nested && typeof nested === "object" && typeof nested.code === "string") code = nested.code;
    else if (typeof body.code === "string") code = body.code;
    let candidate: unknown = body.detail ?? body.message;
    if (nested && typeof nested === "object") {
      if (typeof nested.message === "string") candidate = nested.message;
      else if (typeof nested.detail === "string") candidate = nested.detail;
    }
    if (code && candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      const msg = (candidate as { message?: unknown }).message;
      if (typeof msg === "string") candidate = msg;
    }
    if (typeof candidate === "string") return { detail: candidate, code };
    if (candidate != null) return { detail: JSON.stringify(candidate), code };
    return { detail: text.slice(0, 300), code };
  } catch {
    /* 非 JSON，原样返回 */
  }
  return { detail: text.slice(0, 300), code: "" };
}

async function parseDetail(res: Response): Promise<string> {
  return (await parseErrorBody(res)).detail;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  const isForm = typeof FormData !== "undefined" && init.body instanceof FormData;
  if (init.body && !isForm && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const token = getToken();
  if (token && !headers.has("Authorization")) headers.set("Authorization", `Bearer ${token}`);

  let res: Response;
  try {
    res = await fetch(path, { ...init, headers });
  } catch (err) {
    throw new ApiError(0, `网络请求失败：${(err as Error).message}`);
  }

  if (!res.ok) {
    const { detail, code } = await parseErrorBody(res);
    if (res.status === 401 && token) unauthorizedHandler?.();
    throw new ApiError(res.status, detail, code);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError(res.status, `响应不是合法 JSON：${text.slice(0, 120)}`);
  }
}

export const api = {
  login(username: string, password: string): Promise<LoginResponse> {
    return request<LoginResponse>(`${API_PREFIX}/auth/login`, {
      method: "POST",
      body: JSON.stringify({ username, password })
    });
  },

  listDevices(): Promise<DeviceListResponse> {
    return request<DeviceListResponse>(`${API_PREFIX}/devices`);
  },

  listSessions(): Promise<SessionListResponse> {
    // 侧栏需要展示「已归档」分组：必须带回 archived=true 的会话
    return request<SessionListResponse>(`${API_PREFIX}/sessions?include_archived=true`);
  },

  createSession(payload: SessionCreateRequest): Promise<Session> {
    return request<Session>(`${API_PREFIX}/sessions`, {
      method: "POST",
      body: JSON.stringify(payload)
    });
  },

  patchSession(sessionId: string, payload: SessionPatchRequest): Promise<Session> {
    return request<Session>(`${API_PREFIX}/sessions/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      body: JSON.stringify(payload)
    });
  },

  /** 会话详情：多端同步靠 status=running + generation_owner 判断「另一台设备正在生成」 */
  getSession(sessionId: string): Promise<Session> {
    return request<Session>(`${API_PREFIX}/sessions/${encodeURIComponent(sessionId)}`);
  },

  /** 后端 DELETE = 归档（返回 status: archived），不是物理删除 */
  archiveSession(sessionId: string): Promise<SessionDeleteResponse> {
    return request<SessionDeleteResponse>(`${API_PREFIX}/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE"
    });
  },

  listTasks(sessionId: string, limit = 50): Promise<TaskListResponse> {
    const qs = new URLSearchParams({ session_id: sessionId, limit: String(limit) });
    return request<TaskListResponse>(`${API_PREFIX}/tasks?${qs.toString()}`);
  },

  createTask(payload: CreateTaskRequest): Promise<CreateTaskResponse> {
    return request<CreateTaskResponse>(`${API_PREFIX}/tasks`, {
      method: "POST",
      body: JSON.stringify(payload)
    });
  },

  cancelTask(taskId: string): Promise<CancelTaskResponse> {
    return request<CancelTaskResponse>(`${API_PREFIX}/tasks/${encodeURIComponent(taskId)}/cancel`, {
      method: "POST"
    });
  },

  /** 模型清单：后端未启用时抛 ApiError(404)，由调用方回落内置三档 */
  listModels(): Promise<ModelListResponse> {
    return request<ModelListResponse>(`${API_PREFIX}/models`);
  },

  /* ---------- 当前账号（H5 设置页 / 账号管理） ---------- */

  getMe(): Promise<MeResponse> {
    // 账号头像是跨端同步唯一事实源：禁止浏览器/WebView 复用旧响应
    return request<MeResponse>(`${API_PREFIX}/auth/me`, { cache: "no-store" });
  },

  updateMe(displayName: string): Promise<MeResponse> {
    return request<MeResponse>(`${API_PREFIX}/auth/me`, {
      method: "PATCH",
      body: JSON.stringify({ display_name: displayName })
    });
  },

  uploadAvatar(file: File): Promise<AvatarUploadResponse> {
    const form = new FormData();
    form.append("file", file);
    return request<AvatarUploadResponse>(`${API_PREFIX}/auth/me/avatar`, {
      method: "POST",
      body: form
    });
  },

  deleteAvatar(): Promise<AvatarUploadResponse> {
    return request<AvatarUploadResponse>(`${API_PREFIX}/auth/me/avatar`, {
      method: "DELETE"
    });
  },

  changePassword(payload: PasswordChangeRequest): Promise<{ status?: string }> {
    return request<{ status?: string }>(`${API_PREFIX}/auth/password`, {
      method: "POST",
      body: JSON.stringify(payload)
    });
  },

  /* ---------- 设置页：模型 / 套餐 / 订阅 / 连接器 / 会话安全 / 端口 / 偏好 / 数据 ---------- */

  /** 设置页要 context、price、enabled，比下拉用的 listModels 多几个字段 */
  listModelsDetailed(): Promise<ModelListDetailResponse> {
    return request<ModelListDetailResponse>(`${API_PREFIX}/models`);
  },

  getModelQuota(): Promise<ModelQuotaResponse> {
    return request<ModelQuotaResponse>(`${API_PREFIX}/models/quota`);
  },

  listPlans(): Promise<PlanListResponse> {
    return request<PlanListResponse>(`${API_PREFIX}/plans`);
  },

  getSubscription(): Promise<SubscriptionInfo> {
    return request<SubscriptionInfo>(`${API_PREFIX}/subscription`);
  },

  async listConnectors(): Promise<ConnectorListResponse> {
    const res = await request<ConnectorListResponse>(`${API_PREFIX}/connectors`);
    // 前端兜底：即使后端漏过滤，系统级条目也不进入插件/连接器列表
    return { ...res, connectors: (res.connectors ?? []).filter((c) => !isSystemConnector(c)) };
  },

  /** 连接器启停：契约给的是 PATCH /connectors/{id} */
  patchConnector(id: string, status: "enabled" | "disabled"): Promise<ConnectorListResponse | { status?: string }> {
    return request<ConnectorListResponse | { status?: string }>(`${API_PREFIX}/connectors/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ status })
    });
  },

  /* ---------- 企业微信账号级内置插件（仅走 /plugins/wecom/*；内置条目不可 PATCH /connectors/builtin_wecom） ---------- */

  getWecomStatus(): Promise<WecomStatus> {
    return request<WecomStatus>(`${API_PREFIX}/plugins/wecom/status`);
  },

  connectWecom(): Promise<WecomAuthSession> {
    return request<WecomAuthSession>(`${API_PREFIX}/plugins/wecom/connect`, { method: "POST" });
  },

  getWecomConnect(authId: string): Promise<WecomAuthSession> {
    return request<WecomAuthSession>(
      `${API_PREFIX}/plugins/wecom/connect/${encodeURIComponent(authId)}`
    );
  },

  cancelWecomConnect(authId: string): Promise<WecomAuthSession> {
    return request<WecomAuthSession>(
      `${API_PREFIX}/plugins/wecom/connect/${encodeURIComponent(authId)}/cancel`,
      { method: "POST" }
    );
  },

  /** 二维码接口需要 Authorization，必须带 token fetch 成 blob 后再 object URL 渲染 */
  async fetchWecomQrBlob(qrUrl: string): Promise<Blob> {
    const url = /^https?:\/\//i.test(qrUrl)
      ? qrUrl
      : qrUrl.startsWith("/")
        ? qrUrl
        : `${API_PREFIX}${qrUrl.startsWith("/") ? "" : "/"}${qrUrl}`;
    const headers = new Headers();
    headers.set("Accept", "image/png,image/*,*/*");
    const token = getToken();
    if (token) headers.set("Authorization", `Bearer ${token}`);
    let res: Response;
    try {
      res = await fetch(url, { headers, cache: "no-store" });
    } catch (err) {
      throw new ApiError(0, `网络请求失败：${(err as Error).message}`);
    }
    if (!res.ok) {
      const detail = await parseDetail(res);
      if (res.status === 401 && token) unauthorizedHandler?.();
      throw new ApiError(res.status, detail);
    }
    return res.blob();
  },

  testWecom(): Promise<WecomTestResult> {
    return request<WecomTestResult>(`${API_PREFIX}/plugins/wecom/test`, { method: "POST" });
  },

  disconnectWecom(): Promise<WecomDisconnectResult> {
    return request<WecomDisconnectResult>(`${API_PREFIX}/plugins/wecom/connection`, {
      method: "DELETE"
    });
  },

  /** 登录设备列表（安全中心） */
  listAuthSessions(): Promise<LoginSessionListResponse> {
    return request<LoginSessionListResponse>(`${API_PREFIX}/auth/sessions`);
  },

  /** 退出所有设备：后端未就绪时由调用方降级并置灰 */
  revokeAllAuthSessions(): Promise<{ status?: string }> {
    return request<{ status?: string }>(`${API_PREFIX}/auth/sessions`, { method: "DELETE" });
  },

  /** 服务端口探测（部署中心） */
  listSystemPorts(): Promise<PortListResponse> {
    return request<PortListResponse>(`${API_PREFIX}/system/ports`);
  },

  /** 偏好：GET 返回 prefs 对象，也兼容 { prefs } 包装 */
  async getPrefs(): Promise<Record<string, unknown>> {
    const raw = await request<PrefsResponse>(`${API_PREFIX}/prefs`);
    if (raw && typeof raw === "object" && raw.prefs && typeof raw.prefs === "object") {
      return raw.prefs as Record<string, unknown>;
    }
    return (raw as Record<string, unknown>) ?? {};
  },

  putPrefs(prefs: Record<string, unknown>): Promise<PrefsResponse> {
    return request<PrefsResponse>(`${API_PREFIX}/prefs`, { method: "PUT", body: JSON.stringify(prefs) });
  },

  /** 已归档会话：DELETE 即归档，这里把它列出来 */
  listArchivedSessions(): Promise<SessionListResponse> {
    return request<SessionListResponse>(`${API_PREFIX}/sessions?status=archived`);
  },

  listData(opts: { limit?: number; kind?: string; q?: string; session_id?: string } = {}): Promise<DataObjectListResponse> {
    const qs = new URLSearchParams();
    if (opts.limit != null) qs.set("limit", String(opts.limit));
    if (opts.kind) qs.set("kind", opts.kind);
    if (opts.q) qs.set("q", opts.q);
    if (opts.session_id) qs.set("session_id", opts.session_id);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return request<DataObjectListResponse>(`${API_PREFIX}/data${suffix}`);
  },

  /* ---------- 产物卡片（默认留在设备，手动上传后才落云端） ---------- */

  listSessionArtifacts(sessionId: string, viewerSessionId?: string): Promise<ArtifactListResponse> {
    const qs = new URLSearchParams();
    if (viewerSessionId) qs.set("viewer_session_id", viewerSessionId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return request<ArtifactListResponse>(
      `${API_PREFIX}/sessions/${encodeURIComponent(sessionId)}/artifacts${suffix}`
    );
  },

  getArtifact(dataId: string, version = 1, viewerSessionId?: string): Promise<ArtifactInfo> {
    const qs = new URLSearchParams({ version: String(version) });
    if (viewerSessionId) qs.set("viewer_session_id", viewerSessionId);
    return request<ArtifactInfo>(
      `${API_PREFIX}/artifacts/${encodeURIComponent(dataId)}?${qs.toString()}`
    );
  },

  /** 在线设备透传 / 已上传云端读取：带鉴权取二进制；设备离线返回 409 device_offline */
  async downloadArtifact(
    dataId: string,
    version = 1,
    viewerSessionId?: string
  ): Promise<{ blob: Blob; filename: string; contentType: string }> {
    const qs = new URLSearchParams({ version: String(version) });
    if (viewerSessionId) qs.set("viewer_session_id", viewerSessionId);
    const headers = new Headers({ Accept: "*/*" });
    const token = getToken();
    if (token) headers.set("Authorization", `Bearer ${token}`);
    let res: Response;
    try {
      res = await fetch(
        `${API_PREFIX}/artifacts/${encodeURIComponent(dataId)}/download?${qs.toString()}`,
        { headers }
      );
    } catch (err) {
      throw new ApiError(0, `网络请求失败：${(err as Error).message}`);
    }
    if (!res.ok) {
      const { detail, code } = await parseErrorBody(res);
      if (res.status === 401 && token) unauthorizedHandler?.();
      throw new ApiError(res.status, detail, code);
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
  },

  /** 手动上传到云端：仅用户点击后调用，multipart 字段名 file */
  uploadArtifact(
    dataId: string,
    version: number,
    file: Blob,
    filename: string,
    viewerSessionId?: string
  ): Promise<ArtifactInfo> {
    const qs = new URLSearchParams({ version: String(version) });
    if (viewerSessionId) qs.set("viewer_session_id", viewerSessionId);
    const form = new FormData();
    form.append("file", file, filename);
    return request<ArtifactInfo>(
      `${API_PREFIX}/artifacts/${encodeURIComponent(dataId)}/upload?${qs.toString()}`,
      { method: "POST", body: form }
    );
  },

  /* ---------- 会话文件关联（严格单会话归属） ---------- */

  listSessionFiles(sessionId: string): Promise<SessionFilesResponse> {
    return request<SessionFilesResponse>(
      `${API_PREFIX}/sessions/${encodeURIComponent(sessionId)}/files`
    );
  },

  bindSessionFiles(sessionId: string, dataIds: string[]): Promise<SessionFilesResponse> {
    return request<SessionFilesResponse>(
      `${API_PREFIX}/sessions/${encodeURIComponent(sessionId)}/files`,
      {
        method: "POST",
        body: JSON.stringify({ data_ids: dataIds })
      }
    );
  },

  unbindSessionFile(sessionId: string, dataId: string): Promise<{ ok?: boolean }> {
    return request<{ ok?: boolean }>(
      `${API_PREFIX}/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(dataId)}`,
      { method: "DELETE" }
    );
  },

  /** 数据管理里的清理入口：按对象删除 */
  deleteDataObject(id: string): Promise<{ status?: string }> {
    return request<{ status?: string }>(`${API_PREFIX}/data/${encodeURIComponent(id)}`, { method: "DELETE" });
  },

  /** 资料库上传：multipart。request() 不对 FormData 设 Content-Type，由浏览器带 boundary */
  uploadDataObject(form: FormData): Promise<Partial<DataObjectInfo> & { id?: string }> {
    return request<Partial<DataObjectInfo> & { id?: string }>(`${API_PREFIX}/data`, {
      method: "POST",
      body: form
    });
  },

  /** 资料库修改：标题 / 标签 / 可见范围 */
  patchDataObject(
    id: string,
    payload: { title?: string; tags?: string[]; visibility?: string }
  ): Promise<Partial<DataObjectInfo>> {
    return request<Partial<DataObjectInfo>>(`${API_PREFIX}/data/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload)
    });
  },

  /** 资料下载/预览：带鉴权取二进制，并解析 Content-Disposition 文件名 */
  async downloadDataObject(id: string): Promise<{ blob: Blob; filename: string; contentType: string }> {
    const headers = new Headers({ Accept: "*/*" });
    const token = getToken();
    if (token) headers.set("Authorization", `Bearer ${token}`);
    let res: Response;
    try {
      res = await fetch(`${API_PREFIX}/data/${encodeURIComponent(id)}/download`, { headers });
    } catch (err) {
      throw new ApiError(0, `网络请求失败：${(err as Error).message}`);
    }
    if (!res.ok) {
      const detail = await parseDetail(res);
      if (res.status === 401 && token) unauthorizedHandler?.();
      throw new ApiError(res.status, detail);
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
  },

    /* ---------- 定时任务 ---------- */

  listSchedules(): Promise<unknown> {
    return request<unknown>(`${API_PREFIX}/schedules`);
  },

  createSchedule(payload: {
    title: string;
    cron: string;
    prompt: string;
    device_id?: string | null;
    enabled: boolean;
  }): Promise<unknown> {
    return request<unknown>(`${API_PREFIX}/schedules`, {
      method: "POST",
      body: JSON.stringify(payload)
    });
  },

  patchSchedule(id: string, payload: Record<string, unknown>): Promise<unknown> {
    return request<unknown>(`${API_PREFIX}/schedules/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload)
    });
  },

  deleteSchedule(id: string): Promise<unknown> {
    return request<unknown>(`${API_PREFIX}/schedules/${encodeURIComponent(id)}`, { method: "DELETE" });
  },

  runSchedule(id: string): Promise<unknown> {
    return request<unknown>(`${API_PREFIX}/schedules/${encodeURIComponent(id)}/run`, { method: "POST" });
  },

  /* ---------- 技能 ---------- */

  listSkills(): Promise<unknown> {
    return request<unknown>(`${API_PREFIX}/skills`);
  }
};

export function taskEventsPath(taskId: string): string {
  return `${API_PREFIX}/tasks/${encodeURIComponent(taskId)}/events`;
}

/**
 * 读取数据对象的纯文本内容（用于「复制文本内容」）。
 * 复用真实下载接口，不做假内容；非文本类型或二进制内容会抛错，由界面明确提示失败。
 */
export function isTextualDataObject(mime: string, filename: string): boolean {
  const m = (mime || "").toLowerCase();
  const name = (filename || "").toLowerCase();
  if (
    m.startsWith("text/") ||
    m.includes("json") ||
    m.includes("xml") ||
    m.includes("javascript") ||
    m.includes("csv") ||
    m.includes("markdown") ||
    m.includes("yaml") ||
    m.includes("x-www-form-urlencoded")
  ) {
    return true;
  }
  if (m.startsWith("image/") || m.startsWith("audio/") || m.startsWith("video/") || m.includes("pdf")) {
    return false;
  }
  const textExt =
    /\.(txt|md|markdown|json|jsonl|csv|tsv|log|xml|yaml|yml|js|mjs|cjs|ts|tsx|jsx|css|scss|html|htm|sh|py|java|go|rs|sql|ini|conf|toml|env)$/i;
  return textExt.test(name);
}

export async function readDataObjectText(
  id: string,
  hint?: { mime?: string | null; filename?: string | null; title?: string | null }
): Promise<string> {
  const { blob, contentType, filename } = await api.downloadDataObject(id);
  const mime = hint?.mime || contentType || blob.type || "";
  const name = hint?.filename || filename || hint?.title || "";
  if (!isTextualDataObject(mime, name)) {
    throw new ApiError(0, "该文件不是文本文件，无法复制文本内容");
  }
  const text = await blob.text();
  if (text.includes("\u0000")) {
    throw new ApiError(0, "该文件包含二进制内容，无法作为文本复制");
  }
  return text;
}

export async function writeClipboardText(text: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      /* 非安全上下文或无剪贴板权限时走 textarea 兜底 */
    }
  }
  if (typeof document === "undefined") throw new Error("当前环境不支持剪贴板");
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.left = "-9999px";
  ta.style.top = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } finally {
    ta.remove();
  }
  if (!ok) throw new Error("浏览器拒绝了剪贴板写入");
}
