import 'package:material_ui/material_ui.dart';

import '../core/models.dart';
import '../core/result_summary.dart';
import '../theme/app_theme.dart';

/// 把任务按「今天 / 昨天 / 更早」分组，组内按 createdAt 倒序。
///
/// 判定用的是自然日（本地时区），不是「距今多少小时」。`now` 可注入，方便测试。
Map<String, List<TaskRecord>> groupTasksByDay(
  List<TaskRecord> tasks, {
  DateTime? now,
}) {
  final DateTime today = _dateOnly(now ?? DateTime.now());
  final DateTime yesterday = today.subtract(const Duration(days: 1));
  final List<TaskRecord> sorted = <TaskRecord>[...tasks]..sort((a, b) {
      final DateTime? ta = parseTaskTime(a.createdAt);
      final DateTime? tb = parseTaskTime(b.createdAt);
      if (ta == null && tb == null) {
        return 0;
      }
      if (ta == null) {
        return 1;
      }
      if (tb == null) {
        return -1;
      }
      return tb.compareTo(ta);
    });

  final Map<String, List<TaskRecord>> result = <String, List<TaskRecord>>{};
  for (final TaskRecord task in sorted) {
    final DateTime? at = parseTaskTime(task.createdAt);
    String key = '更早';
    if (at != null) {
      final DateTime day = _dateOnly(at);
      if (day == today) {
        key = '今天';
      } else if (day == yesterday) {
        key = '昨天';
      }
    }
    result.putIfAbsent(key, () => <TaskRecord>[]).add(task);
  }
  return result;
}

/// 兼容 `+0800` / `+08:00` / `Z` 三种时间戳写法（服务端目前给的是前者）。
DateTime? parseTaskTime(String? raw) {
  if (raw == null || raw.isEmpty) {
    return null;
  }
  DateTime? parsed = DateTime.tryParse(raw);
  if (parsed == null) {
    final RegExp offset = RegExp(r'([+-]\d{2})(\d{2})$');
    if (offset.hasMatch(raw)) {
      parsed = DateTime.tryParse(
        raw.replaceFirstMapped(offset, (m) => '${m[1]}:${m[2]}'),
      );
    }
  }
  return parsed?.toLocal();
}

DateTime _dateOnly(DateTime t) => DateTime(t.year, t.month, t.day);

/// 任务/会话列表：今天 / 昨天 / 更早 分组，行高 60，点一行回传该任务。
/// active-row-white v2：激活 = 当前选中行（不依赖焦点/前台），当前行使用圆角底色
/// （亮 #FFFFFF / 暗 #30303C），无左条/边框/阴影；所有标题统一 w500 + 常规色。
class SessionListPage extends StatelessWidget {
  const SessionListPage({
    super.key,
    required this.tasks,
    this.activeTaskId,
    this.now,
  });

  final List<TaskRecord> tasks;
  final String? activeTaskId;

  /// 注入「现在」以便测试与出图稳定；运行时为空即用系统时间。
  final DateTime? now;

  @override
  Widget build(BuildContext context) {
    final DateTime clock = now ?? DateTime.now();
    final Map<String, List<TaskRecord>> groups = groupTasksByDay(
      tasks,
      now: clock,
    );
    final List<String> order = <String>['今天', '昨天', '更早'];
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final Color bg = dark ? AppDarkColors.bg : AppColors.bg;
    final Color panelBg = dark ? AppDarkColors.sidebarBg : AppColors.sidebarBg;
    final Color text3 = dark ? AppDarkColors.text3 : AppColors.text3;
    final Color text2 = dark ? AppDarkColors.text2 : AppColors.text2;
    return Scaffold(
      backgroundColor: bg,
      appBar: AppBar(
        title: const Text('任务'),
        leading: IconButton(
          onPressed: () => Navigator.of(context).maybePop(),
          icon: const Icon(Icons.arrow_back_ios_new, size: 18),
          tooltip: '返回',
        ),
      ),
      body: tasks.isEmpty
          ? Center(
              child: Text(
                '还没有任务',
                style: AppText.t13.copyWith(color: text2),
              ),
            )
          : ListView(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
              children: [
                for (final String label in order)
                  if (groups[label] != null) ...[
                    Padding(
                      padding: const EdgeInsets.fromLTRB(2, 14, 2, 8),
                      child: Text(
                        label,
                        style: AppText.t12.copyWith(color: text3),
                      ),
                    ),
                    Container(
                      decoration: BoxDecoration(
                        color: panelBg,
                        borderRadius: BorderRadius.circular(AppRadius.card),
                      ),
                      clipBehavior: Clip.antiAlias,
                      child: Column(
                        children: [
                          for (int i = 0; i < groups[label]!.length; i++)
                            _TaskRow(
                              task: groups[label]![i],
                              active:
                                  groups[label]![i].taskId == activeTaskId,
                              showDivider: i != groups[label]!.length - 1,
                              now: clock,
                              dark: dark,
                              onTap: () => Navigator.of(context)
                                  .pop<TaskRecord>(groups[label]![i]),
                            ),
                        ],
                      ),
                    ),
                  ],
              ],
            ),
    );
  }
}

class _TaskRow extends StatelessWidget {
  const _TaskRow({
    required this.task,
    required this.active,
    required this.showDivider,
    required this.now,
    required this.dark,
    required this.onTap,
  });

  final TaskRecord task;
  final bool active;
  final bool showDivider;
  final DateTime now;
  final bool dark;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final Color line = dark ? AppDarkColors.line : AppColors.line;
    final Color text3 = dark ? AppDarkColors.text3 : AppColors.text3;
    final Color hover = dark ? AppDarkColors.hover : AppColors.hover;
    final Color selectedColor =
        dark ? AppDarkColors.rowSelected : AppColors.rowSelected;
    return Semantics(
      selected: active,
      child: Material(
        color: active ? selectedColor : Colors.transparent,
        borderRadius: BorderRadius.circular(AppSidebarTokens.rowRadius),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          key: ValueKey<String>('session-${task.taskId}'),
          onTap: onTap,
          hoverColor: active ? Colors.transparent : hover,
          child: Container(
            height: 60,
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 2),
            decoration: BoxDecoration(
              border: showDivider
                  ? Border(
                      bottom: BorderSide(color: line, width: 0.5),
                    )
                  : null,
            ),
            child: Row(
              children: [
                // 保留固定槽位宽度，不渲染任何左侧强调条。
                const SizedBox(width: 3),
                const SizedBox(width: AppGap.x3),
                Expanded(
                  child: Column(
                    mainAxisAlignment: MainAxisAlignment.center,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        task.instruction ?? task.taskId,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: AppSidebarTokens.rowTitleStyle(dark: dark)
                            .copyWith(fontSize: 14.5, height: 1.4),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        '${task.status} · ${_time(task.createdAt)} · '
                        '${summarizeResult(task.result, maxLength: 18)}',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: AppText.t11.copyWith(color: text3),
                      ),
                    ],
                  ),
                ),
                Icon(Icons.chevron_right, size: 16, color: text3),
              ],
            ),
          ),
        ),
      ),
    );
  }

  String _time(String? raw) {
    final DateTime? at = parseTaskTime(raw);
    if (at == null) {
      return '—';
    }
    String two(int v) => v.toString().padLeft(2, '0');
    final String hm = '${two(at.hour)}:${two(at.minute)}';
    final bool isToday =
        at.year == now.year && at.month == now.month && at.day == now.day;
    // 非今天带上日期，避免「昨天 21:05」看起来像今天 21:05
    return isToday ? hm : '${two(at.month)}-${two(at.day)} $hm';
  }
}