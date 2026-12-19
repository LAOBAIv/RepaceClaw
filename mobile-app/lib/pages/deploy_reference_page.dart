import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../core/deploy_reference_fixtures.dart';
import '../core/deploy_reference_model.dart';
import '../core/deploy_reference_models.dart';
import '../theme/app_theme.dart';
import '../widgets/feature_ui.dart';

/// BU Phase 1 四端控制界面的 APP 端参考实现（WP1）。
///
/// 仅用于契约与视觉验收：所有数据来自显式 mock fixture，不接收 ApiClient、
/// 不引入网络 / WebSocket / 真实 runtime / approval / execute 调用，也不启用任何开关。
class DeployReferencePage extends StatefulWidget {
  const DeployReferencePage({super.key, this.clock, this.autoTick = true});

  /// 毫秒时间戳时钟；测试/出图可注入固定时钟。
  final int Function()? clock;

  /// 是否每秒推进一次 Mock 倒计时（默认开启；测试可关闭）。
  final bool autoTick;

  @override
  State<DeployReferencePage> createState() => _DeployReferencePageState();
}

class _DeployReferencePageState extends State<DeployReferencePage> {
  late int _nowMs;
  late DeployMockState _state;
  DeployErrorInfo? _error;
  String _notice = '';
  Timer? _timer;

  int _clock() => widget.clock?.call() ?? DateTime.now().millisecondsSinceEpoch;

  @override
  void initState() {
    super.initState();
    _nowMs = _clock();
    _state = createDeployMockState(_nowMs);
    if (widget.autoTick) {
      _timer = Timer.periodic(const Duration(seconds: 1), (_) => _tick());
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  void _tick() {
    if (!mounted) {
      return;
    }
    final int at = _clock();
    setState(() {
      _nowMs = at;
      _state = deployAdvanceMockState(_state, at);
    });
  }

  void _applyResult(DeployMutationResult res) {
    setState(() {
      _state = res.state;
      _error = res.error;
      _notice = res.error != null ? '' : (res.notice ?? '');
    });
  }

  void _toggleRuntime() {
    final bool next = !_state.runtimeEnabled;
    final int at = _clock();
    setState(() {
      _nowMs = at;
      _state = deploySetRuntimeEnabled(_state, next, at);
      _error = null;
      _notice = next ? 'Mock：runtime 开关已切到“开”，device_local 可选（未调用真实开关接口）' : 'Mock：runtime 开关已切到“关”，device_local 禁用；尝试派发会返回 409 runtime_disabled';
    });
  }

  void _changeRole(DeployViewerRole role) {
    setState(() {
      _state = deploySetViewerRole(_state, role);
      _error = null;
      _notice = role == DeployViewerRole.initiator
          ? 'Mock：当前查看身份切换为任务发起人 admin；审批 allow/deny 因不能自审批而禁用'
          : 'Mock：当前查看身份切换为其他管理员 dept_admin_li；可对本任务进行 allow/deny（Mock）';
    });
  }

  void _toggleEvidence() {
    final bool next = !_state.evidenceForcedUnavailable;
    final int at = _clock();
    setState(() {
      _nowMs = at;
      _state = deploySetEvidenceForcedUnavailable(_state, next, at);
      _error = null;
      _notice = next ? 'Mock：证据不可用态已开启（evidence_unavailable）' : 'Mock：证据恢复可用';
    });
  }

  void _dispatch() {
    final int at = _clock();
    setState(() => _nowMs = at);
    _applyResult(
      deployCreateMockTask(_state, at, createdFrom: DeployCreatedFrom.app),
    );
  }

  void _injectUnknown() {
    final int at = _clock();
    setState(() {
      _nowMs = at;
      _state = deployInjectUnknownEventMock(_state, at);
      _error = null;
      _notice = 'Mock：已注入未知事件 runtime.future_event 并忽略（任务状态保持不变）';
    });
  }

  void _reset() {
    final int at = _clock();
    setState(() {
      _nowMs = at;
      _state = createDeployMockState(at);
      _error = null;
      _notice = 'Mock fixture 已重置';
    });
  }

  void _selectTask(String taskId) {
    setState(() {
      _state = deploySelectTaskMock(_state, taskId);
      _error = null;
      _notice = '';
    });
  }

  void _selectDevice(String deviceId) {
    final int at = _clock();
    setState(() {
      _nowMs = at;
      _state = deploySelectDeviceMock(_state, deviceId, at);
      _error = null;
    });
  }

  void _decide(DeployTask task, String decision) {
    final int at = _clock();
    setState(() => _nowMs = at);
    _applyResult(deployDecideMockApproval(_state, task.taskId, decision, at));
  }

  Future<void> _askCancel(DeployTask task) async {
    final bool? ok = await showModalBottomSheet<bool>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (BuildContext sheetContext) {
        return SafeArea(
          top: false,
          child: Container(
            key: const ValueKey<String>('cancel-confirm-dialog'),
            margin: const EdgeInsets.fromLTRB(8, 0, 8, 8),
            padding: const EdgeInsets.fromLTRB(16, 14, 16, 16),
            decoration: BoxDecoration(
              color: AppColors.surface,
              borderRadius: BorderRadius.circular(20),
              border: Border.all(color: AppColors.line),
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    const Expanded(
                      child: Text(
                        '确认取消任务？',
                        style: TextStyle(
                          fontSize: 17,
                          fontWeight: FontWeight.w700,
                          color: AppColors.text,
                        ),
                      ),
                    ),
                    IconButton(
                      key: const ValueKey<String>('cancel-confirm-close'),
                      tooltip: '关闭',
                      onPressed: () => Navigator.of(sheetContext).pop(false),
                      icon: const Icon(Icons.close, size: 20),
                    ),
                  ],
                ),
                const SizedBox(height: 6),
                Text(
                  '任务 ${task.taskId} 将进入取消流程：向执行节点下发 runtime_cancel，若 10 秒内没有终态回报，服务端强制置为 canceled（即使设备离线，也不会转成 device_offline）。',
                  style: const TextStyle(
                    fontSize: 13,
                    height: 1.55,
                    color: AppColors.text2,
                  ),
                ),
                const SizedBox(height: 8),
                const Text(
                  '参考界面仅更新 Mock 状态，不会发送真实取消请求。',
                  style: TextStyle(fontSize: 12, color: AppColors.text3),
                ),
                const SizedBox(height: 14),
                Row(
                  children: <Widget>[
                    Expanded(
                      child: OutlinedButton(
                        key: const ValueKey<String>('cancel-confirm-dismiss'),
                        onPressed: () => Navigator.of(sheetContext).pop(false),
                        child: const Text('再想想'),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: FilledButton(
                        key: const ValueKey<String>('cancel-confirm-ok'),
                        style: FilledButton.styleFrom(
                          backgroundColor: AppColors.danger,
                        ),
                        onPressed: () => Navigator.of(sheetContext).pop(true),
                        child: const Text('确认取消（Mock）'),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        );
      },
    );
    if (ok == true && mounted) {
      final int at = _clock();
      setState(() => _nowMs = at);
      _applyResult(deployRequestCancelMock(_state, task.taskId, at));
    }
  }

  @override
  Widget build(BuildContext context) {
    final DeployTask? selectedTask = _state.tasks
        .where((DeployTask t) => t.taskId == _state.selectedTaskId)
        .firstOrNull;
    final DeployTask? task = selectedTask ?? _state.tasks.firstOrNull;
    final DeployTaskPhase? selectedPhase = task == null
        ? null
        : deployTaskEffectivePhase(task, _nowMs);
    final DeployApproval? approval = task?.approval;
    final DeployApprovalStatus? approvalStatus = approval == null
        ? null
        : deployApprovalEffectiveStatus(approval, _nowMs);
    final DeployDecisionEligibility? eligibility = approval == null
        ? null
        : deployApprovalViewerEligibility(_state, approval, _nowMs);
    final bool canApprove =
        approval != null &&
        approvalStatus == DeployApprovalStatus.pending &&
        eligibility != null &&
        eligibility.ok &&
        task?.phase == DeployTaskPhase.waitingApproval;
    final int ignoredCount = _state.logs
        .where((DeployLogEntry l) => l.ignored)
        .length;
    final DeployProvider? localProvider = _state.providers
        .where((DeployProvider p) => p.id == DeployProviderId.deviceLocal)
        .firstOrNull;
    final DeployProvider? reservedProvider = _state.providers
        .where((DeployProvider p) => p.id == DeployProviderId.serverReserved)
        .firstOrNull;
    final DeployDeviceAvailability? reservedAvail = reservedProvider == null
        ? null
        : deployProviderAvailability(_state, reservedProvider);
    final DeployDevice? selectedDevice = _state.devices
        .where((DeployDevice d) => d.deviceId == _state.selectedDeviceId)
        .firstOrNull;
    final DeployDeviceAvailability? selectedDeviceAvail = selectedDevice == null
        ? null
        : deployDeviceSelectable(_state, selectedDevice);

    return FeatureScaffold(
      key: const ValueKey<String>('deploy-reference'),
      compact: true,
      title: '执行控制（参考）',
      subtitle: 'MOCK 参考界面 · 不连接真实执行',
      body: SingleChildScrollView(
        key: const ValueKey<String>('deploy-reference-scroll'),
        padding: const EdgeInsets.fromLTRB(12, 12, 12, 28),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: <Widget>[
            _buildMockBanner(),
            const SizedBox(height: 10),
            _buildToolbar(),
            if (_error != null || _notice.isNotEmpty) ...<Widget>[
              const SizedBox(height: 10),
              _buildFeedback(),
            ],
            const SizedBox(height: 10),
            _buildTaskStrip(task),
            const SizedBox(height: 10),
            _buildDeviceSelector(
              localProvider: localProvider,
              reservedProvider: reservedProvider,
              reservedAvail: reservedAvail,
              selectedDevice: selectedDevice,
              selectedDeviceAvail: selectedDeviceAvail,
            ),
            if (task != null && selectedPhase != null) ...<Widget>[
              const SizedBox(height: 10),
              _buildTaskCard(task, selectedPhase),
            ],
            if (task != null && approval != null) ...<Widget>[
              const SizedBox(height: 10),
              _buildApprovalCard(
                task: task,
                approval: approval,
                approvalStatus: approvalStatus!,
                eligibility: eligibility!,
                canApprove: canApprove,
              ),
            ],
            if (task != null) ...<Widget>[
              const SizedBox(height: 10),
              _buildEvidenceCard(task),
            ],
            const SizedBox(height: 10),
            _buildEventLog(ignoredCount),
            const SizedBox(height: 12),
            const Text(
              '兼容性说明：本参考界面为 APP 独立入口，不改动现有聊天、设置页、旧 native 会话/任务展示；不接真实设备 WS，不发送真实审批 / 执行 / 取消请求。真实执行能力与后端开关仍以 Phase 1 后端验收为准。',
              style: TextStyle(
                fontSize: 11.5,
                height: 1.55,
                color: AppColors.text3,
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildMockBanner() {
    return Container(
      key: const ValueKey<String>('mock-banner'),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: const Color(0xFFFFF8E6),
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: const Color(0xFFF0D68A)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Wrap(
            spacing: 6,
            runSpacing: 6,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: <Widget>[
              _pill(
                'MOCK 参考界面',
                bg: const Color(0xFFFFE9A8),
                fg: const Color(0xFF7A4A00),
              ),
              const Text(
                'BU Phase 1 · 四端控制界面参考实现（APP · WP1）',
                style: TextStyle(
                  fontSize: 13.5,
                  height: 1.4,
                  fontWeight: FontWeight.w700,
                  color: AppColors.text,
                ),
              ),
              _pill('source: ${_state.source}'),
            ],
          ),
          const SizedBox(height: 8),
          const Text(
            '仅用于契约与视觉验收：不连接真实设备 WS，不发送真实审批 / 执行 / 取消请求，不启用任何开关，不修改生产。所有设备、任务、倒计时、审批与日志均为显式 mock fixture 数据。',
            style: TextStyle(
              fontSize: 12,
              height: 1.55,
              color: AppColors.text2,
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildToolbar() {
    return _card(
      keyValue: 'mock-toolbar',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Switch.adaptive(
                key: const ValueKey<String>('mock-runtime-switch'),
                value: _state.runtimeEnabled,
                onChanged: (_) => _toggleRuntime(),
              ),
              const SizedBox(width: 4),
              Expanded(
                child: Text(
                  '全局 runtime 开关：${_state.runtimeEnabled ? '开' : '关（默认）'}',
                  style: const TextStyle(
                    fontSize: 13.5,
                    height: 1.4,
                    fontWeight: FontWeight.w600,
                    color: AppColors.text,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Row(
            children: <Widget>[
              Expanded(
                child: _segmentButton(
                  keyValue: 'mock-viewer-other',
                  label: '其他管理员 dept_admin_li',
                  selected: _state.viewerRole == DeployViewerRole.otherApprover,
                  onTap: () => _changeRole(DeployViewerRole.otherApprover),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: _segmentButton(
                  keyValue: 'mock-viewer-initiator',
                  label: '发起人 admin（禁自审批）',
                  selected: _state.viewerRole == DeployViewerRole.initiator,
                  onTap: () => _changeRole(DeployViewerRole.initiator),
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: <Widget>[
              _toolButton(
                keyValue: 'mock-dispatch',
                label: '模拟派发任务',
                onTap: _dispatch,
              ),
              _toolButton(
                keyValue: 'mock-evidence-toggle',
                label:
                    '证据：${_state.evidenceForcedUnavailable ? '不可用' : '可用'}（切换）',
                active: _state.evidenceForcedUnavailable,
                onTap: _toggleEvidence,
              ),
              _toolButton(
                keyValue: 'mock-inject-unknown',
                label: '注入未知事件',
                onTap: _injectUnknown,
              ),
              _toolButton(
                keyValue: 'mock-reset',
                label: '重置 Mock',
                ghost: true,
                onTap: _reset,
              ),
            ],
          ),
          const SizedBox(height: 8),
          const Text(
            deployMockApiNote,
            style: TextStyle(
              fontSize: 11.5,
              height: 1.45,
              color: AppColors.text3,
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildFeedback() {
    if (_error != null) {
      final DeployErrorInfo error = _error!;
      return Container(
        key: ValueKey<String>(
          error.http == 409 ? 'deploy-error-409' : 'deploy-error',
        ),
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: const Color(0xFFFFF1F1),
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: const Color(0xFFF2B8B8)),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Wrap(
              spacing: 6,
              runSpacing: 4,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: <Widget>[
                Text(
                  'HTTP ${error.http} · ${error.code}',
                  style: const TextStyle(
                    fontSize: 13.5,
                    fontWeight: FontWeight.w700,
                    color: AppColors.danger,
                  ),
                ),
                _pill(
                  'Mock 拦截',
                  bg: const Color(0xFFFFDCDC),
                  fg: AppColors.danger,
                ),
              ],
            ),
            const SizedBox(height: 4),
            Text(
              error.message,
              style: const TextStyle(
                fontSize: 12.5,
                height: 1.5,
                color: AppColors.text,
              ),
            ),
            if (error.context != null) ...<Widget>[
              const SizedBox(height: 4),
              Text(
                error.context!,
                style: const TextStyle(
                  fontSize: 11,
                  height: 1.4,
                  color: AppColors.text3,
                ),
              ),
            ],
          ],
        ),
      );
    }
    return Container(
      key: const ValueKey<String>('mock-notice'),
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: const Color(0xFFEFF6FF),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: const Color(0xFFBFDBFE)),
      ),
      child: Text(
        _notice,
        style: const TextStyle(
          fontSize: 12.5,
          height: 1.5,
          color: AppColors.text,
        ),
      ),
    );
  }

  Widget _buildTaskStrip(DeployTask? selectedTask) {
    return _card(
      keyValue: 'task-run-list',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              const Expanded(
                child: Text(
                  '任务运行态',
                  style: TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w700,
                    color: AppColors.text,
                  ),
                ),
              ),
              _pill('Mock fixture · ${_state.tasks.length} 条'),
            ],
          ),
          const SizedBox(height: 8),
          SingleChildScrollView(
            key: const ValueKey<String>('task-run-strip'),
            scrollDirection: Axis.horizontal,
            child: Row(
              children: <Widget>[
                for (int i = 0; i < _state.tasks.length; i++) ...<Widget>[
                  if (i > 0) const SizedBox(width: 8),
                  _buildTaskChip(
                    _state.tasks[i],
                    selected: _state.tasks[i].taskId == selectedTask?.taskId,
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildTaskChip(DeployTask task, {required bool selected}) {
    final DeployTaskPhase phase = deployTaskEffectivePhase(task, _nowMs);
    final DeployTone tone = task.runtime == DeployRuntimeKind.native
        ? DeployTone.neutral
        : deployPhaseTone(phase);
    return SizedBox(
      width: 176,
      child: Material(
        color: selected ? const Color(0xFFF2F6FF) : AppColors.surface,
        borderRadius: BorderRadius.circular(12),
        child: InkWell(
          key: ValueKey<String>('task-item-${task.taskId}'),
          borderRadius: BorderRadius.circular(12),
          onTap: () => _selectTask(task.taskId),
          child: Container(
            padding: const EdgeInsets.all(10),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(12),
              border: Border.all(
                color: selected ? const Color(0xFF3B7BF6) : AppColors.line,
                width: selected ? 1.4 : 1,
              ),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Wrap(
                  spacing: 4,
                  runSpacing: 4,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: <Widget>[
                    _toneTag(deployTaskStatusLabel(task, _nowMs), tone),
                    _pill(
                      task.runtime == DeployRuntimeKind.native
                          ? '旧 native'
                          : task.provider!.wire,
                      small: true,
                    ),
                  ],
                ),
                const SizedBox(height: 6),
                Text(
                  task.title,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    fontSize: 12.5,
                    height: 1.4,
                    fontWeight: FontWeight.w600,
                    color: AppColors.text,
                  ),
                ),
                const SizedBox(height: 4),
                Text(
                  '${task.taskId} · ${deployPhaseTitle(task.runtime == DeployRuntimeKind.native ? DeployTaskPhase.completed : phase)}',
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    fontSize: 10.5,
                    height: 1.35,
                    color: AppColors.text3,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildDeviceSelector({
    required DeployProvider? localProvider,
    required DeployProvider? reservedProvider,
    required DeployDeviceAvailability? reservedAvail,
    required DeployDevice? selectedDevice,
    required DeployDeviceAvailability? selectedDeviceAvail,
  }) {
    return _card(
      keyValue: 'device-selector',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          const Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  '执行设备选择',
                  style: TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w700,
                    color: AppColors.text,
                  ),
                ),
              ),
              _MockPill(),
            ],
          ),
          const SizedBox(height: 4),
          const Text(
            '仅 device_local 本地节点可选；server_reserved 预留项硬禁用；开关关闭时全部不可选。',
            style: TextStyle(
              fontSize: 12,
              height: 1.45,
              color: AppColors.text2,
            ),
          ),
          const SizedBox(height: 8),
          Wrap(
            key: const ValueKey<String>('runtime-strip'),
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              _pill(
                'runtime 开关：${_state.runtimeEnabled ? '开' : '关'}',
                bg: _state.runtimeEnabled
                    ? const Color(0xFFDCFCE7)
                    : const Color(0xFFFEF3C7),
                fg: _state.runtimeEnabled
                    ? const Color(0xFF166534)
                    : const Color(0xFF92400E),
              ),
              _pill('租户策略：允许'),
              _pill('设备审批：已批准 1 / 在线 1'),
              _pill(
                '已选：${selectedDevice?.deviceId ?? '未选择'}'
                '${selectedDeviceAvail != null && !selectedDeviceAvail.selectable ? '（${selectedDeviceAvail.reason}）' : ''}',
              ),
            ],
          ),
          const SizedBox(height: 10),
          Row(
            key: const ValueKey<String>('provider-device_local'),
            children: <Widget>[
              const _RadioDot(selected: true),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  localProvider?.label ?? 'device_local',
                  style: const TextStyle(
                    fontSize: 13,
                    height: 1.4,
                    fontWeight: FontWeight.w600,
                    color: AppColors.text,
                  ),
                ),
              ),
              const SizedBox(width: 6),
              _pill(
                (localProvider?.selectable ?? false)
                    ? '已启用 · 可选'
                    : (localProvider?.reason.isNotEmpty ?? false)
                    ? localProvider!.reason
                    : 'runtime_disabled',
                bg: (localProvider?.selectable ?? false)
                    ? const Color(0xFFDCFCE7)
                    : const Color(0xFFFEF3C7),
                fg: (localProvider?.selectable ?? false)
                    ? const Color(0xFF166534)
                    : const Color(0xFF92400E),
                small: true,
              ),
            ],
          ),
          const SizedBox(height: 8),
          for (final DeployDevice device in _state.devices)
            _buildDeviceOption(device),
          _buildReservedOption(reservedProvider, reservedAvail),
          const SizedBox(height: 8),
          Text(
            '选择规则：仅 device_local + runtime 开关开启 + 已批准 + 在线 + 不忙可选；离线本地节点、server_reserved 均禁用。'
            '${!_state.runtimeEnabled ? ' 当前 runtime 开关关闭：派发模拟任务将返回 409 runtime_disabled（未发送真实请求）。' : ''}',
            key: const ValueKey<String>('device-policy-note'),
            style: const TextStyle(
              fontSize: 11.5,
              height: 1.5,
              color: AppColors.text3,
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildDeviceOption(DeployDevice device) {
    final DeployDeviceAvailability avail = deployDeviceSelectable(
      _state,
      device,
    );
    final bool selected = device.deviceId == _state.selectedDeviceId;
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Material(
            color: selected ? const Color(0xFFF2F6FF) : AppColors.surface,
            borderRadius: BorderRadius.circular(12),
            child: InkWell(
              key: ValueKey<String>('device-option-${device.deviceId}'),
              borderRadius: BorderRadius.circular(12),
              onTap: avail.selectable
                  ? () => _selectDevice(device.deviceId)
                  : null,
              child: Container(
                width: double.infinity,
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(
                    color: selected ? const Color(0xFF3B7BF6) : AppColors.line,
                  ),
                ),
                child: Opacity(
                  opacity: avail.selectable ? 1 : 0.58,
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      _RadioDot(selected: selected),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            Wrap(
                              spacing: 6,
                              runSpacing: 4,
                              crossAxisAlignment: WrapCrossAlignment.center,
                              children: <Widget>[
                                Text(
                                  device.displayName,
                                  style: const TextStyle(
                                    fontSize: 13,
                                    height: 1.4,
                                    fontWeight: FontWeight.w600,
                                    color: AppColors.text,
                                  ),
                                ),
                                if (selected) _pill('已选', small: true),
                              ],
                            ),
                            const SizedBox(height: 4),
                            Text(
                              '${device.os} · ${device.status == DeployDeviceStatus.online ? '在线' : '离线'} · 已批准 · 最近在线 ${device.lastSeenAt} · ${device.capabilities.join('/')} · 版本 ${device.runtimeVersion}',
                              style: const TextStyle(
                                fontSize: 11,
                                height: 1.45,
                                color: AppColors.text2,
                              ),
                            ),
                            const SizedBox(height: 2),
                            Text(
                              'device_id: ${device.deviceId} · provider: ${device.provider.wire} · mode: ${device.mode.wire}',
                              style: const TextStyle(
                                fontSize: 10.5,
                                height: 1.4,
                                color: AppColors.text3,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
          if (!avail.selectable) ...<Widget>[
            const SizedBox(height: 4),
            Text(
              '${avail.reason} · ${avail.reasonText}',
              key: ValueKey<String>('device-reason-${device.deviceId}'),
              style: const TextStyle(
                fontSize: 11,
                height: 1.4,
                color: Color(0xFF92400E),
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildReservedOption(
    DeployProvider? reservedProvider,
    DeployDeviceAvailability? reservedAvail,
  ) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Container(
          key: const ValueKey<String>('device-option-server_reserved'),
          width: double.infinity,
          padding: const EdgeInsets.all(10),
          decoration: BoxDecoration(
            color: AppColors.surfaceSunken,
            borderRadius: BorderRadius.circular(12),
            border: Border.all(color: AppColors.line),
          ),
          child: Opacity(
            opacity: 0.62,
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                const _RadioDot(selected: false),
                const SizedBox(width: 8),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Wrap(
                        spacing: 6,
                        runSpacing: 4,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        children: <Widget>[
                          Text(
                            reservedProvider?.label ??
                                '服务器执行（server_reserved · 预留）',
                            style: const TextStyle(
                              fontSize: 13,
                              height: 1.4,
                              fontWeight: FontWeight.w600,
                              color: AppColors.text,
                            ),
                          ),
                          _pill(
                            '硬禁用',
                            bg: const Color(0xFFFFDCDC),
                            fg: AppColors.danger,
                            small: true,
                          ),
                        ],
                      ),
                      const SizedBox(height: 4),
                      const Text(
                        'execution_side: control_plane_reserved · implemented: false · Phase 1 不启用 ServerExecutorProvider',
                        style: TextStyle(
                          fontSize: 10.5,
                          height: 1.4,
                          color: AppColors.text3,
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 4),
        Text(
          '${reservedAvail?.reason ?? 'reserved_not_implemented'} · ${reservedAvail?.reasonText ?? deployReasonText('reserved_not_implemented')}',
          key: const ValueKey<String>('device-reason-server_reserved'),
          style: const TextStyle(
            fontSize: 11,
            height: 1.4,
            color: AppColors.danger,
          ),
        ),
      ],
    );
  }

  Widget _buildTaskCard(DeployTask task, DeployTaskPhase phase) {
    final bool native = task.runtime == DeployRuntimeKind.native;
    final DeployTone tone = native
        ? DeployTone.neutral
        : deployPhaseTone(phase);
    return _card(
      keyValue: 'selected-task-card',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Wrap(
            spacing: 6,
            runSpacing: 6,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: <Widget>[
              Text(
                task.title,
                style: const TextStyle(
                  fontSize: 15,
                  height: 1.4,
                  fontWeight: FontWeight.w700,
                  color: AppColors.text,
                ),
              ),
              const _MockPill(label: 'MOCK 任务'),
            ],
          ),
          const SizedBox(height: 4),
          Text(
            '${task.taskId} · session ${task.sessionId} · 发起人 ${task.createdByName}（${task.createdFrom.wire}） · 创建 ${deployFormatClock(task.createdAtMs)}',
            style: const TextStyle(
              fontSize: 11.5,
              height: 1.45,
              color: AppColors.text2,
            ),
          ),
          const SizedBox(height: 8),
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  '任务状态',
                  style: const TextStyle(fontSize: 12, color: AppColors.text3),
                ),
              ),
              _toneTag(
                deployTaskStatusLabel(task, _nowMs),
                tone,
                keyValue: 'task-status-badge',
              ),
            ],
          ),
          const SizedBox(height: 8),
          LayoutBuilder(
            builder: (BuildContext context, BoxConstraints constraints) {
              final double w = (constraints.maxWidth - 8) / 2;
              return Wrap(
                spacing: 8,
                runSpacing: 8,
                children: <Widget>[
                  _kv('runtime', native ? 'native（旧协议只读）' : 'phase1', w),
                  _kv(
                    'provider',
                    native ? '不适用（旧 native）' : (task.provider?.wire ?? '-'),
                    w,
                  ),
                  _kv('设备', task.deviceNameSnapshot ?? '-', w),
                  _kv('connection_state', task.connectionState.wire, w),
                  _kv(
                    'lease_state',
                    native ? '不适用' : (task.leaseState?.wire ?? '未签发'),
                    w,
                  ),
                  _kv('lease_id', task.leaseId ?? '—', w),
                  _kv(
                    'worker / attempt',
                    '${task.workerId ?? '—'} / ${task.attempt ?? '—'}',
                    w,
                  ),
                  _kv('error_code', task.errorCode ?? '—', w),
                ],
              );
            },
          ),
          const SizedBox(height: 8),
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(10),
            decoration: BoxDecoration(
              color: AppColors.surfaceSunken,
              borderRadius: BorderRadius.circular(10),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                const Text(
                  '指令',
                  style: TextStyle(fontSize: 11, color: AppColors.text3),
                ),
                const SizedBox(height: 2),
                Text(
                  task.instruction,
                  style: const TextStyle(
                    fontSize: 12.5,
                    height: 1.45,
                    color: AppColors.text,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: 8),
          _buildStateBox(task, phase),
          if (task.note != null && !native) ...<Widget>[
            const SizedBox(height: 8),
            Text(
              task.note!,
              key: const ValueKey<String>('task-note'),
              style: const TextStyle(
                fontSize: 11.5,
                height: 1.5,
                color: AppColors.text2,
              ),
            ),
          ],
          const SizedBox(height: 8),
          const Text(
            '时间线（Mock 事件）',
            style: TextStyle(
              fontSize: 12.5,
              fontWeight: FontWeight.w700,
              color: AppColors.text,
            ),
          ),
          const SizedBox(height: 4),
          Column(
            key: const ValueKey<String>('task-steps'),
            children: <Widget>[
              for (final DeployStep s in task.steps)
                Padding(
                  padding: const EdgeInsets.only(top: 6),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Padding(
                        padding: const EdgeInsets.only(top: 4),
                        child: Container(
                          width: 7,
                          height: 7,
                          decoration: BoxDecoration(
                            color: _toneColor(s.tone),
                            shape: BoxShape.circle,
                          ),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            Row(
                              children: <Widget>[
                                Expanded(
                                  child: Text(
                                    s.label,
                                    style: const TextStyle(
                                      fontSize: 12,
                                      height: 1.4,
                                      fontWeight: FontWeight.w600,
                                      color: AppColors.text,
                                    ),
                                  ),
                                ),
                                Text(
                                  deployFormatClock(s.atMs),
                                  style: const TextStyle(
                                    fontSize: 10.5,
                                    color: AppColors.text3,
                                  ),
                                ),
                              ],
                            ),
                            const SizedBox(height: 1),
                            Text(
                              '${s.type} · ${s.detail}',
                              style: const TextStyle(
                                fontSize: 11,
                                height: 1.45,
                                color: AppColors.text2,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
            ],
          ),
          const SizedBox(height: 10),
          _buildCancelAction(task, phase, native),
        ],
      ),
    );
  }

  Widget _buildStateBox(DeployTask task, DeployTaskPhase phase) {
    if (task.runtime == DeployRuntimeKind.native) {
      return _infoBox(
        keyValue: 'native-compat-note',
        title: '旧 Native 任务展示兼容',
        tag: '只读',
        text: task.note ?? '只读展示历史摘要，不套用 Phase 1 状态机。',
        tone: DeployTone.neutral,
      );
    }
    switch (phase) {
      case DeployTaskPhase.queued:
        return _infoBox(
          keyValue: 'state-box-queued',
          title: '排队中 · 队列位置 #${task.queuePosition ?? '-'}',
          text: '尚未签发 lease；此时取消会立即置为 canceled，不进入 canceling 10s 宽限。',
          tone: DeployTone.warn,
        );
      case DeployTaskPhase.leaseActive:
        final String countdown = deployFormatCountdown(
          (task.leaseExpiresAtMs ?? _nowMs) - _nowMs,
        );
        return _infoBox(
          keyValue: 'state-box-lease',
          title: 'lease active · 执行中',
          text:
              'lease ${task.leaseId} · TTL 30s · 剩余 $countdown；执行节点心跳续租，到期未续且连接断开将转 grace。',
          tone: DeployTone.ok,
          countdownKey: 'lease-countdown',
        );
      case DeployTaskPhase.grace:
        final String countdown = deployFormatCountdown(
          (task.graceDeadlineMs ?? _nowMs) - _nowMs,
        );
        return _infoBox(
          keyValue: 'state-box-grace',
          title: 'grace 宽限期 · 不终态',
          text:
              'connection_state=disconnected · lease_state=grace · 剩余 $countdown；宽限内同 WS 合法迟到帧可恢复 active，到期无恢复则 failed(device_offline)。',
          tone: DeployTone.warn,
          countdownKey: 'grace-countdown',
        );
      case DeployTaskPhase.offline:
        return _infoBox(
          keyValue: 'state-box-offline',
          title: '设备离线 · device_offline（终态）',
          tag: 'failed',
          text: 'lease=expired · error_code=device_offline；不会静默重试或重放副作用步骤，需要用户重新发起新任务。',
          tone: DeployTone.danger,
        );
      case DeployTaskPhase.canceling:
        final String countdown = deployFormatCountdown(
          (task.cancelDeadlineMs ?? _nowMs) - _nowMs,
        );
        return _infoBox(
          keyValue: 'state-box-canceling',
          title: 'canceling · 10s 强制取消',
          text:
              '取消理由 ${task.cancelReason ?? 'canceled_by_user'} · 截止倒计时 $countdown；即使设备离线也强制置为 canceled，不走 failed(device_offline)。',
          tone: DeployTone.warn,
          countdownKey: 'cancel-countdown',
        );
      case DeployTaskPhase.waitingApproval:
        return _infoBox(
          keyValue: 'state-box-approval',
          title: '等待审批 · 动作未执行',
          text: 'lease 仍有效，但该高风险 action 在 allow 之前不会下发到执行节点；过期后返回 409 approval_expired。',
          tone: DeployTone.warn,
        );
      case DeployTaskPhase.canceled:
        return _infoBox(
          keyValue: 'state-box-canceled',
          title: deployTaskStatusLabel(task, _nowMs),
          text:
              'cancel_reason=${task.cancelReason ?? '—'} · error_code=${task.errorCode ?? '—'}；终态不可取消。',
          tone: DeployTone.danger,
        );
      case DeployTaskPhase.completed:
        return _infoBox(
          keyValue: 'state-box-completed',
          title: deployTaskStatusLabel(task, _nowMs),
          text: '任务已完成，无可取消动作。',
          tone: DeployTone.ok,
        );
      case DeployTaskPhase.failed:
        return _infoBox(
          keyValue: 'state-box-failed',
          title: deployTaskStatusLabel(task, _nowMs),
          text: '任务已终态，不允许取消或重复审批。',
          tone: DeployTone.danger,
        );
    }
  }

  Widget _buildCancelAction(
    DeployTask task,
    DeployTaskPhase phase,
    bool native,
  ) {
    Widget action;
    if (native) {
      action = const Text(
        '旧 native 只读兼容：不提供 Phase 1 取消 / 审批入口。',
        key: ValueKey<String>('native-readonly-note'),
        style: TextStyle(fontSize: 12, color: AppColors.text2),
      );
    } else if (phase == DeployTaskPhase.canceling) {
      action = SizedBox(
        width: double.infinity,
        child: FilledButton(
          key: const ValueKey<String>('cancel-task-btn'),
          onPressed: null,
          style: FilledButton.styleFrom(backgroundColor: AppColors.danger),
          child: const Text('取消确认中…'),
        ),
      );
    } else if (deployIsCancelableTask(task, _nowMs)) {
      action = SizedBox(
        width: double.infinity,
        child: FilledButton(
          key: const ValueKey<String>('cancel-task-btn'),
          onPressed: () => _askCancel(task),
          style: FilledButton.styleFrom(backgroundColor: AppColors.danger),
          child: const Text('取消任务'),
        ),
      );
    } else {
      action = const Text(
        '任务已终态，不提供取消。',
        key: ValueKey<String>('cancel-unavailable'),
        style: TextStyle(fontSize: 12, color: AppColors.text2),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        action,
        const SizedBox(height: 4),
        Text(
          native ? '历史旧协议数据' : '取消操作需二次确认；Mock 模式下仅修改本地状态，不发送真实请求',
          style: const TextStyle(
            fontSize: 11,
            height: 1.4,
            color: AppColors.text3,
          ),
        ),
      ],
    );
  }

  Widget _buildApprovalCard({
    required DeployTask task,
    required DeployApproval approval,
    required DeployApprovalStatus approvalStatus,
    required DeployDecisionEligibility eligibility,
    required bool canApprove,
  }) {
    final int remaining = deployApprovalRemainingMs(approval, _nowMs);
    String statusText;
    DeployTone statusTone;
    switch (approvalStatus) {
      case DeployApprovalStatus.pending:
        statusText = '待处理';
        statusTone = DeployTone.warn;
        break;
      case DeployApprovalStatus.allowed:
        statusText = '已允许（Mock）';
        statusTone = DeployTone.ok;
        break;
      case DeployApprovalStatus.denied:
        statusText = '已拒绝（Mock）';
        statusTone = DeployTone.danger;
        break;
      case DeployApprovalStatus.expired:
        statusText = '已过期';
        statusTone = DeployTone.neutral;
        break;
      case DeployApprovalStatus.canceled:
        statusText = '已取消';
        statusTone = DeployTone.neutral;
        break;
    }
    return _card(
      keyValue: 'approval-card',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Wrap(
            spacing: 6,
            runSpacing: 4,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: <Widget>[
              Text(
                '审批卡片 · ${approval.action}',
                style: const TextStyle(
                  fontSize: 14.5,
                  height: 1.4,
                  fontWeight: FontWeight.w700,
                  color: AppColors.text,
                ),
              ),
              _pill(
                '风险 ${approval.riskLevel.name}',
                bg: approval.riskLevel == DeployRiskLevel.high
                    ? const Color(0xFFFFDCDC)
                    : const Color(0xFFFEF3C7),
                fg: approval.riskLevel == DeployRiskLevel.high
                    ? AppColors.danger
                    : const Color(0xFF92400E),
                small: true,
              ),
            ],
          ),
          const SizedBox(height: 4),
          Text(
            'approval_id ${approval.approvalId} · step ${approval.stepId} · task ${task.taskId}',
            style: const TextStyle(
              fontSize: 11,
              height: 1.45,
              color: AppColors.text3,
            ),
          ),
          const SizedBox(height: 8),
          Row(
            children: <Widget>[
              const Expanded(
                child: Text(
                  '审批状态',
                  style: TextStyle(fontSize: 12, color: AppColors.text3),
                ),
              ),
              _toneTag(
                statusText,
                statusTone,
                keyValue: 'approval-status-badge',
              ),
            ],
          ),
          const SizedBox(height: 8),
          Container(
            key: const ValueKey<String>('approval-countdown-box'),
            width: double.infinity,
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: const Color(0xFFF7F7FA),
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: AppColors.line),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                const Text(
                  '审批有效期倒计时',
                  style: TextStyle(fontSize: 11.5, color: AppColors.text2),
                ),
                const SizedBox(height: 2),
                Text(
                  deployFormatCountdown(remaining),
                  key: const ValueKey<String>('approval-countdown'),
                  style: const TextStyle(
                    fontSize: 28,
                    height: 1.15,
                    fontWeight: FontWeight.w700,
                    color: AppColors.text,
                    fontFeatures: <FontFeature>[FontFeature.tabularFigures()],
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  approvalStatus == DeployApprovalStatus.pending
                      ? '过期时间 ${deployFormatClock(approval.expiresAtMs)}（到点自动过期，allow 返回 409 approval_expired）'
                      : approvalStatus == DeployApprovalStatus.expired
                      ? '已过期：allow/deny 均返回 409 approval_expired'
                      : approval.decidedAtMs != null
                      ? 'Mock 决策时间 ${deployFormatClock(approval.decidedAtMs!)}'
                      : '已结束',
                  style: const TextStyle(
                    fontSize: 11,
                    height: 1.45,
                    color: AppColors.text2,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: 8),
          _kvLine('目标 target', approval.target, code: true),
          _kvLine(
            '动作摘要 action_digest',
            approval.actionDigest,
            code: true,
            valueKey: 'approval-digest',
          ),
          _kvLine('脱敏摘要', approval.summary),
          _kvLine(
            '发起人',
            '${approval.initiatedByName}（${approval.initiatedBy}）',
          ),
          const SizedBox(height: 8),
          _infoBox(
            keyValue: 'self-approval-note',
            title: '不能自审批',
            tag: '职责分离',
            text:
                '任务发起人 ${approval.initiatedByName} 不能审批自己发起的任务，需由另一位有权限成员处理；当前查看者：${deployViewerNameFor(_state)}（${_state.viewerRole == DeployViewerRole.initiator ? '发起人，禁止审批' : '其他管理员，可审批'}）。break-glass 不属于普通审批路径。',
            tone: DeployTone.warn,
          ),
          if (_state.viewerRole == DeployViewerRole.initiator &&
              approvalStatus == DeployApprovalStatus.pending) ...<Widget>[
            const SizedBox(height: 8),
            _infoBox(
              keyValue: 'self-approval-blocked',
              title: 'self_approval_forbidden · allow / deny 已禁用',
              text:
                  '当前身份是发起人 ${deployViewerNameFor(_state)}；请切换为另一位有权限管理员后再审批（Mock）。',
              tone: DeployTone.danger,
            ),
          ],
          if (approvalStatus == DeployApprovalStatus.expired) ...<Widget>[
            const SizedBox(height: 8),
            _infoBox(
              keyValue: 'approval-expired-notice',
              title: '审批已过期 · 409 approval_expired',
              tag: '未执行',
              text: 'allow / deny 已失效；该动作不会下发执行，任务保持取消/终态，需要重新发起任务。',
              tone: DeployTone.danger,
            ),
          ],
          if (approvalStatus == DeployApprovalStatus.allowed) ...<Widget>[
            const SizedBox(height: 8),
            _infoBox(
              keyValue: 'approval-result',
              title: '已允许一次（Mock）',
              tag: 'decision_source: mock',
              text:
                  'decided_by ${approval.decidedByName}（${approval.decidedBy}）· 仅该 action_digest 一次性生效；未发送真实审批请求。任务已恢复 lease_active。',
              tone: DeployTone.ok,
            ),
          ],
          if (approvalStatus == DeployApprovalStatus.denied) ...<Widget>[
            const SizedBox(height: 8),
            _infoBox(
              keyValue: 'approval-result',
              title: '已拒绝（Mock）',
              tag: 'decision_source: mock',
              text:
                  'decided_by ${approval.decidedByName}（${approval.decidedBy}）· 任务 canceled，error_code=approval_denied；未发送真实审批请求。',
              tone: DeployTone.danger,
            ),
          ],
          if (approvalStatus == DeployApprovalStatus.pending &&
              !eligibility.ok &&
              eligibility.code != 'self_approval_forbidden') ...<Widget>[
            const SizedBox(height: 8),
            _infoBox(
              keyValue: 'approval-block-reason',
              title: eligibility.code ?? 'approval_not_allowed',
              text: eligibility.message ?? '当前不可审批',
              tone: DeployTone.warn,
            ),
          ],
          const SizedBox(height: 10),
          Row(
            children: <Widget>[
              Expanded(
                child: FilledButton(
                  key: const ValueKey<String>('approval-allow'),
                  onPressed: canApprove ? () => _decide(task, 'allow') : null,
                  child: const Text('允许一次（Mock）'),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: FilledButton(
                  key: const ValueKey<String>('approval-deny'),
                  onPressed: canApprove ? () => _decide(task, 'deny') : null,
                  style: FilledButton.styleFrom(
                    backgroundColor: AppColors.danger,
                  ),
                  child: const Text('拒绝（Mock）'),
                ),
              ),
            ],
          ),
          const SizedBox(height: 6),
          Text(
            canApprove
                ? 'allow/deny 仅作用于该 action_digest；Mock 模式不会发送真实审批请求'
                : approvalStatus == DeployApprovalStatus.expired
                ? '已过期，按钮禁用'
                : approvalStatus == DeployApprovalStatus.pending &&
                      _state.viewerRole == DeployViewerRole.initiator
                ? '不能自审批，按钮禁用'
                : '当前不可决策',
            style: const TextStyle(
              fontSize: 11,
              height: 1.4,
              color: AppColors.text3,
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildEvidenceCard(DeployTask task) {
    final DeployEvidenceState evidence = deployEffectiveEvidence(_state, task);
    final bool available = evidence == DeployEvidenceState.available;
    return _card(
      keyValue: 'evidence-card',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              const Expanded(
                child: Text(
                  '执行证据（Mock）',
                  style: TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w700,
                    color: AppColors.text,
                  ),
                ),
              ),
              _pill(
                available ? '证据可用' : '证据不可用',
                keyValue: 'evidence-state-badge',
                bg: available
                    ? const Color(0xFFDCFCE7)
                    : const Color(0xFFFFDCDC),
                fg: available ? const Color(0xFF166534) : AppColors.danger,
                small: true,
              ),
            ],
          ),
          const SizedBox(height: 3),
          const Text(
            '证据仅展示脱敏占位，不请求真实截图或外部 URL。',
            style: TextStyle(fontSize: 11.5, color: AppColors.text3),
          ),
          const SizedBox(height: 8),
          if (task.runtime == DeployRuntimeKind.native)
            const Text(
              '旧 native 任务不含 Phase 1 证据；保留历史任务摘要展示，不显示 Phase 1 证据错误。',
              key: ValueKey<String>('native-evidence-note'),
              style: TextStyle(
                fontSize: 12,
                height: 1.45,
                color: AppColors.text2,
              ),
            )
          else if (!available)
            Container(
              key: const ValueKey<String>('evidence-unavailable'),
              width: double.infinity,
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: const Color(0xFFFFF1F1),
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: const Color(0xFFF2B8B8)),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  const Wrap(
                    spacing: 6,
                    runSpacing: 4,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: <Widget>[
                      Text(
                        '证据不可用 · evidence_unavailable',
                        style: TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w700,
                          color: AppColors.danger,
                        ),
                      ),
                      _MockPill(label: '降级提示'),
                    ],
                  ),
                  const SizedBox(height: 5),
                  const Text(
                    '证据截图可能已过期或尚未上传；不影响任务时间线、取消与审批状态，可稍后重试。',
                    style: TextStyle(
                      fontSize: 12,
                      height: 1.5,
                      color: AppColors.text,
                    ),
                  ),
                  const SizedBox(height: 8),
                  OutlinedButton(
                    key: const ValueKey<String>('evidence-retry'),
                    onPressed: _toggleEvidence,
                    child: const Text('重试（恢复 Mock 证据）'),
                  ),
                ],
              ),
            )
          else
            Container(
              key: const ValueKey<String>('evidence-available'),
              width: double.infinity,
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: const Color(0xFFF7F7FA),
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: AppColors.line),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Row(
                    children: <Widget>[
                      for (int i = 0; i < 3; i++) ...<Widget>[
                        Container(
                          width: 7,
                          height: 7,
                          decoration: const BoxDecoration(
                            color: AppColors.offline,
                            shape: BoxShape.circle,
                          ),
                        ),
                        const SizedBox(width: 4),
                      ],
                      Expanded(
                        child: Text(
                          'mock screenshot · erp.example.com/order/submit · 未请求真实截图',
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                            fontSize: 10.5,
                            color: AppColors.text3,
                          ),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 10),
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.all(14),
                    decoration: BoxDecoration(
                      color: AppColors.surface,
                      borderRadius: BorderRadius.circular(10),
                      border: Border.all(color: AppColors.line),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        const Text(
                          'Mock 证据占位',
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w600,
                            color: AppColors.text,
                          ),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          'task ${task.taskId} · 仅用于参考界面布局',
                          style: const TextStyle(
                            fontSize: 11,
                            color: AppColors.text3,
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildEventLog(int ignoredCount) {
    final List<DeployLogEntry> logs = _state.logs.reversed.toList(
      growable: false,
    );
    return _card(
      keyValue: 'event-log',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              const Expanded(
                child: Text(
                  '事件流 & 未知事件',
                  style: TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w700,
                    color: AppColors.text,
                  ),
                ),
              ),
              _pill(
                '已忽略未知事件 $ignoredCount',
                keyValue: 'ignored-event-count',
                bg: ignoredCount > 0
                    ? const Color(0xFFFEF3C7)
                    : AppColors.surfaceSunken,
                fg: ignoredCount > 0
                    ? const Color(0xFF92400E)
                    : AppColors.text2,
                small: true,
              ),
            ],
          ),
          const SizedBox(height: 3),
          const Text(
            '未知事件必须被忽略并记录（ignored=true），不抛异常、不改变任务状态。',
            style: TextStyle(fontSize: 11.5, color: AppColors.text3),
          ),
          if (ignoredCount > 0) ...<Widget>[
            const SizedBox(height: 8),
            Container(
              key: const ValueKey<String>('unknown-event-notice'),
              width: double.infinity,
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                color: const Color(0xFFFFF8E6),
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: const Color(0xFFF0D68A)),
              ),
              child: Text(
                '已忽略 $ignoredCount 条未知事件：状态保持不变，页面无报错。',
                style: const TextStyle(
                  fontSize: 12,
                  height: 1.45,
                  color: Color(0xFF7A4A00),
                ),
              ),
            ),
          ],
          const SizedBox(height: 8),
          for (final DeployLogEntry log in logs)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 3),
              child: Row(
                key: ValueKey<String>(
                  log.ignored ? 'unknown-event-ignored' : 'event-log-item',
                ),
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  SizedBox(
                    width: 58,
                    child: Text(
                      deployFormatClock(log.atMs),
                      style: const TextStyle(
                        fontSize: 10.5,
                        color: AppColors.text3,
                        fontFeatures: <FontFeature>[
                          FontFeature.tabularFigures(),
                        ],
                      ),
                    ),
                  ),
                  Expanded(
                    child: Wrap(
                      spacing: 4,
                      runSpacing: 2,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: <Widget>[
                        Text(
                          log.type,
                          style: const TextStyle(
                            fontSize: 11,
                            fontWeight: FontWeight.w600,
                            color: AppColors.text,
                          ),
                        ),
                        if (log.ignored) _pill('ignored', small: true),
                        Text(
                          log.text,
                          style: const TextStyle(
                            fontSize: 11.5,
                            height: 1.4,
                            color: AppColors.text2,
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }

  Widget _card({required String keyValue, required Widget child}) {
    return Container(
      key: ValueKey<String>(keyValue),
      width: double.infinity,
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: AppColors.surface,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: AppColors.line),
      ),
      child: child,
    );
  }

  Widget _segmentButton({
    required String keyValue,
    required String label,
    required bool selected,
    required VoidCallback onTap,
  }) {
    return Material(
      color: selected ? const Color(0xFF111114) : AppColors.surface,
      borderRadius: BorderRadius.circular(10),
      child: InkWell(
        key: ValueKey<String>(keyValue),
        borderRadius: BorderRadius.circular(10),
        onTap: onTap,
        child: Container(
          constraints: const BoxConstraints(minHeight: 40),
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 8),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(10),
            border: Border.all(
              color: selected ? const Color(0xFF111114) : AppColors.line,
            ),
          ),
          child: Text(
            label,
            textAlign: TextAlign.center,
            style: TextStyle(
              fontSize: 12,
              height: 1.3,
              fontWeight: FontWeight.w600,
              color: selected ? Colors.white : AppColors.text,
            ),
          ),
        ),
      ),
    );
  }

  Widget _toolButton({
    required String keyValue,
    required String label,
    required VoidCallback onTap,
    bool ghost = false,
    bool active = false,
  }) {
    final Color bg = active ? const Color(0xFFFFF8E6) : AppColors.surface;
    final Color border = ghost ? AppColors.line : const Color(0xFFD5D5DC);
    return OutlinedButton(
      key: ValueKey<String>(keyValue),
      onPressed: onTap,
      style: OutlinedButton.styleFrom(
        backgroundColor: bg,
        foregroundColor: AppColors.text,
        side: BorderSide(color: border),
        minimumSize: const Size(0, 40),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      ),
      child: Text(
        label,
        style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600),
      ),
    );
  }

  Widget _infoBox({
    required String keyValue,
    required String title,
    required String text,
    required DeployTone tone,
    String? tag,
    String? countdownKey,
  }) {
    final Color fg = _toneColor(tone);
    final Color bg = _toneBg(tone);
    return Container(
      key: ValueKey<String>(keyValue),
      width: double.infinity,
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: bg,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: fg.withValues(alpha: 0.28)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Wrap(
            spacing: 6,
            runSpacing: 4,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: <Widget>[
              Text(
                title,
                style: TextStyle(
                  fontSize: 12.5,
                  height: 1.4,
                  fontWeight: FontWeight.w700,
                  color: fg,
                ),
              ),
              if (tag != null) _pill(tag, small: true),
            ],
          ),
          const SizedBox(height: 3),
          if (countdownKey == null)
            Text(
              text,
              style: const TextStyle(
                fontSize: 12,
                height: 1.5,
                color: AppColors.text,
              ),
            )
          else
            Text(
              text,
              key: ValueKey<String>(countdownKey),
              style: const TextStyle(
                fontSize: 12,
                height: 1.5,
                color: AppColors.text,
                fontFeatures: <FontFeature>[FontFeature.tabularFigures()],
              ),
            ),
        ],
      ),
    );
  }

  Widget _kv(String label, String value, double width) {
    return SizedBox(
      width: width,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            label,
            style: const TextStyle(fontSize: 10.5, color: AppColors.text3),
          ),
          const SizedBox(height: 1),
          Text(
            value,
            style: const TextStyle(
              fontSize: 12,
              height: 1.35,
              fontWeight: FontWeight.w600,
              color: AppColors.text,
            ),
          ),
        ],
      ),
    );
  }

  Widget _kvLine(
    String label,
    String value, {
    bool code = false,
    String? valueKey,
  }) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            label,
            style: const TextStyle(fontSize: 10.5, color: AppColors.text3),
          ),
          const SizedBox(height: 1),
          Text(
            value,
            key: valueKey == null ? null : ValueKey<String>(valueKey),
            style: TextStyle(
              fontSize: 11.5,
              height: 1.45,
              fontWeight: code ? FontWeight.w600 : FontWeight.w400,
              color: AppColors.text,
            ),
          ),
        ],
      ),
    );
  }

  Widget _pill(
    String text, {
    Color? bg,
    Color? fg,
    bool small = false,
    String? keyValue,
  }) {
    return Container(
      key: keyValue == null ? null : ValueKey<String>(keyValue),
      padding: EdgeInsets.symmetric(
        horizontal: small ? 6 : 8,
        vertical: small ? 2 : 3,
      ),
      decoration: BoxDecoration(
        color: bg ?? AppColors.surfaceSunken,
        borderRadius: BorderRadius.circular(999),
        border: Border.all(color: AppColors.line.withValues(alpha: 0.7)),
      ),
      child: Text(
        text,
        style: TextStyle(
          fontSize: small ? 10 : 11,
          height: 1.3,
          fontWeight: FontWeight.w600,
          color: fg ?? AppColors.text2,
        ),
      ),
    );
  }

  Widget _toneTag(String text, DeployTone tone, {String? keyValue}) {
    return Container(
      key: keyValue == null ? null : ValueKey<String>(keyValue),
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(
        color: _toneBg(tone),
        borderRadius: BorderRadius.circular(999),
        border: Border.all(color: _toneColor(tone).withValues(alpha: 0.28)),
      ),
      child: Text(
        text,
        style: TextStyle(
          fontSize: 11,
          height: 1.3,
          fontWeight: FontWeight.w700,
          color: _toneColor(tone),
        ),
      ),
    );
  }

  Color _toneColor(DeployTone tone) {
    switch (tone) {
      case DeployTone.ok:
        return const Color(0xFF166534);
      case DeployTone.warn:
        return const Color(0xFF92400E);
      case DeployTone.danger:
        return AppColors.danger;
      case DeployTone.neutral:
        return AppColors.text2;
    }
  }

  Color _toneBg(DeployTone tone) {
    switch (tone) {
      case DeployTone.ok:
        return const Color(0xFFF0FDF4);
      case DeployTone.warn:
        return const Color(0xFFFFFBEB);
      case DeployTone.danger:
        return const Color(0xFFFFF1F1);
      case DeployTone.neutral:
        return const Color(0xFFF7F7FA);
    }
  }
}

class _RadioDot extends StatelessWidget {
  const _RadioDot({required this.selected});

  final bool selected;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 18,
      height: 18,
      margin: const EdgeInsets.only(top: 1),
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        color: AppColors.surface,
        border: Border.all(
          color: selected ? const Color(0xFF111114) : AppColors.ring,
          width: selected ? 2 : 1.2,
        ),
      ),
      child: selected
          ? Center(
              child: Container(
                width: 8,
                height: 8,
                decoration: const BoxDecoration(
                  color: Color(0xFF111114),
                  shape: BoxShape.circle,
                ),
              ),
            )
          : null,
    );
  }
}

class _MockPill extends StatelessWidget {
  const _MockPill({this.label = 'MOCK'});

  final String label;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
      decoration: BoxDecoration(
        color: const Color(0xFFFFE9A8),
        borderRadius: BorderRadius.circular(999),
      ),
      child: Text(
        label,
        style: const TextStyle(
          fontSize: 10.5,
          fontWeight: FontWeight.w700,
          color: Color(0xFF7A4A00),
        ),
      ),
    );
  }
}

extension _FirstOrNull<T> on Iterable<T> {
  T? get firstOrNull {
    for (final T item in this) {
      return item;
    }
    return null;
  }
}
