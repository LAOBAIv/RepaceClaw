/**
 * Phase 1 Web/H5 参考界面 mock fixture（仅用于 G1 前端参考与截图验收）。
 * 这里没有任何真实 token、真实设备 ID、真实审批或网络请求；所有数据都标记 mock。
 */
import type {
  DeployDevice,
  DeployLogEntry,
  DeployMockState,
  DeployProvider,
  DeployStep,
  DeployTask
} from "./types";

export const MOCK_SOURCE = "mock-fixture://bu-phase1-web-wp1";
export const MOCK_INITIATOR_ID = "u_mock_admin";
export const MOCK_INITIATOR_NAME = "admin";
export const MOCK_APPROVER_ID = "u_mock_dept_admin_li";
export const MOCK_APPROVER_NAME = "dept_admin_li";
export const MOCK_DIGEST = "sha256:a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
export const MOCK_TARGET = "https://erp.example.com/order/submit";

function step(
  seq: number,
  type: string,
  label: string,
  detail: string,
  at: number,
  tone: DeployStep["tone"] = "neutral"
): DeployStep {
  return { seq, type, label, detail, at_ms: at, tone };
}

function baseProviders(runtimeEnabled: boolean): DeployProvider[] {
  return [
    {
      id: "device_local",
      label: "本地 Windows 节点（device_local）",
      execution_side: "resident_device",
      implemented: true,
      enabled: runtimeEnabled,
      available: runtimeEnabled,
      selectable: runtimeEnabled,
      reason: runtimeEnabled ? "" : "runtime_disabled",
      hard_disabled: false
    },
    {
      id: "server_reserved",
      label: "服务器执行（server_reserved · 预留）",
      execution_side: "control_plane_reserved",
      implemented: false,
      enabled: false,
      available: false,
      selectable: false,
      reason: "reserved_not_implemented",
      hard_disabled: true
    }
  ];
}

function baseDevices(): DeployDevice[] {
  return [
    {
      device_id: "dev_local_win_01",
      display_name: "办公电脑 · Windows 本地节点",
      provider: "device_local",
      mode: "local",
      os: "Windows 11",
      status: "online",
      approved: true,
      busy: false,
      last_seen_at: "刚刚",
      capabilities: ["browser"],
      runtime_version: "phase1-wp1-mock",
      owner_scope: "personal"
    },
    {
      device_id: "dev_local_win_02",
      display_name: "备用笔记本 · Windows 本地节点",
      provider: "device_local",
      mode: "local",
      os: "Windows 10",
      status: "offline",
      approved: true,
      busy: false,
      last_seen_at: "18 分钟前",
      capabilities: ["browser"],
      runtime_version: "phase1-wp1-mock",
      owner_scope: "personal"
    }
  ];
}

function baseTasks(now: number): DeployTask[] {
  const pendingApproval = {
    approval_id: "apr_mock_001",
    task_id: "t_mock_approval",
    step_id: "step-0004",
    action: "browser.submit_form",
    target: MOCK_TARGET,
    action_digest: MOCK_DIGEST,
    summary: "提交采购订单表单（表单字段由 Broker 独立解析；摘要不含敏感原文）",
    risk_level: "high" as const,
    status: "pending" as const,
    expires_at_ms: now + 5 * 60 * 1000,
    initiated_by: MOCK_INITIATOR_ID,
    initiated_by_name: MOCK_INITIATOR_NAME,
    decided_by: null,
    decided_by_name: null,
    decided_at_ms: null,
    decision_source: null
  };
  const expiredApproval = {
    ...pendingApproval,
    approval_id: "apr_mock_expired",
    task_id: "t_mock_approval_expired",
    status: "expired" as const,
    expires_at_ms: now - 8000,
    summary: "提交付款确认表单（审批已超过有效期，未继续执行）"
  };

  return [
    {
      task_id: "t_mock_queued",
      session_id: "s_mock_erp",
      title: "排队中的 ERP 订单任务",
      instruction: "打开 ERP 待办订单并整理需要处理的订单列表",
      runtime: "phase1",
      provider: "device_local",
      device_id: "dev_local_win_01",
      device_name_snapshot: "办公电脑 · Windows 本地节点",
      phase: "queued",
      status: "queued",
      connection_state: "unknown",
      lease_id: null,
      lease_state: null,
      queue_position: 2,
      worker_id: null,
      attempt: null,
      created_by: MOCK_INITIATOR_ID,
      created_by_name: MOCK_INITIATOR_NAME,
      created_from: "PC Web",
      created_at_ms: now - 6000,
      updated_at_ms: now - 4000,
      evidence_state: "available",
      approval: null,
      steps: [
        step(1, "task.created", "任务已创建", "runtime=phase1 · provider=device_local", now - 6000),
        step(2, "task.queued", "进入队列", "队列位置 #2；尚未签发 lease", now - 4000, "neutral")
      ]
    },
    {
      task_id: "t_mock_lease",
      session_id: "s_mock_erp",
      title: "执行中 · lease active",
      instruction: "在 ERP 查询本周待审核订单并读取摘要",
      runtime: "phase1",
      provider: "device_local",
      device_id: "dev_local_win_01",
      device_name_snapshot: "办公电脑 · Windows 本地节点",
      phase: "lease_active",
      status: "running",
      connection_state: "connected",
      lease_id: "lease_mock_001",
      lease_state: "active",
      lease_expires_at_ms: now + 30 * 1000,
      worker_id: "browser_use-1",
      attempt: 1,
      created_by: MOCK_INITIATOR_ID,
      created_by_name: MOCK_INITIATOR_NAME,
      created_from: "PC Web",
      created_at_ms: now - 12000,
      updated_at_ms: now - 1500,
      evidence_state: "available",
      approval: null,
      steps: [
        step(1, "task.created", "任务已创建", "runtime=phase1 · provider=device_local", now - 12000),
        step(2, "lease.acquired", "设备取得 lease", "lease=lease_mock_001 · attempt=1 · TTL 30s", now - 10000, "ok"),
        step(3, "runtime_status", "执行中 · running", "worker=browser_use-1 · step-0003", now - 1500, "ok")
      ]
    },
    {
      task_id: "t_mock_grace",
      session_id: "s_mock_erp",
      title: "连接中断 · grace 宽限期",
      instruction: "导出订单列表并生成摘要",
      runtime: "phase1",
      provider: "device_local",
      device_id: "dev_local_win_01",
      device_name_snapshot: "办公电脑 · Windows 本地节点",
      phase: "grace",
      status: "running",
      connection_state: "disconnected",
      lease_id: "lease_mock_002",
      lease_state: "grace",
      lease_expires_at_ms: now - 9000,
      grace_deadline_ms: now + 46 * 1000,
      worker_id: "browser_use-1",
      attempt: 1,
      created_by: MOCK_INITIATOR_ID,
      created_by_name: MOCK_INITIATOR_NAME,
      created_from: "PC Web",
      created_at_ms: now - 32000,
      updated_at_ms: now - 2000,
      evidence_state: "available",
      approval: null,
      steps: [
        step(1, "lease.acquired", "设备取得 lease", "lease=lease_mock_002 · attempt=1", now - 30000, "ok"),
        step(2, "lease.grace", "心跳超时 · 进入 grace", "offline_at=last_valid+45s；宽限 60s，不终态", now - 3000, "warn"),
        step(3, "connection", "connection_state=disconnected", "同 WS 合法迟到帧可在 grace 内恢复 active", now - 2000, "warn")
      ]
    },
    {
      task_id: "t_mock_offline",
      session_id: "s_mock_erp",
      title: "设备离线 · device_offline",
      instruction: "上传对账单附件",
      runtime: "phase1",
      provider: "device_local",
      device_id: "dev_local_win_01",
      device_name_snapshot: "办公电脑 · Windows 本地节点",
      phase: "offline",
      status: "failed",
      connection_state: "disconnected",
      lease_id: "lease_mock_003",
      lease_state: "expired",
      lease_expires_at_ms: now - 65000,
      grace_deadline_ms: now - 5000,
      worker_id: "browser_use-1",
      attempt: 1,
      error_code: "device_offline",
      created_by: MOCK_INITIATOR_ID,
      created_by_name: MOCK_INITIATOR_NAME,
      created_from: "PC Web",
      created_at_ms: now - 120000,
      updated_at_ms: now - 5000,
      evidence_state: "available",
      approval: null,
      steps: [
        step(1, "lease.acquired", "设备取得 lease", "lease=lease_mock_003 · attempt=1", now - 110000, "ok"),
        step(2, "lease.grace", "进入 grace", "offline_at 已到，等待 grace_deadline", now - 50000, "warn"),
        step(3, "task.failed", "宽限到期 · 任务失败", "error_code=device_offline；lease=expired；不重放副作用步骤", now - 5000, "danger")
      ]
    },
    {
      task_id: "t_mock_canceling",
      session_id: "s_mock_erp",
      title: "取消中 · canceling 10s",
      instruction: "批量修改订单备注（用户已点击取消）",
      runtime: "phase1",
      provider: "device_local",
      device_id: "dev_local_win_01",
      device_name_snapshot: "办公电脑 · Windows 本地节点",
      phase: "canceling",
      status: "canceling",
      connection_state: "connected",
      lease_id: "lease_mock_004",
      lease_state: "active",
      lease_expires_at_ms: now + 21 * 1000,
      cancel_deadline_ms: now + 10 * 1000,
      worker_id: "browser_use-1",
      attempt: 1,
      cancel_reason: "canceled_by_user",
      created_by: MOCK_INITIATOR_ID,
      created_by_name: MOCK_INITIATOR_NAME,
      created_from: "PC Web",
      created_at_ms: now - 22000,
      updated_at_ms: now - 1000,
      evidence_state: "available",
      approval: null,
      steps: [
        step(1, "lease.acquired", "设备取得 lease", "lease=lease_mock_004 · attempt=1", now - 20000, "ok"),
        step(2, "task.canceling", "用户取消 · 下发 runtime_cancel", "cancel_deadline=now+10s；到点强制 canceled", now - 1000, "warn")
      ]
    },
    {
      task_id: "t_mock_approval",
      session_id: "s_mock_erp",
      title: "等待审批 · browser.submit_form",
      instruction: "提交采购订单表单",
      runtime: "phase1",
      provider: "device_local",
      device_id: "dev_local_win_01",
      device_name_snapshot: "办公电脑 · Windows 本地节点",
      phase: "waiting_approval",
      status: "waiting_approval",
      connection_state: "connected",
      lease_id: "lease_mock_005",
      lease_state: "active",
      lease_expires_at_ms: now + 30 * 1000,
      worker_id: "browser_use-1",
      attempt: 1,
      created_by: MOCK_INITIATOR_ID,
      created_by_name: MOCK_INITIATOR_NAME,
      created_from: "PC Web",
      created_at_ms: now - 26000,
      updated_at_ms: now - 2500,
      evidence_state: "available",
      approval: pendingApproval,
      steps: [
        step(1, "lease.acquired", "设备取得 lease", "lease=lease_mock_005 · attempt=1", now - 24000, "ok"),
        step(2, "approval.required", "高风险动作 · 等待审批", "Broker 生成摘要与 digest；控制端只展示脱敏摘要", now - 2500, "warn")
      ]
    },
    {
      task_id: "t_mock_approval_expired",
      session_id: "s_mock_erp",
      title: "审批已过期（409 approval_expired）",
      instruction: "提交付款确认表单",
      runtime: "phase1",
      provider: "device_local",
      device_id: "dev_local_win_01",
      device_name_snapshot: "办公电脑 · Windows 本地节点",
      phase: "canceled",
      status: "canceled",
      connection_state: "disconnected",
      lease_id: "lease_mock_006",
      lease_state: "released",
      worker_id: "browser_use-1",
      attempt: 1,
      error_code: "approval_expired",
      created_by: MOCK_INITIATOR_ID,
      created_by_name: MOCK_INITIATOR_NAME,
      created_from: "PC Web",
      created_at_ms: now - 400000,
      updated_at_ms: now - 8000,
      evidence_state: "available",
      approval: expiredApproval,
      steps: [
        step(1, "approval.required", "等待审批", "approval_id=apr_mock_expired", now - 305000, "warn"),
        step(2, "approval.expired", "审批超时", "allow 将返回 409 approval_expired；任务不继续执行", now - 8000, "danger")
      ]
    },
    {
      task_id: "t_mock_native",
      session_id: "s_mock_native",
      title: "历史 Native 会话任务（兼容展示）",
      instruction: "整理季度销售报表并输出摘要",
      runtime: "native",
      provider: null,
      device_id: null,
      device_name_snapshot: "本机执行（旧协议快照）",
      phase: "completed",
      status: "completed",
      connection_state: "unknown",
      lease_id: null,
      lease_state: null,
      worker_id: null,
      attempt: null,
      created_by: "u_mock_legacy",
      created_by_name: "admin",
      created_from: "PC Web",
      created_at_ms: now - 86400000,
      updated_at_ms: now - 86340000,
      evidence_state: "unavailable",
      approval: null,
      steps: [
        step(1, "native.result", "旧 native 任务已完成", "runtime=native；不套用 Phase 1 provider/lease/approval 状态机", now - 86340000)
      ],
      note: "兼容旧 native 会话/任务：只读展示历史摘要，不显示 Phase 1 取消/审批入口，不改写历史归属。"
    }
  ];
}

export function createMockLogs(now: number): DeployLogEntry[] {
  return [
    {
      id: "log_001",
      at_ms: now,
      type: "mock.loaded",
      text: "Mock fixture 已载入：未连接真实设备 WS，未发送真实审批/执行请求",
      tone: "neutral"
    }
  ];
}

/** 每次重置都按当前时间生成相对时间戳，保证倒计时可见且不会依赖固定系统时间 */
export function createMockDeployState(now = Date.now()): DeployMockState {
  return {
    mock: true,
    source: MOCK_SOURCE,
    runtime_enabled: false,
    providers: baseProviders(false),
    devices: baseDevices(),
    tasks: baseTasks(now),
    selected_device_id: "dev_local_win_01",
    selected_task_id: "t_mock_approval",
    viewer_role: "other_approver",
    evidence_forced_unavailable: false,
    logs: createMockLogs(now),
    next_mock_task_seq: 1
  };
}