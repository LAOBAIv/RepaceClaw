import 'support/fake_account_defaults.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:mobile_app/widgets/session_drawer.dart';
import 'package:shared_preferences/shared_preferences.dart';

const DeviceInfo _device = DeviceInfo(
  deviceId: 'dev-pc',
  displayName: '本机',
  kind: 'pc',
  os: 'windows',
  capabilities: <String>['shell'],
  status: 'online',
);

class _SidebarClient extends ApiClient with FakeAccountDefaults {
  _SidebarClient({super.token}) : super(baseUrl: 'https://example.test');

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    return parseSessionList(<String, dynamic>{
      'sessions': <Map<String, dynamic>>[
        <String, dynamic>{
          'id': 's-main',
          'parent_id': null,
          'title': '主会话甲',
          'status': 'running',
          'agent_id': 'agent-a',
          'agent_name': '调度助手',
          'updated_at': '2026-12-15T09:30:00+0800',
        },
        <String, dynamic>{
          'id': 's-child',
          'parent_id': 's-main',
          'title': '子会话乙',
          'status': 'done',
          'updated_at': '2026-12-14T09:20:00+0800',
        },
      ],
    });
  }

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[_device];

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async {
    return <TaskRecord>[
      TaskRecord(
        taskId: 't1',
        sessionId: 's-main',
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
    sessionId: 's-main',
    status: 'done',
    instruction: '整理采访速记',
    result: 'done',
  );

  @override
  Future<SessionNode> updateSession(
    String id, {
    String? title,
    String? parentId,
    bool clearParent = false,
    String? status,
  }) async =>
      SessionNode(sessionId: id, title: title ?? '会话', status: status ?? 'done');
}

Future<void> _pumpAndOpenDrawer(WidgetTester tester) async {
  SharedPreferences.setMockInitialValues(<String, Object>{});
  tester.view.physicalSize = const Size(390, 844);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.light(),
      home: ConversationPage(
        client: _SidebarClient(token: 't'),
        onLogout: () async {},
        sessionClock: DateTime(2026, 12, 15, 9, 30),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 320));
}

List<Text> _drawerTexts(WidgetTester tester) {
  return tester
      .widgetList<Text>(
        find.descendant(
          of: find.byType(SessionDrawer),
          matching: find.byType(Text),
        ),
      )
      .toList();
}

void main() {
  testWidgets('抽屉会话行内没有以 # 开头的 ID 文本', (WidgetTester tester) async {
    await _pumpAndOpenDrawer(tester);

    final List<Text> texts = _drawerTexts(tester);
    final Iterable<Text> hits = texts.where(
      (Text t) => (t.data ?? '').trimLeft().startsWith('#'),
    );
    expect(hits, isEmpty, reason: '会话行不得出现 #ID');
    // 顺手确认行还在，不是整块被删掉
    expect(find.byKey(const ValueKey<String>('session-s-main')), findsOneWidget);
  });

  testWidgets('抽屉会话行内没有时间形状的文本', (WidgetTester tester) async {
    await _pumpAndOpenDrawer(tester);

    final RegExp timeLike = RegExp(r'^(\d{2}:\d{2}|\d{2}-\d{2})$');
    final Iterable<Text> hits = _drawerTexts(
      tester,
    ).where((Text t) => timeLike.hasMatch((t.data ?? '').trim()));
    expect(hits, isEmpty, reason: '会话行不得出现 HH:mm 或 MM-DD');
  });

  testWidgets('长按会话行仍有复制会话 ID 与复制 Agent ID', (WidgetTester tester) async {
    await _pumpAndOpenDrawer(tester);

    await tester.longPress(
      find.byKey(const ValueKey<String>('session-s-main')),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 320));

    expect(find.byKey(const ValueKey<String>('session-menu')), findsOneWidget);
    expect(find.text('复制会话 ID'), findsOneWidget);
    expect(find.text('复制 Agent ID'), findsOneWidget);
  });
}
