import 'support/fake_account_defaults.dart';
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
  deviceId: 'dev-cloud',
  displayName: '云电脑',
  kind: 'cloud',
  os: 'linux',
  capabilities: <String>['shell'],
  status: 'online',
);

/// 假渠道：按 session_id 回吐该会话的任务历史，可指定某次拉取失败。
class _HistoryClient extends ApiClient with FakeAccountDefaults {
  _HistoryClient({super.token}) : super(baseUrl: 'https://example.test');

  /// session_id → 该会话的任务（故意乱序给，页面要按 created_at 排）。
  final Map<String, List<TaskRecord>> bySession = <String, List<TaskRecord>>{};

  /// 非空则这些 session 的 fetchTasks 抛异常，模拟 500 / 断网。
  final Set<String> failSessions = <String>{};

  final List<String> fetchCalls = <String>[];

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
          'id': 's-other',
          'parent_id': null,
          'workspace_id': 'ws-2',
          'title': '另一个会话',
          'status': 'running',
          'created_at': '2026-12-15T09:05:00+0800',
          'updated_at': '2026-12-15T09:05:00+0800',
        },
      ],
    });
  }

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[_device];

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async {
    fetchCalls.add(sessionId);
    if (failSessions.contains(sessionId)) {
      throw ApiException('服务端 500', statusCode: 500);
    }
    return bySession[sessionId] ?? const <TaskRecord>[];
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
      title: title ?? '会话',
      status: status ?? 'running',
      updatedAt: '2026-12-15T09:40:00+0800',
    );
  }

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) => const Stream<TaskEvent>.empty();

  /// 对话增量轮询走假渠道：不发真实 HTTP，避免测试结束时留下悬挂定时器。
  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => const <ChatMessage>[];
}

TaskRecord _task(
  String id,
  String sessionId, {
  required String instruction,
  String status = 'completed',
  String? result,
  String createdAt = '2026-12-15T09:10:00+0800',
  String endedAt = '2026-12-15T09:10:06+0800',
}) {
  return TaskRecord(
    taskId: id,
    sessionId: sessionId,
    status: status,
    instruction: instruction,
    result: result,
    createdAt: createdAt,
    startedAt: createdAt,
    endedAt: endedAt,
  );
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
  testWidgets('打开会话按 session_id 拉历史并按时间升序渲染', (WidgetTester tester) async {
    final _HistoryClient client = _HistoryClient(token: 't');
    client.bySession['s-main'] = <TaskRecord>[
      // 故意倒序给，页面要自己按 created_at 排
      _task(
        't-late',
        's-main',
        instruction: '第二步：跑构建',
        status: 'failed',
        result: '{"error":"权限不足：目标目录不可写"}',
        createdAt: '2026-12-15T09:20:00+0800',
        endedAt: '2026-12-15T09:20:09+0800',
      ),
      _task(
        't-early',
        's-main',
        instruction: '第一步：整理速记',
        result: '{"stdout":"速记已整理到 notes/day.md"}',
        createdAt: '2026-12-15T09:10:00+0800',
      ),
    ];
    await _pump(tester, client);
    await _tapSession(tester, 's-main');

    expect(client.fetchCalls, contains('s-main'));
    // 两条条目都还原出来：用户指令 + 结果 / 服务端错误
    expect(find.text('第一步：整理速记'), findsOneWidget);
    expect(find.textContaining('速记已整理到 notes/day.md'), findsOneWidget);
    expect(find.text('第二步：跑构建'), findsOneWidget);
    expect(find.textContaining('权限不足：目标目录不可写'), findsOneWidget);
    // 升序：先第一步，后第二步
    expect(
      tester.getTopLeft(find.text('第一步：整理速记')).dy,
      lessThan(tester.getTopLeft(find.text('第二步：跑构建')).dy),
    );
  });

  testWidgets('切会话先清空再拉，两个会话的历史不串台', (WidgetTester tester) async {
    final _HistoryClient client = _HistoryClient(token: 't');
    client.bySession['s-main'] = <TaskRecord>[
      _task(
        't-a',
        's-main',
        instruction: '甲会话的活',
        result: '{"stdout":"甲的结果"}',
      ),
    ];
    client.bySession['s-other'] = <TaskRecord>[
      _task(
        't-b',
        's-other',
        instruction: '乙会话的活',
        result: '{"stdout":"乙的结果"}',
      ),
    ];
    await _pump(tester, client);

    await _tapSession(tester, 's-main');
    expect(find.text('甲会话的活'), findsOneWidget);
    expect(find.text('乙会话的活'), findsNothing);

    await _tapSession(tester, 's-other');
    expect(find.text('乙会话的活'), findsOneWidget);
    // 上一个会话的条目必须已经清掉
    expect(find.text('甲会话的活'), findsNothing);
    expect(find.textContaining('甲的结果'), findsNothing);
    expect(client.fetchCalls.where((String id) => id == 's-other'), hasLength(1));
  });

  testWidgets('历史接口失败保留本地条目并给可重试提示', (WidgetTester tester) async {
    final _HistoryClient client = _HistoryClient(token: 't');
    client.bySession['s-main'] = <TaskRecord>[
      _task(
        't-keep',
        's-main',
        instruction: '本地已有的一条',
        result: '{"stdout":"这条要保住"}',
      ),
    ];
    await _pump(tester, client);
    await _tapSession(tester, 's-main');
    expect(find.text('本地已有的一条'), findsOneWidget);

    // 切走再切回，这次接口 500：不能白屏
    client.failSessions.add('s-main');
    await _tapSession(tester, 's-other');
    expect(find.text('本地已有的一条'), findsNothing);
    await _tapSession(tester, 's-main');

    expect(find.text('本地已有的一条'), findsOneWidget);
    expect(find.textContaining('这条要保住'), findsOneWidget);
    expect(find.textContaining('会话历史加载失败'), findsOneWidget);
  });
}
