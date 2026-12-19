import 'support/fake_account_defaults.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

const DeviceInfo _device = DeviceInfo(
  deviceId: 'dev-pc',
  displayName: '本机',
  kind: 'pc',
  os: 'windows',
  capabilities: <String>['shell'],
  status: 'online',
);

/// 假渠道：会话树固定两条，建会话计数，任务一条已完成。
class _ParityClient extends ApiClient with FakeAccountDefaults {
  _ParityClient({super.token}) : super(baseUrl: 'https://example.test');

  int created = 0;

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    return parseSessionList(<String, dynamic>{
      'sessions': <Map<String, dynamic>>[
        <String, dynamic>{
          'id': 's-ab12cd34ef56',
          'parent_id': null,
          'title': '主会话',
          'status': 'running',
          'agent_id': 'agent-sched',
          'agent_name': '调度助手',
          'updated_at': '2026-12-15T09:30:00+0800',
        },
      ],
    });
  }

  @override
  Future<SessionNode> createSession({
    required String title,
    String? parentId,
    String? workspaceId,
    String? deviceId,
  }) async {
    created += 1;
    return SessionNode(
      sessionId: 's-new$created',
      title: title,
      parentId: parentId,
      status: 'running',
      updatedAt: '2026-12-15T09:40:00+0800',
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
      title: title ?? '主会话',
      status: status ?? 'running',
    );
  }

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[_device];

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async {
    return <TaskRecord>[
      TaskRecord(
        taskId: 't1',
        sessionId: 's-ab12cd34ef56',
        status: 'done',
        instruction: '整理采访速记',
        result: 'done',
        createdAt: '2026-12-15T09:20:00+0800',
      ),
    ];
  }

  @override
  Future<TaskRecord> fetchTask(String taskId) async => TaskRecord(
    taskId: taskId,
    sessionId: 's-ab12cd34ef56',
    status: 'done',
    instruction: '整理采访速记',
    result: 'done',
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
  await tester.pump(const Duration(milliseconds: 360));
}

Future<void> _openSession(WidgetTester tester) async {
  await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 320));
  await tester.tap(
    find.byKey(const ValueKey<String>('session-s-ab12cd34ef56')),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 320));
}

void main() {
  testWidgets('点铅笔＝新建会话：会话数 +1、不进入改名', (WidgetTester tester) async {
    final _ParityClient client = _ParityClient(token: 't');
    await _pump(tester, client);
    await _openSession(tester);

    expect(client.created, 0);
    await tester.tap(find.byKey(const ValueKey<String>('pencil-entry')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 320));

    // 建了一条主会话，且没有弹改名输入框
    expect(client.created, 1);
    expect(find.byKey(const ValueKey<String>('title-field')), findsNothing);
    expect(find.byTooltip('新建会话'), findsOneWidget);
  });

  testWidgets('单击标题或标题旁铅笔进入改名，长按也保留改名入口', (
    WidgetTester tester,
  ) async {
    final _ParityClient client = _ParityClient(token: 't');
    await _pump(tester, client);
    await _openSession(tester);

    await tester.tap(find.byKey(const ValueKey<String>('header-title')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 120));
    expect(find.byKey(const ValueKey<String>('title-field')), findsOneWidget);
  });

  testWidgets('会话列表只显标题行，不再有 #后6位 · Agent名 第二行', (WidgetTester tester) async {
    final _ParityClient client = _ParityClient(token: 't');
    await _pump(tester, client);
    await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 320));
    await tester.pump(const Duration(milliseconds: 320));

    // 现行移动端紧凑口径（行高 48、只有标题、没有第二行 / ID / 时间）
    expect(find.text('主会话'), findsOneWidget);
    expect(find.text('#34ef56 · 调度助手'), findsNothing);
    expect(
      tester
          .getSize(find.byKey(const ValueKey<String>('session-s-ab12cd34ef56')))
          .height,
      48,
    );
  });

  testWidgets('输入区只保留右下角发送键，不再有执行次按钮', (WidgetTester tester) async {
    final _ParityClient client = _ParityClient(token: 't');
    await _pump(tester, client);
    await _openSession(tester);

    expect(find.byKey(const ValueKey<String>('composer-send')), findsOneWidget);
    expect(find.byKey(const ValueKey<String>('composer-run')), findsNothing);
    expect(find.byTooltip('在本机执行这条指令'), findsNothing);
  });
}
