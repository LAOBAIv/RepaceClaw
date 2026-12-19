import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:mobile_app/widgets/session_drawer.dart';

/// 造 12 条主会话，够 390×520 的抽屉滚起来。
List<SessionNode> _sessions() {
  return <SessionNode>[
    for (var i = 1; i <= 12; i++)
      SessionNode(
        sessionId: 's${i.toString().padLeft(2, '0')}',
        title: '会话 ${i.toString().padLeft(2, '0')}',
        status: i.isEven ? 'running' : 'done',
        updatedAt: '2026-12-15T09:${i.toString().padLeft(2, '0')}:00+0800',
      ),
  ];
}

Future<void> _pumpDrawer(
  WidgetTester tester, {
  double height = 844,
  String? currentId,
}) async {
  tester.view.physicalSize = Size(390, height);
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
            height: height,
            child: SessionDrawer(
              sessions: _sessions(),
              currentId: currentId,
              collapsed: const <String>{},
              onOpenSession: (String id) {},
              onToggle: (String id) {},
              onNewSub: (String id) {},
              onPromote: (String id) {},
              onNewChat: () {},
              onNav: (String label) {},
              onPinTap: () {},
              onRefresh: () async {},
              onMenu: (String id) {},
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
  testWidgets('抽屉里没有「新建会话」入口', (WidgetTester tester) async {
    await _pumpDrawer(tester);
    expect(find.text('新建会话'), findsNothing);
    expect(find.byKey(const ValueKey<String>('nav-新建会话')), findsNothing);
  });

  testWidgets('logo 与主会话标题前图标左缘齐平，标题在图标右侧 40px', (
    WidgetTester tester,
  ) async {
    await _pumpDrawer(tester);

    final Finder logo = find.byKey(const ValueKey<String>('drawer-logo'));
    expect(logo, findsOneWidget);
    final double logoDx = tester.getTopLeft(logo).dx;

    // 主会话行在标题前新增折叠图标位（40×40，见 app-sidebar-toggle-report）；
    // 标题列整体右移 40，logo 仍与行首图标列左缘齐平。
    final Finder row = find.byKey(const ValueKey<String>('session-s12'));
    final Finder toggle = find.descendant(
      of: row,
      matching: find.byKey(const ValueKey<String>('session-toggle')),
    );
    expect(toggle, findsOneWidget);
    final double iconDx = tester.getTopLeft(toggle).dx;
    final double titleDx = tester.getTopLeft(find.text('会话 12')).dx;
    final double textDx = tester.getTopLeft(find.text('会话 12')).dx;
    final double toggleInsideDx =
        tester.getTopLeft(toggle).dx - tester.getTopLeft(row).dx;

    expect((logoDx - iconDx).abs(), lessThanOrEqualTo(1.0));
    expect(titleDx - iconDx, 40.0);
    expect(toggleInsideDx, 8.0);
    expect(textDx, inInclusiveRange(56.0, 62.0));
    // ignore: avoid_print
    print(
      'logoDx=$logoDx iconDx=$iconDx titleDx=$titleDx '
      'logoDelta=${(logoDx - iconDx).abs()} titleGap=${titleDx - iconDx}',
    );
  });

  testWidgets('390×520 下滚动容器可滚，且 logo 不在滚动子树内', (
    WidgetTester tester,
  ) async {
    await _pumpDrawer(tester, height: 520);

    final Finder scroll = find.byKey(const ValueKey<String>('drawer-scroll'));
    expect(scroll, findsOneWidget);

    // 抽屉里有两个 Scrollable（列表本身 + 搜索框内 EditableText），取最外层那个
    final ScrollableState state = tester.state<ScrollableState>(
      find.descendant(of: scroll, matching: find.byType(Scrollable)).first,
    );
    // ignore: avoid_print
    print('maxScrollExtent=${state.position.maxScrollExtent}');
    expect(state.position.maxScrollExtent, greaterThan(0.0));

    expect(
      find.descendant(of: scroll, matching: find.byKey(const ValueKey<String>('drawer-logo'))),
      findsNothing,
      reason: 'logo 是固定头，不参与滚动',
    );
    // 搜索按钮改成固定头里的小按钮，不再有抽屉内搜索输入框
    expect(find.byKey(const ValueKey<String>('drawer-search')), findsNothing);
    expect(
      find.descendant(
        of: scroll,
        matching: find.byKey(const ValueKey<String>('nav-search')),
      ),
      findsNothing,
      reason: '搜索按钮在固定头里，不参与滚动',
    );
    expect(find.byKey(const ValueKey<String>('nav-search')), findsOneWidget);
    // 四条入口在滚动容器里
    expect(
      find.descendant(
        of: scroll,
        matching: find.byKey(const ValueKey<String>('nav-工作台')),
      ),
      findsOneWidget,
    );
  });

  testWidgets('常驻入口只剩四条', (WidgetTester tester) async {
    await _pumpDrawer(tester);

    const List<String> labels = <String>['工作台', '定时任务', '插件 · 技能', '文件管理'];
    for (final String label in labels) {
      expect(find.byKey(ValueKey<String>('nav-$label')), findsOneWidget);
    }
    // 只数四条入口行（nav-search 是固定头的搜索按钮，不算入口）
    final Finder navRows = find.byWidgetPredicate(
      (Widget w) =>
          w.key is ValueKey<String> &&
          (w.key! as ValueKey<String>).value.startsWith('nav-') &&
          (w.key! as ValueKey<String>).value != 'nav-search',
    );
    expect(navRows, findsNWidgets(4));
  });

  testWidgets('展开态选中行白底无边框/阴影，标题统一常规字重，且没有 + / − 文本', (
    WidgetTester tester,
  ) async {
    await _pumpDrawer(tester, currentId: 's12');

    final Finder row = find.byKey(const ValueKey<String>('session-s12'));
    expect(row, findsOneWidget);

    // active-row-white v2：当前选中行纯白圆角底；其余行透明；无边框/阴影。
    final Material activeRowMaterial = tester.widget<Material>(
      find.descendant(of: row, matching: find.byType(Material)).first,
    );
    expect(activeRowMaterial.color, AppSidebarTokens.rowSelectedColor);
    expect(
      activeRowMaterial.borderRadius,
      BorderRadius.circular(AppSidebarTokens.rowRadius),
    );
    final Finder idleRow = find.byKey(const ValueKey<String>('session-s01'));
    final Material idleRowMaterial = tester.widget<Material>(
      find.descendant(of: idleRow, matching: find.byType(Material)).first,
    );
    expect(idleRowMaterial.color, Colors.transparent);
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
    final Text activeTitle = tester.widget<Text>(
      find.descendant(
        of: find.byKey(const ValueKey<String>('session-s12-title')),
        matching: find.byType(Text),
      ),
    );
    final Text idleTitle = tester.widget<Text>(
      find.descendant(
        of: find.byKey(const ValueKey<String>('session-s01-title')),
        matching: find.byType(Text),
      ),
    );
    // 所有行标题统一 w500 + 常规色，无 800/描边/激活色。
    expect(activeTitle.style?.fontWeight, FontWeight.w500);
    expect(idleTitle.style?.fontWeight, FontWeight.w500);
    expect(idleTitle.style?.fontSize, activeTitle.style?.fontSize);
    expect(idleTitle.style?.height, activeTitle.style?.height);
    expect(activeTitle.style?.color, AppSidebarTokens.titleRegularColor);
    expect(idleTitle.style?.color, AppSidebarTokens.titleRegularColor);
    expect(activeTitle.style?.shadows, isNull);
    expect(idleTitle.style?.shadows, isNull);

    // 旧的 3px 左侧竖条已移除（紧凑行不再额外占列宽）
    final Iterable<Container> bars = tester
        .widgetList<Container>(
          find.descendant(of: row, matching: find.byType(Container)),
        )
        .where((Container c) => c.constraints?.maxWidth == 3.0);
    expect(bars, isEmpty);

    // 全部文字里没有加减符号
    final Iterable<String> texts = tester
        .widgetList<Text>(
          find.descendant(
            of: find.byType(SessionDrawer),
            matching: find.byType(Text),
          ),
        )
        .map((Text t) => t.data ?? '');
    expect(texts.where((String s) => s.contains('+') || s.contains('−')), isEmpty);
  });
}
