import 'package:material_ui/material_ui.dart';

import '../core/api_client.dart';
import '../core/feature_models.dart';
import '../core/models.dart';
import '../core/session_tree.dart';
import '../theme/app_theme.dart';
import '../widgets/feature_ui.dart';
import 'devices_page.dart';
import 'task_detail_page.dart';

/// 工作台：真实读取设备、会话、任务、模型与用量配额。
class WorkbenchPage extends StatefulWidget {
  const WorkbenchPage({
    super.key,
    required this.client,
    this.onLogout,
  });

  final ApiClient client;
  final Future<void> Function()? onLogout;

  @override
  State<WorkbenchPage> createState() => _WorkbenchPageState();
}

bool _quotaIsOver(ModelQuota? quota) {
  return quota != null &&
      quota.used != null &&
      quota.limit != null &&
      quota.limit! > 0 &&
      quota.used! > quota.limit!;
}

double? _quotaPercent(ModelQuota? quota) {
  if (quota == null ||
      quota.used == null ||
      quota.limit == null ||
      quota.limit! <= 0) {
    return null;
  }
  return quota.used! / quota.limit! * 100;
}

String _fmtQuotaPercent(double? value) {
  if (value == null) return '—';
  if (value == value.roundToDouble()) return '${value.round()}%';
  return '${value.toStringAsFixed(1)}%';
}

class _WorkbenchPageState extends State<WorkbenchPage> {
  List<DeviceInfo> _devices = const <DeviceInfo>[];
  List<SessionNode> _sessions = const <SessionNode>[];
  List<TaskRecord> _tasks = const <TaskRecord>[];
  ModelCatalog _catalog = const ModelCatalog(models: <ModelInfoDetail>[]);
  ModelQuota? _quota;

  /// 会话超过 10 条时默认收起，避免长列表把下方内容无限拉长。
  static const int _sessionCollapseThreshold = 10;
  bool _sessionsExpanded = false;

  bool _devicesLoading = true;
  bool _sessionsLoading = true;
  bool _tasksLoading = true;
  bool _modelsLoading = true;
  bool _quotaLoading = true;

  String? _devicesError;
  String? _sessionsError;
  String? _tasksError;
  String? _modelsError;
  String? _quotaError;

  @override
  void initState() {
    super.initState();
    _loadAll();
  }

  Future<void> _loadAll() async {
    await Future.wait<void>(<Future<void>>[
      _loadDevices(),
      _loadSessions(),
      _loadTasks(),
      _loadModels(),
      _loadQuota(),
    ]);
  }

  Future<void> _refreshAll() async {
    if (!mounted) {
      return;
    }
    setState(() {
      _devicesLoading = true;
      _sessionsLoading = true;
      _tasksLoading = true;
      _modelsLoading = true;
      _quotaLoading = true;
      _devicesError = null;
      _sessionsError = null;
      _tasksError = null;
      _modelsError = null;
      _quotaError = null;
      _sessionsExpanded = false;
    });
    await _loadAll();
  }

  Future<void> _loadDevices() async {
    if (mounted) {
      setState(() {
        _devicesLoading = true;
        _devicesError = null;
      });
    }
    try {
      final List<DeviceInfo> list = await widget.client.fetchDevices();
      if (!mounted) {
        return;
      }
      setState(() {
        _devices = list;
        _devicesLoading = false;
      });
    } catch (e) {
      if (!mounted) {
        return;
      }
      setState(() {
        _devices = const <DeviceInfo>[];
        _devicesError = featureErrorText(e);
        _devicesLoading = false;
      });
    }
  }

  Future<void> _loadSessions() async {
    if (mounted) {
      setState(() {
        _sessionsLoading = true;
        _sessionsError = null;
      });
    }
    try {
      final List<SessionNode> list = (await widget.client.fetchSessions())
          .where((SessionNode s) => !s.archived)
          .toList(growable: false);
      if (!mounted) {
        return;
      }
      setState(() {
        _sessions = list;
        _sessionsLoading = false;
      });
    } catch (e) {
      if (!mounted) {
        return;
      }
      setState(() {
        _sessions = const <SessionNode>[];
        _sessionsError = featureErrorText(e);
        _sessionsLoading = false;
      });
    }
  }

  Future<void> _loadTasks() async {
    if (mounted) {
      setState(() {
        _tasksLoading = true;
        _tasksError = null;
      });
    }
    try {
      final List<TaskRecord> list = await widget.client.fetchAllTasks();
      if (!mounted) {
        return;
      }
      setState(() {
        _tasks = list;
        _tasksLoading = false;
      });
    } catch (e) {
      if (!mounted) {
        return;
      }
      setState(() {
        _tasks = const <TaskRecord>[];
        _tasksError = featureErrorText(e);
        _tasksLoading = false;
      });
    }
  }

  Future<void> _loadModels() async {
    if (mounted) {
      setState(() {
        _modelsLoading = true;
        _modelsError = null;
      });
    }
    try {
      final ModelCatalog catalog = await widget.client.fetchModelDetails();
      if (!mounted) {
        return;
      }
      setState(() {
        _catalog = catalog;
        _modelsLoading = false;
      });
    } catch (e) {
      if (!mounted) {
        return;
      }
      setState(() {
        _catalog = const ModelCatalog(models: <ModelInfoDetail>[]);
        _modelsError = featureErrorText(e);
        _modelsLoading = false;
      });
    }
  }

  Future<void> _loadQuota() async {
    if (mounted) {
      setState(() {
        _quotaLoading = true;
        _quotaError = null;
      });
    }
    try {
      final ModelQuota quota = await widget.client.fetchModelQuota();
      if (!mounted) {
        return;
      }
      setState(() {
        _quota = quota;
        _quotaLoading = false;
      });
    } catch (e) {
      if (!mounted) {
        return;
      }
      setState(() {
        _quota = null;
        _quotaError = featureErrorText(e);
        _quotaLoading = false;
      });
    }
  }

  static bool _taskRunning(String status) {
    return status != 'completed' &&
        status != 'failed' &&
        status != 'canceled' &&
        status != 'done';
  }

  Future<void> _openDevicesPage() async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (BuildContext _) => DevicesPage(
          client: widget.client,
          onLogout: widget.onLogout ?? () async {},
        ),
      ),
    );
  }

  void _openSession(String id) {
    Navigator.of(context).pop<String>(id);
  }

  Future<void> _openTask(TaskRecord task) async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (BuildContext _) =>
            TaskDetailPage(client: widget.client, task: task),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final int onlineCount = _devices.where((DeviceInfo d) => d.isOnline).length;
    final int runningSessions =
        _sessions.where((SessionNode s) => s.status == 'running').length;
    final int doneSessions = _sessions.length - runningSessions;
    final int runningTasks =
        _tasks.where((TaskRecord t) => _taskRunning(t.status)).length;
    final List<SessionNode> sortedSessions = List<SessionNode>.of(_sessions)
      ..sort(
        (SessionNode a, SessionNode b) =>
            (b.updatedAt ?? '').compareTo(a.updatedAt ?? ''),
      );
    final List<TaskRecord> sortedTasks = List<TaskRecord>.of(_tasks)
      ..sort(
        (TaskRecord a, TaskRecord b) =>
            (b.createdAt ?? '').compareTo(a.createdAt ?? ''),
      );

    return FeatureScaffold(
      key: const ValueKey<String>('feature-workbench'),
      title: '工作台',
      subtitle: '设备在线、会话任务进度与模型用量',
      actions: [
        IconButton(
          key: const ValueKey<String>('workbench-refresh'),
          tooltip: '刷新',
          onPressed: _refreshAll,
          icon: const Icon(Icons.refresh),
        ),
      ],
      body: RefreshIndicator(
        onRefresh: _refreshAll,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
          children: [
            Padding(
              padding: const EdgeInsets.only(bottom: AppGap.x3),
              child: Text(
                '以下数据实时来自服务端接口',
                style: AppText.t12.copyWith(color: AppColors.text3),
              ),
            ),
            LayoutBuilder(
              builder: (BuildContext context, BoxConstraints constraints) {
                final double cardW = (constraints.maxWidth - AppGap.x3) / 2;
                return Wrap(
                  spacing: AppGap.x3,
                  runSpacing: AppGap.x3,
                  children: [
                    _StatCard(
                      key: const ValueKey<String>('wb-stat-devices'),
                      width: cardW,
                      label: '设备在线',
                      value: '$onlineCount / ${_devices.length}',
                      sub: '共 ${_devices.length} 台设备',
                    ),
                    _StatCard(
                      key: const ValueKey<String>('wb-stat-sessions'),
                      width: cardW,
                      label: '会话',
                      value: '$runningSessions 进行中',
                      sub: '$doneSessions 已完成 · 共 ${_sessions.length}',
                    ),
                    _StatCard(
                      key: const ValueKey<String>('wb-stat-tasks'),
                      width: cardW,
                      label: '任务',
                      value: '${_tasks.length} 条',
                      sub: '$runningTasks 进行中',
                    ),
                    _StatCard(
                      key: const ValueKey<String>('wb-stat-models'),
                      width: cardW,
                      label: '可用模型',
                      value: '${_catalog.models.length}',
                      sub: _catalog.defaultId == null
                          ? '默认模型未提供'
                          : '默认 ${_catalog.defaultId}',
                    ),
                    _StatCard(
                      key: const ValueKey<String>('wb-stat-quota'),
                      width: cardW,
                      label: '用量配额',
                      value: _quota == null
                          ? '—'
                          : '${formatQuotaNumber(_quota!.used)} / '
                                '${formatQuotaNumber(_quota!.limit)}'
                                '${_quota!.unit.isEmpty ? '' : ' ${_quota!.unit}'}',
                      sub: _quotaError != null
                          ? '读取失败'
                          : _quotaLoading && _quota == null
                          ? '读取中…'
                          : _quotaIsOver(_quota)
                          ? '${_fmtQuotaPercent(_quotaPercent(_quota))} · 已超限'
                          : _quotaPercent(_quota) == null
                          ? '服务端实时配额'
                          : '${_fmtQuotaPercent(_quotaPercent(_quota))} · 服务端实时配额',
                    ),
                  ],
                );
              },
            ),
            const SizedBox(height: AppGap.x3),
            if (_quotaError != null)
              FeatureErrorBox(
                text: '用量读取失败：$_quotaError',
                onRetry: _loadQuota,
                retryKey: const ValueKey<String>('wb-quota-retry'),
              ),
            _sectionDevices(onlineCount),
            _sectionSessions(sortedSessions, runningSessions, doneSessions),
            _sectionTasks(sortedTasks, runningTasks),
            _sectionModels(),
          ],
        ),
      ),
    );
  }

  Widget _sectionDevices(int onlineCount) {
    return FeatureCard(
      title: '设备',
      trailing: Text('${_devices.length}', style: AppText.t12),
      child: _devicesError != null
          ? FeatureErrorBox(
              text: '设备读取失败：$_devicesError',
              onRetry: _loadDevices,
              retryKey: const ValueKey<String>('wb-devices-retry'),
            )
          : _devices.isEmpty
          ? FeatureSectionEmpty(
              text: '暂无设备',
              loading: _devicesLoading,
            )
          : Column(
              children: [
                Padding(
                  padding: const EdgeInsets.only(bottom: AppGap.x2),
                  child: Text(
                    '$onlineCount 台在线，点击设备进入设备页',
                    style: AppText.t11.copyWith(color: AppColors.text3),
                  ),
                ),
                for (final DeviceInfo device in _devices)
                  InkWell(
                    key: ValueKey<String>('wb-device-${device.deviceId}'),
                    onTap: _openDevicesPage,
                    borderRadius: BorderRadius.circular(AppRadius.row),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(vertical: 8),
                      child: Row(
                        children: [
                          Container(
                            width: 8,
                            height: 8,
                            decoration: BoxDecoration(
                              shape: BoxShape.circle,
                              color: device.isOnline
                                  ? AppColors.online
                                  : AppColors.offline,
                            ),
                          ),
                          const SizedBox(width: AppGap.x2),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  device.displayName.isEmpty
                                      ? device.deviceId
                                      : device.displayName,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: AppText.t145m,
                                ),
                                const SizedBox(height: 2),
                                Text(
                                  '${device.deviceId} · ${device.kind.isEmpty ? '—' : device.kind}'
                                  ' · ${device.os.isEmpty ? '—' : device.os}',
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: AppText.t11.copyWith(
                                    color: AppColors.text3,
                                  ),
                                ),
                              ],
                            ),
                          ),
                          FeatureBadge(
                            text: device.isOnline ? '在线' : '离线',
                            tone: device.isOnline ? 'ok' : 'neutral',
                          ),
                          const Icon(
                            Icons.chevron_right,
                            size: 16,
                            color: AppColors.text3,
                          ),
                        ],
                      ),
                    ),
                  ),
              ],
            ),
    );
  }

  Widget _sectionSessions(
    List<SessionNode> sessions,
    int running,
    int done,
  ) {
    final bool overflow =
        sessions.length > _sessionCollapseThreshold;
    final bool showAll = !overflow || _sessionsExpanded;
    final List<SessionNode> visible = showAll
        ? sessions
        : sessions.take(_sessionCollapseThreshold).toList(growable: false);
    return FeatureCard(
      title: '会话',
      trailing: Text(
        '共 ${sessions.length} 条',
        style: AppText.t12,
      ),
      child: _sessionsError != null
          ? FeatureErrorBox(
              text: '会话读取失败：$_sessionsError',
              onRetry: _loadSessions,
              retryKey: const ValueKey<String>('wb-sessions-retry'),
            )
          : sessions.isEmpty
          ? FeatureSectionEmpty(
              text: '暂无会话',
              loading: _sessionsLoading,
            )
          : Column(
              children: [
                Padding(
                  padding: const EdgeInsets.only(bottom: AppGap.x2),
                  child: Align(
                    alignment: Alignment.centerLeft,
                    child: Text(
                      overflow
                          ? '$running 进行中 · $done 已完成 · '
                                '${showAll ? '已展开全部 ${sessions.length} 条' : '已收起，显示前 ${visible.length} 条'}'
                          : '$running 进行中 · $done 已完成',
                      key: const ValueKey<String>('wb-sessions-summary'),
                      style: AppText.t11.copyWith(color: AppColors.text3),
                    ),
                  ),
                ),
                for (final SessionNode session in visible)
                  InkWell(
                    key: ValueKey<String>('wb-session-${session.sessionId}'),
                    onTap: () => _openSession(session.sessionId),
                    borderRadius: BorderRadius.circular(AppRadius.row),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(vertical: 8),
                      child: Row(
                        children: [
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  session.title,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: AppText.t145m,
                                ),
                                const SizedBox(height: 2),
                                Text(
                                  '${session.sessionId} · 更新于 '
                                  '${featureFmtTime(session.updatedAt)}',
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: AppText.t11.copyWith(
                                    color: AppColors.text3,
                                  ),
                                ),
                              ],
                            ),
                          ),
                          FeatureBadge(
                            text: session.status == 'running' ? '进行中' : '已完成',
                            tone: session.status == 'running' ? 'ok' : 'neutral',
                          ),
                        ],
                      ),
                    ),
                  ),
                if (overflow) ...[
                  const SizedBox(height: AppGap.x2),
                  Align(
                    alignment: Alignment.centerLeft,
                    child: TextButton(
                      key: ValueKey<String>(
                        showAll ? 'wb-sessions-collapse' : 'wb-sessions-expand',
                      ),
                      onPressed: () => setState(() {
                        _sessionsExpanded = !_sessionsExpanded;
                      }),
                      child: Text(
                        showAll
                            ? '收起会话（共 ${sessions.length} 条）'
                            : '展开全部 ${sessions.length} 条',
                      ),
                    ),
                  ),
                ],
              ],
            ),
    );
  }

  Widget _sectionTasks(List<TaskRecord> tasks, int running) {
    return FeatureCard(
      title: '任务',
      trailing: Text('共 ${tasks.length} 条', style: AppText.t12),
      child: _tasksError != null
          ? FeatureErrorBox(
              text: '任务读取失败：$_tasksError',
              onRetry: _loadTasks,
              retryKey: const ValueKey<String>('wb-tasks-retry'),
            )
          : tasks.isEmpty
          ? FeatureSectionEmpty(
              text: '暂无任务',
              loading: _tasksLoading,
            )
          : Column(
              children: [
                Padding(
                  padding: const EdgeInsets.only(bottom: AppGap.x2),
                  child: Align(
                    alignment: Alignment.centerLeft,
                    child: Text(
                      '$running 条进行中，点击任务查看详情',
                      style: AppText.t11.copyWith(color: AppColors.text3),
                    ),
                  ),
                ),
                for (final TaskRecord task in tasks.take(12))
                  InkWell(
                    key: ValueKey<String>('wb-task-${task.taskId}'),
                    onTap: () => _openTask(task),
                    borderRadius: BorderRadius.circular(AppRadius.row),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(vertical: 8),
                      child: Row(
                        children: [
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  (task.instruction ?? '').trim().isEmpty
                                      ? task.taskId
                                      : task.instruction!,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: AppText.t145m,
                                ),
                                const SizedBox(height: 2),
                                Text(
                                  '${task.taskId} · ${task.status} · '
                                  '${featureFmtTime(task.createdAt)}',
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: AppText.t11.copyWith(
                                    color: AppColors.text3,
                                  ),
                                ),
                              ],
                            ),
                          ),
                          const Icon(
                            Icons.chevron_right,
                            size: 16,
                            color: AppColors.text3,
                          ),
                        ],
                      ),
                    ),
                  ),
              ],
            ),
    );
  }

  Widget _sectionModels() {
    final ModelQuota? quota = _quota;
    return FeatureCard(
      title: '模型与用量',
      trailing: Text('${_catalog.models.length}', style: AppText.t12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (_modelsError != null)
            FeatureErrorBox(
              text: '模型读取失败：$_modelsError',
              onRetry: _loadModels,
              retryKey: const ValueKey<String>('wb-models-retry'),
            )
          else if (_catalog.models.isEmpty)
            FeatureSectionEmpty(
              text: '暂无模型数据',
              loading: _modelsLoading,
            )
          else
            for (final ModelInfoDetail model in _catalog.models)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 7),
                child: Row(
                  children: [
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            model.name,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: AppText.t145m,
                          ),
                          const SizedBox(height: 2),
                          Text(
                            '${model.id}'
                            '${model.context == null || model.context!.isEmpty ? '' : ' · 上下文 ${model.context}'}'
                            '${model.priceIn == null && model.priceOut == null ? '' : ' · 价格 ${model.priceIn ?? '—'}/${model.priceOut ?? '—'}'}',
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: AppText.t11.copyWith(color: AppColors.text3),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: AppGap.x2),
                    FeatureBadge(
                      text: !model.enabled
                          ? '停用'
                          : model.id == _catalog.defaultId || model.isDefault
                          ? '默认'
                          : '可用',
                      tone: model.enabled ? 'ok' : 'neutral',
                    ),
                  ],
                ),
              ),
          if (quota != null) ...[
            const Divider(height: 20, color: AppColors.line),
            Text(
              '配额：${formatQuotaNumber(quota.used)} / '
              '${formatQuotaNumber(quota.limit)}'
              '${quota.unit.isEmpty ? '' : ' ${quota.unit}'}',
              key: const ValueKey<String>('wb-quota-detail'),
              style: AppText.t13.copyWith(color: AppColors.text),
            ),
            if (_quotaPercent(quota) != null) ...[
              const SizedBox(height: AppGap.x1),
              Text(
                '已用 ${_fmtQuotaPercent(_quotaPercent(quota))}',
                key: const ValueKey<String>('wb-quota-percent'),
                style: AppText.t13.copyWith(
                  color: _quotaIsOver(quota)
                      ? AppColors.danger
                      : AppColors.text2,
                ),
              ),
            ],
            if (_quotaIsOver(quota)) ...[
              const SizedBox(height: AppGap.x1),
              Text(
                '已超限：超出 '
                '${formatQuotaNumber(quota.used! - quota.limit!)}'
                '${quota.unit.isEmpty ? '' : ' ${quota.unit}'}',
                key: const ValueKey<String>('wb-quota-warning'),
                style: AppText.t13.copyWith(color: AppColors.danger),
              ),
            ],
            if (quota.byModel.isNotEmpty) ...[
              const SizedBox(height: AppGap.x2),
              for (final ModelQuotaRow row in quota.byModel)
                Padding(
                  padding: const EdgeInsets.only(bottom: 3),
                  child: Text(
                    '${row.id}：${formatQuotaNumber(row.used)}'
                    '${quota.unit.isEmpty ? '' : ' ${quota.unit}'}',
                    style: AppText.t11.copyWith(color: AppColors.text2),
                  ),
                ),
            ],
          ],
        ],
      ),
    );
  }
}

class _StatCard extends StatelessWidget {
  const _StatCard({
    super.key,
    required this.width,
    required this.label,
    required this.value,
    required this.sub,
  });

  final double width;
  final String label;
  final String value;
  final String sub;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: width,
      child: Container(
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: AppColors.surface,
          borderRadius: BorderRadius.circular(AppRadius.card),
          border: Border.all(color: AppColors.line, width: 0.5),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(label, style: AppText.t11.copyWith(color: AppColors.text2)),
            const SizedBox(height: 6),
            Text(
              value,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: AppText.t165,
            ),
            const SizedBox(height: 2),
            Text(
              sub,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: AppText.t11.copyWith(color: AppColors.text3),
            ),
          ],
        ),
      ),
    );
  }
}