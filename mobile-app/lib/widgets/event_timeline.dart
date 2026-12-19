import 'dart:convert';

import 'package:material_ui/material_ui.dart';

import '../core/models.dart';
import '../core/result_summary.dart';
import '../theme/app_theme.dart';

typedef _Visual = ({IconData icon, bool failed, String title, String? body});

/// 事件时间线：plan / tool_call / observation / done 四类为主，
/// retry / error / status 也照实展示。
///
/// 配色只有中性灰阶一档：卡片底 F7F7FA、0.5px 描边 EFEFF3、标题用主字色、
/// 副行用次字色；左侧圆点统一中性灰，只有失败态用 AppColors.fail 一处强调色。
/// 图标一律单色线性（MaterialIcons），与标题同灰阶，不用 emoji。
class EventTimeline extends StatelessWidget {
  const EventTimeline({
    super.key,
    required this.events,
    this.controller,
  });

  final List<TaskEvent> events;
  final ScrollController? controller;

  @override
  Widget build(BuildContext context) {
    if (events.isEmpty) {
      return _empty(context);
    }
    return ListView.builder(
      controller: controller,
      padding: const EdgeInsets.fromLTRB(14, 6, 14, 24),
      itemCount: events.length,
      itemBuilder: (context, index) => _EventTile(
        event: events[index],
        index: index,
        isLast: index == events.length - 1,
      ),
    );
  }

  Widget _empty(BuildContext context) {
    final theme = Theme.of(context);
    return Center(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          const SizedBox(
            width: 26,
            height: 26,
            child: CircularProgressIndicator(strokeWidth: 2),
          ),
          const SizedBox(height: 16),
          Text(
            '已订阅事件流，等待事件…',
            style: theme.textTheme.bodyMedium?.copyWith(
              color: AppColors.text2,
            ),
          ),
        ],
      ),
    );
  }
}

class _EventTile extends StatelessWidget {
  const _EventTile({
    required this.event,
    required this.index,
    required this.isLast,
  });

  final TaskEvent event;
  final int index;
  final bool isLast;

  @override
  Widget build(BuildContext context) {
    final visual = _visualFor(event);
    final Color dotColor = visual.failed ? AppColors.fail : AppColors.dot;
    return IntrinsicHeight(
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SizedBox(
            width: 28,
            child: Column(
              children: [
                Container(
                  margin: const EdgeInsets.only(top: 14),
                  width: 10,
                  height: 10,
                  decoration: BoxDecoration(
                    color: dotColor,
                    shape: BoxShape.circle,
                  ),
                ),
                if (!isLast)
                  Expanded(
                    child: Container(
                      width: 2,
                      margin: const EdgeInsets.symmetric(vertical: 4),
                      color: AppColors.eventLine,
                    ),
                  ),
              ],
            ),
          ),
          Expanded(
            child: Container(
              margin: const EdgeInsets.only(bottom: 10),
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 12),
              decoration: BoxDecoration(
                color: AppColors.eventCard,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: AppColors.eventLine, width: 0.5),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Icon(visual.icon, size: 14, color: AppColors.text2),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(
                          visual.title,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                            fontSize: 14,
                            height: 1.4,
                            fontWeight: FontWeight.w600,
                            color: AppColors.text,
                          ),
                        ),
                      ),
                      if (event.id != null)
                        Text(
                          '#${event.id}',
                          style: const TextStyle(
                            fontSize: 11,
                            height: 1.4,
                            color: AppColors.text3,
                          ),
                        ),
                    ],
                  ),
                  if (visual.body != null && visual.body!.isNotEmpty) ...[
                    const SizedBox(height: 6),
                    SelectableText(
                      visual.body!,
                      style: AppText.mono(
                        const TextStyle(
                          fontSize: 12,
                          height: 1.35,
                          color: AppColors.text2,
                        ),
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  _Visual _visualFor(TaskEvent event) {
    final payload = event.payload;
    switch (event.event) {
      case 'plan':
        final steps = payload['steps'];
        final total = payload['total'];
        final lines = <String>[];
        if (steps is List) {
          for (final step in steps) {
            if (step is Map) {
              final index = step['step'] ?? '?';
              final tool = step['tool'] ?? '?';
              final args = step['args'];
              lines.add('$index. $tool${args == null ? '' : ' ${_compact(args)}'}');
            }
          }
        }
        return (
          icon: Icons.account_tree_outlined,
          failed: false,
          title: total == null ? '执行计划' : '执行计划 · 共 $total 步',
          body: lines.isEmpty ? null : lines.join('\n'),
        );
      case 'tool_call':
        final tool = payload['tool'] ?? '工具';
        final attempt = payload['attempt'];
        final args = payload['args'];
        return (
          icon: Icons.build_outlined,
          failed: false,
          title: attempt == null ? '调用 $tool' : '调用 $tool · 第 $attempt 次',
          body: args == null ? null : _pretty(args),
        );
      case 'observation':
        final failed = (payload['status']?.toString() ?? '') == 'error';
        final step = payload['step'];
        final elapsed = payload['elapsed_ms'];
        final data = payload['data'];
        final parts = <String>[];
        if (step != null) {
          parts.add('第 $step 步');
        }
        if (elapsed != null) {
          parts.add('${elapsed}ms');
        }
        return (
          icon: failed ? Icons.error_outline : Icons.check_circle_outline,
          failed: failed,
          title: parts.isEmpty
              ? '观察结果'
              : '观察结果 · ${parts.join(' · ')}',
          body: data == null ? null : _pretty(data),
        );
      case 'done':
        final status = (payload['status'] ?? 'done').toString();
        final done = payload['steps_done'];
        final total = payload['steps_total'];
        final result = payload['result'];
        final progress =
            (done != null && total != null) ? '（$done/$total 步）' : '';
        final summary = summarizeResult(result);
        // 收尾状态词只说中文三档：已完成 / 进行中 / 未完成
        return (
          icon: status == 'canceled' ? Icons.block_outlined : Icons.flag_outlined,
          failed: status == 'failed',
          title: '任务结束 · ${_doneWord(status)}$progress',
          body: result == null ? summary : '结果：$summary\n${_pretty(result)}',
        );
      case 'retry':
        final attempt = payload['attempt'] ?? '?';
        final max = payload['max'] ?? '?';
        return (
          icon: Icons.replay_outlined,
          failed: false,
          title: '重试 · 第 $attempt/$max 次',
          body: null,
        );
      case 'error':
        return (
          icon: Icons.error_outline,
          failed: true,
          title: '错误',
          body: '${payload['message'] ?? event.data}',
        );
      case 'status':
        return (
          icon: Icons.timelapse_outlined,
          failed: false,
          title: '状态 · ${_doneWord((payload['status'] ?? '').toString())}',
          body: null,
        );
      default:
        return (
          icon: Icons.bolt_outlined,
          failed: false,
          title: event.event,
          body: event.data.isEmpty ? null : event.data,
        );
    }
  }

  /// 服务端 status 转中文状态词（界面只用这三档）。
  static String _doneWord(String raw) {
    switch (raw) {
      case 'running':
      case 'submitted':
      case 'working':
        return '进行中';
      case 'completed':
      case 'done':
      case 'succeeded':
        return '已完成';
      default:
        return '未完成';
    }
  }

  static String _pretty(Object? value) {
    String text;
    if (value is String) {
      text = value;
    } else {
      try {
        text = const JsonEncoder.withIndent('  ').convert(value);
      } catch (_) {
        text = value.toString();
      }
    }
    return text.length > 900 ? '${text.substring(0, 900)}\n…' : text;
  }

  static String _compact(Object? value) {
    String text;
    try {
      text = json.encode(value);
    } catch (_) {
      text = value.toString();
    }
    return text.length > 120 ? '${text.substring(0, 120)}…' : text;
  }
}
