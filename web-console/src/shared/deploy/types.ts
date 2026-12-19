/**
 * BU Phase 1 执行节点控制界面的可复用前端状态模型（Web / H5 参考实现，G1 仅编码）。
 *
 * 约定（供 PC / APP 后续对齐）：
 * 1. 本文件只描述“控制端视图模型”，不包含任何传输层调用；真实接入时由 API/SSE 适配层把
 *    服务端字段映射为本模型，再交给同一组纯函数 reducer / selector。
 * 2. 所有 mock 字段都用 `mock: true` / `source: "mock-fixture://..."` 显式标记；
 *    UI 必须展示“MOCK 数据 / 不发送真实请求”横幅，禁止把 mock 状态当成真实执行结果。
 * 3. 设备可选性只由 `deviceSelectable()` 决定：仅 `device_local` 且 runtime 开关开启、
 *    已批准、在线、不忙的设备可选；`server_reserved` 永远硬禁用。
 */
export type DeployPlatform = "web" | "h5";

export type DeployProviderId = "device_local" | "server_reserved";

export type DeployDeviceMode = "local" | "always_on" | "server_reserved";

export type DeployTaskPhase =
  | "queued"
  | "lease_active"
  | "grace"
  | "offline"
  | "canceling"
  | "waiting_approval"
  | "canceled"
  | "completed"
  | "failed"
  | "unknown";

export type DeployLeaseState = "active" | "grace" | "expired" | "revoked" | "released";

export type DeployApprovalStatus = "pending" | "allowed" | "denied" | "expired" | "canceled";

export type DeployEvidenceState = "available" | "unavailable";

export type DeployViewerRole = "other_approver" | "initiator";

export type DeployCreatedFrom = "PC Web" | "H5(WAP)" | "PC App" | "APP";

export interface DeployProvider {
  id: DeployProviderId;
  label: string;
  /** 对应契约：ResidentDeviceExecutor / ServerExecutorProvider */
  execution_side: "resident_device" | "control_plane_reserved";
  implemented: boolean;
  enabled: boolean;
  available: boolean;
  selectable: boolean;
  reason: string;
  hard_disabled: boolean;
}

export interface DeployDevice {
  device_id: string;
  display_name: string;
  provider: DeployProviderId;
  mode: DeployDeviceMode;
  os: string;
  status: "online" | "offline";
  approved: boolean;
  busy: boolean;
  last_seen_at: string;
  capabilities: string[];
  runtime_version: string;
  owner_scope: "personal" | "tenant";
}

export interface DeployStep {
  seq: number;
  type: string;
  label: string;
  detail: string;
  at_ms: number;
  tone?: "neutral" | "ok" | "warn" | "danger";
}

export interface DeployApproval {
  approval_id: string;
  task_id: string;
  step_id: string;
  action: string;
  target: string;
  action_digest: string;
  /** 脱敏摘要（契约要求审批 UI 不展示敏感原文） */
  summary: string;
  risk_level: "low" | "medium" | "high";
  status: DeployApprovalStatus;
  expires_at_ms: number;
  initiated_by: string;
  initiated_by_name: string;
  decided_by?: string | null;
  decided_by_name?: string | null;
  decided_at_ms?: number | null;
  /** 仅 mock 决策会写 "mock"；真实实现不得伪造 */
  decision_source?: "mock" | null;
}

export interface DeployTask {
  task_id: string;
  session_id: string;
  title: string;
  instruction: string;
  /** native = 旧 native 会话/任务兼容展示；phase1 = BU 新执行节点任务 */
  runtime: "native" | "phase1";
  provider?: DeployProviderId | null;
  device_id?: string | null;
  device_name_snapshot?: string;
  phase: DeployTaskPhase;
  status: string;
  connection_state: "connected" | "disconnected" | "unknown";
  lease_id?: string | null;
  lease_state?: DeployLeaseState | null;
  lease_expires_at_ms?: number | null;
  grace_deadline_ms?: number | null;
  cancel_deadline_ms?: number | null;
  queue_position?: number | null;
  worker_id?: string | null;
  attempt?: number | null;
  error_code?: string | null;
  cancel_reason?: string | null;
  created_by: string;
  created_by_name: string;
  created_from: DeployCreatedFrom;
  created_at_ms: number;
  updated_at_ms: number;
  evidence_state: DeployEvidenceState;
  approval?: DeployApproval | null;
  steps: DeployStep[];
  note?: string;
}

export interface DeployLogEntry {
  id: string;
  at_ms: number;
  type: string;
  text: string;
  tone: "neutral" | "ok" | "warn" | "danger";
  ignored?: boolean;
}

/** 真实接入与 Mock 共用的控制端视图状态子集（Web / H5 共享） */
export interface DeployControlState {
  runtime_enabled: boolean;
  providers: DeployProvider[];
  devices: DeployDevice[];
  tasks: DeployTask[];
  selected_device_id: string;
  selected_task_id: string;
  viewer_role: DeployViewerRole;
  /** 真实登录用户（存在时优先于 mock 角色） */
  viewer_id?: string;
  viewer_name?: string;
  /** 仅 Mock 工具栏开关：强制当前任务证据显示不可用 */
  evidence_forced_unavailable: boolean;
  logs: DeployLogEntry[];
}

export interface DeployMockState extends DeployControlState {
  mock: true;
  source: string;
  next_mock_task_seq: number;
}

export interface DeployErrorInfo {
  http: number;
  code: string;
  message: string;
  context?: string;
}

export interface DeployMutationResult {
  state: DeployMockState;
  error?: DeployErrorInfo;
  notice?: string;
  taskId?: string;
}

export interface DeployDeviceAvailability {
  selectable: boolean;
  reason?: string;
  reasonText?: string;
}

export interface DeployDecisionEligibility {
  ok: boolean;
  code?: string;
  message?: string;
}

/** 供真实适配层参考的事件信封（未知 event 必须忽略并记录，不能崩溃或改写状态） */
export interface DeployRuntimeEventEnvelope {
  seq?: number;
  event: string;
  task_id?: string;
  session_id?: string;
  device_id?: string;
  executor_provider?: string;
  ts?: string;
  data?: Record<string, unknown>;
}
