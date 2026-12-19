import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/services.dart' show ByteData, FontLoader;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/fake_account_defaults.dart';

const double _dpr = 2;
const Size _canvas = Size(390, 844);

double _contrast(Color a, Color b) {
  final double la = a.computeLuminance();
  final double lb = b.computeLuminance();
  final double hi = la > lb ? la : lb;
  final double lo = la > lb ? lb : la;
  return (hi + 0.05) / (lo + 0.05);
}

Map<String, dynamic> _row(
  String id, {
  String? parentId,
  required String title,
  String status = 'active',
  bool pinned = false,
  bool archived = false,
  required String updatedAt,
}) => <String, dynamic>{
  'id': id,
  'parent_id': parentId,
  'title': title,
  'status': archived ? 'archived' : status,
  'pinned': archived ? false : pinned,
  'archived': archived,
  'created_at': updatedAt,
  'updated_at': updatedAt,
};

List<Map<String, dynamic>> _rows() => <Map<String, dynamic>>[
  _row(
    's-pin',
    title: '抖音生活服务-快鱼日报数据复盘超长标题用于验证省略号',
    pinned: true,
    updatedAt: '2026-12-17T20:30:00+0800',
  ),
  _row(
    's-pin-child',
    parentId: 's-pin',
    title: '置顶父会话下的未单独置顶子会话',
    updatedAt: '2026-12-17T20:29:00+0800',
  ),
  _row(
    's-a',
    title: 'PC验收Markdown渲染长标题展示测试',
    updatedAt: '2026-12-17T20:18:00+0800',
  ),
  _row(
    's-a-child',
    parentId: 's-a',
    title: '主会话下的普通子会话',
    updatedAt: '2026-12-17T20:17:00+0800',
  ),
  _row(
    's-arch',
    title: '已归档历史会话记录超长标题用于验证省略号',
    archived: true,
    updatedAt: '2026-12-17T20:20:00+0800',
  ),
];

class _TokenClient extends ApiClient with FakeAccountDefaults {
  _TokenClient()
    : super(baseUrl: 'https://example.test', token: 'test-token');

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async =>
      parseSessionList(<String, dynamic>{
        'sessions': _rows()
            .map((Map<String, dynamic> r) => Map<String, dynamic>.from(r))
            .toList(),
      });

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[];
  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async =>
      const <TaskRecord>[];
  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => const <ChatMessage>[];
}

Widget _host(ConversationPage page, GlobalKey boundary) {
  return RepaintBoundary(
    key: boundary,
    child: SizedBox(
      width: _canvas.width * _dpr,
      height: _canvas.height * _dpr,
      child: Stack(
        alignment: Alignment.topLeft,
        textDirection: TextDirection.ltr,
        clipBehavior: Clip.none,
        children: [
          Positioned(
            left: 0,
            top: 0,
            width: _canvas.width,
            height: _canvas.height,
            child: Transform.scale(
              scale: _dpr,
              alignment: Alignment.topLeft,
              child: SizedBox(
                width: _canvas.width,
                height: _canvas.height,
                child: MaterialApp(
                  debugShowCheckedModeBanner: false,
                  theme: AppTheme.light(fontFamily: 'SimHei'),
                  builder: (BuildContext context, Widget? child) {
                    return MediaQuery(
                      data: MediaQuery.of(context).copyWith(
                        size: _canvas,
                        devicePixelRatio: _dpr,
                        padding: EdgeInsets.zero,
                        viewPadding: EdgeInsets.zero,
                      ),
                      child: child ?? const SizedBox.shrink(),
                    );
                  },
                  home: page,
                ),
              ),
            ),
          ),
        ],
      ),
    ),
  );
}

Future<void> _pump(WidgetTester tester, GlobalKey boundary) async {
  SharedPreferences.setMockInitialValues(<String, Object>{});
  tester.view.physicalSize = const Size(780, 1688);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    _host(
      ConversationPage(
        client: _TokenClient(),
        onLogout: () async {},
        sessionClock: DateTime(2026, 12, 17, 20, 30),
      ),
      boundary,
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 360));
}

Future<void> _settle(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 320));
}

Future<void> _openDrawer(WidgetTester tester) async {
  await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
  await _settle(tester);
}

Offset _local(WidgetTester tester, Finder f) {
  final Offset p = tester.getTopLeft(f);
  return Offset(p.dx / _dpr, p.dy / _dpr);
}

Finder _inRow(String id, String key) => find.descendant(
  of: find.byKey(ValueKey<String>('session-$id')),
  matching: find.byKey(ValueKey<String>(key)),
);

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
    final Uint8List latin = File('C:/Windows/Fonts/arial.ttf').readAsBytesSync();
    await (FontLoader('Arial')
          ..addFont(Future<ByteData>.value(ByteData.view(latin.buffer))))
        .load();
    Directory('../../report/dev/assets/style-sync-app').createSync(
      recursive: true,
    );
  });

  test('四端统一 token：亮/暗色板、对比度、圆角与字号阶梯', () {
    // 浅色基线
    expect(AppColors.bg, const Color(0xFFF5F5F7));
    expect(AppColors.surface, const Color(0xFFFFFFFF));
    expect(AppColors.surfaceSunken, const Color(0xFFEFEFF3));
    expect(AppColors.text, const Color(0xFF111114));
    expect(AppColors.text2, const Color(0xFF6B6B73));
    expect(AppColors.text3, const Color(0xFF9A9AA3));
    expect(AppColors.line, const Color(0xFFE7E7EC));
    expect(AppColors.accent, const Color(0xFF111114));
    expect(AppColors.accentFg, const Color(0xFFFFFFFF));
    expect(AppColors.hover, const Color(0xFFF1F1F5));
    expect(AppColors.rowSelected, const Color(0xFFFFFFFF));
    expect(_contrast(AppColors.text, AppColors.surface), greaterThan(7));
    expect(_contrast(AppColors.text2, AppColors.surface), greaterThan(4.5));

    // 暗色基线与 Web/H5 html[data-theme=dark] 对齐
    expect(AppDarkColors.bg, const Color(0xFF14141A));
    expect(AppDarkColors.surface, const Color(0xFF1C1C24));
    expect(AppDarkColors.surfaceSunken, const Color(0xFF232330));
    expect(AppDarkColors.text, const Color(0xFFF2F2F5));
    expect(AppDarkColors.text2, const Color(0xFFB4B4BF));
    expect(AppDarkColors.text3, const Color(0xFF8B8B96));
    expect(AppDarkColors.line, const Color(0xFF2F2F3A));
    expect(AppDarkColors.ring, const Color(0xFF3A3A46));
    expect(_contrast(AppDarkColors.text, AppDarkColors.surface), greaterThan(7));
    expect(_contrast(AppDarkColors.text2, AppDarkColors.surface), greaterThan(4.5));
    expect(_contrast(AppDarkColors.text3, AppDarkColors.surface), greaterThan(4.5));

    // 圆角
    expect(AppRadius.card, 20);
    expect(AppRadius.sheet, 22);
    expect(AppRadius.row, 14);
    expect(AppRadius.tile, 9);
    expect(AppRadius.input, 28);
    expect(AppRadius.nav, 10);
    expect(AppRadius.sessionRow, 16);
    expect(AppRadius.pill, 999);

    // 字号阶梯 / 行高
    expect(AppText.t26.fontSize, 26);
    expect(AppText.t22.fontSize, 22);
    expect(AppText.t17.fontSize, 17);
    expect(AppText.t16.fontSize, 16);
    expect(AppText.t15.fontSize, 15);
    expect(AppText.t145.fontSize, 14.5);
    expect(AppText.t13.fontSize, 13);
    expect(AppText.t12.fontSize, 12);
    expect(AppText.t11.fontSize, 11);
    expect(AppText.t12.height, 1.4);
    expect(AppText.t12.letterSpacing, 0.48);

    // 间距
    expect(AppGap.x1, 4);
    expect(AppGap.x2, 8);
    expect(AppGap.x3, 12);
    expect(AppGap.x4, 16);
    expect(AppGap.x5, 20);
    expect(AppGap.x6, 24);

    // 暗色 ThemeData 可构造且亮度正确（APP 运行态暂固定浅色，见报告说明）
    final ThemeData dark = AppTheme.dark();
    expect(dark.brightness, Brightness.dark);
    expect(dark.colorScheme.surface, AppDarkColors.surface);
    expect(dark.scaffoldBackgroundColor, AppDarkColors.bg);
  });

  testWidgets('390×844 侧栏逐项对上 AppSidebarTokens + 截图', (
    WidgetTester tester,
  ) async {
    final GlobalKey boundary = GlobalKey();
    await _pump(tester, boundary);
    await _openDrawer(tester);
    expect(tester.takeException(), isNull);

    final Finder panel = find.byKey(const ValueKey<String>('session-panel'));
    final Size panelSize = tester.getSize(panel);
    expect(panelSize.width, closeTo(390 * AppSidebarTokens.widthFactor, 0.01));
    expect(panelSize.width, closeTo(327.6, 0.01));
    expect(panelSize.height, 844);

    final double headerH = tester
        .getSize(find.byKey(const ValueKey<String>('drawer-header')))
        .height;
    expect(headerH, AppSidebarTokens.headerHeight);

    final Finder nav1 = find.byKey(const ValueKey<String>('nav-工作台'));
    final Finder nav2 = find.byKey(const ValueKey<String>('nav-定时任务'));
    final Finder nav4 = find.byKey(const ValueKey<String>('nav-文件管理'));
    expect(tester.getSize(nav1).height, AppSidebarTokens.navHeight);
    expect(
      _local(tester, nav2).dy -
          (_local(tester, nav1).dy + tester.getSize(nav1).height),
      AppSidebarTokens.navGap,
    );
    final Finder pinChat = find.byKey(const ValueKey<String>('pin-chat'));
    expect(
      _local(tester, pinChat).dy -
          (_local(tester, nav4).dy + tester.getSize(nav4).height),
      closeTo(AppSidebarTokens.entryToPinGap, 0.01),
    );
    expect(tester.getSize(pinChat).height, AppSidebarTokens.pinHeight);

    final Finder groupLabel = find.byKey(
      const ValueKey<String>('session-group-label-pinned'),
    );
    expect(tester.getSize(groupLabel).height, 18);
    final Text groupText = tester.widget<Text>(
      find.descendant(of: groupLabel, matching: find.byType(Text)),
    );
    expect(groupText.style?.fontSize, AppSidebarTokens.groupFontSize);
    expect(groupText.style?.height, AppSidebarTokens.groupLineHeight);
    expect(groupText.style?.letterSpacing, AppSidebarTokens.groupLetterSpacing);
    expect(groupText.style?.color, AppColors.text2);

    final Finder row = find.byKey(const ValueKey<String>('session-s-pin'));
    expect(tester.getSize(row).height, AppSidebarTokens.rowHeight);
    expect(_local(tester, row).dx, AppSidebarTokens.listPadX);
    expect(
      tester.getSize(row).width,
      closeTo(327.6 - AppSidebarTokens.listPadX * 2, 0.01),
    );

    final ListView scroll = tester.widget<ListView>(
      find.byKey(const ValueKey<String>('drawer-scroll')),
    );
    final EdgeInsets scrollPad = scroll.padding! as EdgeInsets;
    expect(scrollPad.left, AppSidebarTokens.listPadX);
    expect(scrollPad.right, AppSidebarTokens.listPadX);
    expect(scrollPad.top, AppSidebarTokens.listPadTop);
    expect(scrollPad.bottom, AppSidebarTokens.listPadBottom);

    // active-row-white v2：非选中行透明、无阴影/边框/左条；当前选中行白底在
    // active_title_app_align_test / drawer_layout5_test 中校验。
    final Iterable<Container> rowBoxes = tester.widgetList<Container>(
      find.descendant(of: row, matching: find.byType(Container)),
    );
    for (final Container box in rowBoxes) {
      final Decoration? d = box.decoration;
      if (d is BoxDecoration) {
        expect(d.boxShadow, isNull);
        if (d.shape != BoxShape.circle) {
          expect(d.color, isNot(AppSidebarTokens.rowCardColor));
        }
      }
    }

    // hover 态：标题区 hoverColor = #F1F1F5、圆角 12
    final Finder titleInk = find.byKey(
      const ValueKey<String>('session-s-pin-title'),
    );
    final InkWell ink = tester.widget<InkWell>(titleInk);
    expect(ink.hoverColor, AppColors.hover);
    expect(
      ink.borderRadius,
      BorderRadius.circular(AppSidebarTokens.rowTitleRadius),
    );

    // 标题：16.5/1.3、单行省略
    final Finder titleText = find.descendant(
      of: titleInk,
      matching: find.byType(Text),
    );
    final Text tw = tester.widget<Text>(titleText);
    expect(tw.style?.fontSize, AppSidebarTokens.titleFontSize);
    expect(tw.style?.height, AppSidebarTokens.titleLineHeight);
    expect(tw.maxLines, 1);
    expect(tw.overflow, TextOverflow.ellipsis);

    // 图标圆 30 / 图标 18；行尾热区 40×40 图标 16
    final Finder circle = find.descendant(
      of: row,
      matching: find.byWidgetPredicate((Widget w) {
        if (w is! Container) return false;
        final Decoration? d = w.decoration;
        return d is BoxDecoration &&
            d.shape == BoxShape.circle &&
            w.constraints?.maxWidth == AppSidebarTokens.iconCircle;
      }),
    );
    expect(circle, findsOneWidget);
    expect(tester.getSize(circle).width, AppSidebarTokens.iconCircle);
    expect(tester.getSize(_inRow('s-pin', 'new-sub')), const Size(40, 40));
    expect(
      tester.getSize(
        find.descendant(
          of: find.byKey(const ValueKey<String>('session-s-a-child')),
          matching: find.byKey(const ValueKey<String>('promote-sub')),
        ),
      ),
      const Size(40, 40),
    );

    // 子会话行容器与主会话左对齐，内部图标槽再缩进 childIndent=12：
    // 图标圆左缘 = 列表左 10 + 行内左 8 + 子会话缩进 12 = 30。
    final Finder childRow = find.byKey(
      const ValueKey<String>('session-s-pin-child'),
    );
    final Finder childCircle = find.descendant(
      of: childRow,
      matching: find.byWidgetPredicate((Widget w) {
        if (w is! Container) return false;
        final Decoration? d = w.decoration;
        return d is BoxDecoration &&
            d.shape == BoxShape.circle &&
            w.constraints?.maxWidth == AppSidebarTokens.iconCircle;
      }),
    );
    expect(
      _local(tester, childCircle).dx,
      AppSidebarTokens.listPadX +
          AppSidebarTokens.rowPadLeft +
          AppSidebarTokens.childIndent,
    );

    // ignore: avoid_print
    print(
      'STYLE_SYNC_APP canvas=390x844 drawerW=${panelSize.width.toStringAsFixed(1)} '
      'headerH=$headerH navH=${tester.getSize(nav1).height} '
      'navGap=${_local(tester, nav2).dy - (_local(tester, nav1).dy + tester.getSize(nav1).height)} '
      'pinH=${tester.getSize(pinChat).height} groupH=${tester.getSize(groupLabel).height} '
      'rowH=${tester.getSize(row).height} childIndent=${AppSidebarTokens.childIndent} '
      'iconCircle=${tester.getSize(circle).width} titleFont=${tw.style?.fontSize} '
      'listPad=${scrollPad.left.toStringAsFixed(0)}/${scrollPad.right.toStringAsFixed(0)} '
      'selectedBg=selectedRowWhite panelBg=${AppSidebarTokens.sidebarBgColor} hoverBg=${ink.hoverColor} groupColor=${groupText.style?.color}',
    );

    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/style-sync-app/app-sidebar-390x844.png',
      ),
    );
  });

  testWidgets('390×844 会话页主界面截图（颜色/圆角/输入卡基线）', (
    WidgetTester tester,
  ) async {
    final GlobalKey boundary = GlobalKey();
    await _pump(tester, boundary);
    expect(tester.takeException(), isNull);

    // 输入卡：白底、1px AppColors.line 描边、圆角 AppRadius.input=28
    final Finder inputCard = find.byWidgetPredicate((Widget w) {
      if (w is! Container) return false;
      final Decoration? d = w.decoration;
      return d is BoxDecoration &&
          d.color == AppColors.surface &&
          d.borderRadius == BorderRadius.circular(AppRadius.input);
    });
    expect(inputCard, findsOneWidget);
    final BoxDecoration inputDeco =
        tester.widget<Container>(inputCard).decoration! as BoxDecoration;
    expect(inputDeco.borderRadius, BorderRadius.circular(28));
    expect(inputDeco.border, isNotNull);

    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/style-sync-app/app-conversation-390x844.png',
      ),
    );
  });
}