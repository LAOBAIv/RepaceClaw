import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/sse_parser.dart';
import 'package:mobile_app/widgets/connection_banner.dart';
import 'package:mobile_app/widgets/event_timeline.dart';

TaskEvent _event(String kind, String data, {String? id}) {
  return TaskEvent.fromFrame(SseFrame(id: id, event: kind, data: data));
}

void main() {
  group('EventTimeline 五类帧渲染', () {
    testWidgets('status/plan/tool_call/observation/done 全部渲染出标题', (
      WidgetTester tester,
    ) async {
      final events = <TaskEvent>[
        _event('status', '{"status": "working"}', id: '1'),
        _event(
          'plan',
          '{"device_id":"d1","steps":[{"step":1,"tool":"echo","args":{"text":"app-m2"}}],"total":1}',
          id: '2',
        ),
        _event(
          'tool_call',
          '{"step":1,"tool":"echo","args":{"text":"app-m2"},"attempt":1}',
          id: '3',
        ),
        _event(
          'observation',
          '{"step":1,"status":"ok","data":{"echo":"app-m2"},"elapsed_ms":42}',
          id: '4',
        ),
        _event(
          'done',
          '{"status":"completed","steps_total":1,"steps_done":1,'
              '"result":{"status":"ok","data":{"echo":"app-m2"},"elapsed_ms":42}}',
          id: '5',
        ),
      ];

      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData.dark(),
          home: Scaffold(body: EventTimeline(events: events)),
        ),
      );
      await tester.pumpAndSettle();

      // 五类帧的标题（与 _EventTile._visualFor 的文案对应；状态词只说中文）
      expect(find.text('状态 · 进行中'), findsOneWidget);
      expect(find.text('执行计划 · 共 1 步'), findsOneWidget);
      expect(find.text('调用 echo · 第 1 次'), findsOneWidget);
      expect(find.text('观察结果 · 第 1 步 · 42ms'), findsOneWidget);
      expect(find.text('任务结束 · 已完成（1/1 步）'), findsOneWidget);

      // 帧序号与 observation 的 elapsed_ms 都出现在了界面上
      expect(find.text('#1'), findsOneWidget);
      expect(find.text('#5'), findsOneWidget);
      expect(find.textContaining('42ms'), findsWidgets);
    });

    testWidgets('retry 与 error 两类也渲染，且 error 带消息', (
      WidgetTester tester,
    ) async {
      final events = <TaskEvent>[
        _event('retry', '{"attempt":2,"max":3}'),
        _event('error', '{"message":"设备离线"}'),
      ];

      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData.dark(),
          home: Scaffold(body: EventTimeline(events: events)),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('重试 · 第 2/3 次'), findsOneWidget);
      expect(find.text('错误'), findsOneWidget);
      expect(find.text('设备离线'), findsOneWidget);
    });

    testWidgets('空事件列表显示等待提示', (WidgetTester tester) async {
      await tester.pumpWidget(
        const MaterialApp(home: Scaffold(body: EventTimeline(events: []))),
      );
      await tester.pump();
      expect(find.text('已订阅事件流，等待事件…'), findsOneWidget);
    });
  });

  group('ConnectionBanner 三态', () {
    Future<void> pumpBanner(
      WidgetTester tester, {
      required StreamConnection state,
      int attempt = 0,
      String? message,
      VoidCallback? onReconnect,
    }) {
      return tester.pumpWidget(
        MaterialApp(
          theme: ThemeData.dark(),
          home: Scaffold(
            body: ConnectionBanner(
              state: state,
              attempt: attempt,
              message: message,
              onReconnect: onReconnect,
            ),
          ),
        ),
      );
    }

    testWidgets('connecting：转圈 + 连接中文案', (WidgetTester tester) async {
      await pumpBanner(tester, state: StreamConnection.connecting);
      await tester.pump();

      expect(find.text('连接中…'), findsOneWidget);
      expect(find.text('正在订阅事件流'), findsOneWidget);
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      expect(find.text('重新连接'), findsNothing);
    });

    testWidgets('online：绿点 + 已连接，且不再转圈', (WidgetTester tester) async {
      await pumpBanner(tester, state: StreamConnection.online);
      await tester.pump();

      expect(find.text('已连接'), findsOneWidget);
      expect(find.byType(CircularProgressIndicator), findsNothing);
      expect(find.text('重新连接'), findsNothing);
    });

    testWidgets('reconnecting：带第 N 次尝试', (WidgetTester tester) async {
      await pumpBanner(
        tester,
        state: StreamConnection.reconnecting,
        attempt: 3,
      );
      await tester.pump();

      expect(find.text('重连中 · 第 3 次'), findsOneWidget);
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
    });

    testWidgets('offline：显示错误并提供手动重连', (WidgetTester tester) async {
      var tapped = 0;
      await pumpBanner(
        tester,
        state: StreamConnection.offline,
        message: '连接被重置',
        onReconnect: () => tapped += 1,
      );
      await tester.pump();

      expect(find.text('已离线'), findsOneWidget);
      expect(find.text('连接被重置'), findsOneWidget);

      await tester.tap(find.text('重新连接'));
      await tester.pump();
      expect(tapped, 1);
    });
  });
}
