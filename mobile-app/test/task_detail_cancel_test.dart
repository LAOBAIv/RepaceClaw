import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/sse_parser.dart';
import 'package:mobile_app/pages/task_detail_page.dart';

/// 只为了验证按钮与确认弹窗的状态机，不联网。
class _FakeClient extends ApiClient {
  _FakeClient() : super(baseUrl: 'https://example.test');

  final StreamController<TaskEvent> controller =
      StreamController<TaskEvent>.broadcast();
  final Completer<String> cancelGate = Completer<String>();
  int cancelCalls = 0;

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) {
    return controller.stream;
  }

  @override
  Future<String> cancelTask(String taskId) {
    cancelCalls += 1;
    return cancelGate.future;
  }
}

const TaskRecord _task = TaskRecord(
  taskId: 't_test',
  sessionId: 'default',
  status: 'working',
  instruction: 'shell: sleep 30',
  deviceId: 'd1',
);

Future<void> _pump(WidgetTester tester, _FakeClient client) async {
  await tester.pumpWidget(
    MaterialApp(
      theme: ThemeData.dark(),
      home: TaskDetailPage(client: client, task: _task),
    ),
  );
  await tester.pump();
}

void main() {
  group('任务取消按钮状态机', () {
    testWidgets('点取消先弹确认框，选「继续等待」不会发请求', (WidgetTester tester) async {
      final client = _FakeClient();
      await _pump(tester, client);

      await tester.tap(find.text('取消任务'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
      expect(find.text('取消这个任务？'), findsOneWidget);

      await tester.tap(find.text('继续等待'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));

      expect(client.cancelCalls, 0);
      expect(find.text('取消任务'), findsOneWidget);
      await client.controller.close();
    });

    testWidgets('确认取消后进入「取消中…」且按钮禁用，完成后恢复', (
      WidgetTester tester,
    ) async {
      final client = _FakeClient();
      await _pump(tester, client);

      await tester.tap(find.text('取消任务'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
      await tester.tap(find.text('确认取消'));
      await tester.pump(); // 请求挂起中

      expect(client.cancelCalls, 1);
      final pending = tester.widget<FilledButton>(
        find.widgetWithText(FilledButton, '取消中…'),
      );
      expect(pending.onPressed, isNull, reason: '请求进行中按钮必须禁用');

      client.cancelGate.complete('canceled');
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));

      final restored = tester.widget<FilledButton>(
        find.widgetWithText(FilledButton, '取消任务'),
      );
      expect(restored.onPressed, isNotNull, reason: '请求结束后按钮恢复可用');
      await client.controller.close();
    });

    testWidgets('收到 done 后按钮变成「已结束」且禁用', (WidgetTester tester) async {
      final client = _FakeClient();
      await _pump(tester, client);

      client.controller.add(
        TaskEvent.fromFrame(
          const SseFrame(
            id: '5',
            event: 'done',
            data: '{"status":"completed","steps_total":1,"steps_done":1,'
                '"result":{"status":"ok","data":{"echo":"x"}}}',
          ),
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));

      final ended = tester.widget<FilledButton>(
        find.widgetWithText(FilledButton, '已结束'),
      );
      expect(ended.onPressed, isNull);
      await client.controller.close();
    });
  });
}
