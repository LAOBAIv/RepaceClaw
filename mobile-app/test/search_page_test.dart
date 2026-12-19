import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/search_history.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/search_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// 资料接口：只实现 [listData]，其余方法不参与本测试。
class _FakeClient extends ApiClient {
  _FakeClient() : super(baseUrl: 'https://example.test');

  @override
  Future<List<Map<String, dynamic>>> listData({String? q, int limit = 20}) async {
    return <Map<String, dynamic>>[
      <String, dynamic>{'title': '访谈纪要 2026-12', 'type': '纪要'},
      <String, dynamic>{'title': '竞品分析草稿', 'type': '文档'},
    ];
  }
}

List<SessionNode> _sessions() {
  return <SessionNode>[
    for (var i = 1; i <= 7; i++)
      SessionNode(
        sessionId: 's$i',
        title: i.isEven ? '周报整理 $i' : '采访速记 $i',
        status: 'done',
        updatedAt: '2026-12-15T09:0$i:00+0800',
      ),
  ];
}

Future<SearchPage> _pushSearch(
  WidgetTester tester, {
  List<SessionNode>? sessions,
}) async {
  SharedPreferences.setMockInitialValues(<String, Object>{});
  tester.view.physicalSize = const Size(390, 844);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);

  final List<SessionNode> rows = sessions ?? _sessions();
  late SearchPage page;
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.light(),
      home: Builder(
        builder: (BuildContext context) => Scaffold(
          body: Center(
            child: TextButton(
              key: const ValueKey<String>('open-search'),
              onPressed: () {
                page = SearchPage(
                  sessions: rows,
                  client: _FakeClient(),
                  onNewChat: () {},
                  onNewTask: () {},
                  onOpenSession: (String id) {},
                  onOpenData: () {},
                  history: SearchHistory(limit: 8),
                  now: DateTime(2026, 12, 15, 9, 30),
                );
                Navigator.of(context).push<void>(
                  MaterialPageRoute<void>(builder: (_) => page),
                );
              },
              child: const Text('打开搜索'),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.tap(find.byKey(const ValueKey<String>('open-search')));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  return page;
}

Color _textColor(WidgetTester tester, String text) {
  return tester.widget<Text>(find.text(text)).style!.color!;
}

void main() {
  testWidgets('搜索页能打开（全屏 MaterialPageRoute）', (WidgetTester tester) async {
    await _pushSearch(tester);

    expect(find.byKey(const ValueKey<String>('search-sheet')), findsOneWidget);
    expect(find.byKey(const ValueKey<String>('search-input')), findsOneWidget);
    final TextField field = tester.widget<TextField>(
      find.byKey(const ValueKey<String>('search-input')),
    );
    expect(field.autofocus, isTrue);
    expect(field.decoration!.hintText, '搜索');
    expect(field.textInputAction, TextInputAction.search);
  });

  testWidgets('五个 chip 文案与顺序固定：全部 / 会话 / 资料 / 技能 / 插件', (
    WidgetTester tester,
  ) async {
    await _pushSearch(tester);

    const List<(String, String)> tabs = <(String, String)>[
      ('search-tab-all', '全部'),
      ('search-tab-session', '会话'),
      ('search-tab-data', '资料'),
      ('search-tab-skill', '技能'),
      ('search-tab-plugin', '插件'),
    ];
    double? lastX;
    for (final (String key, String label) in tabs) {
      final Finder chip = find.byKey(ValueKey<String>(key));
      expect(chip, findsOneWidget);
      expect(
        find.descendant(of: chip, matching: find.text(label)),
        findsOneWidget,
      );
      final double x = tester.getTopLeft(chip).dx;
      if (lastX != null) {
        expect(x, greaterThan(lastX));
      }
      lastX = x;
    }
  });

  testWidgets('点「技能」chip 出现含 /api/v1/skills 的红字', (
    WidgetTester tester,
  ) async {
    await _pushSearch(tester);

    await tester.enterText(
      find.byKey(const ValueKey<String>('search-input')),
      '周报',
    );
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey<String>('search-tab-skill')));
    await tester.pump(const Duration(milliseconds: 50));

    final Finder note = find.byKey(const ValueKey<String>('skill-note'));
    expect(note, findsOneWidget);
    expect(find.textContaining('/api/v1/skills'), findsOneWidget);
    expect((_textColor(tester, '技能检索接口 /api/v1/skills 未实现')),
        const Color(0xFFD92D20));
  });

  testWidgets('输入关键词后会话组行数大于 0 且只显示标题', (
    WidgetTester tester,
  ) async {
    await _pushSearch(tester);

    await tester.enterText(
      find.byKey(const ValueKey<String>('search-input')),
      '采访',
    );
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey<String>('search-tab-session')));
    await tester.pump(const Duration(milliseconds: 50));

    final Finder rows = find.byWidgetPredicate(
      (Widget w) =>
          w.key is ValueKey<String> &&
          (w.key! as ValueKey<String>).value.startsWith('search-session-'),
    );
    expect(rows, findsWidgets);
    expect(tester.widgetList(rows).length, greaterThan(0));
    // 行内只有标题：没有 #ID、没有时间
    expect(find.textContaining('#'), findsNothing);
    final Finder firstRow = rows.first;
    expect(
      find.descendant(of: firstRow, matching: find.textContaining('采访')),
      findsOneWidget,
    );
    expect(tester.getSize(firstRow).height, 44);
  });

  testWidgets('关闭按钮能 pop 回上一页', (WidgetTester tester) async {
    await _pushSearch(tester);
    expect(find.byKey(const ValueKey<String>('search-sheet')), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey<String>('search-close')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump(const Duration(milliseconds: 400));

    expect(find.byKey(const ValueKey<String>('search-sheet')), findsNothing);
    expect(find.byKey(const ValueKey<String>('open-search')), findsOneWidget);
  });
}
