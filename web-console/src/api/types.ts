// 类型定义严格对齐 D:\agent-workspace\shared-assets\docs\api-contract.md（v0.1）

export type DeviceStatus = "online" | "offline";

export interface Device {
  device_id: string;
  display_name: string;
  kind: string;
  os: string;
  platform?: string;
  os_version?: string;
  arch?: string;
  shell?: string;
  shell_version?: string;
  capabilities: string[];
  last_seen_at: string;
  status: DeviceStatus;
}

export interface DeviceListResponse {
  devices: Device[];
}

export interface LoginResponse {
  token: string;
  user_id: string;
}

export type TaskStatus = "pending" | "working" | "completed" | "failed" | "canceled";

export interface Task {
  task_id: string;
  session_id: string;
  device_id: string | null;
  instruction: string;
  status: TaskStatus | string;
  result: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  owner_dept_id?: string | null;
  owner_user_id?: string | null;
  visibility?: string;
}

export interface CreateTaskRequest {
  instruction: string;
  session_id: string;
  device_id?: string;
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

export interface TaskListResponse {
  tasks: Task[];
  total: number;
}

/* ---------- 数据与知识（GET /api/v1/data） ---------- */

export type DataKind = "file" | "knowledge" | "tool_output";

/** 后端只接受这五个值（PATCH 传其它值返回 400 并列出白名单） */
export type DataVisibility = "private" | "dept" | "dept_tree" | "custom" | "tenant";

export interface DataObject {
  id: string;
  tenant_id: string;
  owner_dept_id: string;
  owner_user_id: string | null;
  visibility: string;
  kind: string;
  title: string;
  mime: string | null;
  size_bytes: number;
  sha256: string | null;
  storage_path?: string;
  tags: string;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DataListResponse {
  items: DataObject[];
  total: number;
}

/* ---------- 系统信息（只读，GET /api/v1/system/info） ---------- */

export interface SystemInfo {
  version: string;
  started_at: string;
  uptime_seconds: number;
  disk: { total: number; used: number; free: number };
  db: { tasks: number; sessions: number; devices: number; data_objects: number };
  tls: { domain: string; not_after: string };
}

/* ---------- 平台管理后台（/console/admin）用到的接口 ---------- */

export interface Department {
  id: string;
  tenant_id: string;
  parent_id: string | null;
  name: string;
  path: string;
  created_at: string;
}

export interface DepartmentListResponse {
  departments: Department[];
}

export interface DeptMember {
  user_id: string;
  dept_id: string;
  /** 后端返回 0/1 */
  is_primary: number;
  role: string;
}

export interface DeptMemberListResponse {
  members: DeptMember[];
}

export interface AddMemberRequest {
  user_id: string;
  role: string;
  is_primary: boolean;
}

export interface AddMemberResponse {
  user_id: string;
  dept_id: string;
  role: string;
  is_primary: boolean;
}

export interface RemoveMemberResponse {
  user_id: string;
  dept_id: string;
  status: string;
}

export interface Session {
  id: string;
  tenant_id: string;
  parent_id: string | null;
  title: string;
  status: string;
  workspace_id: string | null;
  device_id: string | null;
  created_at: string;
  updated_at: string;
  owner_dept_id: string;
  owner_user_id: string | null;
  visibility: string;
  /** 执行该会话的智能体（agents.id）；后端未下发时前端按 default 兜底 */
  agent_id?: string | null;
  agent_name?: string | null;
  agent_model?: string | null;
}

export interface SessionListResponse {
  sessions: Session[];
}

export interface Grant {
  id: string;
  object_type: string;
  object_id: string;
  /** 后端已回填对象标题，取不到时为 null */
  object_title?: string | null;
  owner_dept_id?: string | null;
  grantee_type: string;
  grantee_id: string;
  /** read / write */
  level?: string;
  expires_at?: string | null;
  granted_by?: string | null;
  created_at?: string;
}

export interface GrantListResponse {
  grants: Grant[];
}

export interface CreateGrantRequest {
  object_type: "session" | "task" | "data";
  object_id: string;
  grantee_type: "dept" | "user";
  grantee_id: string;
  level: "read" | "write";
  /** ISO 或后端可解析的时间串；空表示不过期 */
  expires_at?: string | null;
}

export interface DeleteGrantResponse {
  id: string;
  status: string;
}

export interface AuditEntry {
  id: number;
  ts: string;
  user_id: string;
  dept_id: string;
  action: string;
  object_type: string | null;
  object_id: string | null;
  result: string;
  detail: string | null;
}

export interface AuditListResponse {
  audit: AuditEntry[];
}

/* ---------- SSE 事件负载（契约第 4 节） ---------- */

export interface PlanStep {
  step: number;
  tool: string;
  args: Record<string, unknown>;
}

export interface PlanPayload {
  device_id?: string;
  steps?: PlanStep[];
  total?: number;
}

export interface ToolCallPayload {
  step: number;
  tool: string;
  args: Record<string, unknown>;
  attempt?: number;
}

export interface ObservationPayload {
  step: number;
  status: "ok" | "error";
  data: Record<string, unknown>;
  elapsed_ms?: number;
}

export interface RetryPayload {
  step: number;
  attempt: number;
  max: number;
}

export interface ErrorPayload {
  message: string;
}

export interface StatusPayload {
  status: string;
}

export interface DonePayload {
  status: string;
  steps_total?: number;
  steps_done?: number;
  result?: unknown;
  ended_at?: string;
}

export type TaskEventType =
  | "status"
  | "plan"
  | "tool_call"
  | "observation"
  | "retry"
  | "error"
  | "done";

export interface TaskEvent {
  /** SSE 帧 id，即 seq，用于 Last-Event-ID 续传 */
  seq: number | null;
  type: TaskEventType | string;
  data: unknown;
  receivedAt: number;
}
