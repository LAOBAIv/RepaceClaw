import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

const DeviceInfo _onlinePc = DeviceInfo(
  deviceId: 'dev-pc',
  displayName: 'DESKTOP-I64L1VM',
  kind: 'local',
  os: 'windows',
  capabilities: <String>['shell'],
  status: 'online',
);

const DeviceInfo _offlinePc = DeviceInfo(
  deviceId: 'dev-offline',
  displayName: 'smoke-pc',
  kind: 'local',
  os: 'windows',
  capabilities: <String>[],
  status: 'offline',
);

/// 假渠道：真实记录 streamChat / createSession / createTask 调用，可注入增量与错误。
class _StreamClient extends ApiClient {
  _StreamClient({
    this.devices = const <DeviceInfo>[_onlinePc],
    this.deltas = const <String>['收到'],
    this.streamError,
    this.persistOnDone = false,
  }) : super(baseUrl: 'https://example.test', token: 'test-token');

  final List<DeviceInfo> devices;
  List<String> deltas;
  String? streamError;
  final bool persistOnDone;

  final List<Map<String, dynamic>> streamCalls = <Map<String, dynamic>>[];
  final List<Map<String, dynamic>> createTaskCalls = <Map<String, dynamic>>[];
  final List<Map<String, dynamic>> createSessionCalls =
      <Map<String, dynamic>>[];
  List<ChatMessage> persistedMessages = const <ChatMessage>[];

  @override
  Future<List<DeviceInfo>> fetchDevices() async => devices;

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async =>
      const <SessionNode>[];

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async =>
      const <TaskRecord>[];

  @override
  Future<SessionNode> createSession({
    required String title,
    String? parentId,
    String? workspaceId,
    String? deviceId,
  }) async {
    createSessionCalls.add(<String, dynamic>{
      'title': title,
      'parent_id': parentId,
      'device_id': deviceId,
    });
    return SessionNode(
      sessionId: 'srv-chat-1',
      title: title,
      status: 'active',
      updatedAt: '2026-12-17T18:00:00+0800',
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
      title: title ?? '新会话',
      status: status ?? 'done',
      updatedAt: '2026-12-17T18:00:01+0800',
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
    createTaskCalls.add(<String, dynamic>{
      'instruction': instruction,
      'session_id': sessionId,
      'device_id': deviceId,
    });
    return TaskRecord(
      taskId: 't-1',
      sessionId: sessionId,
      status: 'submitted',
      instruction: instruction,
      deviceId: deviceId,
    );
  }

  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => persistedMessages;

  @override
  Future<void> streamChat({
    required String sessionId,
    required String content,
    String? model,
    String? deviceId,
    String? reasoningEffort,
    String? agentId,
    List<String>? fileIds,
    required void Function(String delta) onDelta,
    void Function(ChatStreamMeta meta)? onMeta,
    void Function(ChatStreamDone done)? onDone,
    CancelToken? cancelToken,
  }) async {
    streamCalls.add(<String, dynamic>{
      'session_id': sessionId,
      'content': content,
      'model': model,
      'device_id': deviceId,
      'reasoning_effort': reasoningEffort,
      'agent_id': agentId,
    });
    if (streamError != null) {
      throw ApiException(streamError!);
    }
    onMeta?.call(ChatStreamMeta(sessionId: sessionId, model: model));
    for (final String piece in deltas) {
      onDelta(piece);
      await Future<void>.delayed(Duration.zero);
    }
    if (persistOnDone) {
      final String reply = deltas.join();
      persistedMessages = <ChatMessage>[
        ChatMessage(
          messageId: 'm-user-1',
          sessionId: sessionId,
          role: 'user',
          text: content,
        ),
        ChatMessage(
          messageId: 'm-assistant-1',
          sessionId: sessionId,
          role: 'assistant',
          text: reply,
        ),
      ];
    }
    onDone?.call(const ChatStreamDone());
  }
}

Future<void> _pump(
  WidgetTester tester,
  _StreamClient client, {
  Map<String, Object> prefs = const <String, Object>{},
}) async {
  SharedPreferences.setMockInitialValues(prefs);
  tester.view.physicalSize = const Size(390, 844);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.light(),
      home: ConversationPage(client: client, onLogout: () async {}),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
}

Future<void> _sendText(WidgetTester tester, String text) async {
  await tester.enterText(
    find.byKey(const ValueKey<String>('composer-input')),
    text,
  );
  await tester.pump();
  await tester.tap(find.byKey(const ValueKey<String>('composer-send')));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 160));
}

void main() {
  testWidgets('普通消息走真实 streamChat：不弹未就绪，不派任务，展示流式回复', (
    WidgetTester tester,
  ) async {
    final _StreamClient client = _StreamClient(
      deltas: <String>['你好', '，', '我在'],
    );
    await _pump(tester, client);

    await _sendText(tester, '你好');

    expect(client.streamCalls, hasLength(1));
    expect(client.createTaskCalls, isEmpty);
    expect(client.createSessionCalls, hasLength(1));
    final Map<String, dynamic> call = client.streamCalls.single;
    expect(call['session_id'], 'srv-chat-1');
    expect(call['content'], '你好');
    expect(call['device_id'], 'dev-pc');
    expect(call['model'], isNotNull);
    expect(call['reasoning_effort'], 'medium');
    expect(find.byKey(const ValueKey<String>('chat-not-ready')), findsNothing);
    expect(find.text('你好，我在'), findsOneWidget);
  });

  testWidgets('设备浮层有「对话」直连项；选中后 chip 显示对话并持久化，/run 被拦截', (
    WidgetTester tester,
  ) async {
    final _StreamClient client = _StreamClient(
      devices: const <DeviceInfo>[_offlinePc],
    );
    await _pump(tester, client);

    await tester.ensureVisible(find.byKey(const ValueKey<String>('device-entry')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('device-entry')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 320));
    expect(find.byKey(const ValueKey<String>('device-direct-chat')), findsOneWidget);
    expect(
      find.descendant(
        of: find.byKey(const ValueKey<String>('device-direct-chat')),
        matching: find.text('对话'),
      ),
      findsOneWidget,
    );
    expect(find.text('与 AI 直连，不使用电脑'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey<String>('device-direct-chat')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 320));

    final SharedPreferences prefs = await SharedPreferences.getInstance();
    expect(prefs.getString('selected_device_id'), kDirectChatDeviceId);
    expect(
      find.descendant(
        of: find.byKey(const ValueKey<String>('device-entry')),
        matching: find.text('对话'),
      ),
      findsOneWidget,
    );
    final TextField input = tester.widget<TextField>(
      find.byKey(const ValueKey<String>('composer-input')),
    );
    expect(input.enabled, isTrue, reason: '对话直连不依赖电脑是否在线');

    await _sendText(tester, '/run echo hi');
    expect(
      find.text('当前为对话模式，不能执行电脑任务；请先切换到真实电脑设备。'),
      findsOneWidget,
    );
    expect(client.createTaskCalls, isEmpty);
    expect(client.streamCalls, isEmpty);
  });

  testWidgets('直连模式普通消息不传 device_id，且已有直连偏好启动即显示「对话」', (
    WidgetTester tester,
  ) async {
    final _StreamClient client = _StreamClient(deltas: <String>['直连回复']);
    await _pump(
      tester,
      client,
      prefs: <String, Object>{'selected_device_id': kDirectChatDeviceId},
    );

    expect(
      find.descendant(
        of: find.byKey(const ValueKey<String>('device-entry')),
        matching: find.text('对话'),
      ),
      findsOneWidget,
    );
    await _sendText(tester, '纯对话');

    expect(client.streamCalls, hasLength(1));
    expect(client.streamCalls.single['device_id'], isNull);
    expect(client.streamCalls.single['session_id'], 'srv-chat-1');
    expect(client.createSessionCalls.single['device_id'], isNull);
    expect(find.text('直连回复'), findsOneWidget);
  });

  testWidgets('流式失败展示红字错误并恢复发送状态，不假装成功', (
    WidgetTester tester,
  ) async {
    final _StreamClient client = _StreamClient(
      streamError: '对话失败：服务暂时不可用',
    );
    await _pump(tester, client);

    await _sendText(tester, '第一次');
    expect(find.byKey(const ValueKey<String>('chat-error')), findsOneWidget);
    expect(find.text('对话失败：服务暂时不可用'), findsOneWidget);
    expect(client.createTaskCalls, isEmpty);
    expect(client.streamCalls, hasLength(1));

    // 等错误 SnackBar 消失后输入框与发送键不再被遮挡；
    // _sending 已恢复：换一条消息可以再次发送
    await tester.pump(const Duration(seconds: 5));
    await tester.pump(const Duration(seconds: 5));
    await tester.pump(const Duration(milliseconds: 300));
    client
      ..streamError = null
      ..deltas = const <String>['恢复成功'];
    await _sendText(tester, '第二次');
    expect(client.streamCalls, hasLength(2));
    expect(find.text('恢复成功'), findsOneWidget);
  });

  testWidgets('流结束后按服务端 message_id 归并，本地占位不重复显示', (
    WidgetTester tester,
  ) async {
    final _StreamClient client = _StreamClient(
      deltas: <String>['服务端', '回复'],
      persistOnDone: true,
    );
    await _pump(tester, client);

    await _sendText(tester, '问一句');
    expect(find.text('服务端回复'), findsOneWidget);
    expect(find.text('问一句'), findsOneWidget);
    expect(client.persistedMessages, hasLength(2));
  });
}