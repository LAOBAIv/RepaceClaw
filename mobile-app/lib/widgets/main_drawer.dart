import 'package:material_ui/material_ui.dart';

import '../core/models.dart';
import '../core/task_status.dart';
import '../theme/app_theme.dart';
import 'account_panel.dart';

/// 抽屉 A（主抽屉）：豆包 + 搜索、四条菜单、对话卡、任务卡、底部账号行。
///
/// 位置以 PC 左栏为准（`pc-app/src/components/Sidebar.tsx`）：对话在前、任务在后，
/// 两张卡都是「标题 + 数量 + 行列表」，空态文案逐字照抄 PC。
class MainDrawer extends StatelessWidget {
  const MainDrawer({
    super.key,
    required this.account,
    required this.tasks,
    required this.current,
    required this.devices,
    required this.onSearch,
    required this.onNewChat,
    required this.onNewTask,
    required this.onTimedTasks,
    required this.onSkills,
    required this.onViewAll,
    required this.onOpenConversation,
    required this.onOpenTask,
    required this.onOpenAccount,
    required this.onScan,
    required this.onBell,
    required this.onSettings,
  });

  final AccountEntry account;
  final List<TaskRecord> tasks;

  /// 当前打开的会话（null 表示停在新对话）。
  final TaskRecord? current;
  final List<DeviceInfo> devices;
  final VoidCallback onSearch;
  final VoidCallback onNewChat;
  final VoidCallback onNewTask;
  final VoidCallback onTimedTasks;
  final VoidCallback onSkills;
  final VoidCallback onViewAll;
  final ValueChanged<TaskRecord> onOpenConversation;
  final ValueChanged<TaskRecord> onOpenTask;
  final VoidCallback onOpenAccount;
  final VoidCallback onScan;
  final VoidCallback onBell;
  final VoidCallback onSettings;

  @override
  Widget build(BuildContext context) {
    final int conversationCount = current == null ? 1 : 2;
    return Container(
      width: 300,
      decoration: const BoxDecoration(
        color: AppColors.surface,
        borderRadius: BorderRadius.only(
          topRight: Radius.circular(AppRadius.sheet),
          bottomRight: Radius.circular(AppRadius.sheet),
        ),
        boxShadow: [
          BoxShadow(
            color: Color(0x2E111114),
            blurRadius: 40,
            offset: Offset(12, 0),
          ),
        ],
      ),
      clipBehavior: Clip.antiAlias,
      child: Material(
        color: AppColors.surface,
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 14, 6, 8),
              child: Row(
                children: [
                  const Expanded(
                    child: Text(
                      '豆包',
                      style: TextStyle(
                        fontSize: 21,
                        height: 1.4,
                        fontWeight: FontWeight.w600,
                        color: AppColors.text,
                      ),
                    ),
                  ),
                  _RoundIcon(
                    icon: Icons.search,
                    size: 21,
                    onTap: onSearch,
                    tooltip: '搜索',
                  ),
                ],
              ),
            ),
            Expanded(
              child: ListView(
                padding: const EdgeInsets.fromLTRB(8, 0, 8, 14),
                children: [
                  _NavRow(icon: Icons.chat_bubble_outline, label: '新对话', onTap: onNewChat),
                  _NavRow(icon: Icons.edit_outlined, label: '新工作任务', onTap: onNewTask),
                  _NavRow(icon: Icons.schedule, label: '定时任务', onTap: onTimedTasks),
                  _NavRow(icon: Icons.layers_outlined, label: '技能 · 连接器', onTap: onSkills),
                  InkWell(
                    onTap: onViewAll,
                    child: const Padding(
                      padding: EdgeInsets.fromLTRB(46, 10, 10, 14),
                      child: Text(
                        '查看全部',
                        style: TextStyle(
                          fontSize: 14.5,
                          height: 1.4,
                          color: AppColors.text3,
                        ),
                      ),
                    ),
                  ),
                  const Padding(
                    padding: EdgeInsets.symmetric(horizontal: 6, vertical: 6),
                    child: Divider(
                      height: 0.5,
                      thickness: 0.5,
                      color: AppColors.line,
                    ),
                  ),

                  // 第一张卡：对话
                  _SideCard(
                    title: '对话',
                    count: conversationCount,
                    children: [
                      _RowItem(
                        icon: Icons.chat_bubble_outline,
                        title: '新对话',
                        active: current == null,
                        onTap: onNewChat,
                      ),
                      if (current != null)
                        _RowItem(
                          icon: Icons.chat_bubble_outline,
                          title: current!.instruction ?? current!.taskId,
                          active: true,
                          onTap: () => onOpenConversation(current!),
                        ),
                    ],
                  ),
                  const SizedBox(height: AppGap.x2),

                  // 第二张卡：任务（PC 的 group-label 只有标题 + 计数，没有加号）
                  _SideCard(
                    title: '任务',
                    count: tasks.length,
                    children: [
                      for (final TaskRecord task in tasks)
                        _RowItem(
                          icon: Icons.task_alt,
                          title: task.instruction ?? task.taskId,
                          active: current?.taskId == task.taskId,
                          time: _hm(task.createdAt),
                          tone: taskStatusTone(task.status),
                          onTap: () => onOpenTask(task),
                        ),
                      if (tasks.isEmpty)
                        const _EmptyNote(
                          '还没有任务。\n服务端下发指令后，会出现在这里。',
                        ),
                    ],
                  ),
                ],
              ),
            ),
            Container(
              decoration: const BoxDecoration(
                border: Border(
                  top: BorderSide(color: Color(0xFFF0F0F3), width: 0.5),
                ),
              ),
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
              child: Row(
                children: [
                  AccountAvatar(account: account, size: 36),
                  const SizedBox(width: 8),
                  Expanded(
                    child: InkWell(
                      key: const ValueKey<String>('drawer-account'),
                      onTap: onOpenAccount,
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            account.name,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontSize: 14.5,
                              height: 1.4,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                          const SizedBox(height: 2),
                          Text(
                            account.plan,
                            maxLines: 1,
                            style: const TextStyle(
                              fontSize: 11.5,
                              height: 1.4,
                              color: AppColors.text3,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                  _RoundIcon(icon: Icons.qr_code_scanner, size: 19, onTap: onScan, tooltip: '扫码'),
                  _RoundIcon(icon: Icons.notifications_none, size: 19, onTap: onBell, tooltip: '通知'),
                  _RoundIcon(icon: Icons.tune, size: 19, onTap: onSettings, tooltip: '设置'),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  static String _hm(String? raw) {
    final DateTime? at = _parseTime(raw);
    if (at == null) {
      return '--:--';
    }
    final DateTime local = at.toLocal();
    return '${local.hour.toString().padLeft(2, '0')}:'
        '${local.minute.toString().padLeft(2, '0')}';
  }

  static DateTime? _parseTime(String? raw) {
    if (raw == null || raw.isEmpty) {
      return null;
    }
    String text = raw.trim();
    final RegExp offset = RegExp(r'([+-]\d{2})(\d{2})$');
    if (offset.hasMatch(text)) {
      text = text.replaceFirstMapped(offset, (m) => '${m[1]}:${m[2]}');
    }
    return DateTime.tryParse(text);
  }
}

/// 卡片外壳：surface 底 + 1px 描边 + 圆角 20（与 PC `.side-group` 一致）。
class _SideCard extends StatelessWidget {
  const _SideCard({
    required this.title,
    required this.count,
    required this.children,
  });

  final String title;
  final int count;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.fromLTRB(8, 8, 8, 4),
      decoration: BoxDecoration(
        color: AppColors.surface,
        border: Border.all(color: AppColors.line),
        borderRadius: BorderRadius.circular(AppRadius.card),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(8, 4, 4, 8),
            child: Row(
              children: [
                Text(
                  title,
                  style: const TextStyle(
                    fontSize: 11,
                    height: 1.4,
                    fontWeight: FontWeight.w600,
                    color: AppColors.text2,
                  ),
                ),
                const SizedBox(width: 6),
                Text(
                  '$count',
                  style: const TextStyle(
                    fontSize: 11,
                    height: 1.4,
                    fontWeight: FontWeight.w500,
                    color: AppColors.text3,
                  ),
                ),
                const Spacer(),
              ],
            ),
          ),
          ...children,
          const SizedBox(height: AppGap.x1),
        ],
      ),
    );
  }
}

/// 卡内一行：40 高、16 图标、标题 14.5/500，选中底色 sunken（PC `.row-item`）。
class _RowItem extends StatelessWidget {
  const _RowItem({
    required this.icon,
    required this.title,
    required this.active,
    required this.onTap,
    this.time,
    this.tone,
  });

  final IconData icon;
  final String title;
  final bool active;
  final VoidCallback onTap;
  final String? time;
  final String? tone;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(AppRadius.row),
      child: Container(
        height: 40,
        padding: const EdgeInsets.symmetric(horizontal: 10),
        decoration: BoxDecoration(
          color: active ? AppColors.surfaceSunken : null,
          borderRadius: BorderRadius.circular(AppRadius.row),
        ),
        child: Row(
          children: [
            Icon(icon, size: 16, color: AppColors.text2),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                title,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: AppText.mixed(
                  const TextStyle(
                    fontSize: 14.5,
                    height: 1.4,
                    fontWeight: FontWeight.w500,
                    color: AppColors.text,
                  ),
                ),
              ),
            ),
            if (time != null) ...[
              const SizedBox(width: 6),
              Text(
                time!,
                style: AppText.mixed(
                  const TextStyle(
                    fontSize: 11,
                    height: 1.4,
                    color: AppColors.text3,
                  ),
                ),
              ),
            ],
            if (tone != null) ...[
              const SizedBox(width: 6),
              Container(
                width: 6,
                height: 6,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: tone == 'ok'
                      ? AppColors.online
                      : tone == 'error'
                      ? AppColors.danger
                      : AppColors.offline,
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// 空态小字（PC `.empty-sm`）。
class _EmptyNote extends StatelessWidget {
  const _EmptyNote(this.text);

  final String text;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(10, 4, 10, 12),
      child: Text(
        text,
        style: const TextStyle(
          fontSize: 12,
          height: 1.5,
          color: AppColors.text3,
        ),
      ),
    );
  }
}

class _NavRow extends StatelessWidget {
  const _NavRow({
    required this.icon,
    required this.label,
    required this.onTap,
  });

  final IconData icon;
  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(AppRadius.row),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 11),
        child: Row(
          children: [
            Icon(icon, size: 22, color: AppColors.text),
            const SizedBox(width: 14),
            Text(
              label,
              style: AppText.mixed(
                const TextStyle(
                  fontSize: 16,
                  height: 1.4,
                  fontWeight: FontWeight.w500,
                  color: AppColors.text,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _RoundIcon extends StatelessWidget {
  const _RoundIcon({
    required this.icon,
    required this.size,
    required this.onTap,
    required this.tooltip,
  });

  final IconData icon;
  final double size;
  final VoidCallback onTap;
  final String tooltip;

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: tooltip,
      child: InkWell(
        onTap: onTap,
        customBorder: const CircleBorder(),
        child: SizedBox(
          width: 32,
          height: 32,
          child: Icon(icon, size: size, color: const Color(0xFF3F3F47)),
        ),
      ),
    );
  }
}
