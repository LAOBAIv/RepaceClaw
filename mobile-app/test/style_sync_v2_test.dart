import 'support/fake_account_defaults.dart';
import 'dart:convert';

import 'package:dio/dio.dart';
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
  deviceId: 'dev-cloud',
  displayName: '云电脑',
  kind: 'cloud',
  os: 'linux',
  capabilities: <String>['shell'],
  status: 'online',
);

class _StyleClient extends ApiClient with FakeAccountDefaults {
  _StyleClient() : super(token: 't', baseUrl: 'https://example.test');

  final List<Map<String, dynamic>> createCalls = <Map<String, dynamic>>[];
  int _seq = 0;

  @override
  Future<List<ModelOption>> fetchModels() async {
    throw ApiException('Not Found', statusCode: 404);
  }

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[_device];

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    return parseSessionList(<String, dynamic>{
      'sessions': <Map<String, dynamic>>[
        <String, dynamic>{
          'id': 's-main',
          'parent_id': null,
          'title': '主会话甲',
          'status': 'running',
          'created_at': '2026-12-15T09:00:00+0800',
          'updated_at': '2026-12-15T09:30:00+0800',
        },
        <String, dynamic>{
          'id': 's-other',
          'parent_id': null,
          'title': '另一个会话',
          'status': 'done',
          'created_at': '2026-12-15T09:05:00+0800',
          'updated_at': '2026-12-15T09:10:00+0800',
        },
      ],
    });
  }

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async {
    if (sessionId == 's-main') {
      return <TaskRecord>[
        TaskRecord(
          taskId: 't-run',
          sessionId: 's-main',
          status: 'running',
          instruction: '跑着的任务',
          createdAt: '2026-12-15T09:31:00+0800',
          startedAt: '2026-12-15T09:31:01+0800',
        ),
      ];
    }
    return const <TaskRecord>[];
  }

  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => const <ChatMessage>[];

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
    return TaskRecord(
      taskId: 't-new-$_seq',
      sessionId: sessionId,
      status: 'submitted',
      deviceId: deviceId,
      instruction: instruction,
      createdAt: '2026-12-15T09:32:00+0800',
    );
  }

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) => const Stream<TaskEvent>.empty();

  @override
  Future<String> cancelTask(String taskId) async => 'done';
}

Future<void> _pumpPage(
  WidgetTester tester,
  _StyleClient client, {
  Size size = const Size(390, 844),
  Map<String, Object> seed = const <String, Object>{},
}) async {
  SharedPreferences.setMockInitialValues(seed);
  tester.view.physicalSize = size;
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

Future<void> _closeReasoningSheet(WidgetTester tester) async {
  await tester.tap(find.byKey(const ValueKey<String>('reasoning-sheet-barrier')), warnIfMissed: false);
  await tester.pump();
}

Future<void> _openReasoningSheet(WidgetTester tester) async {
  final Finder direct = find.byKey(const ValueKey<String>('reasoning-entry'));
  if (direct.evaluate().isEmpty) {
    await tester.tap(find.byKey(const ValueKey<String>('composer-more-entry')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('composer-more-option-reasoning')));
    await tester.pump();
  } else {
    await tester.ensureVisible(direct);
    await tester.pump();
    final Finder snack = find.byType(SnackBar);
    if (snack.evaluate().isNotEmpty) {
      ScaffoldMessenger.of(tester.element(snack.first)).removeCurrentSnackBar();
      await tester.pump();
    }
    await tester.tap(direct);
    await tester.pump();
  }
}

Future<void> _openDrawer(WidgetTester tester) async {
  await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 320));
}

Future<void> _tapSession(WidgetTester tester, String id) async {
  await _openDrawer(tester);
  await tester.tap(find.byKey(ValueKey<String>('session-$id-title')));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 120));
}

List<SessionNode> _drawerSessions() => const <SessionNode>[
  SessionNode(
    sessionId: 's-main',
    title: '主会话甲',
    status: 'running',
    updatedAt: '2026-12-15T09:30:00+0800',
  ),
  SessionNode(
    sessionId: 'c1',
    parentId: 's-main',
    title: '子会话乙',
    status: 'done',
    updatedAt: '2026-12-15T09:20:00+0800',
  ),
  SessionNode(
    sessionId: 's-other',
    title: '另一个会话',
    status: 'done',
    updatedAt: '2026-12-15T09:10:00+0800',
  ),
];

Future<void> _pumpDrawer(WidgetTester tester, {String? currentId}) async {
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
              sessions: _drawerSessions(),
              currentId: currentId,
              collapsed: const <String>{},
              onOpenSession: (String _) {},
              onToggle: (String _) {},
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
  await tester.pump(const Duration(milliseconds: 100));
}

void main() {
  group('输入区第二版样式', () {
    testWidgets('三 chip 左对齐不换行，390/400 宽不溢出，状态文案已移除', (
      WidgetTester tester,
    ) async {
      final _StyleClient client = _StyleClient();
      await _pumpPage(tester, client);

      expect(find.text('在线，可直接接收任务'), findsNothing);
      expect(find.text('没有在线设备，请先在设备上登录'), findsNothing);
      expect(find.byKey(const ValueKey<String>('device-entry')), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('model-entry')), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('composer-more-entry')), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey<String>('composer-more-entry')));
      await tester.pump();
      expect(
        find.byKey(const ValueKey<String>('composer-more-option-reasoning')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('composer-more-option-skills')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('composer-more-option-plugins')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('composer-more-option-files')),
        findsOneWidget,
      );
      await tester.tap(find.byKey(const ValueKey<String>('composer-more-close')));
      await tester.pump();
      expect(tester.takeException(), isNull);

      final Rect row390 = tester.getRect(
        find.byKey(const ValueKey<String>('composer-chip-row')),
      );
      expect(row390.right, lessThanOrEqualTo(390));
      final double d390 = tester
          .getSize(find.byKey(const ValueKey<String>('device-entry')))
          .width;
      expect(d390, lessThan(screenWidth390));

      // 400 宽同样不溢出
      tester.view.physicalSize = const Size(400, 787);
      await tester.pump();
      expect(tester.takeException(), isNull);
      final Rect row400 = tester.getRect(
        find.byKey(const ValueKey<String>('composer-chip-row')),
      );
      expect(row400.right, lessThanOrEqualTo(400));
      final double d400 = tester
          .getSize(find.byKey(const ValueKey<String>('device-entry')))
          .width;
      expect(d400, greaterThanOrEqualTo(d390));
      await tester.pump(const Duration(milliseconds: 100));
    });

    testWidgets('输入卡去外阴影、28px 圆角、极细描边、最多 6 行', (
      WidgetTester tester,
    ) async {
      final _StyleClient client = _StyleClient();
      await _pumpPage(tester, client);

      final Finder card = find.byWidgetPredicate((Widget w) {
        if (w is! Container) {
          return false;
        }
        final Decoration? deco = w.decoration;
        return deco is BoxDecoration &&
            deco.borderRadius == BorderRadius.circular(28);
      });
      expect(card, findsOneWidget);
      final BoxDecoration deco =
          (tester.widget<Container>(card)).decoration! as BoxDecoration;
      expect(deco.color, AppColors.surface);
      expect(deco.boxShadow, isNull);
      expect(deco.border, isNotNull);
      final Border border = deco.border! as Border;
      expect(border.top.color, AppColors.line);
      expect(border.top.width, 1.0);

      final TextField field = tester.widget<TextField>(
        find.byKey(const ValueKey<String>('composer-input')),
      );
      expect(field.minLines, 1);
      expect(field.maxLines, 6);
      expect(field.style?.fontSize, 16);
      expect(field.style?.height, closeTo(1.625, 0.001));

      // 长文本进入内部滚动，不撑破布局
      await tester.enterText(
        find.byKey(const ValueKey<String>('composer-input')),
        '第一行\n第二行\n第三行\n第四行\n第五行\n第六行\n第七行\n第八行',
      );
      await tester.pump();
      expect(tester.takeException(), isNull);
      final Size cardSize = tester.getSize(card);
      expect(cardSize.height, lessThan(220));
    });

    testWidgets('发送键：空闲为圆形白色上箭头，运行中为同尺寸圆形白色圆角方块', (
      WidgetTester tester,
    ) async {
      final _StyleClient client = _StyleClient();
      await _pumpPage(tester, client);

      // 空内容：禁用样式（surfaceSunken + text3 箭头）
      final Finder send = find.byKey(const ValueKey<String>('composer-send'));
      expect(tester.getSize(send), const Size(34, 34));
      Icon arrow = tester.widget<Icon>(
        find.descendant(of: send, matching: find.byType(Icon)),
      );
      expect(arrow.icon, Icons.arrow_upward);
      expect(arrow.color, AppColors.text3);

      // 有内容：accent 圆形 + 白色上箭头
      await tester.enterText(
        find.byKey(const ValueKey<String>('composer-input')),
        '你好',
      );
      await tester.pump();
      arrow = tester.widget<Icon>(
        find.descendant(of: send, matching: find.byType(Icon)),
      );
      expect(arrow.color, AppColors.accentFg);
      Container circle = tester.widget<Container>(
        find.descendant(of: send, matching: find.byType(Container)).first,
      );
      expect((circle.decoration! as BoxDecoration).shape, BoxShape.circle);

      // 运行中（打开带 running 任务的会话）：同尺寸圆形 + 白色圆角方块
      await _tapSession(tester, 's-main');
      expect(find.byKey(const ValueKey<String>('composer-send')), findsOneWidget);
      expect(tester.getSize(send), const Size(34, 34));
      final Finder stop = find.byKey(
        const ValueKey<String>('composer-stop-glyph'),
      );
      expect(stop, findsOneWidget);
      expect(tester.getSize(stop), const Size(10, 10));
      final Container glyph = tester.widget<Container>(stop);
      expect((glyph.decoration! as BoxDecoration).color, AppColors.accentFg);
      circle = tester.widget<Container>(
        find.descendant(of: send, matching: find.byType(Container)).first,
      );
      expect((circle.decoration! as BoxDecoration).color, AppColors.accent);
      expect((circle.decoration! as BoxDecoration).shape, BoxShape.circle);
      expect(find.byIcon(Icons.stop_rounded), findsNothing);
    });
  });

  group('推理强度', () {
    testWidgets('默认中、弹层三档、选高后按会话记忆并随下发携带 reasoning_effort', (
      WidgetTester tester,
    ) async {
      final _StyleClient client = _StyleClient();
      await _pumpPage(tester, client);

      await _openReasoningSheet(tester);
      expect(find.byKey(const ValueKey<String>('reasoning-sheet')), findsOneWidget);
      for (final String wire in <String>['low', 'medium', 'high']) {
        expect(
          find.byKey(ValueKey<String>('reasoning-row-$wire')),
          findsOneWidget,
        );
      }
      expect(
        find.byKey(const ValueKey<String>('reasoning-check-medium')),
        findsOneWidget,
      );

      await tester.tap(find.byKey(const ValueKey<String>('reasoning-row-high')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 120));
      expect(find.byKey(const ValueKey<String>('reasoning-sheet')), findsNothing);
      await _openReasoningSheet(tester);
      expect(find.byKey(const ValueKey<String>('reasoning-check-high')), findsOneWidget);
      await _closeReasoningSheet(tester);

      final SharedPreferences prefs = await SharedPreferences.getInstance();
      final Map<String, dynamic> saved =
          jsonDecode(prefs.getString('repace_reasoning_v1')!) as Map<String, dynamic>;
      expect(saved['default'], 'high');

      await tester.enterText(
        find.byKey(const ValueKey<String>('composer-input')),
        '/run 带推理强度下发',
      );
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey<String>('composer-send')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 120));
      expect(client.createCalls, hasLength(1));
      expect(client.createCalls.single['reasoning_effort'], 'high');
    });

    testWidgets('按会话记忆：切换会话不串，切回恢复所选', (WidgetTester tester) async {
      final _StyleClient client = _StyleClient();
      await _pumpPage(tester, client);

      await _tapSession(tester, 's-main');
      await _openReasoningSheet(tester);
      await tester.tap(find.byKey(const ValueKey<String>('reasoning-row-high')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 120));
      await _openReasoningSheet(tester);
      expect(find.byKey(const ValueKey<String>('reasoning-check-high')), findsOneWidget);
      await _closeReasoningSheet(tester);

      // 切到另一个会话：仍是默认中
      await _tapSession(tester, 's-other');
      await _openReasoningSheet(tester);
      expect(find.byKey(const ValueKey<String>('reasoning-check-medium')), findsOneWidget);
      await _closeReasoningSheet(tester);

      final SharedPreferences prefs = await SharedPreferences.getInstance();
      final Map<String, dynamic> saved =
          jsonDecode(prefs.getString('repace_reasoning_v1')!) as Map<String, dynamic>;
      expect(saved['s-main'], 'high');
      expect(saved.containsKey('s-other'), isFalse);

      // 切回主会话：恢复高
      await _tapSession(tester, 's-main');
      await _openReasoningSheet(tester);
      expect(find.byKey(const ValueKey<String>('reasoning-check-high')), findsOneWidget);
      await _closeReasoningSheet(tester);
    });
  });

  group('顶部图标', () {
    testWidgets('panel-entry 为 22×22 侧栏图标（圆角方框 + 左竖条），不再是三点', (
      WidgetTester tester,
    ) async {
      final _StyleClient client = _StyleClient();
      await _pumpPage(tester, client);
      await _tapSession(tester, 's-main');

      final Finder entry = find.byKey(const ValueKey<String>('panel-entry'));
      expect(entry, findsOneWidget);
      final Finder glyph = find.byKey(
        const ValueKey<String>('panel-sidebar-glyph'),
      );
      expect(
        find.descendant(of: entry, matching: glyph),
        findsOneWidget,
      );
      expect(tester.getSize(glyph), const Size(22, 22));
      expect(find.descendant(of: entry, matching: find.byIcon(Icons.more_horiz)), findsNothing);

      // 点击仍打开抽屉
      await tester.tap(entry);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 320));
      await tester.pump(const Duration(milliseconds: 320));
      expect(find.byKey(const ValueKey<String>('session-panel')), findsOneWidget);
    });
  });

  group('会话列表第二版样式', () {
    testWidgets('紧凑移动端：行高 48、30px 圆形图标、16.5px 标题、选中行白底标题统一常规', (
      WidgetTester tester,
    ) async {
      await _pumpDrawer(tester, currentId: 's-main');

      final Finder row = find.byKey(const ValueKey<String>('session-s-main'));
      expect(tester.getSize(row).height, 48);

      // active-row-white v2：仅选中行纯白圆角底；无边框、无阴影。
      final Material activeRowMaterial = tester.widget<Material>(
        find.descendant(of: row, matching: find.byType(Material)).first,
      );
      expect(activeRowMaterial.color, AppSidebarTokens.rowSelectedColor);
      expect(
        activeRowMaterial.borderRadius,
        BorderRadius.circular(AppSidebarTokens.rowRadius),
      );
      final Iterable<Container> boxes = tester.widgetList<Container>(
        find.descendant(of: row, matching: find.byType(Container)),
      );
      for (final Container box in boxes) {
        final Decoration? d = box.decoration;
        if (d is BoxDecoration) {
          expect(d.boxShadow, isNull);
          expect(d.border, isNull);
        }
      }

      // 标题 16.5px：选中/普通统一 w500 + 常规色，无 800/描边/激活色。
      final Text title = tester.widget<Text>(find.text('主会话甲'));
      expect(title.style?.fontSize, 16.5);
      expect(title.style?.fontWeight, FontWeight.w500);
      expect(title.style?.color, AppSidebarTokens.titleRegularColor);
      expect(title.style?.shadows, isNull);
      expect(title.maxLines, 1);
      expect(title.overflow, TextOverflow.ellipsis);
      final Text idleTitle = tester.widget<Text>(find.text('另一个会话'));
      expect(idleTitle.style?.fontSize, 16.5);
      expect(idleTitle.style?.fontWeight, FontWeight.w500);
      expect(idleTitle.style?.color, AppSidebarTokens.titleRegularColor);
      expect(idleTitle.style?.shadows, isNull);

      // 标题前 30px 圆形浅底图标（仍保留 40×40 折叠热区，图标本体 18）
      final Finder toggle = find.descendant(
        of: row,
        matching: find.byKey(const ValueKey<String>('session-toggle')),
      );
      expect(tester.getSize(toggle), const Size(40, 40));
      final Finder circle = find.descendant(
        of: row,
        matching: find.byWidgetPredicate((Widget w) {
          if (w is! Container) {
            return false;
          }
          final Decoration? d = w.decoration;
          return d is BoxDecoration &&
              d.shape == BoxShape.circle &&
              d.color == const Color(0xFFF1F1F5) &&
              w.constraints?.maxWidth == 30.0;
        }),
      );
      expect(circle, findsOneWidget);

      // 子会话同样是 50 高，标题相对主标题仍缩进 12px
      final Finder child = find.byKey(const ValueKey<String>('session-c1'));
      expect(tester.getSize(child).height, 48);
      expect(
        tester.getTopLeft(find.text('子会话乙')).dx -
            tester.getTopLeft(find.text('主会话甲')).dx,
        12,
      );
    });
  });
}

const double screenWidth390 = 390;
