import 'package:material_ui/material_ui.dart';

import '../core/models.dart';
import '../theme/app_theme.dart';

/// 输入区设备 chip 的浮层（移动端紧凑列表：贴 chip 上方、圆角 16、内边距 8）。
///
/// 会话直连 + 每台设备各占一行：状态圆点 8px、标题 14、副说明 12 灰；
/// 选中项浅灰圆角底 + 右侧勾选。行高 48 / 触控区不小于 44。
class DeviceChipPopover extends StatelessWidget {
  const DeviceChipPopover({
    super.key,
    required this.devices,
    required this.selectedId,
    required this.onSelect,
    required this.onSelectDirectChat,
    this.note,
  });

  final List<DeviceInfo> devices;
  final String? selectedId;
  final ValueChanged<DeviceInfo> onSelect;

  /// 选择「对话」直连（哨兵 [kDirectChatDeviceId]）。
  final VoidCallback onSelectDirectChat;

  /// 设备为空或拉取失败时的说明。
  final String? note;

  static String platformOf(String raw) {
    switch (raw.trim().toLowerCase()) {
      case 'windows':
        return 'Windows';
      case 'linux':
        return 'Linux';
      case 'macos':
      case 'darwin':
        return 'macOS';
      case 'android':
        return 'Android';
      default:
        return raw.trim();
    }
  }

  /// 副行 = 平台 · 在线/离线。
  static String metaOf(DeviceInfo device) {
    final String state = device.isOnline ? '在线' : '离线';
    final String os = platformOf(device.os);
    return os.isEmpty ? state : '$os · $state';
  }

  @override
  Widget build(BuildContext context) {
    final double viewportHeight = MediaQuery.sizeOf(context).height;
    return Container(
      key: const ValueKey<String>('device-popover'),
      width: 300,
      constraints: BoxConstraints(maxHeight: viewportHeight * 0.60),
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(
        color: AppColors.surface,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: AppColors.line, width: 0.5),
        boxShadow: const [
          BoxShadow(
            color: Color(0x1A111114),
            blurRadius: 18,
            offset: Offset(0, 6),
          ),
        ],
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          const _GroupTitle('选择设备'),
          _DirectChatRow(
            selected: selectedId == kDirectChatDeviceId,
            onTap: onSelectDirectChat,
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 2),
            child: Divider(height: 0.5, thickness: 0.5, color: AppColors.line),
          ),
          if (devices.isEmpty)
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 6, 12, 8),
              child: Text(
                note ?? '还没有设备',
                style: AppText.mixed(
                  const TextStyle(
                    fontSize: 12,
                    height: 1.5,
                    color: AppColors.text3,
                  ),
                ),
              ),
            )
          else
            Flexible(
              child: ListView.builder(
                key: const ValueKey<String>('device-popover-list'),
                shrinkWrap: true,
                padding: EdgeInsets.zero,
                physics: const ClampingScrollPhysics(),
                itemCount: devices.length,
                itemBuilder: (BuildContext context, int index) {
                  final DeviceInfo device = devices[index];
                  return _DeviceRow(
                    device: device,
                    selected: device.deviceId == selectedId,
                    onTap: () => onSelect(device),
                  );
                },
              ),
            ),
        ],
      ),
    );
  }
}

class _GroupTitle extends StatelessWidget {
  const _GroupTitle(this.text);

  final String text;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      height: 28,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 12),
        child: Align(
          alignment: Alignment.centerLeft,
          child: Text(
            text,
            style: AppText.mixed(
              const TextStyle(
                fontSize: 12,
                height: 1.4,
                fontWeight: FontWeight.w500,
                color: AppColors.text3,
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _RowText extends StatelessWidget {
  const _RowText({
    required this.title,
    required this.subtitle,
    required this.selected,
  });

  final String title;
  final String subtitle;
  final bool selected;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      mainAxisAlignment: MainAxisAlignment.center,
      children: <Widget>[
        Text(
          title,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: AppText.mixed(
            TextStyle(
              fontSize: 14,
              height: 1.25,
              fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
              color: AppColors.text,
            ),
          ),
        ),
        Text(
          subtitle,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: AppText.mixed(
            const TextStyle(
              fontSize: 12,
              height: 1.2,
              color: AppColors.text3,
            ),
          ),
        ),
      ],
    );
  }
}

/// 「对话 / 与 AI 直连，不使用电脑」直连项。
class _DirectChatRow extends StatelessWidget {
  const _DirectChatRow({required this.selected, required this.onTap});

  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      key: const ValueKey<String>('device-direct-chat'),
      onTap: onTap,
      borderRadius: BorderRadius.circular(12),
      child: Container(
        constraints: const BoxConstraints(minHeight: 44),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 5),
        decoration: BoxDecoration(
          color: selected ? AppColors.surfaceSunken : Colors.transparent,
          borderRadius: BorderRadius.circular(12),
        ),
        child: Row(
          children: <Widget>[
            Container(
              width: 8,
              height: 8,
              decoration: const BoxDecoration(
                shape: BoxShape.circle,
                color: AppColors.online,
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: _RowText(
                title: '对话',
                subtitle: '与 AI 直连，不使用电脑',
                selected: selected,
              ),
            ),
            if (selected)
              const Icon(Icons.check, size: 18, color: AppColors.text),
          ],
        ),
      ),
    );
  }
}

class _DeviceRow extends StatelessWidget {
  const _DeviceRow({
    required this.device,
    required this.selected,
    required this.onTap,
  });

  final DeviceInfo device;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final bool online = device.isOnline;
    return InkWell(
      key: ValueKey<String>('device-row-${device.deviceId}'),
      onTap: onTap,
      borderRadius: BorderRadius.circular(12),
      child: Container(
        constraints: const BoxConstraints(minHeight: 44),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 5),
        decoration: BoxDecoration(
          color: selected ? AppColors.surfaceSunken : Colors.transparent,
          borderRadius: BorderRadius.circular(12),
        ),
        child: Row(
          children: <Widget>[
            Container(
              width: 8,
              height: 8,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: online ? AppColors.online : AppColors.offline,
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: _RowText(
                title: device.displayName,
                subtitle: DeviceChipPopover.metaOf(device),
                selected: selected,
              ),
            ),
            if (selected)
              const Icon(Icons.check, size: 18, color: AppColors.text),
          ],
        ),
      ),
    );
  }
}