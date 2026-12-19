import 'dart:io';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart' show FontLoader;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:mobile_app/widgets/session_drawer.dart';

const String _outDir = r'D:\agent-workspace\report\dev\assets\style-opt';

List<SessionNode> _sessions() => <SessionNode>[
  const SessionNode(
    sessionId: 't2',
    title: '豆包工作使用教程',
    status: 'running',
    updatedAt: '2026-12-15T09:30:00+0800',
  ),
  const SessionNode(
    sessionId: 'c1',
    parentId: 't2',
    title: '补充嘉宾背景',
    status: 'running',
    updatedAt: '2026-12-15T09:20:00+0800',
  ),
  const SessionNode(
    sessionId: 'c2',
    parentId: 't2',
    title: '整理第二场',
    status: 'done',
    updatedAt: '2026-12-15T09:10:00+0800',
  ),
  const SessionNode(
    sessionId: 't1',
    title: '整理采访速记',
    status: 'done',
    updatedAt: '2026-12-15T09:00:00+0800',
  ),
];

Future<void> _shot(WidgetTester tester, GlobalKey boundary, String path) async {
  await tester.pump();
  await tester.runAsync(() async {
    final RenderRepaintBoundary b =
        boundary.currentContext!.findRenderObject()! as RenderRepaintBoundary;
    final ui.Image image = await b.toImage(pixelRatio: 2);
    final ByteData? data = await image.toByteData(
      format: ui.ImageByteFormat.png,
    );
    final File f = File(path);
    f.parent.createSync(recursive: true);
    f.writeAsBytesSync(data!.buffer.asUint8List());
  });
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
    final Uint8List latin = File('C:/Windows/Fonts/arial.ttf').readAsBytesSync();
    await (FontLoader('Arial')
          ..addFont(Future<ByteData>.value(ByteData.view(latin.buffer))))
        .load();
  });

  Future<void> pump(WidgetTester tester, GlobalKey boundary, Set<String> collapsed) async {
    tester.view.physicalSize = const Size(320, 844);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      RepaintBoundary(
        key: boundary,
        child: MaterialApp(
          debugShowCheckedModeBanner: false,
          theme: AppTheme.light(fontFamily: 'SimHei'),
          home: Scaffold(
            body: SizedBox(
              width: 320,
              height: 844,
              child: SessionDrawer(
                sessions: _sessions(),
                currentId: 't2',
                collapsed: collapsed,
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
    await tester.pump(const Duration(milliseconds: 120));
  }

  testWidgets('shot expanded', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    await pump(tester, boundary, const <String>{});
    await _shot(tester, boundary, '$_outDir\\sidebar-toggle-app-expanded.png');
  });

  testWidgets('shot collapsed', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    await pump(tester, boundary, const <String>{'t2'});
    await _shot(tester, boundary, '$_outDir\\sidebar-toggle-app-collapsed.png');
  });
}