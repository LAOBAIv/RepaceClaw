import 'support/fake_account_defaults.dart';
import 'dart:async';
import 'dart:convert' show jsonEncode;
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_streams.dart';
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

/// 可推流、可主动关流的假客户端（模拟 onDone 但没有 done 帧的服务端）。
class _PushClient extends ApiClient with FakeAccountDefaults {
  _PushClient() : super(baseUrl: 'https://example.test');

  final Map<String, StreamController<TaskEvent>> controllers =
      <String, StreamController<TaskEvent>>{};

  final List<String> openedTasks = <String>[];
  final List<String?> openedLastIds = <String?>[];

  int get openCount => openedTasks.length;

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) {
    openedTasks.add(taskId);
    openedLastIds.add(lastEventId);
    final StreamController<TaskEvent> controller =
        StreamController<TaskEvent>();
    controllers[taskId] = controller;
    cancelToken?.whenCancel.then((_) {
      if (!controller.isClosed) {
        controller.close();
      }
    });
    return controller.stream;
  }

  void push(String taskId, TaskEvent event) {
    controllers[taskId]?.add(event);
  }

  /// 服务端直接关流（不发 done / error）。
  Future<void> finish(String taskId) async {
    final StreamController<TaskEvent>? c = controllers[taskId];
    if (c != null && !c.isClosed) {
      await c.close();
    }
  }
}

TaskEvent _event(String id, String name) =>
    TaskEvent(id: id, event: name, data: '{}');

/// 历史回放竞态用假渠道：s-main 首次能拿到历史，之后一次可挂起并迟到失败。
class _HistoryRaceClient extends ApiClient with FakeAccountDefaults {
  _HistoryRaceClient() : super(baseUrl: 'https://example.test', token: 't');

  final List<String> fetchCalls = <String>[];

  /// 置 true 后，s-main 的下一次 fetchTasks 会挂起，由测试手动让它失败。
  bool holdNextMain = false;
  Completer<List<TaskRecord>>? mainHold;

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    return parseSessionList(<String, dynamic>{
      'sessions': <Map<String, dynamic>>[
        <String, dynamic>{
          'id': 's-main',
          'parent_id': null,
          'workspace_id': 'ws-1',
          'title': '主会话甲',
          'status': 'done',
          'created_at': '2026-12-15T09:00:00+0800',
          'updated_at': '2026-12-15T09:30:00+0800',
        },
        <String, dynamic>{
          'id': 's-other',
          'parent_id': null,
          'workspace_id': 'ws-2',
          'title': '另一个会话',
          'status': 'done',
          'created_at': '2026-12-15T09:05:00+0800',
          'updated_at': '2026-12-15T09:05:00+0800',
        },
      ],
    });
  }

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[_device];

  @override
  Future<List<ModelOption>> fetchModels() async => kBuiltinModels;

  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => const <ChatMessage>[];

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
      title: title ?? '会话',
      status: status ?? 'done',
      updatedAt: '2026-12-15T09:40:00+0800',
    );
  }

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) => const Stream<TaskEvent>.empty();

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) {
    fetchCalls.add(sessionId);
    if (sessionId == 's-main') {
      if (holdNextMain) {
        holdNextMain = false;
        mainHold = Completer<List<TaskRecord>>();
        return mainHold!.future;
      }
      return Future<List<TaskRecord>>.value(<TaskRecord>[
        const TaskRecord(
          taskId: 't-a',
          sessionId: 's-main',
          status: 'completed',
          instruction: '甲会话的活',
          result: '{"stdout":"甲的结果"}',
          createdAt: '2026-12-15T09:10:00+0800',
          startedAt: '2026-12-15T09:10:00+0800',
          endedAt: '2026-12-15T09:10:06+0800',
        ),
      ]);
    }
    return Future<List<TaskRecord>>.value(<TaskRecord>[
      const TaskRecord(
        taskId: 't-b',
        sessionId: 's-other',
        status: 'completed',
        instruction: '乙会话的活',
        result: '{"stdout":"乙的结果"}',
        createdAt: '2026-12-15T09:12:00+0800',
        startedAt: '2026-12-15T09:12:00+0800',
        endedAt: '2026-12-15T09:12:06+0800',
      ),
    ]);
  }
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
  // 抽屉收起有 260ms 动画，动作在动画结束后才执行
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 120));
}

void main() {
  test('P1-1 fetchChatMessages 走 /api/v1/chat/messages 并带 session_id 与 since', () async {
    // flutter_test 默认把所有 HttpClient 拦成 400；这里放行本机回环，
    // 用真实 HttpServer 记录请求路径与查询参数。
    final HttpOverrides? saved = HttpOverrides.current;
    HttpOverrides.global = null;
    addTearDown(() {
      HttpOverrides.global = saved;
    });
    final List<Uri> seen = <Uri>[];
    final HttpServer server = await HttpServer.bind(
      InternetAddress.loopbackIPv4,
      0,
    );
    addTearDown(() async {
      await server.close(force: true);
    });
    server.listen((HttpRequest req) async {
      seen.add(req.uri);
      req.response.headers.contentType = ContentType.json;
      req.response.write(
        jsonEncode(<String, dynamic>{
          'messages': <Map<String, dynamic>>[
            <String, dynamic>{
              'message_id': 'm2',
              'session_id': 's-1',
              'role': 'assistant',
              'text': '收到',
            },
          ],
        }),
      );
      await req.response.close();
    });

    final ApiClient client = ApiClient(
      baseUrl: 'http://127.0.0.1:${server.port}',
      token: 't',
    );
    final List<ChatMessage> list = await client.fetchChatMessages(
      sessionId: 's-1',
      since: 'm1',
    );

    expect(seen, hasLength(1));
    expect(seen.single.path, '/api/v1/chat/messages');
    expect(seen.single.queryParameters['session_id'], 's-1');
    expect(seen.single.queryParameters['since'], 'm1');
    expect(list, hasLength(1));
    expect(list.single.messageId, 'm2');
    expect(list.single.text, '收到');
  });

  test('P1-2 onDone 没收到 done：自动重连并带 Last-Event-Id 续传', () async {
    final _PushClient client = _PushClient();
    final List<String> notified = <String>[];
    final SessionStreamHub hub = SessionStreamHub(
      client: client,
      onEvent: (String sessionId, TaskEvent event) => notified.add(sessionId),
    );
    addTearDown(hub.disposeAll);

    hub.open('s-done', 't-done');
    client.push('t-done', _event('e1', 'plan'));
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(hub.isRunning('s-done'), isTrue);

    // 服务端直接关流（没有 done 帧）
    await client.finish('t-done');
    await Future<void>.delayed(const Duration(milliseconds: 400));

    expect(client.openCount, 2, reason: 'onDone 未收到 done 必须重连');
    expect(client.openedTasks.last, 't-done');
    expect(client.openedLastIds.last, 'e1', reason: '重连要带 Last-Event-Id 续传');
    expect(hub.eventsOf('s-done').length, 1, reason: '已收事件不重来');
    expect(hub.statusOf('s-done'), 'running');

    // 重连后继续收事件并正常收到 done
    client.push('t-done', _event('e2', 'done'));
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(hub.statusOf('s-done'), 'done');
    await client.finish('t-done');
    await Future<void>.delayed(const Duration(milliseconds: 300));
    expect(client.openCount, 2, reason: '已收到 done 的流关流后不再重连');
  });

  test('P1-2 onDone 重连耗尽：置 failed 并回调 UI 刷新', () async {
    final _PushClient client = _PushClient();
    final List<TaskEvent> events = <TaskEvent>[];
    final SessionStreamHub hub = SessionStreamHub(
      client: client,
      onEvent: (String sessionId, TaskEvent event) => events.add(event),
    );
    addTearDown(hub.disposeAll);

    hub.open('s-x', 't-x');
    // 首连 + 3 次重连（退避 200 / 400 / 600ms）每次都直接关流，不发 done
    const List<int> waits = <int>[350, 500, 750, 60];
    for (final int ms in waits) {
      await client.finish('t-x');
      await Future<void>.delayed(Duration(milliseconds: ms));
    }

    expect(client.openCount, 4, reason: '首连 1 次 + 最多重连 3 次');
    expect(hub.statusOf('s-x'), 'failed');
    expect(hub.isRunning('s-x'), isFalse);
    final List<TaskEvent> errors =
        events.where((TaskEvent e) => e.event == 'error').toList();
    expect(errors, hasLength(1), reason: '重连耗尽要回调 UI 刷新');
    expect(errors.single.payload['reason'], 'stream_reconnect_exhausted');
  });

  testWidgets('P1-4 切会话后旧会话迟到的失败不回写当前会话', (WidgetTester tester) async {
    final _HistoryRaceClient client = _HistoryRaceClient();
    await _pump(tester, client);

    // 1) 先看 s-main，拿到并缓存它自己的历史
    await _tapSession(tester, 's-main');
    expect(find.text('甲会话的活'), findsOneWidget);

    // 2) 再切回 s-main：这次 fetchTasks 挂起
    client.holdNextMain = true;
    await _tapSession(tester, 's-main');
    await tester.pump();
    expect(client.mainHold, isNotNull);

    // 3) 挂起期间切到 s-other，s-other 正常出历史
    await _tapSession(tester, 's-other');
    expect(find.text('乙会话的活'), findsOneWidget);
    expect(find.text('甲会话的活'), findsNothing);

    // 4) 旧会话 s-main 的请求迟到失败
    client.mainHold!.completeError(
      ApiException('服务端 500', statusCode: 500),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 60));

    // 当前视图仍是 s-other：不能被 s-main 的缓存条目覆盖
    expect(find.text('乙会话的活'), findsOneWidget);
    expect(find.textContaining('乙的结果'), findsOneWidget);
    expect(find.text('甲会话的活'), findsNothing);
    expect(find.textContaining('甲的结果'), findsNothing);
    expect(find.textContaining('会话历史加载失败'), findsOneWidget);

    // 5) 重试仍指向原会话 s-main，而不是当前活跃的 s-other
    final int mainCallsBefore =
        client.fetchCalls.where((String id) => id == 's-main').length;
    final int otherCallsBefore =
        client.fetchCalls.where((String id) => id == 's-other').length;
    final Finder retryAction = find.byType(SnackBarAction);
    expect(retryAction, findsOneWidget);
    tester.widget<SnackBarAction>(retryAction).onPressed();
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 60));
    expect(
      client.fetchCalls.where((String id) => id == 's-main').length,
      mainCallsBefore + 1,
    );
    expect(
      client.fetchCalls.where((String id) => id == 's-other').length,
      otherCallsBefore,
    );
    // 旧会话重试也不能清掉当前正在看的 s-other 会话内容
    expect(find.text('乙会话的活'), findsOneWidget);
    expect(find.text('甲会话的活'), findsNothing);
  });
}