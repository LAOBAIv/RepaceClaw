// 租户前端（Web / H5）共用的数据模型
// 字段以线上接口真实返回为准（2026-12-15 实测 /api/v1/sessions、/api/v1/tasks、/api/v1/devices）

export type ReasoningEffort = "low" | "medium" | "high";

export interface Session {
  id: string;
  tenant_id: string;
  parent_id: string | null;
  title: string;
  /** active / running / archived；侧栏分类以 pinned / archived 布尔字段为准 */
  status: string;
  workspace_id: string | null;
  device_id: string | null;
  created_at: string;
  updated_at: string;
  owner_dept_id: string;
  owner_user_id: string | null;
  visibility: string;
  /** 置顶：服务端返回布尔 true/false，兼容旧数据 1/0 */
  pinned?: boolean | number;
  /** 归档：服务端返回布尔 true/false，兼容旧数据 1/0 */
  archived?: boolean | number;
  /** 1 = 系统固定会话（随手问 casual）：服务端禁止删除/改父/改标题，只做导航入口，不进会话列表 */
  is_system?: number;
  /** 执行这条会话的智能体（agents.id）。后端未下发时前端按 "default" 兜底 */
  agent_id?: string | null;
  agent_name?: string | null;
  agent_model?: string | null;
  /** 正在生成该会话的那一端（用户 id）；用于多端「另一台设备正在生成」提示 */
  generation_owner?: string | null;
  /** 会话级已选插件（后端归一化为 ["wecom"] 或 []） */
  plugin_ids?: string[] | null;
}

export interface SessionListResponse {
  sessions: Session[];
}

export interface SessionCreateRequest {
  title?: string;
  parent_id?: string | null;
  workspace_id?: string | null;
  plugin_ids?: string[];
}

export interface SessionPatchRequest {
  title?: string;
  parent_id?: string | null;
  status?: string;
  /** 置顶开关，服务端接收布尔值 */
  pinned?: boolean | number;
  /** 归档开关，服务端接收布尔值 */
  archived?: boolean;
  /** 会话级插件选择：["wecom"] 或 [] 清空 */
  plugin_ids?: string[] | null;
}

export interface SessionDeleteResponse {
  id: string;
  status: string;
  archived_children?: number;
}

export interface Device {
  device_id: string;
  display_name: string;
  kind: string;
  os: string;
  capabilities: string[];
  last_seen_at: string;
  status: "online" | "offline";
}

export interface DeviceListResponse {
  devices: Device[];
}

/** 产物（artifact）：默认只登记元数据并留在来源设备，服务器不存内容 */
export interface ArtifactHolder {
  device_id: string;
  device_name: string;
  online: boolean;
  kind?: string | null;
  source?: boolean;
  source_label?: string;
}

export interface ArtifactInfo {
  data_id: string;
  version: number;
  session_id: string;
  session_title?: string;
  parent_session_id?: string | null;
  root_session_id?: string;
  device_id?: string | null;
  device_name?: string;
  source_label?: string;
  holder_device_id?: string | null;
  holder_device_name?: string | null;
  holder_online?: boolean;
  device_online?: boolean;
  downloadable?: boolean;
  holders?: ArtifactHolder[];
  /** 服务端状态：device_only（仅留在设备）/ uploaded（已手动上传云端） */
  state: string;
  size?: number;
  size_bytes?: number;
  sha256?: string;
  filename: string;
  mime?: string;
  created_at?: string;
  updated_at?: string;
  storage_path?: string | null;
  download_url?: string;
  upload_url?: string;
  access?: string;
  read_only?: boolean;
  /** 兼容服务端后续补充的不可用标记 */
  available?: boolean;
  unavailable_reason?: string;
  missing?: boolean;
}

export interface ArtifactListResponse {
  items: ArtifactInfo[];
  total?: number;
}

export interface Task {
  task_id: string;
  session_id: string;
  device_id: string | null;
  instruction: string;
  status: string;
  result: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
}

export interface TaskListResponse {
  tasks: Task[];
  total?: number;
}

export interface CreateTaskRequest {
  instruction: string;
  session_id: string;
  device_id?: string;
  /** 本次任务使用的模型 id（H5 模型切换用；不传则由后端默认） */
  model?: string;
  /** 推理强度：low / medium / high（待服务端支持，前端先按规范携带） */
  reasoning_effort?: ReasoningEffort;
  /** 关联文件 data id（服务器按会话归属校验并注入文件内容） */
  file_ids?: string[];
  /** 任务选中的插件（仅接受 wecom），显式传入时写回会话 */
  plugin_ids?: string[];
}

/** 模型清单（GET /api/v1/models；后端未启用时前端回落内置三档） */
export interface ModelInfo {
  id: string;
  name: string;
  default?: boolean;
}

export interface ModelListResponse {
  models: ModelInfo[];
}

/** 当前登录账号（GET /api/v1/auth/me） */
export interface MeResponse {
  user_id: string;
  display_name?: string | null;
  /** 头像同源相对路径；无头像时服务端返回 "" */
  avatar_url?: string | null;
  tenant_id?: string | null;
  dept_id?: string | null;
  dept_name?: string | null;
  role?: string | null;
  is_primary?: boolean;
}

export interface AvatarUploadResponse {
  avatar_url: string;
}

export interface PasswordChangeRequest {
  old_password: string;
  new_password: string;
}

export interface CreateTaskResponse {
  task_id: string;
  session_id: string;
  status: string;
}

export interface CancelTaskResponse {
  task_id: string;
  status: string;
}

export interface LoginResponse {
  token: string;
  user_id: string;
}

export interface SseFrame {
  id: number | null;
  event: string;
  data: string;
}

/** 任务结果 JSON（后端 result 字段是字符串化的 JSON） */
export interface TaskResultEnvelope {
  status?: string;
  data?: Record<string, unknown>;
  elapsed_ms?: number;
}

/* ---------- 设置页所需的后端契约（2026-12-15 契约清单） ---------- */

/** GET /api/v1/models：模型清单（设置页与后台共用，字段多于下拉所需） */
export interface ModelInfoDetail extends ModelInfo {
  /** 线上返回 "64K" 这类字符串，契约写数字，两者都兼容 */
  context?: number | string | null;
  price_in?: number | null;
  price_out?: number | null;
  enabled?: boolean | null;
  updated_at?: string | null;
}

export interface ModelCreateRequest {
  id: string;
  name: string;
  context?: string;
  price_in?: number;
  price_out?: number;
  enabled?: boolean;
}

export interface ModelListDetailResponse {
  models: ModelInfoDetail[];
  /** 契约写 default_id，线上实际返回 default，两者都认 */
  default_id?: string | null;
  default?: string | null;
}

/** GET /api/v1/models/quota */
export interface ModelQuotaResponse {
  used: number;
  limit: number;
  unit: string;
  by_model: { id: string; used: number }[];
}

/** GET /api/v1/plans */
export interface PlanInfo {
  id: string;
  name: string;
  price: number | string;
  cycle: string;
  features: string[];
}

export interface PlanListResponse {
  plans: PlanInfo[];
  current_plan_id?: string | null;
}

/** GET /api/v1/subscription */
export interface SubscriptionInfo {
  plan_id: string;
  status: string;
  renew_at: string | null;
  seats: number;
  used_seats: number;
  quota: { used: number; limit: number };
}

/** GET /api/v1/connectors */
export interface ConnectorInfo {
  id: string;
  name: string;
  kind: "skill" | "connector" | "plugin";
  status: "enabled" | "disabled";
  version: string;
  desc: string;
  built_in?: boolean;
  plugin_id?: string;
  connected?: boolean;
  connection_status?: string;
  status_url?: string;
  connect_url?: string;
  test_url?: string;
  disconnect_url?: string;
  tool_count?: number;
  /** 底座系统级连接器（New API / Casdoor / 数据授权单）：仅管理员可见，前端一律不渲染 */
  is_system?: number | boolean;
  system?: boolean | number;
}

export interface ConnectorListResponse {
  connectors: ConnectorInfo[];
}

/** 前端兜底：任何带 is_system / system: true 的连接器都视为系统级条目，不进入插件列表。 */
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

/* ---------- 企业微信账号级内置插件 ---------- */

export interface WecomCapabilityModule {
  service: string;
  label: string;
  description?: string;
  tool_count?: number;
  skills?: string[];
}

export interface WecomCapabilities {
  total?: number;
  modules?: WecomCapabilityModule[];
}

export interface WecomAccount {
  display_name?: string | null;
  [key: string]: unknown;
}

export interface WecomAuthFlow {
  mode?: string;
  connect_url?: string;
  poll_url_template?: string;
  qrcode_url_template?: string;
  test_url?: string;
  disconnect_method?: string;
  disconnect_url?: string;
}

export interface WecomStatus {
  plugin_id: string;
  name: string;
  built_in?: boolean;
  configured?: boolean;
  cli_available?: boolean;
  cli_version?: string | null;
  connected: boolean;
  connection_status?: string;
  needs_reconnect?: boolean;
  message?: string;
  account?: WecomAccount | null;
  connected_at?: string | null;
  last_test_at?: string | null;
  last_test_ok?: boolean | null;
  capabilities?: WecomCapabilities;
  auth_flow?: WecomAuthFlow;
}

export interface WecomAuthSession {
  auth_id: string;
  status: "pending" | "authorized" | "failed" | "expired" | "cancelled" | string;
  authorize_url: string;
  qr_url: string;
  message?: string;
  created_at?: string | null;
  expires_at?: string | null;
  finished_at?: string | null;
  poll_interval_ms?: number;
  connected?: boolean;
  account?: WecomAccount | null;
}

export interface WecomTestResult {
  ok: boolean;
  connected?: boolean;
  message?: string;
  tested_tool?: string;
  account?: WecomAccount | null;
}

export interface WecomDisconnectResult {
  ok?: boolean;
  connected?: boolean;
  deleted?: boolean;
  message?: string;
}

/** GET /api/v1/auth/sessions */
export interface LoginSessionInfo {
  id: string;
  device: string;
  ip: string;
  last_seen: string;
  current: boolean;
}

export interface LoginSessionListResponse {
  sessions: LoginSessionInfo[];
}

/** GET /api/v1/system/ports */
export interface PortInfo {
  service: string;
  port: number | string;
  status: "up" | "down" | "unknown";
  latency_ms?: number | null;
  checked_at?: string | null;
}

export interface PortListResponse {
  ports: PortInfo[];
}

/** GET /api/v1/prefs（返回 prefs 对象，也兼容包一层 { prefs }） */
export interface PrefsResponse {
  prefs?: Record<string, unknown>;
  [key: string]: unknown;
}

/** GET /api/v1/data */
export interface DataObjectInfo {
  id: string;
  title: string;
  kind: string;
  size_bytes?: number | null;
  size?: number | null;
  filename?: string | null;
  visibility?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  mime?: string | null;
  tags?: string[] | string | null;
  owner_dept_id?: string | null;
  owner_user_id?: string | null;
  sha256?: string | null;
  /** 会话归属：同一时刻一个文件只能属于一个会话 */
  session_id?: string | null;
  session_title?: string | null;
  bound_at?: string | null;
  sessions?: Array<{ id: string; title: string }> | null;
}

export interface DataObjectListResponse {
  items: DataObjectInfo[];
  total?: number;
}

/** GET/POST /api/v1/sessions/{id}/files */
export interface SessionFilesResponse {
  session_id: string;
  files: DataObjectInfo[];
}

/* ---------- 侧栏功能页：定时任务 / 技能 / 资料库详情（2026-12-16） ---------- */

export interface ScheduleInfo {
  id: string;
  title: string;
  cron: string;
  prompt: string;
  device_id?: string | null;
  enabled: boolean;
  last_run?: string | null;
  next_run?: string | null;
  last_task_id?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  [key: string]: unknown;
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

export interface SchedulePayload {
  title: string;
  cron: string;
  prompt: string;
  device_id?: string | null;
  enabled: boolean;
}
