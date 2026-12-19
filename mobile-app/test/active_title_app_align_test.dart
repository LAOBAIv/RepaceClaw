import 'dart:io';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart' show ByteData, FontLoader;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:mobile_app/widgets/session_drawer.dart';

/// active-row-white v2 APP 端验收：
/// - 亮色抽屉容器 #F7F8FA、选中行纯白 #FFFFFF；暗色容器 #1C1C24、选中行 #30303C；
/// - 激活 = 当前选中行（不依赖焦点/前台），切换同帧旧行透明、仅一行有底；
/// - 所有标题统一 w500 + 常规色，无 w800/700/600、无激活色、无描边；
/// - 无左条/边框/阴影；行高与热区不变；失焦/切后台保留当前行白底。
const List<SessionNode> _sessions = <SessionNode>[
  SessionNode(
    sessionId: 's-pin',
    title: '置顶父会话',
    pinned: true,
    status: 'done',
    updatedAt: '2026-12-18T09:00:00+0800',
  ),
  SessionNode(
    sessionId: 's-pin-child',
    parentId: 's-pin',
    title: '置顶子会话',
    status: 'done',
    updatedAt: '2026-12-18T08:55:00+0800',
  ),
  SessionNode(
    sessionId: 's-active',
    title: '当前选中会话标题',
    status: 'done',
    updatedAt: '2026-12-18T09:05:00+0800',
  ),
  SessionNode(
    sessionId: 's-run',
    title: '待切换会话',
    status: 'running',
    updatedAt: '2026-12-18T09:04:00+0800',
  ),
  SessionNode(
    sessionId: 's-arch',
    title: '已归档会话',
    archived: true,
    status: 'done',
    updatedAt: '2026-12-18T09:03:00+0800',
  ),
];

const ValueKey<String> _boundaryKey = ValueKey<String>(
  'active-row-white-app-boundary',
);

const List<String> _allIds = <String>[
  's-pin',
  's-pin-child',
  's-active',
  's-run',
  's-arch',
];

/// 输出 390×844 像素 golden：逻辑布局 390×844（物理 780×1688 @2x 视口），
/// 以 pixelRatio=1.0 截图得到 390×844 PNG。
Future<void> _expectGolden390x844(WidgetTester tester, String path) async {
  final RenderRepaintBoundary boundary =
      tester.renderObject<RenderRepaintBoundary>(find.byKey(_boundaryKey));
  final List<int>? actual = await tester.runAsync<List<int>>(() async {
    final ui.Image image = await boundary.toImage(pixelRatio: 1.0);
    final int width = image.width;
    final int height = image.height;
    final ByteData? data =
        await image.toByteData(format: ui.ImageByteFormat.png);
    image.dispose();
    expect(width, 390);
    expect(height, 844);
    return data!.buffer.asUint8List();
  });
  final File file = File(path);
  if (autoUpdateGoldenFiles || !file.existsSync()) {
    file.parent.createSync(recursive: true);
    file.writeAsBytesSync(actual!);
  } else {
    expect(
      actual,
      file.readAsBytesSync(),
      reason: 'Golden $path 与当前渲染不一致；确认样式变更后用 --update-goldens 更新',
    );
  }
}

Future<void> _pump(
  WidgetTester tester, {
  required String? currentId,
  bool dark = false,
  FocusNode? inputFocus,
}) async {
  tester.view.physicalSize = const Size(780, 1688);
  tester.view.devicePixelRatio = 2.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    RepaintBoundary(
      key: _boundaryKey,
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: dark
            ? AppTheme.dark(fontFamily: 'SimHei')
            : AppTheme.light(fontFamily: 'SimHei'),
        home: Scaffold(
          backgroundColor: dark ? AppDarkColors.bg : AppColors.bg,
          body: Stack(
            children: <Widget>[
              Align(
                alignment: Alignment.centerLeft,
                child: SizedBox(
                  width: 390,
                  height: 844,
                  child: SessionDrawer(
                    sessions: _sessions,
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
                    now: DateTime(2026, 12, 18, 9, 30),
                  ),
                ),
              ),
              // 真实输入框位于截图边界之外：用于验证焦点移到输入框后不改变选中行底色。
              Positioned(
                left: -2000,
                top: 0,
                child: Material(
                  child: SizedBox(
                    width: 120,
                    child: TextField(
                      key: const ValueKey<String>('outside-input'),
                      focusNode: inputFocus,
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 100));
}

TextStyle _titleStyle(WidgetTester tester, String id) {
  final Finder t = find.descendant(
    of: find.byKey(ValueKey<String>('session-$id-title')),
    matching: find.byType(Text),
  );
  return tester.widget<Text>(t).style!;
}

Rect _titleRect(WidgetTester tester, String id) {
  final Finder t = find.descendant(
    of: find.byKey(ValueKey<String>('session-$id-title')),
    matching: find.byType(Text),
  );
  return tester.getRect(t);
}

Material _rowMaterial(WidgetTester tester, String id) {
  final Finder row = find.byKey(ValueKey<String>('session-$id'));
  return tester.widget<Material>(
    find.descendant(of: row, matching: find.byType(Material)).first,
  );
}

InkWell _titleInk(WidgetTester tester, String id) {
  return tester.widget<InkWell>(
    find.byKey(ValueKey<String>('session-$id-title')),
  );
}

int _selectedRowCount(WidgetTester tester, Color selectedColor) {
  final Iterable<Material> materials = tester.widgetList<Material>(
    find.descendant(
      of: find.byType(SessionDrawer),
      matching: find.byType(Material),
    ),
  );
  return materials.where((Material m) => m.color == selectedColor).length;
}

void _expectContainerBg(WidgetTester tester, Color expected) {
  final Iterable<Material> materials = tester.widgetList<Material>(
    find.descendant(
      of: find.byType(SessionDrawer),
      matching: find.byType(Material),
    ),
  );
  expect(
    materials.any((Material m) => m.color == expected),
    isTrue,
    reason: '抽屉容器/Material 底色应为 $expected',
  );
  final Iterable<Container> containers = tester.widgetList<Container>(
    find.descendant(
      of: find.byType(SessionDrawer),
      matching: find.byType(Container),
    ),
  );
  expect(
    containers.any((Container c) {
      final Decoration? d = c.decoration;
      return d is BoxDecoration && d.color == expected;
    }),
    isTrue,
    reason: '抽屉外层 Container 底色应为 $expected',
  );
}

void _expectRegular(TextStyle style, {bool dark = false}) {
  expect(style.fontWeight, FontWeight.w500);
  expect(style.fontWeight, isNot(FontWeight.w800));
  expect(style.fontWeight, isNot(FontWeight.w700));
  expect(style.fontWeight, isNot(FontWeight.w600));
  expect(
    style.color,
    dark
        ? AppSidebarTokens.titleRegularDarkColor
        : AppSidebarTokens.titleRegularColor,
  );
  expect(
    style.color,
    dark ? const Color(0xFFC9C9D2) : const Color(0xFF3A3A43),
  );
  expect(style.shadows, isNull);
  expect(style.fontSize, AppSidebarTokens.titleFontSize);
  expect(style.height, AppSidebarTokens.titleLineHeight);
}

void _expectNoRowBarBorderShadow(WidgetTester tester, String id) {
  final Finder row = find.byKey(ValueKey<String>('session-$id'));
  final Iterable<Container> boxes = tester.widgetList<Container>(
    find.descendant(of: row, matching: find.byType(Container)),
  );
  for (final Container box in boxes) {
    final Decoration? d = box.decoration;
    if (d is BoxDecoration) {
      expect(d.boxShadow, isNull);
      expect(d.border, isNull);
      if (d.shape != BoxShape.circle) {
        expect(d.color, isNot(AppSidebarTokens.rowSelectedColor));
      }
    }
  }
  // 无左侧强调条：行内不存在宽度 3 的条状容器；固定占位在 SessionListPage，
  // 抽屉行本身没有该元素。
  final Iterable<Container> bars = boxes.where(
    (Container c) => c.constraints?.maxWidth == 3.0,
  );
  expect(bars, isEmpty);
  final Material m = _rowMaterial(tester, id);
  expect(m.elevation, 0.0);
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

  testWidgets('当前选中行白底：亮容器 #F7F8FA、选中行 #FFFFFF、标题统一 w500 无描边、无左条/边框/阴影', (
    WidgetTester tester,
  ) async {
    // token 自检。
    expect(AppSidebarTokens.sidebarBgColor, const Color(0xFFF7F8FA));
    expect(AppSidebarTokens.rowSelectedColor, const Color(0xFFFFFFFF));
    expect(AppSidebarTokens.titleRegularColor, const Color(0xFF3A3A43));
    expect(AppSidebarTokens.titleRegularWeight, FontWeight.w500);

    await _pump(tester, currentId: 's-active');
    expect(tester.takeException(), isNull);

    _expectContainerBg(tester, const Color(0xFFF7F8FA));
    expect(_selectedRowCount(tester, const Color(0xFFFFFFFF)), 1);

    final Material activeRow = _rowMaterial(tester, 's-active');
    expect(activeRow.color, const Color(0xFFFFFFFF));
    expect(
      activeRow.borderRadius,
      BorderRadius.circular(AppSidebarTokens.rowRadius),
    );
    expect(activeRow.color, AppSidebarTokens.rowSelectedColor);

    for (final String id in <String>[
      's-pin',
      's-pin-child',
      's-run',
      's-arch',
    ]) {
      expect(_rowMaterial(tester, id).color, Colors.transparent);
    }

    // 所有标题统一常规字重/常规色，无 w800/描边。
    for (final String id in _allIds) {
      _expectRegular(_titleStyle(tester, id));
    }
    // 选中行 hover 不变灰；非选中行 hover 保持 #F1F1F5。
    expect(_titleInk(tester, 's-active').hoverColor, Colors.transparent);
    expect(_titleInk(tester, 's-run').hoverColor, AppColors.hover);

    // 行高 48 与行尾热区 40×40 不变；无左条/边框/阴影。
    final Finder row = find.byKey(const ValueKey<String>('session-s-active'));
    expect(tester.getSize(row).height, 48);
    expect(
      tester.getSize(
        find.descendant(
          of: row,
          matching: find.byKey(const ValueKey<String>('new-sub')),
        ),
      ),
      const Size(40, 40),
    );
    expect(
      tester.getSize(
        find.descendant(
          of: row,
          matching: find.byKey(const ValueKey<String>('session-toggle')),
        ),
      ),
      const Size(40, 40),
    );
    for (final String id in _allIds) {
      _expectNoRowBarBorderShadow(tester, id);
    }

    await _expectGolden390x844(
      tester,
      '../report/dev/assets/active-row-white-app/light-active-row-390x844.png',
    );
  });

  testWidgets('切换会话当帧：旧行透明、新行得白底、仅一行有底，标题均保持常规且布局不跳动', (
    WidgetTester tester,
  ) async {
    await _pump(tester, currentId: 's-active');
    expect(_rowMaterial(tester, 's-active').color, const Color(0xFFFFFFFF));
    expect(_rowMaterial(tester, 's-run').color, Colors.transparent);
    final Rect oldRowBefore =
        tester.getRect(find.byKey(const ValueKey<String>('session-s-run')));
    final Rect oldTitleBefore = _titleRect(tester, 's-run');

    await _pump(tester, currentId: 's-run');
    expect(_rowMaterial(tester, 's-active').color, Colors.transparent);
    expect(_rowMaterial(tester, 's-run').color, const Color(0xFFFFFFFF));
    expect(_selectedRowCount(tester, const Color(0xFFFFFFFF)), 1);
    for (final String id in _allIds) {
      _expectRegular(_titleStyle(tester, id));
    }
    // 同一行从透明变白底，行矩形和标题位置/尺寸不变。
    expect(
      tester.getRect(find.byKey(const ValueKey<String>('session-s-run'))),
      oldRowBefore,
    );
    expect(_titleRect(tester, 's-run'), oldTitleBefore);

    await _expectGolden390x844(
      tester,
      '../report/dev/assets/active-row-white-app/light-switched-old-transparent-390x844.png',
    );
  });

  testWidgets('输入框失焦与 App lifecycle：保留当前选中行白底，不残留旧行，不恢复加粗', (
    WidgetTester tester,
  ) async {
    addTearDown(() {
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    });
    final FocusNode inputFocus = FocusNode(debugLabel: 'outside-input');
    addTearDown(inputFocus.dispose);
    await _pump(
      tester,
      currentId: 's-active',
      inputFocus: inputFocus,
    );
    expect(_rowMaterial(tester, 's-active').color, const Color(0xFFFFFFFF));

    // 焦点移到输入框：当前行保留白底，标题仍 w500 常规色。
    inputFocus.requestFocus();
    await tester.pump();
    expect(inputFocus.hasFocus, isTrue);
    expect(_rowMaterial(tester, 's-active').color, const Color(0xFFFFFFFF));
    expect(_rowMaterial(tester, 's-run').color, Colors.transparent);
    expect(_selectedRowCount(tester, const Color(0xFFFFFFFF)), 1);
    for (final String id in _allIds) {
      _expectRegular(_titleStyle(tester, id));
    }

    await _expectGolden390x844(
      tester,
      '../report/dev/assets/active-row-white-app/light-blur-keeps-active-390x844.png',
    );

    // 切后台/失活/恢复：当前行白底保持，旧行透明，仅一行有底，标题全常规。
    for (final AppLifecycleState state in <AppLifecycleState>[
      AppLifecycleState.inactive,
      AppLifecycleState.hidden,
      AppLifecycleState.paused,
      AppLifecycleState.hidden,
      AppLifecycleState.inactive,
      AppLifecycleState.resumed,
    ]) {
      tester.binding.handleAppLifecycleStateChanged(state);
      await tester.pump();
      expect(_rowMaterial(tester, 's-active').color, const Color(0xFFFFFFFF));
      expect(_rowMaterial(tester, 's-run').color, Colors.transparent);
      expect(_selectedRowCount(tester, const Color(0xFFFFFFFF)), 1);
      for (final String id in _allIds) {
        _expectRegular(_titleStyle(tester, id));
      }
    }
  });

  testWidgets('自动进入/恢复当前会话：无需用户聚焦即当前行白底，无双行底色残留', (
    WidgetTester tester,
  ) async {
    await _pump(tester, currentId: 's-pin-child');
    expect(_rowMaterial(tester, 's-pin-child').color, const Color(0xFFFFFFFF));
    expect(_rowMaterial(tester, 's-pin').color, Colors.transparent);
    expect(_rowMaterial(tester, 's-active').color, Colors.transparent);
    expect(_selectedRowCount(tester, const Color(0xFFFFFFFF)), 1);
    for (final String id in _allIds) {
      _expectRegular(_titleStyle(tester, id));
    }

    // currentId=null（新对话）时所有行透明。
    await _pump(tester, currentId: null);
    expect(_selectedRowCount(tester, const Color(0xFFFFFFFF)), 0);
    for (final String id in _allIds) {
      expect(_rowMaterial(tester, id).color, Colors.transparent);
      _expectRegular(_titleStyle(tester, id));
    }
  });

  testWidgets('暗色主题：容器 #1C1C24、选中行 #30303C、标题统一 #C9C9D2/w500 无描边', (
    WidgetTester tester,
  ) async {
    expect(AppDarkColors.sidebarBg, const Color(0xFF1C1C24));
    expect(AppDarkColors.rowSelected, const Color(0xFF30303C));
    expect(AppDarkColors.sidebarTitle, const Color(0xFFC9C9D2));
    expect(AppSidebarTokens.sidebarBgDarkColor, const Color(0xFF1C1C24));
    expect(AppSidebarTokens.rowSelectedDarkColor, const Color(0xFF30303C));
    expect(AppSidebarTokens.titleRegularDarkColor, const Color(0xFFC9C9D2));

    await _pump(tester, currentId: 's-active', dark: true);
    _expectContainerBg(tester, const Color(0xFF1C1C24));
    expect(_selectedRowCount(tester, const Color(0xFF30303C)), 1);

    final Material activeRow = _rowMaterial(tester, 's-active');
    expect(activeRow.color, const Color(0xFF30303C));
    expect(activeRow.borderRadius,
        BorderRadius.circular(AppSidebarTokens.rowRadius));
    for (final String id in <String>[
      's-pin',
      's-pin-child',
      's-run',
      's-arch',
    ]) {
      expect(_rowMaterial(tester, id).color, Colors.transparent);
    }
    for (final String id in _allIds) {
      _expectRegular(_titleStyle(tester, id), dark: true);
      _expectNoRowBarBorderShadow(tester, id);
    }
    expect(_titleInk(tester, 's-active').hoverColor, Colors.transparent);
    expect(_titleInk(tester, 's-run').hoverColor, AppDarkColors.hover);
    expect(AppDarkColors.hover, const Color(0xFF2D2D38));

    await _expectGolden390x844(
      tester,
      '../report/dev/assets/active-row-white-app/dark-active-row-390x844.png',
    );

    // 暗色切换：旧行透明、新行 #30303C，仅一行有底，标题仍统一常规。
    await _pump(tester, currentId: 's-run', dark: true);
    expect(_rowMaterial(tester, 's-active').color, Colors.transparent);
    expect(_rowMaterial(tester, 's-run').color, const Color(0xFF30303C));
    expect(_selectedRowCount(tester, const Color(0xFF30303C)), 1);
    for (final String id in _allIds) {
      _expectRegular(_titleStyle(tester, id), dark: true);
    }
  });
}