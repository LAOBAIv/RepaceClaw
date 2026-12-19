/// BU Phase 1 执行节点控制界面纯状态模型（APP 参考实现，无网络 / 无 WebSocket）。
///
/// 与 `web-console/src/shared/deploy/model.ts` 语义一一对齐：
/// - 仅 device_local + runtime 开启 + 已批准 + 在线 + 不忙可选；server_reserved 永远硬禁用；
/// - 未知 runtime 事件静默忽略并写日志，不改变任务状态、不抛异常；
/// - canceling 10s 到点强制 canceled（不走 device_offline）；
/// - 审批 pending 到过期时间自动 expired；
/// - 不能自审批、过期 / 终态不可决策。
library;

import 'deploy_reference_fixtures.dart';
import 'deploy_reference_models.dart';

const int deployCancelGraceMs = 10000;
const int deployLeaseTtlMs = 30000;

const Set<String> deployKnownRuntimeEvents = <String>{
  'task.created',
  'task.queued',
  'lease.acquired',
  'lease.renewed',
  'lease.grace',
  'runtime_status',
  'approval.required',
  'approval.resolved',
  'task.canceling',
  'task.canceled',
  'task.completed',
  'task.failed',
  'done',
};

const String deployMockApiNote = 'Mock 数据：不会建立设备 WS，也不会发送真实审批/执行/取消请求';

String deployViewerIdFor(DeployMockState state) {
  return state.viewerRole == DeployViewerRole.initiator
      ? deployMockInitiatorId
      : deployMockApproverId;
}

String deployViewerNameFor(DeployMockState state) {
  return state.viewerRole == DeployViewerRole.initiator
      ? deployMockInitiatorName
      : deployMockApproverName;
}

String deployReasonText(String? reason) {
  switch (reason) {
    case 'runtime_disabled':
      return '全局 runtime 开关已关闭（服务端返回 409 runtime_disabled）';
    case 'reserved_not_implemented':
      return '服务器执行预留（ServerExecutorProvider 未实现，硬禁用）';
    case 'device_offline':
      return '设备离线，当前不可派发';
    case 'device_busy':
      return '设备正忙（已有活跃任务）';
    case 'device_not_approved':
      return '设备尚未批准，不允许执行';
    case 'provider_not_allowed':
      return '仅 device_local 本地节点可选';
    default:
      return (reason == null || reason.isEmpty) ? '不可用' : reason;
  }
}

/// 仅 device_local + runtime 开启 + 已批准 + 在线 + 不忙才可选；server_reserved 永远硬禁用。
DeployDeviceAvailability deployDeviceSelectable(
  DeployMockState state,
  DeployDevice device,
) {
  final DeployProvider? provider = _findProvider(state, device.provider);
  if (device.provider != DeployProviderId.deviceLocal ||
      device.mode == DeployDeviceMode.serverReserved ||
      provider == null ||
      !provider.implemented) {
    return DeployDeviceAvailability(
      selectable: false,
      reason: 'reserved_not_implemented',
      reasonText: deployReasonText('reserved_not_implemented'),
    );
  }
  if (!state.runtimeEnabled || !provider.enabled || provider.hardDisabled) {
    return DeployDeviceAvailability(
      selectable: false,
      reason: 'runtime_disabled',
      reasonText: deployReasonText('runtime_disabled'),
    );
  }
  if (!device.approved) {
    return DeployDeviceAvailability(
      selectable: false,
      reason: 'device_not_approved',
      reasonText: deployReasonText('device_not_approved'),
    );
  }
  if (device.status != DeployDeviceStatus.online) {
    return DeployDeviceAvailability(
      selectable: false,
      reason: 'device_offline',
      reasonText: deployReasonText('device_offline'),
    );
  }
  if (device.busy) {
    return DeployDeviceAvailability(
      selectable: false,
      reason: 'device_busy',
      reasonText: deployReasonText('device_busy'),
    );
  }
  return const DeployDeviceAvailability(selectable: true);
}

DeployProvider? _findProvider(
  DeployMockState state,
  DeployProviderId? providerId,
) {
  if (providerId == null) {
    return null;
  }
  for (final DeployProvider provider in state.providers) {
    if (provider.id == providerId) {
      return provider;
    }
  }
  return null;
}

DeployDeviceAvailability deployProviderAvailability(
  DeployMockState state,
  DeployProvider provider,
) {
  if (provider.hardDisabled ||
      !provider.implemented ||
      provider.id == DeployProviderId.serverReserved) {
    return DeployDeviceAvailability(
      selectable: false,
      reason: 'reserved_not_implemented',
      reasonText: deployReasonText('reserved_not_implemented'),
    );
  }
  if (!state.runtimeEnabled || !provider.enabled) {
    return DeployDeviceAvailability(
      selectable: false,
      reason: 'runtime_disabled',
      reasonText: deployReasonText('runtime_disabled'),
    );
  }
  return const DeployDeviceAvailability(selectable: true);
}

DeployApprovalStatus deployApprovalEffectiveStatus(
  DeployApproval approval,
  int now,
) {
  if (approval.status == DeployApprovalStatus.pending &&
      now >= approval.expiresAtMs) {
    return DeployApprovalStatus.expired;
  }
  return approval.status;
}

int deployApprovalRemainingMs(DeployApproval approval, int now) {
  final int remaining = approval.expiresAtMs - now;
  return remaining < 0 ? 0 : remaining;
}

DeployTaskPhase deployTaskEffectivePhase(DeployTask task, int now) {
  if (task.phase == DeployTaskPhase.canceling &&
      task.cancelDeadlineMs != null &&
      now >= task.cancelDeadlineMs!) {
    return DeployTaskPhase.canceled;
  }
  if (task.phase == DeployTaskPhase.waitingApproval &&
      task.approval != null &&
      deployApprovalEffectiveStatus(task.approval!, now) ==
          DeployApprovalStatus.expired) {
    return DeployTaskPhase.canceled;
  }
  return task.phase;
}

bool deployIsTerminalTask(DeployTask task, int now) {
  final DeployTaskPhase phase = deployTaskEffectivePhase(task, now);
  return phase == DeployTaskPhase.offline ||
      phase == DeployTaskPhase.canceled ||
      phase == DeployTaskPhase.completed ||
      phase == DeployTaskPhase.failed;
}

bool deployIsCancelableTask(DeployTask task, int now) {
  if (task.runtime == DeployRuntimeKind.native) {
    return false;
  }
  final DeployTaskPhase phase = deployTaskEffectivePhase(task, now);
  return phase == DeployTaskPhase.queued ||
      phase == DeployTaskPhase.leaseActive ||
      phase == DeployTaskPhase.grace ||
      phase == DeployTaskPhase.waitingApproval;
}

DeployTone deployPhaseTone(DeployTaskPhase phase) {
  switch (phase) {
    case DeployTaskPhase.leaseActive:
      return DeployTone.ok;
    case DeployTaskPhase.grace:
    case DeployTaskPhase.canceling:
    case DeployTaskPhase.waitingApproval:
    case DeployTaskPhase.queued:
      return DeployTone.warn;
    case DeployTaskPhase.offline:
    case DeployTaskPhase.failed:
    case DeployTaskPhase.canceled:
      return DeployTone.danger;
    case DeployTaskPhase.completed:
      return DeployTone.ok;
  }
}

String deployTaskStatusLabel(DeployTask task, int now) {
  if (task.runtime == DeployRuntimeKind.native) {
    return '已完成（旧 native）';
  }
  final DeployTaskPhase phase = deployTaskEffectivePhase(task, now);
  switch (phase) {
    case DeployTaskPhase.queued:
      return '排队中 · 队列 #${task.queuePosition ?? '-'}';
    case DeployTaskPhase.leaseActive:
      return '执行中 · 租约有效';
    case DeployTaskPhase.grace:
      return '连接中断 · 宽限期';
    case DeployTaskPhase.offline:
      return '设备离线 · 已失败';
    case DeployTaskPhase.canceling:
      return '取消中 · 10s 强制取消';
    case DeployTaskPhase.waitingApproval:
      return task.approval != null
          ? '等待审批 · ${deployApprovalEffectiveStatus(task.approval!, now) == DeployApprovalStatus.expired ? '已过期' : '待处理'}'
          : '等待审批';
    case DeployTaskPhase.canceled:
      return task.errorCode == 'approval_expired' ? '已取消 · 审批过期' : '已取消';
    case DeployTaskPhase.completed:
      return '已完成';
    case DeployTaskPhase.failed:
      return '失败';
  }
}

String deployPhaseTitle(DeployTaskPhase phase) {
  switch (phase) {
    case DeployTaskPhase.queued:
      return 'queued · 排队中';
    case DeployTaskPhase.leaseActive:
      return 'lease · 执行中';
    case DeployTaskPhase.grace:
      return 'grace · 宽限期';
    case DeployTaskPhase.offline:
      return 'offline · 设备离线';
    case DeployTaskPhase.canceling:
      return 'canceling · 取消中';
    case DeployTaskPhase.waitingApproval:
      return '等待审批';
    case DeployTaskPhase.canceled:
      return 'canceled · 已取消';
    case DeployTaskPhase.completed:
      return 'completed · 已完成';
    case DeployTaskPhase.failed:
      return 'failed · 失败';
  }
}

DeployEvidenceState deployEffectiveEvidence(
  DeployMockState state,
  DeployTask task,
) {
  if (state.evidenceForcedUnavailable) {
    return DeployEvidenceState.unavailable;
  }
  return task.evidenceState;
}

String deployFormatCountdown(int ms) {
  final int total = ms <= 0 ? 0 : ((ms + 999) ~/ 1000);
  final int m = total ~/ 60;
  final int s = total % 60;
  return '${m.toString().padLeft(2, '0')}:${s.toString().padLeft(2, '0')}';
}

String deployFormatClock(int ms) {
  final DateTime at = DateTime.fromMillisecondsSinceEpoch(ms);
  String two(int v) => v.toString().padLeft(2, '0');
  return '${two(at.hour)}:${two(at.minute)}:${two(at.second)}';
}

DeployMockState _appendLog(
  DeployMockState state, {
  required int atMs,
  required String type,
  required String text,
  required DeployTone tone,
  bool ignored = false,
}) {
  final DeployLogEntry entry = DeployLogEntry(
    id: 'log_${state.logs.length + 1}_$atMs',
    atMs: atMs,
    type: type,
    text: text,
    tone: tone,
    ignored: ignored,
  );
  final List<DeployLogEntry> logs = <DeployLogEntry>[...state.logs, entry];
  return state.copyWith(
    logs: logs.length > 80 ? logs.sublist(logs.length - 80) : logs,
  );
}

DeployMockState deploySetRuntimeEnabled(
  DeployMockState state,
  bool enabled,
  int now,
) {
  if (state.runtimeEnabled == enabled) {
    return state;
  }
  final List<DeployProvider> providers = state.providers
      .map((DeployProvider p) {
        if (p.id == DeployProviderId.deviceLocal) {
          return p.copyWith(
            enabled: enabled,
            available: enabled,
            selectable: enabled,
            reason: enabled ? '' : 'runtime_disabled',
          );
        }
        return p;
      })
      .toList(growable: false);
  final DeployMockState next = state.copyWith(
    runtimeEnabled: enabled,
    providers: providers,
  );
  return _appendLog(
    next,
    atMs: now,
    type: 'mock.runtime_switch',
    text: enabled ? 'Mock：全局 runtime 开关切换为 开；device_local 可选（未调用真实开关接口）' : 'Mock：全局 runtime 开关切换为 关；device_local 禁用，派发将返回 409 runtime_disabled（未调用真实开关接口）',
    tone: enabled ? DeployTone.ok : DeployTone.warn,
  );
}

DeployMockState deploySetViewerRole(
  DeployMockState state,
  DeployViewerRole role,
) {
  if (state.viewerRole == role) {
    return state;
  }
  return state.copyWith(viewerRole: role);
}

DeployMockState deploySetEvidenceForcedUnavailable(
  DeployMockState state,
  bool forced,
  int now,
) {
  if (state.evidenceForcedUnavailable == forced) {
    return state;
  }
  final DeployMockState next = state.copyWith(
    evidenceForcedUnavailable: forced,
  );
  return _appendLog(
    next,
    atMs: now,
    type: 'mock.evidence_override',
    text: forced ? 'Mock：证据不可用态已开启（evidence_unavailable）' : 'Mock：证据恢复可用',
    tone: forced ? DeployTone.warn : DeployTone.neutral,
  );
}

DeployMockState deploySelectDeviceMock(
  DeployMockState state,
  String deviceId,
  int now,
) {
  DeployDevice? device;
  for (final DeployDevice d in state.devices) {
    if (d.deviceId == deviceId) {
      device = d;
      break;
    }
  }
  if (device == null) {
    return state;
  }
  final DeployDeviceAvailability avail = deployDeviceSelectable(state, device);
  if (!avail.selectable) {
    return state;
  }
  if (state.selectedDeviceId == deviceId) {
    return state;
  }
  final DeployMockState next = state.copyWith(selectedDeviceId: deviceId);
  return _appendLog(
    next,
    atMs: now,
    type: 'mock.device_selected',
    text: 'Mock：已选择设备 ${device.displayName}（${device.deviceId}）',
    tone: DeployTone.neutral,
  );
}

DeployMockState deploySelectTaskMock(DeployMockState state, String taskId) {
  if (!state.tasks.any((DeployTask t) => t.taskId == taskId)) {
    return state;
  }
  return state.copyWith(selectedTaskId: taskId);
}

/// 时钟推进：仅做契约明确允许的控制端超时兜底转换。
DeployMockState deployAdvanceMockState(DeployMockState state, int now) {
  bool changed = false;
  final List<DeployLogEntry> logs = <DeployLogEntry>[...state.logs];

  void append({
    required int atMs,
    required String type,
    required String text,
    required DeployTone tone,
  }) {
    logs.add(
      DeployLogEntry(
        id: 'log_${logs.length + 1}_$atMs',
        atMs: atMs,
        type: type,
        text: text,
        tone: tone,
      ),
    );
    if (logs.length > 80) {
      logs.removeRange(0, logs.length - 80);
    }
  }

  final List<DeployTask> tasks = state.tasks
      .map((DeployTask task) {
        DeployTask next = task;
        if (task.phase == DeployTaskPhase.canceling &&
            task.cancelDeadlineMs != null &&
            now >= task.cancelDeadlineMs!) {
          changed = true;
          final int cancelDeadline = task.cancelDeadlineMs!;
          final DeployLeaseState? leaseState =
              (task.leaseState == DeployLeaseState.active ||
                  task.leaseState == DeployLeaseState.grace)
              ? DeployLeaseState.released
              : task.leaseState;
          next = next.copyWith(
            phase: DeployTaskPhase.canceled,
            status: 'canceled',
            errorCode: task.cancelReason == 'canceled_by_user'
                ? 'canceled_by_user'
                : 'cancel_timeout',
            cancelDeadlineMs: null,
            clearCancelDeadline: true,
            leaseState: leaseState,
            clearLeaseState: leaseState == null,
            leaseExpiresAtMs: null,
            clearLeaseExpiresAt: true,
            updatedAtMs: cancelDeadline,
            note: '10s 取消宽限到期，服务端强制置为 canceled（不转 device_offline）',
          );
          append(
            atMs: cancelDeadline,
            type: 'task.canceled',
            text: 'Mock：任务 ${next.taskId} 取消宽限到期，已强制 canceled',
            tone: DeployTone.danger,
          );
        }
        final DeployApproval? approval = next.approval;
        if (approval != null &&
            approval.status == DeployApprovalStatus.pending &&
            now >= approval.expiresAtMs) {
          changed = true;
          final DeployApproval expired = approval.copyWith(
            status: DeployApprovalStatus.expired,
          );
          final bool waiting = next.phase == DeployTaskPhase.waitingApproval;
          next = next.copyWith(
            approval: expired,
            phase: waiting ? DeployTaskPhase.canceled : next.phase,
            status: waiting ? 'canceled' : next.status,
            errorCode: waiting ? 'approval_expired' : next.errorCode,
            leaseState: waiting ? DeployLeaseState.released : next.leaseState,
            leaseExpiresAtMs: waiting ? null : next.leaseExpiresAtMs,
            clearLeaseExpiresAt: waiting,
            updatedAtMs: approval.expiresAtMs,
            note: waiting
                ? '审批已过期；allow 返回 409 approval_expired，任务未继续执行'
                : next.note,
          );
          append(
            atMs: approval.expiresAtMs,
            type: 'approval.expired',
            text: 'Mock：审批 ${approval.approvalId} 已过期（409 approval_expired）',
            tone: DeployTone.danger,
          );
        }
        return next;
      })
      .toList(growable: false);

  if (!changed) {
    return state;
  }
  return state.copyWith(tasks: tasks, logs: logs);
}

/// 模拟 POST /api/v1/runtime/tasks：开关关返回 409 runtime_disabled；不发真实请求。
DeployMutationResult deployCreateMockTask(
  DeployMockState state,
  int now, {
  DeployCreatedFrom createdFrom = DeployCreatedFrom.pcWeb,
}) {
  if (!state.runtimeEnabled) {
    final DeployMockState next = _appendLog(
      state,
      atMs: now,
      type: 'runtime.create_blocked',
      text: 'Mock：派发被拒绝 · HTTP 409 runtime_disabled（未创建任务，未发送真实请求）',
      tone: DeployTone.danger,
    );
    return DeployMutationResult(
      state: next,
      error: const DeployErrorInfo(
        http: 409,
        code: 'runtime_disabled',
        message: '执行 runtime 当前已关闭，任务未创建（服务端将返回 409 runtime_disabled；不重试、不绕过）',
        context: 'POST /api/v1/runtime/tasks（Mock 拦截，未发送）',
      ),
    );
  }
  DeployDevice? device;
  for (final DeployDevice d in state.devices) {
    if (d.deviceId == state.selectedDeviceId) {
      device = d;
      break;
    }
  }
  if (device == null) {
    return DeployMutationResult(
      state: state,
      error: const DeployErrorInfo(
        http: 400,
        code: 'device_required',
        message: '请先选择可用的本地设备（device_local）',
      ),
    );
  }
  final DeployDeviceAvailability avail = deployDeviceSelectable(state, device);
  if (!avail.selectable) {
    return DeployMutationResult(
      state: state,
      error: DeployErrorInfo(
        http: 409,
        code: avail.reason ?? 'device_unavailable',
        message: '设备不可选：${avail.reasonText ?? avail.reason ?? '未知原因'}',
        context: 'POST /api/v1/runtime/tasks（Mock 拦截，未发送）',
      ),
    );
  }
  final int seq = state.nextMockTaskSeq;
  final String taskId = 't_mock_new_$seq';
  final DeployTask task = DeployTask(
    taskId: taskId,
    sessionId: 's_mock_erp',
    title: '新建模拟任务 #$seq（未发送真实执行请求）',
    instruction: '打开 ERP 待办订单并读取待办列表',
    runtime: DeployRuntimeKind.phase1,
    provider: DeployProviderId.deviceLocal,
    deviceId: device.deviceId,
    deviceNameSnapshot: device.displayName,
    phase: DeployTaskPhase.queued,
    status: 'queued',
    connectionState: DeployConnectionState.unknown,
    queuePosition: 1,
    createdBy: deployMockInitiatorId,
    createdByName: deployMockInitiatorName,
    createdFrom: createdFrom,
    createdAtMs: now,
    updatedAtMs: now,
    evidenceState: DeployEvidenceState.available,
    steps: <DeployStep>[
      DeployStep(
        seq: 1,
        type: 'task.created',
        label: 'Mock 任务已创建',
        detail: 'Mock 创建 · provider=device_local · device=${device.deviceId}',
        atMs: now,
      ),
      DeployStep(
        seq: 2,
        type: 'task.queued',
        label: '进入队列',
        detail: '队列位置 #1；尚未签发 lease；不会发送真实执行请求',
        atMs: now,
        tone: DeployTone.warn,
      ),
    ],
  );
  final DeployMockState next = state.copyWith(
    tasks: <DeployTask>[task, ...state.tasks],
    selectedTaskId: taskId,
    nextMockTaskSeq: seq + 1,
  );
  final DeployMockState logged = _appendLog(
    next,
    atMs: now,
    type: 'mock.task_created',
    text:
        'Mock：已在本地创建排队任务 $taskId（device_local · ${device.deviceId}）；未发送真实 POST 请求',
    tone: DeployTone.ok,
  );
  return DeployMutationResult(
    state: logged,
    taskId: taskId,
    notice: 'Mock：已创建排队任务（未发送真实执行请求）',
  );
}

/// 模拟取消：queued 立即 canceled；活跃/宽限/等待审批进入 canceling(10s)。
DeployMutationResult deployRequestCancelMock(
  DeployMockState state,
  String taskId,
  int now,
) {
  DeployTask? task;
  for (final DeployTask t in state.tasks) {
    if (t.taskId == taskId) {
      task = t;
      break;
    }
  }
  if (task == null) {
    return DeployMutationResult(
      state: state,
      error: const DeployErrorInfo(
        http: 404,
        code: 'task_not_found',
        message: '任务不存在',
      ),
    );
  }
  if (task.runtime == DeployRuntimeKind.native) {
    return DeployMutationResult(
      state: state,
      error: const DeployErrorInfo(
        http: 409,
        code: 'native_readonly',
        message: '旧 native 任务为只读历史记录，不提供取消入口',
      ),
    );
  }
  final DeployTaskPhase phase = deployTaskEffectivePhase(task, now);
  if (deployIsTerminalTask(task, now)) {
    return DeployMutationResult(
      state: state,
      error: const DeployErrorInfo(
        http: 409,
        code: 'task_terminal',
        message: '任务已处于终态，不能取消',
        context: 'POST /api/v1/runtime/tasks/{id}/cancel（Mock 拦截）',
      ),
    );
  }
  if (phase == DeployTaskPhase.canceling) {
    return DeployMutationResult(
      state: state,
      error: const DeployErrorInfo(
        http: 409,
        code: 'already_canceling',
        message: '任务正在取消中，请等待终态回报',
      ),
    );
  }

  late DeployTask nextTask;
  late String notice;
  if (phase == DeployTaskPhase.queued) {
    nextTask = task.copyWith(
      phase: DeployTaskPhase.canceled,
      status: 'canceled',
      errorCode: 'canceled_by_user',
      cancelReason: 'canceled_by_user',
      cancelDeadlineMs: null,
      clearCancelDeadline: true,
      updatedAtMs: now,
      note: '队列中的任务无活跃 lease，取消后立即 canceled',
    );
    notice = 'Mock：排队任务已取消（未发送真实请求）';
  } else {
    nextTask = task.copyWith(
      phase: DeployTaskPhase.canceling,
      status: 'canceling',
      cancelReason: 'canceled_by_user',
      cancelDeadlineMs: now + deployCancelGraceMs,
      updatedAtMs: now,
      steps: <DeployStep>[
        ...task.steps,
        DeployStep(
          seq: task.steps.length + 1,
          type: 'task.canceling',
          label: '用户确认取消',
          detail:
              '已模拟下发 runtime_cancel；10s 内无终态回报将强制 canceled（不走 device_offline）',
          atMs: now,
          tone: DeployTone.warn,
        ),
      ],
    );
    notice = 'Mock：已进入 canceling，10s 后强制取消（未发送真实请求）';
  }
  final DeployMockState next = state.copyWith(
    tasks: state.tasks
        .map((DeployTask t) => t.taskId == taskId ? nextTask : t)
        .toList(growable: false),
  );
  final DeployMockState logged = _appendLog(
    next,
    atMs: now,
    type: 'mock.cancel_requested',
    text: 'Mock：任务 $taskId 取消流程已模拟（phase=${nextTask.phase.wire}）；未发送真实取消请求',
    tone: DeployTone.warn,
  );
  return DeployMutationResult(state: logged, notice: notice, taskId: taskId);
}

DeployDecisionEligibility deployApprovalViewerEligibility(
  DeployMockState state,
  DeployApproval approval,
  int now,
) {
  final DeployApprovalStatus status = deployApprovalEffectiveStatus(
    approval,
    now,
  );
  if (status == DeployApprovalStatus.expired) {
    return const DeployDecisionEligibility(
      ok: false,
      code: 'approval_expired',
      message: '审批已过期：allow/deny 返回 409 approval_expired，任务不会继续执行',
    );
  }
  if (status != DeployApprovalStatus.pending) {
    return DeployDecisionEligibility(
      ok: false,
      code: 'approval_already_decided',
      message: '审批已处理（${status.wire}），不能重复决策',
    );
  }
  if (deployViewerIdFor(state) == approval.initiatedBy) {
    return const DeployDecisionEligibility(
      ok: false,
      code: 'self_approval_forbidden',
      message: '不能自审批：任务发起人不能审批自己发起的任务，需由另一位有权限成员处理',
    );
  }
  return const DeployDecisionEligibility(ok: true);
}

DeployMutationResult deployDecideMockApproval(
  DeployMockState state,
  String taskId,
  String decision,
  int now,
) {
  DeployTask? task;
  for (final DeployTask t in state.tasks) {
    if (t.taskId == taskId) {
      task = t;
      break;
    }
  }
  if (task == null ||
      task.approval == null ||
      task.approval!.taskId != taskId) {
    return DeployMutationResult(
      state: state,
      error: const DeployErrorInfo(
        http: 409,
        code: 'approval_not_found',
        message: '当前任务没有待处理审批',
      ),
    );
  }
  final DeployApproval approval = task.approval!;
  if (!state.runtimeEnabled) {
    return DeployMutationResult(
      state: state,
      error: const DeployErrorInfo(
        http: 409,
        code: 'runtime_disabled',
        message:
            '执行 runtime 当前已关闭，审批请求返回 409 runtime_disabled（Mock 拦截，未发送真实请求）',
      ),
    );
  }
  final DeployDecisionEligibility eligibility = deployApprovalViewerEligibility(
    state,
    approval,
    now,
  );
  if (!eligibility.ok) {
    final int http = eligibility.code == 'approval_expired'
        ? 409
        : eligibility.code == 'self_approval_forbidden'
        ? 403
        : 409;
    final DeployMockState next = _appendLog(
      state,
      atMs: now,
      type: 'approval.blocked',
      text: 'Mock：$decision 被拒绝 · HTTP $http ${eligibility.code}',
      tone: DeployTone.danger,
    );
    return DeployMutationResult(
      state: next,
      error: DeployErrorInfo(
        http: http,
        code: eligibility.code ?? 'approval_not_allowed',
        message: eligibility.message ?? '当前不可审批',
        context: 'POST /api/v1/runtime/tasks/{id}/approval（Mock 拦截，未发送）',
      ),
    );
  }
  if (deployIsTerminalTask(task, now)) {
    return DeployMutationResult(
      state: state,
      error: const DeployErrorInfo(
        http: 409,
        code: 'task_terminal',
        message: '任务已终态，审批不再生效',
      ),
    );
  }

  final String decidedBy = deployViewerIdFor(state);
  final String decidedByName = deployViewerNameFor(state);
  final bool allow = decision == 'allow';
  final DeployApproval nextApproval = approval.copyWith(
    status: allow ? DeployApprovalStatus.allowed : DeployApprovalStatus.denied,
    decidedBy: decidedBy,
    decidedByName: decidedByName,
    decidedAtMs: now,
    decisionSource: 'mock',
  );
  final DeployTask nextTask = allow
      ? task.copyWith(
          approval: nextApproval,
          phase: DeployTaskPhase.leaseActive,
          status: 'running',
          leaseState: DeployLeaseState.active,
          leaseExpiresAtMs: now + deployLeaseTtlMs,
          updatedAtMs: now,
          steps: <DeployStep>[
            ...task.steps,
            DeployStep(
              seq: task.steps.length + 1,
              type: 'approval.allowed',
              label: '审批通过（Mock）',
              detail: 'decided_by=$decidedByName · 允许一次；仅该 action_digest 一次性生效',
              atMs: now,
              tone: DeployTone.ok,
            ),
          ],
        )
      : task.copyWith(
          approval: nextApproval,
          phase: DeployTaskPhase.canceled,
          status: 'canceled',
          errorCode: 'approval_denied',
          cancelReason: 'approval_denied',
          leaseState: DeployLeaseState.released,
          leaseExpiresAtMs: null,
          clearLeaseExpiresAt: true,
          updatedAtMs: now,
          steps: <DeployStep>[
            ...task.steps,
            DeployStep(
              seq: task.steps.length + 1,
              type: 'approval.denied',
              label: '审批拒绝（Mock）',
              detail: 'decided_by=$decidedByName；任务取消且不会执行该动作',
              atMs: now,
              tone: DeployTone.danger,
            ),
          ],
        );
  final DeployMockState next = state.copyWith(
    tasks: state.tasks
        .map((DeployTask t) => t.taskId == taskId ? nextTask : t)
        .toList(growable: false),
  );
  final DeployMockState logged = _appendLog(
    next,
    atMs: now,
    type: allow ? 'mock.approval_allowed' : 'mock.approval_denied',
    text: allow
        ? 'Mock：已模拟允许一次（${approval.action}），未发送真实审批请求'
        : 'Mock：已模拟拒绝（${approval.action}），未发送真实审批请求',
    tone: allow ? DeployTone.ok : DeployTone.danger,
  );
  return DeployMutationResult(
    state: logged,
    taskId: taskId,
    notice: allow ? 'Mock：已模拟允许一次（未发送真实审批请求）' : 'Mock：已模拟拒绝（未发送真实审批请求）',
  );
}

/// 事件入口约定：未知事件必须静默忽略并写日志，不能抛异常、不能改变任务状态。
DeployRuntimeEventResult deployReduceRuntimeEvent(
  DeployMockState state,
  DeployRuntimeEventEnvelope envelope,
  int now,
) {
  final String event = envelope.event.isEmpty ? '(empty)' : envelope.event;
  if (!deployKnownRuntimeEvents.contains(event)) {
    final DeployMockState next = _appendLog(
      state,
      atMs: now,
      type: event,
      text:
          '已忽略未知事件 $event${envelope.seq != null ? '（seq=${envelope.seq}）' : ''}（不影响任务状态）',
      tone: DeployTone.neutral,
      ignored: true,
    );
    return DeployRuntimeEventResult(
      state: next,
      ignored: true,
      reason: 'unknown_event_ignored',
    );
  }
  return DeployRuntimeEventResult(
    state: state,
    ignored: false,
    reason: 'known_event_handled_by_mock_action',
  );
}

DeployMockState deployInjectUnknownEventMock(DeployMockState state, int now) {
  return deployReduceRuntimeEvent(
    state,
    DeployRuntimeEventEnvelope(
      seq: 999,
      event: 'runtime.future_event',
      taskId: state.selectedTaskId,
      deviceId: state.selectedDeviceId,
      executorProvider: 'device_local',
      ts: DateTime.fromMillisecondsSinceEpoch(
        now,
        isUtc: true,
      ).toIso8601String(),
    ),
    now,
  ).state;
}
