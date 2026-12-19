/// BU Phase 1 执行节点控制界面的 APP 端可复用状态模型（WP1，仅参考实现）。
///
/// 与 `web-console/src/shared/deploy/types.ts` 字段、状态枚举与语义一一对齐，
/// 仅做 Dart 命名适配（snake_case → camelCase）。本文件不包含任何网络/WS 调用；
/// 所有数据均来自显式 mock fixture，UI 必须展示「MOCK 参考界面」标识。
library;

enum DeployProviderId {
  deviceLocal('device_local'),
  serverReserved('server_reserved');

  const DeployProviderId(this.wire);
  final String wire;
}

enum DeployDeviceMode {
  local('local'),
  alwaysOn('always_on'),
  serverReserved('server_reserved');

  const DeployDeviceMode(this.wire);
  final String wire;
}

enum DeployDeviceStatus {
  online('online'),
  offline('offline');

  const DeployDeviceStatus(this.wire);
  final String wire;
}

enum DeployTaskPhase {
  queued('queued'),
  leaseActive('lease_active'),
  grace('grace'),
  offline('offline'),
  canceling('canceling'),
  waitingApproval('waiting_approval'),
  canceled('canceled'),
  completed('completed'),
  failed('failed');

  const DeployTaskPhase(this.wire);
  final String wire;
}

enum DeployLeaseState {
  active('active'),
  grace('grace'),
  expired('expired'),
  revoked('revoked'),
  released('released');

  const DeployLeaseState(this.wire);
  final String wire;
}

enum DeployApprovalStatus {
  pending('pending'),
  allowed('allowed'),
  denied('denied'),
  expired('expired'),
  canceled('canceled');

  const DeployApprovalStatus(this.wire);
  final String wire;
}

enum DeployEvidenceState {
  available('available'),
  unavailable('unavailable');

  const DeployEvidenceState(this.wire);
  final String wire;
}

enum DeployViewerRole {
  otherApprover('other_approver'),
  initiator('initiator');

  const DeployViewerRole(this.wire);
  final String wire;
}

enum DeployCreatedFrom {
  pcWeb('PC Web'),
  h5('H5(WAP)'),
  pcApp('PC App'),
  app('APP');

  const DeployCreatedFrom(this.wire);
  final String wire;
}

enum DeployRuntimeKind {
  native('native'),
  phase1('phase1');

  const DeployRuntimeKind(this.wire);
  final String wire;
}

enum DeployConnectionState {
  connected('connected'),
  disconnected('disconnected'),
  unknown('unknown');

  const DeployConnectionState(this.wire);
  final String wire;
}

enum DeployTone { neutral, ok, warn, danger }

enum DeployRiskLevel { low, medium, high }

enum DeployProviderExecutionSide {
  residentDevice('resident_device'),
  controlPlaneReserved('control_plane_reserved');

  const DeployProviderExecutionSide(this.wire);
  final String wire;
}

class DeployProvider {
  const DeployProvider({
    required this.id,
    required this.label,
    required this.executionSide,
    required this.implemented,
    required this.enabled,
    required this.available,
    required this.selectable,
    required this.reason,
    required this.hardDisabled,
  });

  final DeployProviderId id;
  final String label;
  final DeployProviderExecutionSide executionSide;
  final bool implemented;
  final bool enabled;
  final bool available;
  final bool selectable;
  final String reason;
  final bool hardDisabled;

  DeployProvider copyWith({
    bool? enabled,
    bool? available,
    bool? selectable,
    String? reason,
  }) {
    return DeployProvider(
      id: id,
      label: label,
      executionSide: executionSide,
      implemented: implemented,
      enabled: enabled ?? this.enabled,
      available: available ?? this.available,
      selectable: selectable ?? this.selectable,
      reason: reason ?? this.reason,
      hardDisabled: hardDisabled,
    );
  }
}

class DeployDevice {
  const DeployDevice({
    required this.deviceId,
    required this.displayName,
    required this.provider,
    required this.mode,
    required this.os,
    required this.status,
    required this.approved,
    required this.busy,
    required this.lastSeenAt,
    required this.capabilities,
    required this.runtimeVersion,
    required this.ownerScope,
  });

  final String deviceId;
  final String displayName;
  final DeployProviderId provider;
  final DeployDeviceMode mode;
  final String os;
  final DeployDeviceStatus status;
  final bool approved;
  final bool busy;
  final String lastSeenAt;
  final List<String> capabilities;
  final String runtimeVersion;
  final String ownerScope;
}

class DeployStep {
  const DeployStep({
    required this.seq,
    required this.type,
    required this.label,
    required this.detail,
    required this.atMs,
    this.tone = DeployTone.neutral,
  });

  final int seq;
  final String type;
  final String label;
  final String detail;
  final int atMs;
  final DeployTone tone;
}

class DeployApproval {
  const DeployApproval({
    required this.approvalId,
    required this.taskId,
    required this.stepId,
    required this.action,
    required this.target,
    required this.actionDigest,
    required this.summary,
    required this.riskLevel,
    required this.status,
    required this.expiresAtMs,
    required this.initiatedBy,
    required this.initiatedByName,
    this.decidedBy,
    this.decidedByName,
    this.decidedAtMs,
    this.decisionSource,
  });

  final String approvalId;
  final String taskId;
  final String stepId;
  final String action;
  final String target;
  final String actionDigest;
  final String summary;
  final DeployRiskLevel riskLevel;
  final DeployApprovalStatus status;
  final int expiresAtMs;
  final String initiatedBy;
  final String initiatedByName;
  final String? decidedBy;
  final String? decidedByName;
  final int? decidedAtMs;

  /// 仅 mock 决策会写 "mock"；真实实现不得伪造。
  final String? decisionSource;

  DeployApproval copyWith({
    DeployApprovalStatus? status,
    int? expiresAtMs,
    String? summary,
    String? decidedBy,
    String? decidedByName,
    int? decidedAtMs,
    String? decisionSource,
  }) {
    return DeployApproval(
      approvalId: approvalId,
      taskId: taskId,
      stepId: stepId,
      action: action,
      target: target,
      actionDigest: actionDigest,
      summary: summary ?? this.summary,
      riskLevel: riskLevel,
      status: status ?? this.status,
      expiresAtMs: expiresAtMs ?? this.expiresAtMs,
      initiatedBy: initiatedBy,
      initiatedByName: initiatedByName,
      decidedBy: decidedBy ?? this.decidedBy,
      decidedByName: decidedByName ?? this.decidedByName,
      decidedAtMs: decidedAtMs ?? this.decidedAtMs,
      decisionSource: decisionSource ?? this.decisionSource,
    );
  }
}

class DeployTask {
  const DeployTask({
    required this.taskId,
    required this.sessionId,
    required this.title,
    required this.instruction,
    required this.runtime,
    this.provider,
    this.deviceId,
    this.deviceNameSnapshot,
    required this.phase,
    required this.status,
    required this.connectionState,
    this.leaseId,
    this.leaseState,
    this.leaseExpiresAtMs,
    this.graceDeadlineMs,
    this.cancelDeadlineMs,
    this.queuePosition,
    this.workerId,
    this.attempt,
    this.errorCode,
    this.cancelReason,
    required this.createdBy,
    required this.createdByName,
    required this.createdFrom,
    required this.createdAtMs,
    required this.updatedAtMs,
    required this.evidenceState,
    this.approval,
    required this.steps,
    this.note,
  });

  final String taskId;
  final String sessionId;
  final String title;
  final String instruction;
  final DeployRuntimeKind runtime;
  final DeployProviderId? provider;
  final String? deviceId;
  final String? deviceNameSnapshot;
  final DeployTaskPhase phase;
  final String status;
  final DeployConnectionState connectionState;
  final String? leaseId;
  final DeployLeaseState? leaseState;
  final int? leaseExpiresAtMs;
  final int? graceDeadlineMs;
  final int? cancelDeadlineMs;
  final int? queuePosition;
  final String? workerId;
  final int? attempt;
  final String? errorCode;
  final String? cancelReason;
  final String createdBy;
  final String createdByName;
  final DeployCreatedFrom createdFrom;
  final int createdAtMs;
  final int updatedAtMs;
  final DeployEvidenceState evidenceState;
  final DeployApproval? approval;
  final List<DeployStep> steps;
  final String? note;

  DeployTask copyWith({
    DeployTaskPhase? phase,
    String? status,
    DeployConnectionState? connectionState,
    DeployLeaseState? leaseState,
    bool clearLeaseState = false,
    int? leaseExpiresAtMs,
    bool clearLeaseExpiresAt = false,
    int? cancelDeadlineMs,
    bool clearCancelDeadline = false,
    String? errorCode,
    String? cancelReason,
    int? updatedAtMs,
    DeployApproval? approval,
    bool clearApproval = false,
    List<DeployStep>? steps,
    String? note,
  }) {
    return DeployTask(
      taskId: taskId,
      sessionId: sessionId,
      title: title,
      instruction: instruction,
      runtime: runtime,
      provider: provider,
      deviceId: deviceId,
      deviceNameSnapshot: deviceNameSnapshot,
      phase: phase ?? this.phase,
      status: status ?? this.status,
      connectionState: connectionState ?? this.connectionState,
      leaseId: leaseId,
      leaseState: clearLeaseState ? null : (leaseState ?? this.leaseState),
      leaseExpiresAtMs: clearLeaseExpiresAt
          ? null
          : (leaseExpiresAtMs ?? this.leaseExpiresAtMs),
      graceDeadlineMs: graceDeadlineMs,
      cancelDeadlineMs: clearCancelDeadline
          ? null
          : (cancelDeadlineMs ?? this.cancelDeadlineMs),
      queuePosition: queuePosition,
      workerId: workerId,
      attempt: attempt,
      errorCode: errorCode ?? this.errorCode,
      cancelReason: cancelReason ?? this.cancelReason,
      createdBy: createdBy,
      createdByName: createdByName,
      createdFrom: createdFrom,
      createdAtMs: createdAtMs,
      updatedAtMs: updatedAtMs ?? this.updatedAtMs,
      evidenceState: evidenceState,
      approval: clearApproval ? null : (approval ?? this.approval),
      steps: steps ?? this.steps,
      note: note ?? this.note,
    );
  }
}

class DeployLogEntry {
  const DeployLogEntry({
    required this.id,
    required this.atMs,
    required this.type,
    required this.text,
    required this.tone,
    this.ignored = false,
  });

  final String id;
  final int atMs;
  final String type;
  final String text;
  final DeployTone tone;
  final bool ignored;
}

class DeployMockState {
  const DeployMockState({
    required this.mock,
    required this.source,
    required this.runtimeEnabled,
    required this.providers,
    required this.devices,
    required this.tasks,
    required this.selectedDeviceId,
    required this.selectedTaskId,
    required this.viewerRole,
    required this.evidenceForcedUnavailable,
    required this.logs,
    required this.nextMockTaskSeq,
  });

  final bool mock;
  final String source;
  final bool runtimeEnabled;
  final List<DeployProvider> providers;
  final List<DeployDevice> devices;
  final List<DeployTask> tasks;
  final String selectedDeviceId;
  final String selectedTaskId;
  final DeployViewerRole viewerRole;
  final bool evidenceForcedUnavailable;
  final List<DeployLogEntry> logs;
  final int nextMockTaskSeq;

  DeployMockState copyWith({
    bool? runtimeEnabled,
    List<DeployProvider>? providers,
    List<DeployTask>? tasks,
    String? selectedDeviceId,
    String? selectedTaskId,
    DeployViewerRole? viewerRole,
    bool? evidenceForcedUnavailable,
    List<DeployLogEntry>? logs,
    int? nextMockTaskSeq,
  }) {
    return DeployMockState(
      mock: mock,
      source: source,
      runtimeEnabled: runtimeEnabled ?? this.runtimeEnabled,
      providers: providers ?? this.providers,
      devices: devices,
      tasks: tasks ?? this.tasks,
      selectedDeviceId: selectedDeviceId ?? this.selectedDeviceId,
      selectedTaskId: selectedTaskId ?? this.selectedTaskId,
      viewerRole: viewerRole ?? this.viewerRole,
      evidenceForcedUnavailable:
          evidenceForcedUnavailable ?? this.evidenceForcedUnavailable,
      logs: logs ?? this.logs,
      nextMockTaskSeq: nextMockTaskSeq ?? this.nextMockTaskSeq,
    );
  }
}

class DeployErrorInfo {
  const DeployErrorInfo({
    required this.http,
    required this.code,
    required this.message,
    this.context,
  });

  final int http;
  final String code;
  final String message;
  final String? context;
}

class DeployMutationResult {
  const DeployMutationResult({
    required this.state,
    this.error,
    this.notice,
    this.taskId,
  });

  final DeployMockState state;
  final DeployErrorInfo? error;
  final String? notice;
  final String? taskId;
}

class DeployDeviceAvailability {
  const DeployDeviceAvailability({
    required this.selectable,
    this.reason,
    this.reasonText,
  });

  final bool selectable;
  final String? reason;
  final String? reasonText;
}

class DeployDecisionEligibility {
  const DeployDecisionEligibility({required this.ok, this.code, this.message});

  final bool ok;
  final String? code;
  final String? message;
}

/// 供真实适配层参考的事件信封（未知 event 必须忽略并记录，不能崩溃或改写状态）。
class DeployRuntimeEventEnvelope {
  const DeployRuntimeEventEnvelope({
    this.seq,
    required this.event,
    this.taskId,
    this.sessionId,
    this.deviceId,
    this.executorProvider,
    this.ts,
    this.data,
  });

  final int? seq;
  final String event;
  final String? taskId;
  final String? sessionId;
  final String? deviceId;
  final String? executorProvider;
  final String? ts;
  final Map<String, Object?>? data;
}

class DeployRuntimeEventResult {
  const DeployRuntimeEventResult({
    required this.state,
    required this.ignored,
    required this.reason,
  });

  final DeployMockState state;
  final bool ignored;
  final String reason;
}
