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

class _OptClient extends ApiClient with FakeAccountDefaults {
  _OptClient() : super(token: 't', baseUrl: 'https://example.test');

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    return const <SessionNode>[
      SessionNode(
        sessionId: 't2',
        title: '豆包工作使用教程',
        status: 'running',
        updatedAt: '2026-12-15T09:30:00+0800',
      ),
      SessionNode(
        sessionId: 'c1',
        parentId: 't2',
        title: '补充嘉宾背景',
        status: 'done',
        updatedAt: '2026-12-15T09:20:00+0800',
      ),
    ];
  }

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async =>
      const <TaskRecord>[];

  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => const <ChatMessage>[];

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) => const Stream<TaskEvent>.empty();
}

Future<void> _pump(
  WidgetTester tester, {
  Size size = const Size(390, 844),
}) async {
  SharedPreferences.setMockInitialValues(<String, Object>{});
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.light(),
      home: ConversationPage(
        client: _OptClient(),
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

void main() {
  testWidgets('抽屉宽度为屏宽 84%，内容不溢出，搜索按钮 40×40 图标 22', (
    WidgetTester tester,
  ) async {
    await _pump(tester);
    await _openDrawer(tester);

    final Finder panel = find.byKey(const ValueKey<String>('session-panel'));
    expect(panel, findsOneWidget);
    expect(tester.getSize(panel).width, closeTo(390 * 0.84, 0.01));

    final Finder search = find.byKey(const ValueKey<String>('nav-search'));
    expect(search, findsOneWidget);
    expect(tester.getSize(search), const Size(40, 40));
    final Icon icon = tester.widget<Icon>(
      find.descendant(of: search, matching: find.byType(Icon)),
    );
    expect(icon.icon, Icons.search);
    expect(icon.size, 22);

    // 标题列仍有足够空间且单行截断，无布局溢出
    expect(find.text('豆包工作使用教程'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('抽屉内没有 X 关闭键；点右侧遮罩仍可关闭', (WidgetTester tester) async {
    await _pump(tester);
    await _openDrawer(tester);

    final Finder panel = find.byKey(const ValueKey<String>('session-panel'));
    expect(panel, findsOneWidget);
    expect(
      find.descendant(of: panel, matching: find.byIcon(Icons.close)),
      findsNothing,
    );
    expect(
      find.descendant(of: panel, matching: find.byIcon(Icons.cancel)),
      findsNothing,
    );

    // 84% 外右侧剩余 16% 为遮罩区，点它关闭抽屉
    await tester.tapAt(const Offset(390 * 0.92, 422));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(panel, findsNothing);
  });
}