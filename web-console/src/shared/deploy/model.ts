/**
 * Phase 1 执行节点控制界面纯状态模型（无 React / 无网络 / 无 WebSocket）。
 * 真实接入时：PC / APP 适配层把服务端响应映射到 DeployMockState 的子集（去掉 mock 字段），
 * 复用这里的 deviceSelectable / approvalEffectiveStatus / canDecideApproval / 展示标签约定。
 */
import {
  MOCK_APPROVER_ID,
  MOCK_APPROVER_NAME,
  MOCK_INITIATOR_ID,
  MOCK_INITIATOR_NAME
} from "./fixtures";
import type {
  DeployApproval,
  DeployApprovalStatus,
  DeployControlState,
  DeployCreatedFrom,
  DeployDecisionEligibility,
  DeployDevice,
  DeployDeviceAvailability,
  DeployErrorInfo,
  DeployEvidenceState,
  DeployLogEntry,
  DeployMockState,
  DeployMutationResult,
  DeployProvider,
  DeployRuntimeEventEnvelope,
  DeployTask,
  DeployTaskPhase,
  DeployViewerRole
} from "./types";

export const CANCEL_GRACE_MS = 10_000;
export const LEASE_TTL_MS = 30_000;

export const KNOWN_RUNTIME_EVENTS = new Set([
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
  "task.failed",
  "done"
]);

export const MOCK_API_NOTE = "Mock 数据：不会建立设备 WS，也不会发送真实审批/执行/取消请求";

export function viewerIdFor(state: DeployControlState): string {
  if (state.viewer_id) return state.viewer_id;
  return state.viewer_role === "initiator" ? MOCK_INITIATOR_ID : MOCK_APPROVER_ID;
}

export function viewerNameFor(state: DeployControlState): string {
  if (state.viewer_name) return state.viewer_name;
  return state.viewer_role === "initiator" ? MOCK_INITIATOR_NAME : MOCK_APPROVER_NAME;
}

function reasonText(reason?: string): string {
  switch (reason) {
    case "runtime_disabled":
      return "全局 runtime 开关已关闭（服务端返回 409 runtime_disabled）";
    case "device_required":
      return "请先选择设备";
    case "reserved_not_implemented":
      return "服务器执行预留（ServerExecutorProvider 未实现，硬禁用）";
    case "device_offline":
      return "设备离线，当前不可派发";
    case "device_busy":
      return "设备正忙（已有活跃任务）";
    case "device_not_approved":
      return "设备尚未批准，不允许执行";
    case "provider_not_allowed":
      return "仅 device_local 本地节点可选";
    default:
      return reason || "不可用";
  }
}

/** 仅 device_local + runtime 开启 + 已批准 + 在线 + 不忙才可选；server_reserved 永远硬禁用 */
export function deviceSelectable(state: DeployControlState, device: DeployDevice): DeployDeviceAvailability {
  const provider = state.providers.find((p) => p.id === device.provider);
  if (device.provider !== "device_local" || device.mode === "server_reserved" || !provider?.implemented) {
    return { selectable: false, reason: "reserved_not_implemented", reasonText: reasonText("reserved_not_implemented") };
  }
  if (!state.runtime_enabled || !provider.enabled || provider.hard_disabled) {
    return { selectable: false, reason: "runtime_disabled", reasonText: reasonText("runtime_disabled") };
  }
  if (!device.approved) return { selectable: false, reason: "device_not_approved", reasonText: reasonText("device_not_approved") };
  if (device.status !== "online") return { selectable: false, reason: "device_offline", reasonText: reasonText("device_offline") };
  if (device.busy) return { selectable: false, reason: "device_busy", reasonText: reasonText("device_busy") };
  return { selectable: true };
}

export function providerAvailability(state: DeployControlState, provider: DeployProvider): DeployDeviceAvailability {
  if (provider.hard_disabled || !provider.implemented || provider.id === "server_reserved") {
    return { selectable: false, reason: "reserved_not_implemented", reasonText: reasonText("reserved_not_implemented") };
  }
  if (!state.runtime_enabled || !provider.enabled) {
    return { selectable: false, reason: "runtime_disabled", reasonText: reasonText("runtime_disabled") };
  }
  return { selectable: true };
}

/** 结构上是否为本地已实现执行器（不含 runtime 开关/在线/忙碌等运行态条件） */
function isLocalImplementedDevice(
  providers: DeployProvider[],
  device: DeployDevice
): boolean {
  if (device.provider !== "device_local" || device.mode === "server_reserved") return false;
  const provider = providers.find((p) => p.id === device.provider);
  return Boolean(provider?.implemented) && !provider?.hard_disabled;
}

/**
 * 设备初始/刷新时选择：
 * - runtime 开启时只选择 deviceSelectable 通过的设备，绝不自动选中 server_reserved / 离线 / 忙碌 / 未批准设备；
 * - runtime 关闭时仅保留结构上合法的 device_local（用于点击派发时观察服务端真实 409 runtime_disabled），
 *   server_reserved / 未知 provider 永远不选中。
 */
export function chooseInitialDeviceId(
  devices: DeployDevice[],
  providers: DeployProvider[],
  runtimeEnabled: boolean,
  currentId: string
): string {
  if (devices.length === 0) return "";
  const current = currentId ? devices.find((d) => d.device_id === currentId) : undefined;
  if (runtimeEnabled) {
    const probeState: DeployControlState = {
      runtime_enabled: true,
      providers,
      devices,
      tasks: [],
      selected_device_id: currentId,
      selected_task_id: "",
      viewer_role: "other_approver",
      evidence_forced_unavailable: false,
      logs: []
    };
    if (current && deviceSelectable(probeState, current).selectable) return current.device_id;
    return devices.find((d) => deviceSelectable(probeState, d).selectable)?.device_id ?? "";
  }
  if (current && isLocalImplementedDevice(providers, current)) return current.device_id;
  return devices.find((d) => isLocalImplementedDevice(providers, d))?.device_id ?? "";
}

/**
 * 派发前设备门禁（提交时校验，与显示层共用）：
 * - server_reserved / 未知 provider / 未实现 provider 永远拒绝；
 * - runtime 开启时必须是 deviceSelectable 通过（在线、已批准、不忙、provider 可用）；
 * - runtime 关闭时对结构合法的 device_local 放行到服务端，以得到真实 409 runtime_disabled 错误态。
 */
export function dispatchDeviceGate(
  state: DeployControlState,
  device: DeployDevice | null | undefined
): DeployDeviceAvailability {
  if (!device) {
    return { selectable: false, reason: "device_required", reasonText: reasonText("device_required") };
  }
  if (!isLocalImplementedDevice(state.providers, device)) {
    return { selectable: false, reason: "reserved_not_implemented", reasonText: reasonText("reserved_not_implemented") };
  }
  if (!state.runtime_enabled) return { selectable: true };
  return deviceSelectable(state, device);
}

export function approvalEffectiveStatus(approval: DeployApproval, now: number): DeployApprovalStatus {
  if (approval.status === "pending" && now >= approval.expires_at_ms) return "expired";
  return approval.status;
}

export function approvalRemainingMs(approval: DeployApproval, now: number): number {
  return Math.max(0, approval.expires_at_ms - now);
}

export function taskEffectivePhase(task: DeployTask, now: number): DeployTaskPhase {
  if (task.phase === "canceling" && task.cancel_deadline_ms != null && now >= task.cancel_deadline_ms) {
    return "canceled";
  }
  if (task.phase === "waiting_approval" && task.approval && approvalEffectiveStatus(task.approval, now) === "expired") {
    return "canceled";
  }
  return task.phase;
}

export function isTerminalTask(task: DeployTask, now: number): boolean {
  const phase = taskEffectivePhase(task, now);
  return phase === "offline" || phase === "canceled" || phase === "completed" || phase === "failed";
}

export function isCancelableTask(task: DeployTask, now: number): boolean {
  if (task.runtime === "native") return false;
  const phase = taskEffectivePhase(task, now);
  return phase === "queued" || phase === "lease_active" || phase === "grace" || phase === "waiting_approval";
}

export function phaseTone(phase: DeployTaskPhase): "neutral" | "ok" | "warn" | "danger" {
  switch (phase) {
    case "lease_active":
      return "ok";
    case "grace":
    case "canceling":
    case "waiting_approval":
    case "queued":
      return "warn";
    case "offline":
    case "failed":
    case "canceled":
      return "danger";
    case "unknown":
      return "neutral";
    default:
      return "ok";
  }
}

export function taskStatusLabel(task: DeployTask, now: number): string {
  if (task.runtime === "native") {
    const raw = (task.status || "").trim();
    switch (task.phase) {
      case "completed":
        return "已完成（旧 native）";
      case "failed":
        return "失败（旧 native）";
      case "canceled":
        return "已取消（旧 native）";
      case "queued":
        return "排队中（旧 native · 只读）";
      case "lease_active":
        return "执行中（旧 native · 只读）";
      case "grace":
        return "连接中断（旧 native · 只读）";
      case "canceling":
        return "取消中（旧 native · 只读）";
      case "waiting_approval":
        return "等待审批（旧 native · 只读）";
      case "offline":
        return "设备离线（旧 native）";
      default:
        return raw ? `旧 native · 状态未知（${raw}）` : "旧 native · 状态未知";
    }
  }
  const phase = taskEffectivePhase(task, now);
  switch (phase) {
    case "queued":
      return `排队中 · 队列 #${task.queue_position ?? "-"}`;
    case "lease_active":
      return "执行中 · 租约有效";
    case "grace":
      return "连接中断 · 宽限期";
    case "offline":
      return "设备离线 · 已失败";
    case "canceling":
      return "取消中 · 10s 强制取消";
    case "waiting_approval":
      return task.approval ? `等待审批 · ${approvalEffectiveStatus(task.approval, now) === "expired" ? "已过期" : "待处理"}` : "等待审批";
    case "canceled":
      return task.error_code === "approval_expired" ? "已取消 · 审批过期" : "已取消";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "unknown":
      return task.status ? `状态未知（${task.status}）` : "状态未知";
    default:
      return task.status;
  }
}

export function effectiveEvidence(state: DeployControlState, task: DeployTask): DeployEvidenceState {
  if (state.evidence_forced_unavailable) return "unavailable";
  return task.evidence_state;
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function formatClock(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "--:--:--";
  }
}

function appendLog<T extends DeployControlState>(state: T, entry: Omit<DeployLogEntry, "id">): T {
  const next: DeployLogEntry = {
    ...entry,
    id: `log_${state.logs.length + 1}_${entry.at_ms}`
  };
  return { ...state, logs: [...state.logs, next].slice(-80) } as T;
}

export function setRuntimeEnabled(state: DeployMockState, enabled: boolean, now: number): DeployMockState {
  if (state.runtime_enabled === enabled) return state;
  const next: DeployMockState = {
    ...state,
    runtime_enabled: enabled,
    providers: state.providers.map((p) =>
      p.id === "device_local"
        ? { ...p, enabled, available: enabled, selectable: enabled, reason: enabled ? "" : "runtime_disabled" }
        : p
    )
  };
  return appendLog(next, {
    at_ms: now,
    type: "mock.runtime_switch",
    text: `Mock：全局 runtime 开关切换为 ${enabled ? "开" : "关"}${enabled ? "；device_local 可选" : "；device_local 禁用，派发将返回 409 runtime_disabled"}（未调用真实开关接口）`,
    tone: enabled ? "ok" : "warn"
  });
}

export function setViewerRole(state: DeployMockState, role: DeployViewerRole): DeployMockState {
  if (state.viewer_role === role) return state;
  return {
    ...state,
    viewer_role: role
  };
}

export function setEvidenceForcedUnavailable(state: DeployMockState, forced: boolean, now: number): DeployMockState {
  if (state.evidence_forced_unavailable === forced) return state;
  const next: DeployMockState = { ...state, evidence_forced_unavailable: forced };
  return appendLog(next, {
    at_ms: now,
    type: "mock.evidence_override",
    text: forced ? "Mock：证据不可用态已开启（evidence_unavailable）" : "Mock：证据恢复可用",
    tone: forced ? "warn" : "neutral"
  });
}

export function selectDeviceMock(state: DeployMockState, deviceId: string, now: number): DeployMockState {
  const device = state.devices.find((d) => d.device_id === deviceId);
  if (!device) return state;
  const avail = deviceSelectable(state, device);
  if (!avail.selectable) return state;
  if (state.selected_device_id === deviceId) return state;
  const next = { ...state, selected_device_id: deviceId };
  return appendLog(next, {
    at_ms: now,
    type: "mock.device_selected",
    text: `Mock：已选择设备 ${device.display_name}（${device.device_id}）`,
    tone: "neutral"
  });
}

export function selectTaskMock(state: DeployMockState, taskId: string): DeployMockState {
  if (!state.tasks.some((t) => t.task_id === taskId)) return state;
  return { ...state, selected_task_id: taskId };
}

/**
 * 时钟推进：只做契约明确允许的“控制端超时兜底”转换：
 * - canceling 到 cancel_deadline -> canceled（即使设备离线也不走 device_offline）
 * - approval pending 过 expires_at -> expired；等待审批任务 -> canceled(approval_expired)
 */
export function advanceMockState(state: DeployMockState, now: number): DeployMockState {
  let changed = false;
  let logs = state.logs;
  const append = (entry: Omit<DeployLogEntry, "id">) => {
    const next = { ...entry, id: `log_${logs.length + 1}_${entry.at_ms}` };
    logs = [...logs, next].slice(-80);
  };

  const tasks = state.tasks.map((task) => {
    let next = task;
    if (task.phase === "canceling" && task.cancel_deadline_ms != null && now >= task.cancel_deadline_ms) {
      changed = true;
      const cancelDeadline = task.cancel_deadline_ms;
      next = {
        ...next,
        phase: "canceled",
        status: "canceled",
        error_code: next.cancel_reason === "canceled_by_user" ? "canceled_by_user" : "cancel_timeout",
        cancel_deadline_ms: null,
        lease_state: next.lease_state === "active" || next.lease_state === "grace" ? "released" : next.lease_state,
        lease_expires_at_ms: null,
        updated_at_ms: cancelDeadline,
        note: "10s 取消宽限到期，服务端强制置为 canceled（不转 device_offline）"
      };
      append({
        at_ms: cancelDeadline,
        type: "task.canceled",
        text: `Mock：任务 ${next.task_id} 取消宽限到期，已强制 canceled`,
        tone: "danger"
      });
    }
    const approval = next.approval;
    if (approval && approval.status === "pending" && now >= approval.expires_at_ms) {
      changed = true;
      const expired: DeployApproval = { ...approval, status: "expired" };
      const waiting = next.phase === "waiting_approval";
      next = {
        ...next,
        approval: expired,
        phase: waiting ? "canceled" : next.phase,
        status: waiting ? "canceled" : next.status,
        error_code: waiting ? "approval_expired" : next.error_code,
        lease_state: waiting ? "released" : next.lease_state,
        lease_expires_at_ms: waiting ? null : next.lease_expires_at_ms,
        updated_at_ms: approval.expires_at_ms,
        note: waiting ? "审批已过期；allow 返回 409 approval_expired，任务未继续执行" : next.note
      };
      append({
        at_ms: approval.expires_at_ms,
        type: "approval.expired",
        text: `Mock：审批 ${approval.approval_id} 已过期（409 approval_expired）`,
        tone: "danger"
      });
    }
    return next;
  });

  if (!changed) return state;
  return { ...state, tasks, logs };
}

/** 模拟 POST /api/v1/runtime/tasks：开关关返回 409 runtime_disabled；不发真实请求 */
export function createMockTask(
  state: DeployMockState,
  now: number,
  createdFrom: DeployCreatedFrom = "PC Web"
): DeployMutationResult {
  if (!state.runtime_enabled) {
    const error: DeployErrorInfo = {
      http: 409,
      code: "runtime_disabled",
      message: "执行 runtime 当前已关闭，任务未创建（服务端将返回 409 runtime_disabled；不重试、不绕过）",
      context: "POST /api/v1/runtime/tasks（Mock 拦截，未发送）"
    };
    const next = appendLog(state, {
      at_ms: now,
      type: "runtime.create_blocked",
      text: "Mock：派发被拒绝 · HTTP 409 runtime_disabled（未创建任务，未发送真实请求）",
      tone: "danger"
    });
    return { state: next, error };
  }
  const device = state.devices.find((d) => d.device_id === state.selected_device_id);
  if (!device) {
    return {
      state,
      error: { http: 400, code: "device_required", message: "请先选择可用的本地设备（device_local）" }
    };
  }
  const avail = deviceSelectable(state, device);
  if (!avail.selectable) {
    return {
      state,
      error: {
        http: 409,
        code: avail.reason || "device_unavailable",
        message: `设备不可选：${avail.reasonText || avail.reason || "未知原因"}`,
        context: "POST /api/v1/runtime/tasks（Mock 拦截，未发送）"
      }
    };
  }
  const seq = state.next_mock_task_seq;
  const taskId = `t_mock_new_${seq}`;
  const task: DeployTask = {
    task_id: taskId,
    session_id: "s_mock_erp",
    title: `新建模拟任务 #${seq}（未发送真实执行请求）`,
    instruction: "打开 ERP 待办订单并读取待办列表",
    runtime: "phase1",
    provider: "device_local",
    device_id: device.device_id,
    device_name_snapshot: device.display_name,
    phase: "queued",
    status: "queued",
    connection_state: "unknown",
    lease_id: null,
    lease_state: null,
    queue_position: 1,
    worker_id: null,
    attempt: null,
    created_by: MOCK_INITIATOR_ID,
    created_by_name: MOCK_INITIATOR_NAME,
    created_from: createdFrom,
    created_at_ms: now,
    updated_at_ms: now,
    evidence_state: "available",
    approval: null,
    steps: [
      { seq: 1, type: "task.created", label: "Mock 任务已创建", detail: `Mock 创建 · provider=device_local · device=${device.device_id}`, at_ms: now, tone: "neutral" },
      { seq: 2, type: "task.queued", label: "进入队列", detail: "队列位置 #1；尚未签发 lease；不会发送真实执行请求", at_ms: now, tone: "warn" }
    ]
  };
  const next: DeployMockState = {
    ...state,
    tasks: [task, ...state.tasks],
    selected_task_id: taskId,
    next_mock_task_seq: seq + 1
  };
  const logged = appendLog(next, {
    at_ms: now,
    type: "mock.task_created",
    text: `Mock：已在本地创建排队任务 ${taskId}（device_local · ${device.device_id}）；未发送真实 POST 请求`,
    tone: "ok"
  });
  return { state: logged, taskId, notice: "Mock：已创建排队任务（未发送真实执行请求）" };
}

/** 模拟取消：queued 立即 canceled；activities/grace/waiting_approval 进入 canceling(10s) */
export function requestCancelMock(state: DeployMockState, taskId: string, now: number): DeployMutationResult {
  const task = state.tasks.find((t) => t.task_id === taskId);
  if (!task) {
    return { state, error: { http: 404, code: "task_not_found", message: "任务不存在" } };
  }
  if (task.runtime === "native") {
    return { state, error: { http: 409, code: "native_readonly", message: "旧 native 任务为只读历史记录，不提供取消入口" } };
  }
  const phase = taskEffectivePhase(task, now);
  if (isTerminalTask(task, now)) {
    return {
      state,
      error: { http: 409, code: "task_terminal", message: "任务已处于终态，不能取消", context: "POST /api/v1/runtime/tasks/{id}/cancel（Mock 拦截）" }
    };
  }
  if (phase === "canceling") {
    return { state, error: { http: 409, code: "already_canceling", message: "任务正在取消中，请等待终态回报" } };
  }

  let nextTask: DeployTask;
  let notice: string;
  if (phase === "queued") {
    nextTask = {
      ...task,
      phase: "canceled",
      status: "canceled",
      error_code: "canceled_by_user",
      cancel_reason: "canceled_by_user",
      cancel_deadline_ms: null,
      updated_at_ms: now,
      note: "队列中的任务无活跃 lease，取消后立即 canceled"
    };
    notice = "Mock：排队任务已取消（未发送真实请求）";
  } else {
    nextTask = {
      ...task,
      phase: "canceling",
      status: "canceling",
      cancel_reason: "canceled_by_user",
      cancel_deadline_ms: now + CANCEL_GRACE_MS,
      updated_at_ms: now,
      steps: [
        ...task.steps,
        {
          seq: task.steps.length + 1,
          type: "task.canceling",
          label: "用户确认取消",
          detail: "已模拟下发 runtime_cancel；10s 内无终态回报将强制 canceled（不走 device_offline）",
          at_ms: now,
          tone: "warn"
        }
      ]
    };
    notice = "Mock：已进入 canceling，10s 后强制取消（未发送真实请求）";
  }

  const next: DeployMockState = {
    ...state,
    tasks: state.tasks.map((t) => (t.task_id === taskId ? nextTask : t))
  };
  const logged = appendLog(next, {
    at_ms: now,
    type: "mock.cancel_requested",
    text: `Mock：任务 ${taskId} 取消流程已模拟（phase=${nextTask.phase}）；未发送真实取消请求`,
    tone: "warn"
  });
  return { state: logged, notice, taskId };
}

export function approvalViewerEligibility(
  _state: DeployControlState,
  approval: DeployApproval,
  now: number
): DeployDecisionEligibility {
  const status = approvalEffectiveStatus(approval, now);
  if (status === "expired") {
    return { ok: false, code: "approval_expired", message: "审批已过期：allow/deny 返回 409 approval_expired，任务不会继续执行" };
  }
  if (status !== "pending") {
    return { ok: false, code: "approval_already_decided", message: `审批已处理（${status}），不能重复决策` };
  }
  /*
   * 自审批不再由前端硬拦截：服务端支持任务 allow_self_approval + 租户 self_approval_mode
   * (admin_high/admin_all) 的合法自批；默认职责分离由服务端返回 403 approval_self_not_allowed。
   * 前端仅做提示，最终以服务端策略校验为准，避免与租户策略冲突。
   */
  return { ok: true };
}

export function decideMockApproval(
  state: DeployMockState,
  taskId: string,
  decision: "allow" | "deny",
  now: number
): DeployMutationResult {
  const task = state.tasks.find((t) => t.task_id === taskId);
  if (!task || !task.approval || task.approval.task_id !== taskId) {
    return { state, error: { http: 409, code: "approval_not_found", message: "当前任务没有待处理审批" } };
  }
  const approval = task.approval;
  if (!state.runtime_enabled) {
    return {
      state,
      error: {
        http: 409,
        code: "runtime_disabled",
        message: "执行 runtime 当前已关闭，审批请求返回 409 runtime_disabled（Mock 拦截，未发送真实请求）"
      }
    };
  }
  const eligibility = approvalViewerEligibility(state, approval, now);
  if (!eligibility.ok) {
    const http = 409;
    const next = appendLog(state, {
      at_ms: now,
      type: "approval.blocked",
      text: `Mock：${decision} 被拒绝 · HTTP ${http} ${eligibility.code}`,
      tone: "danger"
    });
    return {
      state: next,
      error: {
        http,
        code: eligibility.code || "approval_not_allowed",
        message: eligibility.message || "当前不可审批",
        context: "POST /api/v1/runtime/tasks/{id}/approval（Mock 拦截，未发送）"
      }
    };
  }
  if (isTerminalTask(task, now)) {
    return { state, error: { http: 409, code: "task_terminal", message: "任务已终态，审批不再生效" } };
  }

  const decidedBy = viewerIdFor(state);
  const decidedByName = viewerNameFor(state);
  const nextApproval: DeployApproval = {
    ...approval,
    status: decision === "allow" ? "allowed" : "denied",
    decided_by: decidedBy,
    decided_by_name: decidedByName,
    decided_at_ms: now,
    decision_source: "mock"
  };
  const allow = decision === "allow";
  const nextTask: DeployTask = allow
    ? {
        ...task,
        approval: nextApproval,
        phase: "lease_active",
        status: "running",
        lease_state: "active",
        lease_expires_at_ms: now + LEASE_TTL_MS,
        updated_at_ms: now,
        steps: [
          ...task.steps,
          {
            seq: task.steps.length + 1,
            type: "approval.allowed",
            label: "审批通过（Mock）",
            detail: `decided_by=${decidedByName} · 允许一次；仅该 action_digest 一次性生效`,
            at_ms: now,
            tone: "ok"
          }
        ]
      }
    : {
        ...task,
        approval: nextApproval,
        phase: "canceled",
        status: "canceled",
        error_code: "approval_denied",
        cancel_reason: "approval_denied",
        lease_state: "released",
        lease_expires_at_ms: null,
        updated_at_ms: now,
        steps: [
          ...task.steps,
          {
            seq: task.steps.length + 1,
            type: "approval.denied",
            label: "审批拒绝（Mock）",
            detail: `decided_by=${decidedByName}；任务取消且不会执行该动作`,
            at_ms: now,
            tone: "danger"
          }
        ]
      };

  const next: DeployMockState = {
    ...state,
    tasks: state.tasks.map((t) => (t.task_id === taskId ? nextTask : t))
  };
  const logged = appendLog(next, {
    at_ms: now,
    type: allow ? "mock.approval_allowed" : "mock.approval_denied",
    text: allow
      ? `Mock：已模拟允许一次（${approval.action}），未发送真实审批请求`
      : `Mock：已模拟拒绝（${approval.action}），未发送真实审批请求`,
    tone: allow ? "ok" : "danger"
  });
  return {
    state: logged,
    taskId,
    notice: allow
      ? "Mock：已模拟允许一次（未发送真实审批请求）"
      : "Mock：已模拟拒绝（未发送真实审批请求）"
  };
}

export interface RuntimeEventResult<T extends DeployControlState = DeployControlState> {
  state: T;
  ignored: boolean;
  reason: string;
}

/**
 * 事件入口约定：未知事件必须静默忽略并写日志，不能抛异常、不能改变任务状态。
 * 已知事件在真实实现中交给对应 reducer；本参考界面由上面的 mock 动作函数演示。
 */
export function reduceRuntimeEvent<T extends DeployControlState = DeployControlState>(
  state: T,
  envelope: DeployRuntimeEventEnvelope,
  now: number
): RuntimeEventResult<T> {
  const event = envelope.event || "(empty)";
  if (!KNOWN_RUNTIME_EVENTS.has(event)) {
    const next = appendLog(state, {
      at_ms: now,
      type: event,
      text: `已忽略未知事件 ${event}${envelope.seq != null ? `（seq=${envelope.seq}）` : ""}（不影响任务状态）`,
      tone: "neutral",
      ignored: true
    });
    return { state: next, ignored: true, reason: "unknown_event_ignored" };
  }
  return { state, ignored: false, reason: "known_event_handled_by_mock_action" };
}

export function injectUnknownEventMock(state: DeployMockState, now: number): DeployMockState {
  const result = reduceRuntimeEvent(
    state,
    {
      seq: 999,
      event: "runtime.future_event",
      task_id: state.selected_task_id,
      device_id: state.selected_device_id,
      executor_provider: "device_local",
      ts: new Date(now).toISOString()
    },
    now
  );
  return result.state;
}

