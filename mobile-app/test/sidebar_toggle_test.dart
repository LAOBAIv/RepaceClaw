import 'support/fake_account_defaults.dart';
import 'package:flutter/rendering.dart' show SemanticsNode;
import 'package:flutter/services.dart' show LogicalKeyboardKey;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:mobile_app/widgets/session_drawer.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// 父子会话样例：t2（进行中，挂 c1）与 t1（已完成，无子会话）。
List<SessionNode> _sample() => <SessionNode>[
  const SessionNode(
    sessionId: 't2',
    title: '主会话甲',
    status: 'running',
    updatedAt: '2026-12-15T09:30:00+0800',
  ),
  const SessionNode(
    sessionId: 'c1',
    parentId: 't2',
    title: '子会话乙',
    status: 'done',
    updatedAt: '2026-12-15T09:20:00+0800',
  ),
  const SessionNode(
    sessionId: 't1',
    title: '主会话丙',
    status: 'done',
    updatedAt: '2026-12-15T09:10:00+0800',
  ),
];

Future<void> _pumpDrawer(
  WidgetTester tester, {
  required List<String> opened,
  required List<String> toggled,
  Set<String> collapsed = const <String>{},
  String? currentId,
}) async {
  tester.view.physicalSize = const Size(390, 844);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.light(),
      home: Scaffold(
        body: Align(
          alignment: Alignment.centerLeft,
          child: SizedBox(
            width: 320,
            height: 844,
            child: SessionDrawer(
              sessions: _sample(),
              currentId: currentId,
              collapsed: collapsed,
              onOpenSession: opened.add,
              onToggle: toggled.add,
              onNewSub: (String _) {},
              onPromote: (String _) {},
              onNewChat: () {},
              onNav: (String _) {},
              onPinTap: () {},
              onRefresh: () async {},
              onMenu: (String _) {},
              now: DateTime(2026, 12, 15, 9, 30),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.pump();
}

Finder _toggleIn(String rowId) => find.descendant(
  of: find.byKey(ValueKey<String>('session-$rowId')),
  matching: find.byKey(const ValueKey<String>('session-toggle')),
);

void main() {
  testWidgets('标题前折叠图标：40×40 热区、在标题左侧且垂直居中', (WidgetTester tester) async {
    final List<String> opened = <String>[];
    final List<String> toggled = <String>[];
    await _pumpDrawer(tester, opened: opened, toggled: toggled);

    final Finder toggle = _toggleIn('t2');
    expect(toggle, findsOneWidget);
    expect(
      find.descendant(
        of: toggle,
        matching: find.byIcon(Icons.keyboard_arrow_down),
      ),
      findsOneWidget,
      reason: '展开态主会话标题前应显示向下的折叠箭头',
    );

    final Size size = tester.getSize(toggle);
    expect(size.width, inInclusiveRange(36, 44));
    expect(size.height, inInclusiveRange(36, 44));
    expect(size, const Size(40, 40));

    final double toggleDx = tester.getTopLeft(toggle).dx;
    final double titleDx = tester.getTopLeft(find.text('主会话甲')).dx;
    expect(toggleDx, lessThan(titleDx), reason: '图标应在标题文字左侧');

    // 图标与标题垂直居中对齐（同一行中线）
    expect(
      tester.getCenter(toggle).dy,
      closeTo(tester.getCenter(find.text('主会话甲')).dy, 1.5),
    );

    // 无子会话的主会话保留图标槽（灰色箭头），标题区仍然可点进会话
    expect(_toggleIn('t1'), findsOneWidget);
    expect(
      tester.getTopLeft(_toggleIn('t1')).dx,
      toggleDx,
      reason: '所有主会话标题列左缘对齐',
    );
  });

  testWidgets('点标题前图标只切换折叠、不进入会话', (WidgetTester tester) async {
    final List<String> opened = <String>[];
    final List<String> toggled = <String>[];
    await _pumpDrawer(tester, opened: opened, toggled: toggled);

    expect(find.byKey(const ValueKey<String>('session-c1')), findsOneWidget);
    await tester.tap(_toggleIn('t2'));
    await tester.pump();

    expect(toggled, <String>['t2']);
    expect(opened, isEmpty, reason: '点图标不得触发 onOpenSession');
  });

  testWidgets('点标题文字进入会话、不触发折叠', (WidgetTester tester) async {
    final List<String> opened = <String>[];
    final List<String> toggled = <String>[];
    await _pumpDrawer(tester, opened: opened, toggled: toggled);

    await tester.tap(find.byKey(const ValueKey<String>('session-t2-title')));
    await tester.pump();

    expect(opened, <String>['t2']);
    expect(toggled, isEmpty, reason: '点标题不得触发展开/收起');
    expect(
      find.byKey(const ValueKey<String>('session-c1')),
      findsOneWidget,
      reason: '点标题不改变折叠态',
    );
  });

  testWidgets('折叠态标题前图标朝右，点它只展开不进入会话', (WidgetTester tester) async {
    final List<String> opened = <String>[];
    final List<String> toggled = <String>[];
    await _pumpDrawer(
      tester,
      opened: opened,
      toggled: toggled,
      collapsed: const <String>{'t2'},
      currentId: 't1',
    );

    expect(find.byKey(const ValueKey<String>('session-c1')), findsNothing);
    expect(
      find.descendant(
        of: _toggleIn('t2'),
        matching: find.byIcon(Icons.keyboard_arrow_right),
      ),
      findsOneWidget,
    );

    await tester.tap(_toggleIn('t2'));
    await tester.pump();
    expect(toggled, <String>['t2']);
    expect(opened, isEmpty);
  });

  testWidgets('键盘可达：图标 Enter/Space 只折叠；标题 Enter 进入会话；button 语义', (
    WidgetTester tester,
  ) async {
    final handle = tester.ensureSemantics();
    final List<String> opened = <String>[];
    final List<String> toggled = <String>[];
    await _pumpDrawer(tester, opened: opened, toggled: toggled);

    final Finder toggle = _toggleIn('t2');
    // 图标触发点：聚焦后 Enter / Space 激活，且不触发行切换
    final FocusNode toggleFocus = Focus.of(
      tester.element(
        find.descendant(of: toggle, matching: find.byType(Icon)).first,
      ),
    );
    toggleFocus.requestFocus();
    await tester.pump();
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    expect(toggled, <String>['t2']);
    expect(opened, isEmpty);

    await tester.sendKeyEvent(LogicalKeyboardKey.space);
    await tester.pump();
    expect(toggled, <String>['t2', 't2']);
    expect(opened, isEmpty);

    // 标题区：聚焦后 Enter 进入会话，不触发折叠
    final FocusNode titleFocus = Focus.of(
      tester.element(find.byKey(const ValueKey<String>('session-t2-title'))),
    );
    titleFocus.requestFocus();
    await tester.pump();
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    expect(opened, <String>['t2']);
    expect(toggled, <String>['t2', 't2']);

    // 语义：两个触发点都是 button，标题当前为选中
    final SemanticsNode toggleSem = tester.getSemantics(toggle);
    expect(toggleSem, isSemantics(isButton: true));
    final SemanticsNode titleSem = tester.getSemantics(
      find.byKey(const ValueKey<String>('session-t2-title')),
    );
    expect(titleSem, isSemantics(isButton: true));
    handle.dispose();
  });

  group('ConversationPage 集成', () {
    testWidgets('点标题进会话；点图标只折叠子会话、不切当前会话，折叠态落盘', (
      WidgetTester tester,
    ) async {
      SharedPreferences.setMockInitialValues(<String, Object>{});
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light(),
          home: ConversationPage(
            client: _ToggleClient(token: 't'),
            onLogout: () async {},
            sessionClock: DateTime(2026, 12, 15, 9, 30),
          ),
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 360));

      Future<void> openDrawer() async {
        await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 320));
        await tester.pump(const Duration(milliseconds: 320));
      }

      await openDrawer();
      expect(find.byKey(const ValueKey<String>('session-c1')), findsOneWidget);

      // 点主会话标题：进入会话，抽屉收起
      await tester.tap(
        find.byKey(const ValueKey<String>('session-t2-title')),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 320));
      await tester.pump(const Duration(milliseconds: 320));
      expect(find.byKey(const ValueKey<String>('session-panel')), findsNothing);

      // 重新开抽屉：点标题没有触发折叠，子会话仍在
      await openDrawer();
      expect(find.byKey(const ValueKey<String>('session-c1')), findsOneWidget);

      // 点标题前图标：只折叠，不跳转会话（抽屉不关闭）
      await tester.tap(_toggleIn('t2'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 320));
      expect(find.byKey(const ValueKey<String>('session-c1')), findsNothing);
      expect(
        find.byKey(const ValueKey<String>('session-panel')),
        findsOneWidget,
        reason: '点折叠图标不得切换/进入会话（切换会收起抽屉）',
      );
      final SharedPreferences prefs = await SharedPreferences.getInstance();
      expect(
        prefs.getStringList(SessionTreeStore.collapsedKey),
        <String>['t2'],
      );

      // 再点展开
      await tester.tap(_toggleIn('t2'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 320));
      expect(find.byKey(const ValueKey<String>('session-c1')), findsOneWidget);
    });
  });
}

class _ToggleClient extends ApiClient with FakeAccountDefaults {
  _ToggleClient({super.token}) : super(baseUrl: 'https://example.test');

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    return parseSessionList(<String, dynamic>{
      'sessions': <Map<String, dynamic>>[
        <String, dynamic>{
          'id': 't2',
          'parent_id': null,
          'title': '主会话甲',
          'status': 'running',
          'agent_id': 'agent-sched',
          'agent_name': '调度助手',
          'updated_at': '2026-12-15T09:30:00+0800',
        },
        <String, dynamic>{
          'id': 'c1',
          'parent_id': 't2',
          'title': '子会话乙',
          'status': 'done',
          'updated_at': '2026-12-15T09:20:00+0800',
        },
      ],
    });
  }

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[
    DeviceInfo(
      deviceId: 'dev-pc',
      displayName: '本机',
      kind: 'pc',
      os: 'windows',
      capabilities: <String>['shell'],
      status: 'online',
    ),
  ];

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async =>
      const <TaskRecord>[];

  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => const <ChatMessage>[];
}