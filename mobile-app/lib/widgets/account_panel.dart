import 'dart:typed_data';

import 'package:material_ui/material_ui.dart';

import '../core/models.dart';
import '../theme/app_theme.dart';

/// 头像 / 抽屉里用到的账号条目，由 `GET /api/v1/auth/me` 的真实账号映射。
class AccountEntry {
  const AccountEntry({
    required this.id,
    required this.name,
    required this.initial,
    this.plan = '',
    this.org,
    this.avatarUrl = '',
    this.avatarHeaders,
    this.c1 = const Color(0xFFEDEDF1),
    this.c2 = const Color(0xFFE3E3E9),
  });

  final String id;
  final String name;
  final String initial;
  final String plan;
  final String? org;
  final String avatarUrl;
  final Map<String, String>? avatarHeaders;
  final Color c1;
  final Color c2;
}

/// 渐变圆头像（顶栏 32 / 抽屉 36 / 面板其它账号 30 / 当前账号 46）。
class AccountAvatar extends StatelessWidget {
  const AccountAvatar({
    super.key,
    required this.account,
    required this.size,
    this.localImageBytes,
  });

  final AccountEntry account;
  final double size;

  /// 本地刚选择、尚未上传的头像预览字节（优先于网络头像展示）。
  final Uint8List? localImageBytes;

  @override
  Widget build(BuildContext context) {
    final Widget fallback = Container(
      key: const ValueKey<String>('account-avatar-fallback'),
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        gradient: LinearGradient(
          begin: const Alignment(-0.6, -1),
          end: const Alignment(0.6, 1),
          colors: <Color>[account.c1, account.c2],
        ),
      ),
      child: Text(
        account.initial,
        style: TextStyle(
          fontSize: size * 0.4,
          height: 1,
          fontWeight: FontWeight.w600,
          color: const Color(0xFF3D3D45),
        ),
      ),
    );
    final Uint8List? local = localImageBytes;
    if (local != null && local.isNotEmpty) {
      return ClipOval(
        child: Image.memory(
          local,
          key: const ValueKey<String>('account-avatar-memory-image'),
          width: size,
          height: size,
          fit: BoxFit.cover,
          gaplessPlayback: true,
          errorBuilder: (BuildContext _, Object _, StackTrace? _) => fallback,
        ),
      );
    }
    if (account.avatarUrl.isEmpty) {
      return fallback;
    }
    return ClipOval(
      child: Image.network(
        account.avatarUrl,
        // URL 改变时更换 key，强制重建 Image 并重新发起加载、重置旧的失败态。
        key: ValueKey<String>('account-avatar-network:${account.avatarUrl}'),
        width: size,
        height: size,
        fit: BoxFit.cover,
        headers: account.avatarHeaders,
        gaplessPlayback: true,
        errorBuilder: (BuildContext _, Object _, StackTrace? _) => fallback,
      ),
    );
  }
}

/// 账号 / 设备面板，按 `shared-assets/h5-ui-spec-v2.md` 第 4 节。
///
/// 顶部下拉：左 8 右 8 顶 8，白底圆角 22，最大高 = 屏高 - 24，超出可滚。
/// 分区顺序固定：账号区 → 分割线 → 设备区 → 分割线 → 任务/设置 → 虚线 + 添加账号。
class AccountPanel extends StatelessWidget {
  const AccountPanel({
    super.key,
    required this.accounts,
    required this.selectedAccountId,
    required this.devices,
    required this.selectedDeviceId,
    required this.onSelectAccount,
    required this.onOpenTasks,
    required this.onOpenSettings,
    required this.onAddAccount,
    this.onLogout,
    this.devicesLoading = false,
    this.devicesError,
    this.onRetryDevices,
  });

  final List<AccountEntry> accounts;
  final String selectedAccountId;
  final List<DeviceInfo> devices;
  final String? selectedDeviceId;
  final ValueChanged<AccountEntry> onSelectAccount;
  final VoidCallback onOpenTasks;
  final VoidCallback onOpenSettings;
  final VoidCallback onAddAccount;
  final Future<void> Function()? onLogout;
  final bool devicesLoading;
  final String? devicesError;
  final VoidCallback? onRetryDevices;

  @override
  Widget build(BuildContext context) {
    final double screen = MediaQuery.sizeOf(context).height;
    final AccountEntry? current = accounts
        .where((AccountEntry a) => a.id == selectedAccountId)
        .firstOrNull;
    final List<AccountEntry> others = <AccountEntry>[
      ...accounts.where((AccountEntry a) => a.id != selectedAccountId),
    ];

    return Padding(
      padding: const EdgeInsets.fromLTRB(8, 8, 8, 8),
      child: ConstrainedBox(
        constraints: BoxConstraints(maxHeight: screen - 24),
        child: Container(
          decoration: BoxDecoration(
            color: AppColors.surface,
            borderRadius: BorderRadius.circular(AppRadius.sheet),
            boxShadow: const [
              BoxShadow(
                color: Color(0x1A111114),
                blurRadius: 24,
                offset: Offset(0, 8),
              ),
            ],
          ),
          clipBehavior: Clip.antiAlias,
          child: Material(
            color: Colors.transparent,
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const _Grabber(),

                  // 1 账号区
                  const _SectionLabel('账号'),
                  if (current != null)
                    _CurrentAccountRow(
                      account: current,
                      onTap: () => onSelectAccount(current),
                      onClose: () => Navigator.of(context).maybePop(),
                    ),
                  for (final AccountEntry account in others)
                    _OtherAccountRow(
                      account: account,
                      onTap: () => onSelectAccount(account),
                    ),
                  const SizedBox(height: AppGap.x2),
                  const _FullDivider(),

                  // 2 设备区
                  const _SectionLabel('设备'),
                  if (devicesLoading)
                    const Padding(
                      padding: EdgeInsets.symmetric(vertical: 20),
                      child: Center(
                        child: SizedBox(
                          width: 18,
                          height: 18,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        ),
                      ),
                    )
                  else if (devicesError != null)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(16, 6, 16, 6),
                      child: Row(
                        children: [
                          Expanded(
                            child: Text(
                              devicesError!,
                              style: AppText.t13.copyWith(
                                color: AppColors.danger,
                              ),
                            ),
                          ),
                          TextButton(
                            onPressed: onRetryDevices,
                            child: const Text('重试'),
                          ),
                        ],
                      ),
                    )
                  else if (devices.isEmpty)
                    const Padding(
                      padding: EdgeInsets.fromLTRB(16, 10, 16, 10),
                      child: Text('没有可用设备', style: AppText.t13),
                    )
                  else
                    for (final DeviceInfo device in devices)
                      DeviceRow(
                        device: device,
                        current: device.deviceId == selectedDeviceId,
                        // PC 里设备行进的是设置页，不是切换；切设备只在输入区 chip。
                        onTap: onOpenSettings,
                      ),
                  const SizedBox(height: AppGap.x2),
                  const _FullDivider(),

                  // 3 功能入口
                  const SizedBox(height: AppGap.x1),
                  _MenuRow(
                    icon: Icons.task_alt,
                    label: '任务',
                    onTap: onOpenTasks,
                  ),
                  _MenuRow(
                    icon: Icons.tune,
                    label: '设置',
                    onTap: onOpenSettings,
                  ),
                  const SizedBox(height: AppGap.x2),

                  // 4 虚线 + 添加账号
                  const _DashedDivider(),
                  _AddAccountRow(onTap: onAddAccount),
                  const SizedBox(height: AppGap.x3),
                  // 退出登录：PC 账号菜单里没有这一项，移动端保留但压到面板最底部，
                  // 用与上方「任务 / 设置」同一套行样式（32 图标块 + 14.5/500），不再是红字。
                  if (onLogout != null)
                    _MenuRow(
                      icon: Icons.logout,
                      label: '退出登录',
                      keyValue: 'logout-row',
                      onTap: () => onLogout!(),
                    ),
                  const SizedBox(height: AppGap.x1),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _Grabber extends StatelessWidget {
  const _Grabber();

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Container(
        width: 34,
        height: 4,
        margin: const EdgeInsets.only(top: 8, bottom: 6),
        decoration: BoxDecoration(
          color: const Color(0xFFE3E3E8),
          borderRadius: BorderRadius.circular(AppRadius.pill),
        ),
      ),
    );
  }
}

class _FullDivider extends StatelessWidget {
  const _FullDivider();

  @override
  Widget build(BuildContext context) {
    return const Divider(height: 0.5, thickness: 0.5, color: AppColors.line);
  }
}

class _SectionLabel extends StatelessWidget {
  const _SectionLabel(this.text);

  final String text;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
      child: Text(
        text,
        style: const TextStyle(
          fontSize: 11.5,
          height: 1.4,
          fontWeight: FontWeight.w500,
          letterSpacing: 0.46,
          color: AppColors.text3,
        ),
      ),
    );
  }
}

/// 当前账号：46 头像 + 名称 16.5/600 + 套餐 · 组织 + 右侧 22 实心黑圆白勾。
class _CurrentAccountRow extends StatelessWidget {
  const _CurrentAccountRow({
    required this.account,
    required this.onTap,
    required this.onClose,
  });

  final AccountEntry account;
  final VoidCallback onTap;
  final VoidCallback onClose;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 8, 6),
        child: SizedBox(
          height: 58,
          child: Row(
            children: [
              AccountAvatar(account: account, size: 46),
              const SizedBox(width: AppGap.x3),
              Expanded(
                child: Column(
                  mainAxisAlignment: MainAxisAlignment.center,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      account.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: AppText.t165,
                    ),
                    const SizedBox(height: 4),
                    Row(
                      children: [
                        Text(
                          account.plan,
                          style: const TextStyle(
                            fontSize: 11.5,
                            height: 1.4,
                            color: AppColors.text2,
                          ),
                        ),
                        if (account.org != null) ...[
                          const SizedBox(width: 6),
                          Container(
                            width: 2,
                            height: 2,
                            decoration: const BoxDecoration(
                              shape: BoxShape.circle,
                              color: Color(0xFFC9C9D0),
                            ),
                          ),
                          const SizedBox(width: 6),
                          Flexible(
                            child: Text(
                              account.org!,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(
                                fontSize: 11.5,
                                height: 1.4,
                                color: AppColors.text3,
                              ),
                            ),
                          ),
                        ],
                      ],
                    ),
                  ],
                ),
              ),
              const SizedBox(width: AppGap.x2),
              const _SelectDot(selected: true),
              IconButton(
                onPressed: onClose,
                icon: const Icon(Icons.close, size: 18),
                color: AppColors.text3,
                tooltip: '关闭',
                visualDensity: VisualDensity.compact,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 其余账号：30 头像 + 名称 + 组织 + 空心灰圈。
class _OtherAccountRow extends StatelessWidget {
  const _OtherAccountRow({required this.account, required this.onTap});

  final AccountEntry account;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 9),
        child: Row(
          children: [
            AccountAvatar(account: account, size: 30),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    account.name,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontSize: 14,
                      height: 1.4,
                      fontWeight: FontWeight.w500,
                    ),
                  ),
                  if (account.org != null) ...[
                    const SizedBox(height: 2),
                    Text(
                      account.org!,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 11.5,
                        height: 1.4,
                        color: AppColors.text3,
                      ),
                    ),
                  ],
                ],
              ),
            ),
            const SizedBox(width: AppGap.x2),
            const _SelectDot(selected: false),
          ],
        ),
      ),
    );
  }
}

/// 选中：22 实心黑圆 + 白勾；未选中：1.5px 灰环。
class _SelectDot extends StatelessWidget {
  const _SelectDot({required this.selected});

  final bool selected;

  @override
  Widget build(BuildContext context) {
    if (!selected) {
      return Container(
        width: 20,
        height: 20,
        decoration: BoxDecoration(
          shape: BoxShape.circle,
          border: Border.all(color: const Color(0xFFD8D8DF), width: 1.5),
        ),
      );
    }
    return Container(
      width: 22,
      height: 22,
      decoration: const BoxDecoration(
        shape: BoxShape.circle,
        color: AppColors.accent,
      ),
      child: const Icon(Icons.check, size: 13, color: AppColors.accentFg),
    );
  }
}

/// 设备行：32 方形圆角 9 图标 + 名称 + 状态点/系统/在线离线 + 当前药丸。
class DeviceRow extends StatelessWidget {
  const DeviceRow({
    super.key,
    required this.device,
    required this.current,
    required this.onTap,
  });

  final DeviceInfo device;
  final bool current;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final bool cloud = device.kind == 'cloud';
    final String title = device.displayName;
    final String state = device.isOnline ? '在线' : '离线';
    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 9),
        child: Row(
          children: [
            Container(
              width: 32,
              height: 32,
              decoration: BoxDecoration(
                color: const Color(0xFFF4F4F7),
                borderRadius: BorderRadius.circular(AppRadius.tile),
              ),
              child: Icon(
                cloud ? Icons.cloud_outlined : Icons.desktop_windows_outlined,
                size: 18,
                color: const Color(0xFF5A5A63),
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppText.mixed(
                      const TextStyle(
                        fontSize: 14,
                        height: 1.4,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                  ),
                  const SizedBox(height: 2),
                  Row(
                    children: [
                      Container(
                        width: 5,
                        height: 5,
                        decoration: BoxDecoration(
                          shape: BoxShape.circle,
                          color: device.isOnline
                              ? AppColors.online
                              : AppColors.offline,
                        ),
                      ),
                      const SizedBox(width: 5),
                      Flexible(
                        child: Text(
                          _meta(device, state),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: AppText.mixed(
                            const TextStyle(
                              fontSize: 11.5,
                              height: 1.4,
                              color: AppColors.text3,
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
            if (current) const _CurrentPill(),
          ],
        ),
      ),
    );
  }

  /// 副行 = 系统 · 类型 · 状态，例如「Windows · 本地电脑 · 在线」。
  /// 云电脑的类型就是名字本身，再拼一次会变成「Linux · 云电脑 · 在线」，所以省掉类型。
  static String _meta(DeviceInfo device, String state) {
    final String os = _osLabel(device.os);
    if (device.kind == 'cloud') {
      return os.isEmpty ? state : '$os · $state';
    }
    return os.isEmpty ? '本地电脑 · $state' : '$os · 本地电脑 · $state';
  }

  static String _osLabel(String raw) {
    switch (raw.toLowerCase()) {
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
        return raw;
    }
  }
}

/// 当前项：黑底白字「当前」药丸。
class _CurrentPill extends StatelessWidget {
  const _CurrentPill();

  @override
  Widget build(BuildContext context) {
    return Container(
      height: 20,
      padding: const EdgeInsets.symmetric(horizontal: 8),
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: AppColors.accent,
        borderRadius: BorderRadius.circular(AppRadius.pill),
      ),
      child: const Text(
        '当前',
        style: TextStyle(
          fontSize: 11,
          height: 1.4,
          fontWeight: FontWeight.w500,
          color: AppColors.accentFg,
        ),
      ),
    );
  }
}

/// 功能入口行：32 方形图标 + 名称 14.5/500 + 右箭头。
class _MenuRow extends StatelessWidget {
  const _MenuRow({
    required this.icon,
    required this.label,
    required this.onTap,
    this.keyValue,
  });

  final IconData icon;
  final String label;
  final VoidCallback onTap;
  final String? keyValue;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      key: keyValue == null ? null : ValueKey<String>(keyValue!),
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16),
        child: SizedBox(
          height: 50,
          child: Row(
            children: [
              Container(
                width: 32,
                height: 32,
                decoration: BoxDecoration(
                  color: const Color(0xFFF4F4F7),
                  borderRadius: BorderRadius.circular(AppRadius.tile),
                ),
                child: Icon(icon, size: 18, color: const Color(0xFF5A5A63)),
              ),
              const SizedBox(width: 10),
              Expanded(child: Text(label, style: AppText.t145m)),
              const Icon(Icons.chevron_right, size: 16, color: AppColors.text3),
            ],
          ),
        ),
      ),
    );
  }
}

class _DashedDivider extends StatelessWidget {
  const _DashedDivider();

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 14),
      child: LayoutBuilder(
        builder: (context, constraints) {
          const double dash = 4;
          const double gap = 4;
          final int count = (constraints.maxWidth / (dash + gap)).floor();
          return Row(
            children: List<Widget>.generate(
              count,
              (_) => Container(
                width: dash,
                height: 1,
                margin: const EdgeInsets.only(right: gap),
                color: AppColors.line,
              ),
            ),
          );
        },
      ),
    );
  }
}

/// 26 的虚线圈（Flutter 没有虚线边框，用 CustomPainter 画 8 段短弧）。
class _DashedCircle extends StatelessWidget {
  const _DashedCircle({required this.size});

  final double size;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: size,
      height: size,
      child: CustomPaint(painter: const _DashedCirclePainter()),
    );
  }
}

class _DashedCirclePainter extends CustomPainter {
  const _DashedCirclePainter();

  @override
  void paint(Canvas canvas, Size size) {
    final Paint paint = Paint()
      ..color = const Color(0xFFCFCFD8)
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1;
    final Rect rect = Rect.fromLTWH(0.5, 0.5, size.width - 1, size.height - 1);
    const int segments = 8;
    const double pi2 = 3.141592653589793 * 2;
    const double sweep = pi2 / segments / 1.8;
    for (int i = 0; i < segments; i++) {
      canvas.drawArc(rect, i * pi2 / segments, sweep, false, paint);
    }
  }

  @override
  bool shouldRepaint(covariant _DashedCirclePainter oldDelegate) => false;
}

class _AddAccountRow extends StatelessWidget {
  const _AddAccountRow({required this.onTap});

  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 6, 16, 6),
        child: SizedBox(
          height: 38,
          child: Row(
            children: [
              const Stack(
                alignment: Alignment.center,
                children: [
                  _DashedCircle(size: 26),
                  Icon(Icons.add, size: 15, color: Color(0xFF8E8E97)),
                ],
              ),
              const SizedBox(width: 10),
              Text(
                '添加账号',
                style: AppText.t135.copyWith(color: AppColors.text2),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
