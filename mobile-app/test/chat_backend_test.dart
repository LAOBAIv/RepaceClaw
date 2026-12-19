import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/feature_models.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

const DeviceInfo _device = DeviceInfo(
  deviceId: 'dev-cloud',
  displayName: '云电脑',
  kind: 'cloud',
  os: 'linux',
  capabilities: <String>['shell'],
  status: 'online',
);

/// 假渠道：任务可下发、事件流由测试逐条推进、终态可注入。
class _ChatClient extends ApiClient {
  _ChatClient({super.token}) : super(baseUrl: 'https://example.test');

  final List<Map<String, dynamic>> createCalls = <Map<String, dynamic>>[];
  final List<Map<String, dynamic>> updateCalls = <Map<String, dynamic>>[];
  final List<String> cancelCalls = <String>[];

  /// 任务终态：`fetchTask` 从这里取，模拟服务端最终结果。
  final Map<String, TaskRecord> finals = <String, TaskRecord>{};

  /// 每条任务一条可推事件流。
  final Map<String, StreamController<TaskEvent>> _pumps =
      <String, StreamController<TaskEvent>>{};

  int _seq = 0;

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    return parseSessionList(<String, dynamic>{
      'sessions': <Map<String, dynamic>>[
        <String, dynamic>{
          'id': 's-main',
          'parent_id': null,
          'workspace_id': 'ws-1',
          'title': '主会话甲',
          'status': 'running',
          'created_at': '2026-12-15T09:00:00+0800',
          'updated_at': '2026-12-15T09:30:00+0800',
        },
        <String, dynamic>{
          'id': 's-child',
          'parent_id': 's-main',
          'workspace_id': 'ws-1',
          'title': '子会话乙',
          'status': 'running',
          'created_at': '2026-12-15T09:10:00+0800',
          'updated_at': '2026-12-15T09:20:00+0800',
        },
      ],
    });
  }

  @override
  Future<SessionNode> updateSession(
    String id, {
    String? title,
    String? parentId,
    bool clearParent = false,
    String? status,
  }) async {
    updateCalls.add(<String, dynamic>{
      'id': id,
      'status': status,
      'title': title,
      'parent_id': parentId,
      'clear_parent': clearParent,
    });
    return SessionNode(
      sessionId: id,
      title: title ?? '会话',
      status: status ?? 'running',
      updatedAt: '2026-12-15T09:40:00+0800',
    );
  }

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[_device];

  /// 已下发的任务（`fetchTasks` 回吐，模拟服务端任务列表）。
  final List<TaskRecord> created = <TaskRecord>[];

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async {
    // 假渠道只回吐本轮建过的任务；真实接口按 session_id 过滤
    return List<TaskRecord>.of(created);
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
    createCalls.add(<String, dynamic>{
      'instruction': instruction,
      'session_id': sessionId,
      'device_id': deviceId,
      'model': model,
      'reasoning_effort': reasoningEffort,
    });
    _seq += 1;
    final TaskRecord task = TaskRecord(
      taskId: 't-$_seq',
      sessionId: sessionId,
      status: 'submitted',
      deviceId: deviceId,
      instruction: instruction,
      createdAt: '2026-12-15T09:31:00+0800',
      startedAt: '2026-12-15T09:31:01+0800',
    );
    created.add(task);
    return task;
  }

  @override
  Future<TaskRecord> fetchTask(String taskId) async {
    final TaskRecord? done = finals[taskId];
    if (done == null) {
      throw ApiException('任务不存在', statusCode: 404);
    }
    return done;
  }

  @override
  Future<String> cancelTask(String taskId) async {
    cancelCalls.add(taskId);
    return 'canceled';
  }

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) {
    return _pumps
        .putIfAbsent(
          taskId,
          () => StreamController<TaskEvent>.broadcast(),
        )
        .stream;
  }

  @override
  Future<List<DataObjectInfo>> fetchSessionFiles(String sessionId) async {
    return const <DataObjectInfo>[];
  }

  /// 对话增量轮询走假渠道：不发真实 HTTP，避免测试结束时留下悬挂定时器。
  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => const <ChatMessage>[];

  /// 往某条任务的事件流推一条事件。
  void push(String taskId, TaskEvent event) {
    _pumps
        .putIfAbsent(
          taskId,
          () => StreamController<TaskEvent>.broadcast(),
        )
        .add(event);
  }
}

TaskEvent _event(String name, {Map<String, dynamic> payload = const <String, dynamic>{}}) {
  return TaskEvent(event: name, data: '', payload: payload);
}

Future<void> _pump(WidgetTester tester, ApiClient client) async {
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
  await tester.pump(const Duration(milliseconds: 320));
}

Future<void> _openDrawer(WidgetTester tester) async {
  await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 320));
}

Future<void> _tapSession(WidgetTester tester, String id) async {
  await _openDrawer(tester);
  await tester.tap(find.byKey(ValueKey<String>('session-$id')));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
}

Future<void> _send(WidgetTester tester, String text) async {
  await tester.enterText(
    find.byKey(const ValueKey<String>('composer-input')),
    '/run $text',
  );
  await tester.pump();
  // 输入区已去掉执行次按钮；/run 前缀走主发送键下发任务
  await tester.tap(find.byKey(const ValueKey<String>('composer-send')));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 120));
}

void main() {
  testWidgets('发送时按当前会话下发任务，带 session_id 与设备', (WidgetTester tester) async {
    final _ChatClient client = _ChatClient(token: 'test-token');
    await _pump(tester, client);
    await _tapSession(tester, 's-child');

    await _send(tester, '把构建产物整理一下');

    expect(client.createCalls, hasLength(1));
    expect(client.createCalls.single['instruction'], '把构建产物整理一下');
    expect(client.createCalls.single['session_id'], 's-child');
    expect(client.createCalls.single['device_id'], isNotNull);
    // 下发后该会话进 running，并同步给服务端
    expect(
      client.updateCalls.any(
        (Map<String, dynamic> c) => c['id'] == 's-child' && c['status'] == 'running',
      ),
      isTrue,
    );
    expect(find.text('把构建产物整理一下'), findsOneWidget);
  });

  testWidgets('两路 SSE 按会话分发：各看各的进度，切会话不串台', (WidgetTester tester) async {
    final _ChatClient client = _ChatClient(token: 'test-token');
    await _pump(tester, client);

    await _tapSession(tester, 's-main');
    await _send(tester, '跑主会话的活');
    await _tapSession(tester, 's-child');
    await _send(tester, '跑子会话的活');

    expect(client.createCalls, hasLength(2));
    expect(client.createCalls[0]['session_id'], 's-main');
    expect(client.createCalls[1]['session_id'], 's-child');

    client.push('t-1', _event('tool_call', payload: <String, dynamic>{'tool': '终端甲'}));
    client.push('t-2', _event('tool_call', payload: <String, dynamic>{'tool': '浏览器乙'}));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 60));

    // 当前在子会话：只看到子会话的事件
    expect(find.textContaining('浏览器乙'), findsOneWidget);
    expect(find.textContaining('终端甲'), findsNothing);

    await _tapSession(tester, 's-main');
    expect(find.textContaining('终端甲'), findsOneWidget);
    expect(find.textContaining('浏览器乙'), findsNothing);
  });

  testWidgets('任务 done 后展示 stdout，会话留在进行中并隐藏运行中指示', (
    WidgetTester tester,
  ) async {
    final _ChatClient client = _ChatClient(token: 'test-token');
    await _pump(tester, client);
    await _tapSession(tester, 's-main');
    await _send(tester, '打包并回报产物路径');

    client.finals['t-1'] = TaskRecord(
      taskId: 't-1',
      sessionId: 's-main',
      status: 'done',
      instruction: '打包并回报产物路径',
      result: '{"stdout":"构建完成，产物在 build/app/outputs"}',
      createdAt: '2026-12-15T09:31:00+0800',
      startedAt: '2026-12-15T09:31:01+0800',
      endedAt: '2026-12-15T09:31:47+0800',
    );
    client.push('t-1', _event('done'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 120));

    expect(find.textContaining('构建完成，产物在 build/app/outputs'), findsOneWidget);
    expect(
      client.updateCalls.any(
        (Map<String, dynamic> c) => c['id'] == 's-main' && c['status'] == 'done',
      ),
      isTrue,
    );

    // 抽屉三分类按 pinned / archived 分组：任务结束不再出现旧「已完成」分组
    await _openDrawer(tester);
    expect(find.text('已完成'), findsNothing);
    expect(find.text('进行中'), findsOneWidget);
    expect(find.byKey(const ValueKey<String>('session-s-main')), findsOneWidget);
    expect(
      find.byKey(const ValueKey<String>('session-s-main-running')),
      findsNothing,
    );
    expect(
      tester.getTopLeft(find.byKey(const ValueKey<String>('session-s-main'))).dy,
      greaterThan(tester.getTopLeft(find.text('进行中')).dy),
    );
  });

  testWidgets('任务失败把服务端错误写进回复区，不静默', (WidgetTester tester) async {
    final _ChatClient client = _ChatClient(token: 'test-token');
    await _pump(tester, client);
    await _tapSession(tester, 's-main');
    await _send(tester, '删掉只读目录');

    client.finals['t-1'] = TaskRecord(
      taskId: 't-1',
      sessionId: 's-main',
      status: 'failed',
      instruction: '删掉只读目录',
      result: '{"error":"权限不足：目标目录不可写"}',
      createdAt: '2026-12-15T09:31:00+0800',
      startedAt: '2026-12-15T09:31:01+0800',
      endedAt: '2026-12-15T09:31:09+0800',
    );
    client.push('t-1', _event('error'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 120));

    expect(find.textContaining('权限不足：目标目录不可写'), findsOneWidget);
    expect(find.textContaining('任务失败'), findsOneWidget);
  });

  testWidgets('停止只停当前会话的任务，另一会话继续跑', (WidgetTester tester) async {
    final _ChatClient client = _ChatClient(token: 'test-token');
    await _pump(tester, client);

    await _tapSession(tester, 's-main');
    await _send(tester, '主会话的活');
    await _tapSession(tester, 's-child');
    await _send(tester, '子会话的活');

    // 停在子会话上：只撤 t-2
    await tester.tap(find.byKey(const ValueKey<String>('composer-send')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200));

    expect(client.cancelCalls, <String>['t-2']);

    // 主会话那条流没被动，仍能收到事件
    client.push('t-1', _event('observation', payload: <String, dynamic>{'step': '继续'}));
    await tester.pump();
    await _tapSession(tester, 's-main');
    expect(find.textContaining('继续执行'), findsOneWidget);
  });
}
