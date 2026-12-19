import 'package:material_ui/material_ui.dart';

import '../core/models.dart';
import '../theme/app_theme.dart';

/// 右侧功能面板里的一条产物（暂无可对接的数据源，留给后续接接口）。
class ArtifactItem {
  const ArtifactItem({
    required this.name,
    required this.size,
    required this.time,
  });

  final String name;
  final String size;
  final String time;
}

/// 右侧功能面板（APP 版全屏 sheet）：设备状态 / 本次任务 / 最近产物 / 底部操作。
///
/// 分区顺序按基线 5.3，一段都不能少。
class FeaturePanel extends StatelessWidget {
  const FeaturePanel({
    super.key,
    required this.device,
    required this.task,
    required this.steps,
    required this.artifacts,
    required this.onStop,
    required this.onRetry,
    required this.onClose,
    this.onDevicesOpen,
    this.stopping = false,
  });

  final DeviceInfo? device;
  final TaskRecord? task;
  final List<TaskEvent> steps;
  final List<ArtifactItem> artifacts;
  final Future<void> Function()? onStop;
  final Future<void> Function()? onRetry;

  /// 右抽屉的关闭按钮：抽屉由父级控制，面板自己不碰路由。
  final VoidCallback onClose;

  /// 设备状态卡即可点开关：点它拉起设备列表浮层（选择设备仍是浮层）。
  final VoidCallback? onDevicesOpen;

  final bool stopping;

  bool get _taskRunning {
    final String? status = task?.status;
    if (status == null) {
      return false;
    }
    return status != 'completed' &&
        status != 'failed' &&
        status != 'canceled' &&
        status != 'done';
  }

  @override
  Widget build(BuildContext context) {
    final bool canStop = task != null && _taskRunning && !stopping;
    final bool canRetry = task != null && !_taskRunning;
    return Container(
      decoration: const BoxDecoration(
        color: AppColors.bg,
        borderRadius: BorderRadius.horizontal(
          left: Radius.circular(AppRadius.sheet),
        ),
        boxShadow: [
          BoxShadow(
            color: Color(0x2E111114),
            blurRadius: 40,
            offset: Offset(-12, 0),
          ),
        ],
      ),
      clipBehavior: Clip.antiAlias,
      child: SafeArea(
        top: false,
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 14, 8, 10),
              child: Row(
                children: [
                  const Text('设备与任务', style: AppText.t17),
                  const Spacer(),
                  IconButton(
                    key: const ValueKey<String>('right-drawer-close'),
                    onPressed: onClose,
                    icon: const Icon(Icons.close, size: 20),
                    color: AppColors.text3,
                    tooltip: '关闭',
                  ),
                ],
              ),
            ),
            const Divider(height: 0.5, thickness: 0.5, color: AppColors.line),
            Expanded(
              child: ListView(
                padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
                children: [
                  _DeviceCard(device: device, onTap: onDevicesOpen),
                  const SizedBox(height: AppGap.x3),
                  _TaskCard(task: task, steps: steps),
                  const SizedBox(height: AppGap.x3),
                  _ArtifactsCard(items: artifacts),
                ],
              ),
            ),
            _BottomActions(
              canStop: canStop,
              canRetry: canRetry,
              stopping: stopping,
              onStop: onStop,
              onRetry: onRetry,
            ),
          ],
        ),
      ),
    );
  }
}

class _CardShell extends StatelessWidget {
  const _CardShell({required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(AppGap.x4),
      decoration: BoxDecoration(
        color: AppColors.surface,
        borderRadius: BorderRadius.circular(AppRadius.card),
        border: Border.all(color: AppColors.line),
      ),
      child: child,
    );
  }
}

class _CardTitle extends StatelessWidget {
  const _CardTitle(this.text, {this.trailing});

  final String text;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        Text(text, style: AppText.t13.copyWith(color: AppColors.text2)),
        const Spacer(),
        ?trailing,
      ],
    );
  }
}

class _DeviceCard extends StatelessWidget {
  const _DeviceCard({required this.device, this.onTap});

  final DeviceInfo? device;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final DeviceInfo? d = device;
    return InkWell(
      key: const ValueKey<String>('panel-device-card'),
      onTap: onTap,
      borderRadius: BorderRadius.circular(AppRadius.card),
      child: _CardShell(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const _CardTitle('设备状态'),
            const SizedBox(height: AppGap.x3),
            if (d == null)
              const Text('未选择设备', style: AppText.t15)
            else ...[
              Row(
                children: [
                  Container(
                    width: 8,
                    height: 8,
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      color: d.isOnline ? AppColors.online : AppColors.offline,
                    ),
                  ),
                  const SizedBox(width: AppGap.x2),
                  Flexible(
                    child: Text(
                      d.kind == 'cloud' ? '云电脑' : d.displayName,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: AppText.t15s,
                    ),
                  ),
                ],
              ),
              if (d.displayName.isNotEmpty && d.kind == 'cloud') ...[
                const SizedBox(height: 2),
                Text(d.displayName, style: AppText.t11),
              ],
              const SizedBox(height: AppGap.x2),
              Wrap(
                spacing: AppGap.x2,
                runSpacing: AppGap.x2,
                children: [
                  for (final cap in d.capabilities)
                    _Tag(label: cap == 'shell' ? 'Shell' : cap),
                  if (d.capabilities.isEmpty)
                    const Text('无能力标签', style: AppText.t11),
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _Tag extends StatelessWidget {
  const _Tag({required this.label});

  final String label;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 3),
      decoration: BoxDecoration(
        color: AppColors.surfaceSunken,
        borderRadius: BorderRadius.circular(AppRadius.pill),
      ),
      child: Text(
        label,
        style: const TextStyle(fontSize: 11, height: 1.4, color: AppColors.text),
      ),
    );
  }
}

class _TaskCard extends StatelessWidget {
  const _TaskCard({required this.task, required this.steps});

  final TaskRecord? task;
  final List<TaskEvent> steps;

  @override
  Widget build(BuildContext context) {
    final TaskRecord? t = task;
    final List<TaskEvent> shown = steps.length > 5
        ? steps.sublist(steps.length - 5)
        : steps;
    return _CardShell(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _CardTitle(
            '本次任务',
            trailing: t == null
                ? null
                : _Tag(label: t.status),
          ),
          const SizedBox(height: AppGap.x2),
          Text(
            t == null ? '还没有进行中的任务' : (t.instruction ?? t.taskId),
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: AppText.t15s,
          ),
          if (shown.isNotEmpty) ...[
            const SizedBox(height: AppGap.x3),
            for (final event in shown)
              Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Container(
                      width: 6,
                      height: 6,
                      margin: const EdgeInsets.only(top: 6),
                      decoration: const BoxDecoration(
                        shape: BoxShape.circle,
                        color: AppColors.text3,
                      ),
                    ),
                    const SizedBox(width: AppGap.x2),
                    Expanded(
                      child: Text(
                        _stepLabel(event),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: AppText.t13,
                      ),
                    ),
                  ],
                ),
              ),
            if (steps.length > 5)
              Text('共 ${steps.length} 步，仅显示最近 5 步', style: AppText.t11),
          ],
        ],
      ),
    );
  }

  static String _stepLabel(TaskEvent event) {
    switch (event.event) {
      case 'status':
        return '状态：${event.payload['status'] ?? '进行中'}';
      case 'plan':
        return '计划：${event.payload['summary'] ?? event.payload['plan'] ?? '已生成'}';
      case 'tool_call':
        return '工具调用：${event.payload['tool'] ?? event.payload['name'] ?? ''}';
      case 'observation':
        return '观察：${event.payload['status'] == 'error' ? '失败' : '完成'}';
      case 'retry':
        return '重试：第 ${event.payload['attempt'] ?? 1} 次';
      case 'done':
        return '完成：${event.payload['status'] ?? 'done'}';
      default:
        return event.event;
    }
  }
}

class _ArtifactsCard extends StatelessWidget {
  const _ArtifactsCard({required this.items});

  final List<ArtifactItem> items;

  @override
  Widget build(BuildContext context) {
    final List<ArtifactItem> shown =
        items.length > 5 ? items.sublist(0, 5) : items;
    return _CardShell(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const _CardTitle('最近产物'),
          const SizedBox(height: AppGap.x2),
          if (shown.isEmpty)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 8),
              child: Text('暂无产物', style: AppText.t13),
            )
          else
            for (final item in shown)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 6),
                child: Row(
                  children: [
                    const Icon(
                      Icons.insert_drive_file_outlined,
                      size: 18,
                      color: AppColors.text2,
                    ),
                    const SizedBox(width: AppGap.x2),
                    Expanded(
                      child: Text(
                        item.name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: AppText.t13.copyWith(color: AppColors.text),
                      ),
                    ),
                    Text('${item.size} · ${item.time}', style: AppText.t11),
                  ],
                ),
              ),
        ],
      ),
    );
  }
}

class _BottomActions extends StatelessWidget {
  const _BottomActions({
    required this.canStop,
    required this.canRetry,
    required this.stopping,
    required this.onStop,
    required this.onRetry,
  });

  final bool canStop;
  final bool canRetry;
  final bool stopping;
  final Future<void> Function()? onStop;
  final Future<void> Function()? onRetry;

  @override
  Widget build(BuildContext context) {
    // 按钮文字显式沿用主题字族：按钮主题里的 textStyle 不带 fontFamily，
    // 不补这一句在 golden 里中文会落回没有中文字形的测试字体（变方块）。
    final TextStyle label = Theme.of(context).textTheme.labelLarge ?? AppText.t15s;
    return Container(
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
      decoration: const BoxDecoration(
        color: AppColors.surface,
        border: Border(top: BorderSide(color: AppColors.line)),
      ),
      child: Row(
        children: [
          Expanded(
            child: OutlinedButton(
              key: const ValueKey<String>('panel-stop'),
              onPressed: canStop ? onStop : null,
              child: Text(stopping ? '正在停止…' : '停止', style: label),
            ),
          ),
          const SizedBox(width: AppGap.x3),
          Expanded(
            child: FilledButton(
              key: const ValueKey<String>('panel-retry'),
              onPressed: canRetry ? onRetry : null,
              child: Text('重试', style: label),
            ),
          ),
        ],
      ),
    );
  }
}
