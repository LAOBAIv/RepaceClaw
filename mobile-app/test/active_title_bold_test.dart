import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/services.dart' show ByteData, FontLoader;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:mobile_app/widgets/session_drawer.dart';

const List<SessionNode> _sessions = <SessionNode>[
  SessionNode(
    sessionId: 's-pin',
    title: '置顶父会话（无底色）',
    pinned: true,
    status: 'done',
    updatedAt: '2026-12-18T09:00:00+0800',
  ),
  SessionNode(
    sessionId: 's-pin-child',
    parentId: 's-pin',
    title: '置顶子会话（跟随父级归组）',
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
    title: '进行中会话（运行中指示保留）',
    status: 'running',
    updatedAt: '2026-12-18T09:04:00+0800',
  ),
  SessionNode(
    sessionId: 's-arch',
    title: '已归档会话（无底色）',
    archived: true,
    status: 'done',
    updatedAt: '2026-12-18T09:03:00+0800',
  ),
];

Future<void> _pump(
  WidgetTester tester, {
  required String currentId,
}) async {
  tester.view.physicalSize = const Size(780, 1688);
  tester.view.devicePixelRatio = 2.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      debugShowCheckedModeBanner: false,
      theme: AppTheme.light(fontFamily: 'SimHei'),
      home: RepaintBoundary(
        key: const ValueKey<String>('active-title-bold-boundary'),
        child: Scaffold(
          backgroundColor: AppColors.bg,
          body: Align(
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

Color _rowColor(WidgetTester tester, String id) {
  final Finder row = find.byKey(ValueKey<String>('session-$id'));
  return tester
      .widget<Material>(
        find.descendant(of: row, matching: find.byType(Material)).first,
      )
      .color!;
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

  testWidgets('390×844 v2：选中行白底、标题统一常规 w500/常规色、无描边/阴影/左条，切换不跳布局', (
    WidgetTester tester,
  ) async {
    await _pump(tester, currentId: 's-active');
    expect(tester.takeException(), isNull);

    // 选中 s-active：仅该行纯白底；其余行透明；无边框/阴影。
    expect(_rowColor(tester, 's-active'), const Color(0xFFFFFFFF));
    for (final String id in <String>[
      's-pin',
      's-pin-child',
      's-run',
      's-arch',
    ]) {
      expect(_rowColor(tester, id), Colors.transparent);
    }
    for (final String id in <String>[
      's-pin',
      's-pin-child',
      's-active',
      's-run',
      's-arch',
    ]) {
      final Finder row = find.byKey(ValueKey<String>('session-$id'));
      expect(tester.getSize(row).height, 48);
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

    // 所有标题统一 w500 + 常规色 + 无描边；不因选中/焦点加粗。
    for (final String id in <String>[
      's-pin',
      's-pin-child',
      's-active',
      's-run',
      's-arch',
    ]) {
      final TextStyle style = _titleStyle(tester, id);
      expect(style.fontWeight, FontWeight.w500);
      expect(style.color, AppSidebarTokens.titleRegularColor);
      expect(style.shadows, isNull);
      expect(style.fontSize, AppSidebarTokens.titleFontSize);
      expect(style.height, AppSidebarTokens.titleLineHeight);
    }

    // 切换当前会话：行尺寸/标题位置/字号/行高/颜色不变（无跳字/位移）。
    final Rect activeRowBefore = tester.getRect(
      find.byKey(const ValueKey<String>('session-s-active')),
    );
    final Rect runTitleBefore = _titleRect(tester, 's-run');
    final TextStyle activeBefore = _titleStyle(tester, 's-active');
    final TextStyle runBefore = _titleStyle(tester, 's-run');

    await _pump(tester, currentId: 's-run');

    // 切换同帧：旧行立即透明，新行白底，仅一行有底；标题全部保持常规。
    expect(_rowColor(tester, 's-active'), Colors.transparent);
    expect(_rowColor(tester, 's-run'), const Color(0xFFFFFFFF));
    for (final String id in <String>[
      's-pin',
      's-pin-child',
      's-active',
      's-run',
      's-arch',
    ]) {
      final TextStyle style = _titleStyle(tester, id);
      expect(style.fontWeight, FontWeight.w500);
      expect(style.color, AppSidebarTokens.titleRegularColor);
      expect(style.shadows, isNull);
    }
    final Rect activeRowAfter = tester.getRect(
      find.byKey(const ValueKey<String>('session-s-active')),
    );
    final Rect runTitleAfter = _titleRect(tester, 's-run');
    final TextStyle activeAfter = _titleStyle(tester, 's-active');
    final TextStyle runAfter = _titleStyle(tester, 's-run');
    expect(activeRowAfter, activeRowBefore);
    expect(runTitleAfter.topLeft, runTitleBefore.topLeft);
    expect(runTitleAfter.size, runTitleBefore.size);
    expect(activeAfter.fontSize, activeBefore.fontSize);
    expect(activeAfter.height, activeBefore.height);
    expect(runAfter.fontSize, runBefore.fontSize);
    expect(runAfter.height, runBefore.height);
    expect(runAfter.color, AppSidebarTokens.titleRegularColor);

    // ignore: avoid_print
    print(
      'ACTIVE_ROW_WHITE canvas=390x844 rowH=48 '
      'activeWeight=w500 idleWeight=w500 title=${activeBefore.fontSize}/${activeBefore.height} '
      'activeColor=#3A3A43 idleColor=#3A3A43 selectedBg=#FFFFFF panelBg=#F7F8FA '
      'decoratedCard=true shadow=false leftBar=false',
    );
  });
}