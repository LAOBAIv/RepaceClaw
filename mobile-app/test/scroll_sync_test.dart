import 'support/fake_account_defaults.dart';
import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

const DeviceInfo _device = DeviceInfo(
  deviceId: 'dev-app',
  displayName: '本机',
  kind: 'pc',
  os: 'windows',
  capabilities: <String>['shell'],
  status: 'online',
);

/// 假渠道：任务、事件流、对话消息都由测试注入。
class _ScrollClient extends ApiClient with FakeAccountDefaults {
  _ScrollClient({super.token}) : super(baseUrl: 'https://example.test');

  /// 回放用的历史任务条数。
  int historyCount = 1;

  /// 一条跑着的任务，事件由测试推。
  final Map<String, StreamController<TaskEvent>> pumps =
      <String, StreamController<TaskEvent>>{};

  /// `GET /chat/messages` 固定回吐这些（同一 id 重复出现用来验去重）。
  List<ChatMessage> chatMessages = <ChatMessage>[];

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    return parseSessionList(<String, dynamic>{
      'sessions': <Map<String, dynamic>>[
        <String, dynamic>{
          'id': 's-main',
          'parent_id': null,
          'title': '主会话甲',
          'status': 'running',
          'updated_at': '2026-12-15T09:30:00+0800',
        },
      ],
    });
  }

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[_device];

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async {
    return <TaskRecord>[
      for (int i = 1; i <= historyCount; i++)
        TaskRecord(
          taskId: 'h-$i',
          sessionId: 's-main',
          status: 'done',
          instruction: '第 $i 条历史指令，用来把内容撑到超过一屏',
          createdAt: '2026-12-15T09:0$i:00+0800',
          result: '第 $i 条结果',
        ),
    ];
  }

  @override
  Future<TaskRecord> fetchTask(String taskId) async {
    return TaskRecord(
      taskId: taskId,
      sessionId: 's-main',
      status: 'done',
      instruction: '流式一条',
      result: '流式结果',
    );
  }

  @override
  Future<TaskRecord> createTask({
    required String instruction,
    String sessionId = 'default',
    String? deviceId,
    String? model,
    String? reasoningEffort,
    List<String>? fileIds,
  }) async {
    return TaskRecord(
      taskId: 't-live',
      sessionId: sessionId,
      status: 'running',
      instruction: instruction,
      deviceId: deviceId,
    );
  }

  @override
  Future<SessionNode> updateSession(
    String id, {
    String? title,
    String? parentId,
    bool clearParent = false,
    String? status,
  }) async {
    return SessionNode(
      sessionId: id,
      title: title ?? '主会话甲',
      status: status ?? 'running',
    );
  }

  @override
  Future<String> cancelTask(String taskId) async => 'canceled';

  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async {
    return chatMessages;
  }

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) {
    return pumps
        .putIfAbsent(taskId, () => StreamController<TaskEvent>.broadcast())
        .stream;
  }

  void push(String taskId, String name, String tail) {
    pumps
        .putIfAbsent(taskId, () => StreamController<TaskEvent>.broadcast())
        .add(
          TaskEvent(
            event: name,
            data: '',
            payload: <String, dynamic>{'stdout_tail': tail},
          ),
        );
  }
}

Future<void> _pumpPage(WidgetTester tester, _ScrollClient client) async {
  SharedPreferences.setMockInitialValues(<String, Object>{});
  tester.view.physicalSize = const Size(390, 844);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.light(),
      home: ConversationPage(
        client: client,
        onLogout: () async {},
        sessionClock: DateTime(2026, 12, 15, 9, 30),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 360));
}

Future<void> _openSession(WidgetTester tester) async {
  await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 320));
  await tester.tap(find.byKey(const ValueKey<String>('session-s-main')));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 320));
}

ScrollPosition _pos(WidgetTester tester) {
  final ScrollableState state = tester.state<ScrollableState>(
    find.descendant(
      of: find.byKey(const ValueKey<String>('chat-scroll')),
      matching: find.byType(Scrollable),
    ),
  );
  return state.position;
}

void main() {
  testWidgets('进入会话贴底：历史加载完直接跳到底', (WidgetTester tester) async {
    final _ScrollClient client = _ScrollClient(token: 't');
    client.historyCount = 14;
    await _pumpPage(tester, client);
    await _openSession(tester);

    final ScrollPosition pos = _pos(tester);
    expect(pos.maxScrollExtent, greaterThan(0));
    expect(pos.pixels, pos.maxScrollExtent);
  });

  testWidgets('流式回复跟随：贴底时每条事件都跟着到底', (WidgetTester tester) async {
    final _ScrollClient client = _ScrollClient(token: 't');
    client.historyCount = 14;
    await _pumpPage(tester, client);
    await _openSession(tester);

    for (int i = 0; i < 5; i++) {
      client.push('t-live', 'stdout', '第 $i 段输出');
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 60));
      expect(_pos(tester).pixels, _pos(tester).maxScrollExtent);
    }
  });

  testWidgets('上滑离开底部：不跟随、出现回底按钮，点它回底', (WidgetTester tester) async {
    final _ScrollClient client = _ScrollClient(token: 't');
    client.historyCount = 14;
    await _pumpPage(tester, client);
    await _openSession(tester);

    await tester.drag(
      find.byKey(const ValueKey<String>('chat-scroll')),
      const Offset(0, 300),
    );
    await tester.pump();
    final double away = _pos(tester).pixels;
    expect(away, lessThan(_pos(tester).maxScrollExtent));

    // 上滑期间另一端来了一条消息：只加角标，不把视图拽回底部
    client.chatMessages = const <ChatMessage>[
      ChatMessage(
        messageId: 'm-remote',
        sessionId: 's-main',
        role: 'assistant',
        text: '另一端接着说了一句',
      ),
    ];
    await tester.pump(const Duration(seconds: 5));
    await tester.pump(const Duration(milliseconds: 120));
    expect(_pos(tester).pixels, away);
    expect(find.byKey(const ValueKey<String>('scroll-to-bottom')), findsOneWidget);
    expect(find.byKey(const ValueKey<String>('scroll-new-count')), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey<String>('scroll-to-bottom')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 60));
    expect(_pos(tester).pixels, _pos(tester).maxScrollExtent);
    expect(find.byKey(const ValueKey<String>('scroll-to-bottom')), findsNothing);
  });

  testWidgets('按 message_id 去重：同一 id 只渲染一次', (WidgetTester tester) async {
    final _ScrollClient client = _ScrollClient(token: 't');
    client.chatMessages = const <ChatMessage>[
      ChatMessage(
        messageId: 'm-1',
        sessionId: 's-main',
        role: 'user',
        text: '另一台设备发来的问题',
      ),
    ];
    await _pumpPage(tester, client);
    await _openSession(tester);

    // 再拉两轮，服务端仍回同一个 message_id
    await tester.pump(const Duration(seconds: 5));
    await tester.pump(const Duration(seconds: 5));
    await tester.pump(const Duration(milliseconds: 120));

    expect(find.text('另一台设备发来的问题'), findsOneWidget);
  });
}
