import 'package:flutter_test/flutter_test.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/pages/session_list_page.dart';

TaskRecord _task(String id, DateTime at) => TaskRecord(
  taskId: id,
  sessionId: 'default',
  status: 'completed',
  instruction: 'task $id',
  createdAt:
      '${at.year}-${at.month.toString().padLeft(2, '0')}-'
      '${at.day.toString().padLeft(2, '0')}T'
      '${at.hour.toString().padLeft(2, '0')}:'
      '${at.minute.toString().padLeft(2, '0')}:00+0800',
);

void main() {
  group('会话列表按自然日分组', () {
    final DateTime now = DateTime(2026, 12, 13, 21, 10);
    final DateTime todayEarly = DateTime(2026, 12, 13, 8, 5);
    final DateTime yesterday = DateTime(2026, 12, 12, 21, 5);
    final DateTime yesterdayLate = DateTime(2026, 12, 12, 23, 59);
    final DateTime fiveDaysAgo = DateTime(2026, 12, 8, 21, 5);

    final List<TaskRecord> tasks = <TaskRecord>[
      _task('y1', yesterday),
      _task('t1', todayEarly),
      _task('o1', fiveDaysAgo),
      _task('t2', now),
      _task('y2', yesterdayLate),
    ];

    test('今天/昨天/更早 三个桶都按自然日判定，组内倒序', () {
      final Map<String, List<TaskRecord>> groups = groupTasksByDay(
        tasks,
        now: now,
      );

      // ignore: avoid_print
      print('=== groupTasksByDay(now=$now) raw ===');
      for (final String label in <String>['今天', '昨天', '更早']) {
        final List<String> ids = (groups[label] ?? <TaskRecord>[])
            .map((t) => '${t.taskId}@${t.createdAt}')
            .toList();
        // ignore: avoid_print
        print('$label -> $ids');
      }

      expect(groups['今天']!.map((t) => t.taskId), <String>['t2', 't1']);
      expect(groups['昨天']!.map((t) => t.taskId), <String>['y2', 'y1']);
      expect(groups['更早']!.map((t) => t.taskId), <String>['o1']);

      for (final TaskRecord t in groups['今天']!) {
        final DateTime at = parseTaskTime(t.createdAt)!;
        expect(<int>[at.year, at.month, at.day], <int>[2026, 12, 13]);
      }
      for (final TaskRecord t in groups['昨天']!) {
        final DateTime at = parseTaskTime(t.createdAt)!;
        expect(<int>[at.year, at.month, at.day], <int>[2026, 12, 12]);
      }
    });

    test('服务端的 +0800 时间戳能被解析（之前的 bug 就在这里）', () {
      final DateTime? at = parseTaskTime('2026-12-13T21:10:00+0800');
      // ignore: avoid_print
      print('parseTaskTime("2026-12-13T21:10:00+0800") -> $at');
      expect(at, isNotNull);
      expect(at!.toUtc(), DateTime.utc(2026, 12, 13, 13, 10));
    });
  });
}
