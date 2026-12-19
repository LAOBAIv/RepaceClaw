import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../core/api_client.dart';
import '../core/api_config.dart';
import '../core/models.dart';
import '../widgets/status_views.dart';
import 'task_create_page.dart';
import 'task_history_page.dart';

/// 设备列表：进入即加载，下拉刷新，并且每 10 秒自动刷新一次。
class DevicesPage extends StatefulWidget {
  const DevicesPage({super.key, required this.client, required this.onLogout});

  final ApiClient client;
  final Future<void> Function() onLogout;

  @override
  State<DevicesPage> createState() => _DevicesPageState();
}

class _DevicesPageState extends State<DevicesPage> {
  List<DeviceInfo> _devices = const <DeviceInfo>[];
  bool _loading = true;
  bool _busy = false;
  String? _error;
  DateTime? _updatedAt;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    _load();
    _timer = Timer.periodic(
      ApiConfig.devicesRefreshInterval,
      (_) => _load(silent: true),
    );
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _load({bool silent = false}) async {
    if (_busy) {
      return;
    }
    _busy = true;
    if (!silent && mounted) {
      setState(() => _loading = true);
    }
    try {
      final devices = await widget.client.fetchDevices();
      if (!mounted) {
        return;
      }
      setState(() {
        _devices = devices;
        _error = null;
        _updatedAt = DateTime.now();
      });
    } on ApiException catch (e) {
      if (!mounted) {
        return;
      }
      if (e.isUnauthorized) {
        setState(() => _error = '登录已过期，请重新登录');
        await widget.onLogout();
        return;
      }
      setState(() => _error = e.message);
    } catch (e) {
      if (mounted) {
        setState(() => _error = '加载设备失败：$e');
      }
    } finally {
      _busy = false;
      if (mounted) {
        setState(() => _loading = false);
      }
    }
  }

  Future<void> _openCreate({String? initialDeviceId}) async {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => TaskCreatePage(
          client: widget.client,
          devices: _devices,
          initialDeviceId: initialDeviceId,
        ),
      ),
    );
    await _load(silent: true);
  }

  @override
  Widget build(BuildContext context) {
    final onlineCount = _devices.where((d) => d.isOnline).length;
    return Scaffold(
      appBar: AppBar(
        title: const Text('设备'),
        actions: [
          IconButton(
            tooltip: '任务历史',
            onPressed: () => Navigator.of(context).push(
              MaterialPageRoute<void>(
                builder: (_) => TaskHistoryPage(client: widget.client),
              ),
            ),
            icon: const Icon(Icons.history),
          ),
          IconButton(
            tooltip: '刷新',
            onPressed: () => _load(),
            icon: const Icon(Icons.refresh),
          ),
          PopupMenuButton<String>(
            onSelected: (value) {
              if (value == 'logout') {
                widget.onLogout();
              }
            },
            itemBuilder: (_) => const [
              PopupMenuItem<String>(value: 'logout', child: Text('退出登录')),
            ],
          ),
        ],
      ),
      floatingActionButton: FloatingActionButton.extended(
        onPressed: _openCreate,
        icon: const Icon(Icons.add_task),
        label: const Text('下发任务'),
      ),
      body: RefreshIndicator(
        onRefresh: () => _load(),
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 96),
          children: [
            _buildHeader(context, onlineCount),
            if (_error != null) ...[
              const SizedBox(height: 12),
              _buildError(context),
            ],
            const SizedBox(height: 12),
            if (_loading && _devices.isEmpty)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 48),
                child: Center(child: CircularProgressIndicator()),
              )
            else if (_devices.isEmpty)
              _buildEmpty(context)
            else
              ..._devices.map((device) => _DeviceCard(
                    device: device,
                    onTap: () => _openCreate(initialDeviceId: device.deviceId),
                  )),
          ],
        ),
      ),
    );
  }

  Widget _buildHeader(BuildContext context, int onlineCount) {
    final theme = Theme.of(context);
    final updated = _updatedAt;
    final updatedText = updated == null
        ? '尚未成功加载'
        : '更新于 ${_two(updated.hour)}:${_two(updated.minute)}:${_two(updated.second)}';
    return Row(
      children: [
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '共 ${_devices.length} 台设备，$onlineCount 台在线',
                style: theme.textTheme.titleSmall,
              ),
              const SizedBox(height: 2),
              Text(
                '$updatedText · 每 10 秒自动刷新',
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ],
          ),
        ),
        Text(
          widget.client.baseUrl,
          style: theme.textTheme.bodySmall?.copyWith(
            color: theme.colorScheme.onSurfaceVariant,
          ),
          overflow: TextOverflow.ellipsis,
        ),
      ],
    );
  }

  Widget _buildError(BuildContext context) {
    final theme = Theme.of(context);
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: theme.colorScheme.error.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(10),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(Icons.error_outline, size: 18, color: theme.colorScheme.error),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              _error!,
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.error,
              ),
            ),
          ),
          TextButton(onPressed: () => _load(), child: const Text('重试')),
        ],
      ),
    );
  }

  Widget _buildEmpty(BuildContext context) {
    return EmptyState(
      icon: Icons.devices_other_outlined,
      title: '还没有在线设备',
      message: '先让 PC 端注册并保持连接，然后刷新；也可以下拉本页重试。',
      actionLabel: '刷新设备',
      onAction: () => _load(),
    );
  }

  static String _two(int value) => value.toString().padLeft(2, '0');
}

class _DeviceCard extends StatelessWidget {
  const _DeviceCard({required this.device, required this.onTap});

  final DeviceInfo device;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final online = device.isOnline;
    final accent = online ? const Color(0xFF43D17A) : theme.colorScheme.outline;
    return Card(
      margin: const EdgeInsets.only(bottom: 10),
      clipBehavior: Clip.antiAlias,
      child: ListTile(
        onTap: onTap,
        contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
        leading: CircleAvatar(
          backgroundColor: accent.withValues(alpha: 0.14),
          child: Icon(Icons.computer_outlined, color: accent, size: 20),
        ),
        title: Text(
          device.displayName,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: theme.textTheme.titleMedium,
        ),
        subtitle: Padding(
          padding: const EdgeInsets.only(top: 4),
          child: Row(
            children: [
              Text(
                (device.os.isEmpty ? 'unknown' : device.os).toUpperCase(),
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
              const SizedBox(width: 10),
              _StatusDot(color: accent),
              const SizedBox(width: 5),
              Text(
                online ? '在线' : '离线',
                style: theme.textTheme.bodySmall?.copyWith(color: accent),
              ),
              if (device.capabilities.isNotEmpty) ...[
                const SizedBox(width: 10),
                Expanded(
                  child: Text(
                    device.capabilities.join(' · '),
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
                ),
              ],
            ],
          ),
        ),
        trailing: const Icon(Icons.chevron_right, size: 20),
      ),
    );
  }
}

class _StatusDot extends StatelessWidget {
  const _StatusDot({required this.color});

  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 8,
      height: 8,
      decoration: BoxDecoration(color: color, shape: BoxShape.circle),
    );
  }
}
