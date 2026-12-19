import 'package:material_ui/material_ui.dart';

import '../core/api_client.dart';
import '../core/feature_models.dart';
import '../core/models.dart';
import '../theme/app_theme.dart';
import '../widgets/feature_ui.dart';

/// 定时任务：列表、新建、编辑、启停、立即执行、删除，全部走真实接口。
class SchedulesPage extends StatefulWidget {
  const SchedulesPage({super.key, required this.client});

  final ApiClient client;

  @override
  State<SchedulesPage> createState() => _SchedulesPageState();
}

class _SchedulesPageState extends State<SchedulesPage> {
  List<ScheduleInfo> _schedules = const <ScheduleInfo>[];
  List<DeviceInfo> _devices = const <DeviceInfo>[];
  bool _loading = true;
  bool _devicesLoading = true;
  String? _error;
  String? _devicesError;

  bool _formOpen = false;
  String? _editingId;
  final TextEditingController _titleCtrl = TextEditingController();
  final TextEditingController _cronCtrl = TextEditingController();
  final TextEditingController _promptCtrl = TextEditingController();
  String _deviceValue = '';
  bool _enabled = true;
  bool _saving = false;
  String? _formError;

  String? _busyId;
  String? _confirmDeleteId;
  String? _actionError;
  String? _message;

  @override
  void initState() {
    super.initState();
    _loadSchedules();
    _loadDevices();
  }

  @override
  void dispose() {
    _titleCtrl.dispose();
    _cronCtrl.dispose();
    _promptCtrl.dispose();
    super.dispose();
  }

  Future<void> _loadSchedules() async {
    if (mounted) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final List<ScheduleInfo> list = await widget.client.fetchSchedules();
      if (!mounted) {
        return;
      }
      setState(() {
        _schedules = list;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) {
        return;
      }
      setState(() {
        _schedules = const <ScheduleInfo>[];
        _error = featureErrorText(e);
        _loading = false;
      });
    }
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

  void _openCreate() {
    setState(() {
      _formOpen = true;
      _editingId = null;
      _titleCtrl.clear();
      _cronCtrl.clear();
      _promptCtrl.clear();
      _deviceValue = '';
      _enabled = true;
      _formError = null;
      _message = null;
      _actionError = null;
      _confirmDeleteId = null;
    });
  }

  void _openEdit(ScheduleInfo schedule) {
    setState(() {
      _formOpen = true;
      _editingId = schedule.id;
      _titleCtrl.text = schedule.title;
      _cronCtrl.text = schedule.cron;
      _promptCtrl.text = schedule.prompt;
      _deviceValue = schedule.deviceId ?? '';
      if (_deviceValue.isNotEmpty &&
          !_devices.any((DeviceInfo d) => d.deviceId == _deviceValue)) {
        // 服务端设备已删除时仍保留原值，避免编辑时静默清空。
        _deviceValue = schedule.deviceId!;
      }
      _enabled = schedule.enabled;
      _formError = null;
      _message = null;
      _actionError = null;
      _confirmDeleteId = null;
    });
  }

  void _closeForm() {
    setState(() {
      _formOpen = false;
      _editingId = null;
      _formError = null;
    });
  }

  Future<void> _saveForm() async {
    final String title = _titleCtrl.text.trim();
    final String cron = _cronCtrl.text.trim().replaceAll(RegExp(r'\s+'), ' ');
    final String prompt = _promptCtrl.text.trim();
    if (title.isEmpty) {
      setState(() => _formError = '请填写标题');
      return;
    }
    final List<String> parts = cron.split(' ').where((String e) => e.isNotEmpty).toList();
    if (parts.length != 5) {
      setState(() => _formError = 'cron 必须为 5 段（分 时 日 月 周）');
      return;
    }
    if (prompt.isEmpty) {
      setState(() => _formError = '请填写 prompt');
      return;
    }
    if (_saving) {
      return;
    }
    setState(() {
      _saving = true;
      _formError = null;
      _message = null;
      _actionError = null;
    });
    try {
      final String? deviceId = _deviceValue.isEmpty ? null : _deviceValue;
      if (_editingId == null) {
        await widget.client.createSchedule(
          title: title,
          cron: cron,
          prompt: prompt,
          deviceId: deviceId,
          enabled: _enabled,
        );
        if (!mounted) {
          return;
        }
        setState(() {
          _message = '定时任务已创建';
          _formOpen = false;
          _editingId = null;
        });
      } else {
        await widget.client.patchSchedule(
          _editingId!,
          title: title,
          cron: cron,
          prompt: prompt,
          deviceId: deviceId,
          clearDevice: deviceId == null,
          enabled: _enabled,
        );
        if (!mounted) {
          return;
        }
        setState(() {
          _message = '定时任务已更新';
          _formOpen = false;
          _editingId = null;
        });
      }
      await _loadSchedules();
    } catch (e) {
      if (mounted) {
        setState(() => _formError = featureErrorText(e));
      }
    } finally {
      if (mounted) {
        setState(() => _saving = false);
      }
    }
  }

  Future<void> _toggle(ScheduleInfo schedule) async {
    if (_busyId != null) {
      return;
    }
    setState(() {
      _busyId = schedule.id;
      _actionError = null;
      _message = null;
      _confirmDeleteId = null;
    });
    try {
      await widget.client.patchSchedule(
        schedule.id,
        enabled: !schedule.enabled,
      );
      if (!mounted) {
        return;
      }
      setState(() => _message = schedule.enabled ? '已停用定时任务' : '已启用定时任务');
      await _loadSchedules();
    } catch (e) {
      if (mounted) {
        setState(() => _actionError = '操作失败：${featureErrorText(e)}');
      }
    } finally {
      if (mounted) {
        setState(() => _busyId = null);
      }
    }
  }

  Future<void> _runNow(ScheduleInfo schedule) async {
    if (_busyId != null) {
      return;
    }
    setState(() {
      _busyId = schedule.id;
      _actionError = null;
      _message = null;
      _confirmDeleteId = null;
    });
    try {
      final Map<String, dynamic> result =
          await widget.client.runSchedule(schedule.id);
      final String taskId =
          (result['task_id'] ?? result['last_task_id'] ?? '').toString();
      if (!mounted) {
        return;
      }
      setState(() {
        _message = taskId.isEmpty
            ? '已触发立即执行'
            : '已触发立即执行 · 任务 $taskId';
      });
      await _loadSchedules();
    } catch (e) {
      if (mounted) {
        setState(() => _actionError = '立即执行失败：${featureErrorText(e)}');
      }
    } finally {
      if (mounted) {
        setState(() => _busyId = null);
      }
    }
  }

  Future<void> _delete(ScheduleInfo schedule) async {
    if (_confirmDeleteId != schedule.id) {
      setState(() {
        _confirmDeleteId = schedule.id;
        _actionError = null;
        _message = null;
      });
      return;
    }
    if (_busyId != null) {
      return;
    }
    setState(() {
      _busyId = schedule.id;
      _confirmDeleteId = null;
      _actionError = null;
      _message = null;
    });
    try {
      await widget.client.deleteSchedule(schedule.id);
      if (!mounted) {
        return;
      }
      setState(() => _message = '定时任务已删除');
      await _loadSchedules();
    } catch (e) {
      if (mounted) {
        setState(() => _actionError = '删除失败：${featureErrorText(e)}');
      }
    } finally {
      if (mounted) {
        setState(() => _busyId = null);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    return FeatureScaffold(
      key: const ValueKey<String>('feature-schedules'),
      title: '定时任务',
      subtitle: '周期性自动执行真实任务',
      actions: [
        IconButton(
          key: const ValueKey<String>('schedule-refresh'),
          tooltip: '刷新',
          onPressed: _loadSchedules,
          icon: const Icon(Icons.refresh),
        ),
      ],
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 32),
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  '共 ${_schedules.length} 条定时任务',
                  style: AppText.t12.copyWith(color: AppColors.text3),
                ),
              ),
              OutlinedButton.icon(
                key: const ValueKey<String>('schedule-new'),
                onPressed: _formOpen ? _closeForm : _openCreate,
                icon: Icon(
                  _formOpen ? Icons.close : Icons.add,
                  size: 16,
                ),
                label: Text(_formOpen ? '收起' : '新建任务'),
              ),
            ],
          ),
          const SizedBox(height: AppGap.x3),
          if (_message != null) FeatureBanner(text: _message!),
          if (_actionError != null)
            FeatureErrorBox(
              text: _actionError!,
              onRetry: _loadSchedules,
              retryKey: const ValueKey<String>('schedule-action-retry'),
            ),
          if (_formOpen) _buildForm(),
          FeatureCard(
            title: '任务列表',
            trailing: _loading
                ? const SizedBox(
                    width: 16,
                    height: 16,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : Text('${_schedules.length}', style: AppText.t12),
            child: _buildList(),
          ),
        ],
      ),
    );
  }

  Widget _buildForm() {
    final bool editing = _editingId != null;
    final Set<String> knownIds =
        _devices.map((DeviceInfo d) => d.deviceId).toSet();
    final List<DropdownMenuItem<String>> deviceItems = <DropdownMenuItem<String>>[
      const DropdownMenuItem<String>(
        value: '',
        child: Text('不指定设备'),
      ),
      for (final DeviceInfo device in _devices)
        DropdownMenuItem<String>(
          value: device.deviceId,
          child: Text(
            '${device.displayName.isEmpty ? device.deviceId : device.displayName}'
            ' · ${device.isOnline ? '在线' : '离线'}',
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ),
      if (_deviceValue.isNotEmpty && !knownIds.contains(_deviceValue))
        DropdownMenuItem<String>(
          value: _deviceValue,
          child: Text('$_deviceValue（当前）', maxLines: 1, overflow: TextOverflow.ellipsis),
        ),
    ];
    return FeatureCard(
      key: const ValueKey<String>('schedule-form'),
      title: editing ? '编辑定时任务' : '新建定时任务',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (_devicesError != null)
            FeatureErrorBox(
              text: '设备读取失败：$_devicesError',
              onRetry: _loadDevices,
              retryKey: const ValueKey<String>('schedule-devices-retry'),
            ),
          _fieldLabel('标题'),
          TextField(
            key: const ValueKey<String>('schedule-title'),
            controller: _titleCtrl,
            textInputAction: TextInputAction.next,
            decoration: const InputDecoration(hintText: '任务标题'),
          ),
          const SizedBox(height: AppGap.x3),
          _fieldLabel('cron（5 段：分 时 日 月 周）'),
          TextField(
            key: const ValueKey<String>('schedule-cron'),
            controller: _cronCtrl,
            textInputAction: TextInputAction.next,
            decoration: const InputDecoration(hintText: '0 9 * * 1-5'),
          ),
          const SizedBox(height: AppGap.x3),
          _fieldLabel('prompt'),
          TextField(
            key: const ValueKey<String>('schedule-prompt'),
            controller: _promptCtrl,
            minLines: 3,
            maxLines: 6,
            decoration: const InputDecoration(hintText: '到点后要交给 Agent 的指令'),
          ),
          const SizedBox(height: AppGap.x3),
          _fieldLabel('设备（可选）'),
          InputDecorator(
            decoration: const InputDecoration(isDense: true),
            child: DropdownButtonHideUnderline(
              child: DropdownButton<String>(
                key: const ValueKey<String>('schedule-device'),
                isExpanded: true,
                value: _deviceValue,
                items: deviceItems,
                onChanged: _devicesLoading
                    ? null
                    : (String? value) {
                        setState(() => _deviceValue = value ?? '');
                      },
              ),
            ),
          ),
          const SizedBox(height: AppGap.x2),
          Row(
            children: [
              Expanded(child: Text('启用', style: AppText.t13)),
              Switch(
                key: const ValueKey<String>('schedule-enabled'),
                value: _enabled,
                onChanged: (bool value) => setState(() => _enabled = value),
              ),
            ],
          ),
          if (_formError != null) FeatureErrorBox(text: _formError!),
          const SizedBox(height: AppGap.x2),
          Row(
            mainAxisAlignment: MainAxisAlignment.end,
            children: [
              TextButton(
                onPressed: _saving ? null : _closeForm,
                child: const Text('取消'),
              ),
              const SizedBox(width: AppGap.x2),
              FilledButton(
                key: const ValueKey<String>('schedule-save'),
                onPressed: _saving ? null : _saveForm,
                child: Text(_saving ? '保存中…' : '保存'),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _fieldLabel(String text) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 5),
      child: Text(text, style: AppText.t12.copyWith(color: AppColors.text2)),
    );
  }

  Widget _buildList() {
    if (_error != null) {
      return FeatureErrorBox(
        key: const ValueKey<String>('schedule-error'),
        text: '定时任务读取失败：$_error',
        onRetry: _loadSchedules,
        retryKey: const ValueKey<String>('schedule-retry'),
      );
    }
    if (_schedules.isEmpty) {
      return FeatureSectionEmpty(
        text: '暂无定时任务，点击「新建任务」创建',
        loading: _loading,
      );
    }
    return Column(
      children: [
        for (final ScheduleInfo schedule in _schedules)
          _scheduleRow(schedule),
      ],
    );
  }

  Widget _scheduleRow(ScheduleInfo schedule) {
    final bool busy = _busyId == schedule.id;
    final bool confirm = _confirmDeleteId == schedule.id;
    return Container(
      key: ValueKey<String>('schedule-row-${schedule.id}'),
      margin: const EdgeInsets.only(bottom: AppGap.x2),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: AppColors.eventCard,
        borderRadius: BorderRadius.circular(AppRadius.row),
        border: Border.all(color: AppColors.eventLine, width: 0.5),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  schedule.displayTitle,
                  style: AppText.t15m,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              const SizedBox(width: AppGap.x2),
              FeatureBadge(
                text: schedule.enabled ? '已启用' : '已停用',
                tone: schedule.enabled ? 'ok' : 'neutral',
              ),
            ],
          ),
          const SizedBox(height: AppGap.x2),
          Text(
            'cron：${schedule.cron.isEmpty ? '—' : schedule.cron}',
            style: AppText.t13.copyWith(color: AppColors.text2),
          ),
          const SizedBox(height: 3),
          Text(
            '设备：${schedule.deviceId ?? '不指定'}',
            style: AppText.t12.copyWith(color: AppColors.text3),
          ),
          if (schedule.prompt.isNotEmpty) ...[
            const SizedBox(height: 5),
            Text(
              schedule.prompt,
              maxLines: 3,
              overflow: TextOverflow.ellipsis,
              style: AppText.t13.copyWith(color: AppColors.text),
            ),
          ],
          const SizedBox(height: AppGap.x2),
          Text(
            '上次执行：${featureFmtTime(schedule.lastRunAt)}',
            style: AppText.t11.copyWith(color: AppColors.text3),
          ),
          const SizedBox(height: 2),
          Text(
            '下次执行：${featureFmtTime(schedule.nextRunAt)}',
            style: AppText.t11.copyWith(color: AppColors.text3),
          ),
          const SizedBox(height: 2),
          Text(
            '最近任务：${schedule.lastTaskId ?? '—'}',
            style: AppText.t11.copyWith(color: AppColors.text3),
          ),
          if (schedule.lastError != null) ...[
            const SizedBox(height: 4),
            Text(
              '最近错误：${schedule.lastError}',
              style: AppText.t12.copyWith(color: AppColors.danger),
            ),
          ],
          const SizedBox(height: AppGap.x2),
          Wrap(
            spacing: 2,
            runSpacing: 2,
            children: [
              FeatureActionButton(
                key: ValueKey<String>('schedule-run-${schedule.id}'),
                label: '立即执行',
                onPressed: busy ? null : () => _runNow(schedule),
              ),
              FeatureActionButton(
                key: ValueKey<String>('schedule-toggle-${schedule.id}'),
                label: schedule.enabled ? '停用' : '启用',
                onPressed: busy ? null : () => _toggle(schedule),
              ),
              FeatureActionButton(
                key: ValueKey<String>('schedule-edit-${schedule.id}'),
                label: '编辑',
                onPressed: busy ? null : () => _openEdit(schedule),
              ),
              FeatureActionButton(
                key: ValueKey<String>('schedule-delete-${schedule.id}'),
                label: confirm ? '确认删除' : '删除',
                danger: true,
                onPressed: busy ? null : () => _delete(schedule),
              ),
            ],
          ),
        ],
      ),
    );
  }
}