import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/services.dart' show ByteData, FontLoader;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:mobile_app/widgets/session_drawer.dart';

/// 438 逻辑像素宽（按用户给定的移动端截图口径），DPR 1，直接得到 438px 宽 PNG。
const double _kWidth = 438;
const double _kHeight = 900;

const String _pinnedTitle = '抖音生活服务-快鱼日报数据复盘与投放优化';
const String _activeTitle = 'PC验收Markdown长标题展示测试会话记录';
const String _runningTitle = '正在运行中的移动端长标题会话';
const String _archivedTitle = '已归档历史会话记录长标题完整展示测试';

List<SessionNode> _sessions() => const <SessionNode>[
  SessionNode(
    sessionId: 's-pin',
    title: _pinnedTitle,
    pinned: true,
    status: 'done',
    updatedAt: '2026-12-17T09:00:00+0800',
  ),
  SessionNode(
    sessionId: 's-active',
    title: _activeTitle,
    status: 'done',
    updatedAt: '2026-12-17T09:01:00+0800',
  ),
  SessionNode(
    sessionId: 's-run',
    title: _runningTitle,
    status: 'running',
    updatedAt: '2026-12-17T09:02:00+0800',
  ),
  SessionNode(
    sessionId: 's-arch',
    title: _archivedTitle,
    archived: true,
    status: 'done',
    updatedAt: '2026-12-17T09:03:00+0800',
  ),
];

/// 单行省略时实际可显示的前缀字符数（含省略号占位）。
int _visibleChars(String text, TextStyle style, double maxWidth) {
  bool fits(String candidate) {
    final TextPainter tp = TextPainter(
      text: TextSpan(text: candidate, style: style),
      maxLines: 1,
      textDirection: TextDirection.ltr,
    )..layout(maxWidth: maxWidth);
    final bool ok = !tp.didExceedMaxLines && tp.width <= maxWidth + 0.01;
    tp.dispose();
    return ok;
  }

  final String full = '$text…';
  if (fits(full)) {
    return text.length;
  }
  var lo = 0;
  var hi = text.length;
  while (lo < hi) {
    final int mid = (lo + hi + 1) ~/ 2;
    if (fits('${text.substring(0, mid)}…')) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

void main() {
  setUpAll(() async {
    final Uint8List iconBytes = File(
      'C:/flutter/flutter/bin/cache/artifacts/material_fonts/MaterialIcons-Regular.otf',
    ).readAsBytesSync();
    await (FontLoader('MaterialIcons')
          ..addFont(Future<ByteData>.value(ByteData.view(iconBytes.buffer))))
        .load();
    final Uint8List cjk = File('C:/Windows/Fonts/simhei.ttf').readAsBytesSync();
    await (FontLoader('SimHei')
          ..addFont(Future<ByteData>.value(ByteData.view(cjk.buffer))))
        .load();
  });

  testWidgets('移动端侧栏密度：438px 行高/图标/标题起始 x/可见字符数实测 + 截图', (
    WidgetTester tester,
  ) async {
    tester.view.physicalSize = const Size(_kWidth, _kHeight);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final GlobalKey boundary = GlobalKey();
    await tester.pumpWidget(
      RepaintBoundary(
        key: boundary,
        child: MaterialApp(
          debugShowCheckedModeBanner: false,
          theme: AppTheme.light(fontFamily: 'SimHei'),
          home: Scaffold(
            backgroundColor: const Color(0xFFF4F4F6),
            body: Align(
              alignment: Alignment.centerLeft,
              child: SizedBox(
                width: _kWidth,
                height: _kHeight,
                child: SessionDrawer(
                  sessions: _sessions(),
                  currentId: 's-active',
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
                  now: DateTime(2026, 12, 17, 9, 30),
                ),
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(tester.takeException(), isNull);

    final Finder panel = find.byType(SessionDrawer);
    expect(panel, findsOneWidget);
    expect(tester.getSize(panel), const Size(_kWidth, _kHeight));

    // 三分类结构保留
    expect(find.text('置顶'), findsOneWidget);
    expect(find.text('进行中'), findsOneWidget);
    expect(find.text('已归档'), findsOneWidget);

    // 行高/行距：普通行与置顶/选中行等高 50，相邻行无额外行距
    final Finder pinRow = find.byKey(const ValueKey<String>('session-s-pin'));
    final Finder activeRow = find.byKey(
      const ValueKey<String>('session-s-active'),
    );
    final Finder runRow = find.byKey(const ValueKey<String>('session-s-run'));
    final Finder archRow = find.byKey(
      const ValueKey<String>('session-s-arch'),
    );
    for (final Finder row in <Finder>[pinRow, activeRow, runRow, archRow]) {
      expect(tester.getSize(row).height, 48);
    }
    // 行左右外边距 10：row 左缘 x=10，宽度=438-20=418
    expect(tester.getTopLeft(activeRow).dx, 10);
    expect(tester.getSize(activeRow).width, _kWidth - 20);
    final double rowGap =
        (tester.getTopLeft(runRow).dy - tester.getTopLeft(activeRow).dy).abs() -
        48;
    expect(rowGap, inInclusiveRange(0, 2));

    // active-row-white v2：当前选中行纯白圆角底，其余行透明；无边框/阴影。
    for (final Finder row in <Finder>[pinRow, activeRow, runRow, archRow]) {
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
    }
    Material rowMaterialOf(Finder row) => tester.widget<Material>(
      find.descendant(of: row, matching: find.byType(Material)).first,
    );
    expect(rowMaterialOf(activeRow).color, AppSidebarTokens.rowSelectedColor);
    expect(rowMaterialOf(pinRow).color, Colors.transparent);
    expect(rowMaterialOf(runRow).color, Colors.transparent);
    expect(rowMaterialOf(archRow).color, Colors.transparent);
    TextStyle titleStyleOf(String id) {
      final Finder t = find.descendant(
        of: find.byKey(ValueKey<String>('session-$id-title')),
        matching: find.byType(Text),
      );
      return tester.widget<Text>(t).style!;
    }
    final TextStyle activeTitleStyle = titleStyleOf('s-active');
    final TextStyle pinStyle = titleStyleOf('s-pin');
    final TextStyle runStyle = titleStyleOf('s-run');
    final TextStyle archStyle = titleStyleOf('s-arch');
    // 所有行标题统一 w500 + 常规色，无 800/激活色/描边。
    expect(activeTitleStyle.fontWeight, FontWeight.w500);
    expect(activeTitleStyle.color, AppSidebarTokens.titleRegularColor);
    expect(activeTitleStyle.shadows, isNull);
    expect(pinStyle.fontWeight, FontWeight.w500);
    expect(runStyle.fontWeight, FontWeight.w500);
    expect(archStyle.fontWeight, FontWeight.w500);
    for (final TextStyle s in <TextStyle>[pinStyle, runStyle, archStyle]) {
      expect(s.fontSize, activeTitleStyle.fontSize);
      expect(s.height, activeTitleStyle.height);
      expect(s.color, AppSidebarTokens.titleRegularColor);
      expect(s.shadows, isNull);
    }

    // 图标：圆形 30×30，图标本体 18
    Finder circleIn(Finder row) => find.descendant(
      of: row,
      matching: find.byWidgetPredicate((Widget w) {
        if (w is! Container) {
          return false;
        }
        final Decoration? d = w.decoration;
        return d is BoxDecoration &&
            d.shape == BoxShape.circle &&
            w.constraints?.maxWidth == 30.0;
      }),
    );
    expect(circleIn(activeRow), findsOneWidget);
    final Size circleSize = tester.getSize(circleIn(activeRow));
    expect(circleSize, const Size(30, 30));
    final Icon bubble = tester.widget<Icon>(
      find.descendant(
        of: circleIn(activeRow),
        matching: find.byIcon(Icons.chat_bubble_outline),
      ),
    );
    expect(bubble.size, 18);

    // 图标左缘（绝对 x = 8 list pad + 8 row pad = 16，距行左缘 8）
    final double iconDx = tester.getTopLeft(circleIn(activeRow)).dx;
    final double rowDx = tester.getTopLeft(activeRow).dx;
    expect(iconDx - rowDx, 8);
    // 标题起始 x 56–62（绝对坐标）
    final Finder activeTitleFinder = find.text(_activeTitle);
    final Finder pinTitleFinder = find.text(_pinnedTitle);
    final double titleDx = tester.getTopLeft(activeTitleFinder).dx;
    expect(titleDx, inInclusiveRange(56, 62));
    // 图标右缘到标题起始的视觉间距 10–12
    expect(titleDx - (iconDx + 30), inInclusiveRange(10, 12));
    // 置顶行标题同一起始列
    expect(tester.getTopLeft(pinTitleFinder).dx, titleDx);

    // 标题字号 16.5、所有行统一 w500（v2 无 800 激活加粗），单行省略，Expanded 占满剩余宽度
    final Text activeTitle = tester.widget<Text>(activeTitleFinder);
    expect(activeTitle.style?.fontSize, 16.5);
    expect(activeTitle.style?.fontWeight, FontWeight.w500);
    expect(activeTitle.maxLines, 1);
    expect(activeTitle.overflow, TextOverflow.ellipsis);
    final Text runTitle = tester.widget<Text>(find.text(_runningTitle));
    expect(runTitle.style?.fontSize, 16.5);
    expect(runTitle.style?.fontWeight, FontWeight.w500);

    // 分组标题：12sp 灰，左内距 12（绝对 x=10+12=22），上下 padding 2/1，总高 18，紧贴首行
    final Finder pinnedLabel = find.byKey(
      const ValueKey<String>('session-group-label-pinned'),
    );
    expect(pinnedLabel, findsOneWidget);
    final Size labelSize = tester.getSize(pinnedLabel);
    expect(labelSize.height, 18);
    expect(tester.getTopLeft(find.text('置顶')).dx, 22);
    final Text pinnedLabelText = tester.widget<Text>(find.text('置顶'));
    expect(pinnedLabelText.style?.fontSize, 12);
    final double groupToRow =
        tester.getTopLeft(pinRow).dy -
        (tester.getTopLeft(pinnedLabel).dy + labelSize.height);
    expect(groupToRow, inInclusiveRange(0, 6));

    // 标题可用宽度（Expanded 标题触控区整宽）与可见字符数
    final Finder activeBoxFinder = find.byKey(
      const ValueKey<String>('session-s-active-title'),
    );
    final Finder pinBoxFinder = find.byKey(
      const ValueKey<String>('session-s-pin-title'),
    );
    final double activeW = tester.getSize(activeBoxFinder).width;
    final double pinW = tester.getSize(pinBoxFinder).width;
    final TextStyle activeStyle = activeTitle.style!.copyWith(
      fontFamily: 'SimHei',
    );
    final int activeChars = _visibleChars(_activeTitle, activeStyle, activeW);
    final int pinChars = _visibleChars(_pinnedTitle, activeStyle, pinW);
    final double activeRatio = activeW / _kWidth;
    final double pinRatio = pinW / _kWidth;

    // 标题占侧栏宽度约 70%–80%，普通行可显示 ≥12 个中文字符，置顶行 ≥10 个
    expect(activeRatio, greaterThanOrEqualTo(0.70));
    expect(pinRatio, greaterThanOrEqualTo(0.70));
    expect(activeChars, greaterThanOrEqualTo(12));
    expect(pinChars, greaterThanOrEqualTo(10));

    // ignore: avoid_print
    print(
      'SIDEBAR_DENSITY width=438 rowHeight=48 rowGap=$rowGap '
      'rowLeft=10 rowWidth=${tester.getSize(activeRow).width} '
      'iconCircle=${circleSize.width} iconGlyph=${bubble.size} '
      'iconInsideRow=${iconDx - rowDx} titleStartX=$titleDx '
      'iconToTitleGap=${titleDx - (iconDx + 30)} '
      'titleFont=${activeTitle.style!.fontSize} '
      'titleWidthActive=$activeW (${(activeRatio * 100).toStringAsFixed(1)}%) '
      'titleWidthPinned=$pinW (${(pinRatio * 100).toStringAsFixed(1)}%) '
      'visibleCharsActive=$activeChars visibleCharsPinned=$pinChars '
      'groupHeight=${labelSize.height} groupToRow=$groupToRow',
    );

    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/app-mobile-sidebar-density/app-mobile-sidebar-density-438.png',
      ),
    );
  });
}
