import 'package:material_ui/material_ui.dart';

import '../core/api_client.dart';
import '../core/models.dart';
import 'task_detail_page.dart';

/// 下发任务：指令文本框 + 设备选择 + `POST /api/v1/tasks`。
class TaskCreatePage extends StatefulWidget {
  const TaskCreatePage({
    super.key,
    required this.client,
    required this.devices,
    this.initialDeviceId,
  });

  final ApiClient client;
  final List<DeviceInfo> devices;
  final String? initialDeviceId;

  @override
  State<TaskCreatePage> createState() => _TaskCreatePageState();
}

class _TaskCreatePageState extends State<TaskCreatePage> {
  final TextEditingController _instruction = TextEditingController();

  String? _deviceId;
  bool _submitting = false;
  String? _error;

  static const List<String> _examples = <String>[
    '查看这台机器的主机名',
    '回显一句话：你好，中控',
    '列出当前目录下的文件',
  ];

  @override
  void initState() {
    super.initState();
    final initial = widget.initialDeviceId;
    if (initial != null && initial.isNotEmpty) {
      _deviceId = initial;
    } else {
      final online = widget.devices.where((d) => d.isOnline).toList();
      final candidates = online.isNotEmpty ? online : widget.devices;
      _deviceId = candidates.isEmpty ? null : candidates.first.deviceId;
    }
  }

  @override
  void dispose() {
    _instruction.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    final instruction = _instruction.text.trim();
    if (instruction.isEmpty) {
      setState(() => _error = '先写清楚要让设备做什么');
      return;
    }
    setState(() {
      _submitting = true;
      _error = null;
    });
    try {
      final task = await widget.client.createTask(
        instruction: instruction,
        deviceId: _deviceId,
      );
      if (!mounted) {
        return;
      }
      await Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => TaskDetailPage(client: widget.client, task: task),
        ),
      );
    } on ApiException catch (e) {
      if (mounted) {
        setState(() => _error = e.message);
      }
    } catch (e) {
      if (mounted) {
        setState(() => _error = '下发失败：$e');
      }
    } finally {
      if (mounted) {
        setState(() => _submitting = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(title: const Text('下发任务')),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 16, 16, 32),
        children: [
          Text('目标设备', style: theme.textTheme.titleSmall),
          const SizedBox(height: 8),
          if (widget.devices.isEmpty)
            Text(
              '设备列表为空，返回上一页下拉刷新后再试。',
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.error,
              ),
            )
          else
            InputDecorator(
              decoration: const InputDecoration(
                border: OutlineInputBorder(),
                prefixIcon: Icon(Icons.computer_outlined),
                isDense: true,
              ),
              child: DropdownButtonHideUnderline(
                child: DropdownButton<String>(
                  isExpanded: true,
                  value: _deviceId,
                  hint: const Text('选择设备'),
                  items: widget.devices
                      .map(
                        (device) => DropdownMenuItem<String>(
                          value: device.deviceId,
                          child: Text(
                            '${device.displayName} · '
                            '${device.os} · '
                            '${device.isOnline ? '在线' : '离线'}',
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                      )
                      .toList(),
                  onChanged: (value) => setState(() => _deviceId = value),
                ),
              ),
            ),
          const SizedBox(height: 20),
          Text('指令', style: theme.textTheme.titleSmall),
          const SizedBox(height: 8),
          TextField(
            controller: _instruction,
            minLines: 4,
            maxLines: 8,
            textInputAction: TextInputAction.newline,
            decoration: const InputDecoration(
              border: OutlineInputBorder(),
              hintText: '例如：查看这台机器的主机名',
              alignLabelWithHint: true,
            ),
          ),
          const SizedBox(height: 10),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: _examples
                .map(
                  (text) => ActionChip(
                    label: Text(text),
                    onPressed: () =>
                        setState(() => _instruction.text = text),
                  ),
                )
                .toList(),
          ),
          if (_error != null) ...[
            const SizedBox(height: 16),
            Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: theme.colorScheme.error.withValues(alpha: 0.12),
                borderRadius: BorderRadius.circular(10),
              ),
              child: Text(
                _error!,
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.error,
                ),
              ),
            ),
          ],
          const SizedBox(height: 24),
          SizedBox(
            height: 48,
            child: FilledButton.icon(
              onPressed: _submitting ? null : _submit,
              icon: _submitting
                  ? const SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.send),
              label: Text(_submitting ? '提交中…' : '提交并订阅事件'),
            ),
          ),
          const SizedBox(height: 12),
          Text(
            '会话 session_id 固定使用 default；提交成功后会打开任务详情页，'
            '按 id/event/data 解析 SSE 事件流。',
            style: theme.textTheme.bodySmall?.copyWith(
              color: theme.colorScheme.onSurfaceVariant,
            ),
          ),
        ],
      ),
    );
  }
}
