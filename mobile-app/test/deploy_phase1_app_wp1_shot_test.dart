import 'dart:io';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart' show FontLoader;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/pages/deploy_reference_page.dart';
import 'package:mobile_app/theme/app_theme.dart';

const String _outDir =
    r'D:\agent-workspace\report\dev\assets\deploy-phase1-app-wp1';
const int _fixedNow = 1797650000000;
int _pageKeySeq = 0;

ThemeData _testTheme() {
  final ThemeData base = AppTheme.light(fontFamily: 'SimHei');
  final TextStyle btnStyle = AppText.t15s.copyWith(fontFamily: 'SimHei');
  return base.copyWith(
    filledButtonTheme: FilledButtonThemeData(
      style: base.filledButtonTheme.style?.copyWith(
        textStyle: WidgetStatePropertyAll<TextStyle>(btnStyle),
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: base.outlinedButtonTheme.style?.copyWith(
        textStyle: WidgetStatePropertyAll<TextStyle>(btnStyle),
      ),
    ),
  );
}

Future<void> _loadFonts() async {
  final Uint8List iconBytes = File(
    'C:/flutter/flutter/bin/cache/artifacts/material_fonts/MaterialIcons-Regular.otf',
  ).readAsBytesSync();
  await (FontLoader(
    'MaterialIcons',
  )..addFont(Future<ByteData>.value(ByteData.view(iconBytes.buffer)))).load();
  final Uint8List cjk = File('C:/Windows/Fonts/simhei.ttf').readAsBytesSync();
  await (FontLoader(
    'SimHei',
  )..addFont(Future<ByteData>.value(ByteData.view(cjk.buffer)))).load();
}

Future<void> _shot(WidgetTester tester, GlobalKey boundary, String name) async {
  await tester.pump();
  await tester.runAsync(() async {
    final RenderRepaintBoundary b =
        boundary.currentContext!.findRenderObject()! as RenderRepaintBoundary;
    final ui.Image image = await b.toImage(pixelRatio: 2);
    final ByteData? data = await image.toByteData(
      format: ui.ImageByteFormat.png,
    );
    final File f = File('$_outDir\\$name');
    f.parent.createSync(recursive: true);
    f.writeAsBytesSync(data!.buffer.asUint8List());
    image.dispose();
  });
}

Future<void> _open(
  WidgetTester tester,
  GlobalKey boundary, {
  Size size = const Size(390, 844),
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  await tester.pumpWidget(
    RepaintBoundary(
      key: boundary,
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: _testTheme(),
        home: DeployReferencePage(
          key: ValueKey<int>(_pageKeySeq++),
          clock: () => _fixedNow,
          autoTick: false,
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _reveal(WidgetTester tester, String key) async {
  final Finder f = find.byKey(ValueKey<String>(key));
  await tester.ensureVisible(f);
  await tester.pumpAndSettle();
}

Future<void> _tap(WidgetTester tester, String key) async {
  final Finder f = find.byKey(ValueKey<String>(key));
  await tester.ensureVisible(f);
  await tester.pumpAndSettle();
  await tester.tap(f);
  await tester.pumpAndSettle();
}

void main() {
  setUpAll(_loadFonts);

  testWidgets('截图 01-03 默认/runtime 开设备选择/canceling', (
    WidgetTester tester,
  ) async {
    final GlobalKey boundary = GlobalKey();
    addTearDown(tester.view.reset);
    await _open(tester, boundary);
    expect(tester.takeException(), isNull);
    await _shot(tester, boundary, '01-default-runtime-off-390x844.png');
    await _tap(tester, 'mock-runtime-switch');
    await _reveal(tester, 'device-selector');
    await _shot(tester, boundary, '02-runtime-on-device-selector-390x844.png');
    await _tap(tester, 'task-item-t_mock_canceling');
    await _reveal(tester, 'state-box-canceling');
    await _shot(tester, boundary, '03-canceling-countdown-390x844.png');
  });

  testWidgets('截图 04-06 审批 pending/自审批禁用/allow', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    addTearDown(tester.view.reset);
    await _open(tester, boundary);
    await _tap(tester, 'mock-runtime-switch');
    await _tap(tester, 'task-item-t_mock_approval');
    await _reveal(tester, 'approval-card');
    expect(
      find.byKey(const ValueKey<String>('approval-countdown')),
      findsOneWidget,
    );
    await _shot(tester, boundary, '04-approval-pending-countdown-390x844.png');
    await _tap(tester, 'mock-viewer-initiator');
    await _reveal(tester, 'self-approval-blocked');
    await _shot(tester, boundary, '05-approval-self-blocked-390x844.png');
    await _tap(tester, 'mock-viewer-other');
    await _tap(tester, 'approval-allow');
    await _reveal(tester, 'approval-result');
    await _shot(tester, boundary, '06-approval-allowed-mock-390x844.png');
  });

  testWidgets('截图 07 审批过期', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    addTearDown(tester.view.reset);
    await _open(tester, boundary);
    await _tap(tester, 'mock-runtime-switch');
    await _tap(tester, 'task-item-t_mock_approval_expired');
    await _reveal(tester, 'approval-expired-notice');
    await _shot(tester, boundary, '07-approval-expired-390x844.png');
  });

  testWidgets('截图 08-09 证据不可用/未知事件忽略', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    addTearDown(tester.view.reset);
    await _open(tester, boundary);
    await _tap(tester, 'mock-evidence-toggle');
    await _reveal(tester, 'evidence-unavailable');
    await _shot(tester, boundary, '08-evidence-unavailable-390x844.png');
    await _tap(tester, 'mock-inject-unknown');
    await _reveal(tester, 'event-log');
    await _shot(tester, boundary, '09-unknown-event-ignored-390x844.png');
  });

  testWidgets('截图 10 旧 native 只读', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    addTearDown(tester.view.reset);
    await _open(tester, boundary);
    await _tap(tester, 'task-item-t_mock_native');
    await _reveal(tester, 'native-compat-note');
    await _shot(tester, boundary, '10-native-readonly-390x844.png');
  });

  testWidgets('截图 11 取消二次确认弹层', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    addTearDown(tester.view.reset);
    await _open(tester, boundary);
    await _tap(tester, 'task-item-t_mock_lease');
    await _tap(tester, 'cancel-task-btn');
    expect(
      find.byKey(const ValueKey<String>('cancel-confirm-dialog')),
      findsOneWidget,
    );
    await _shot(tester, boundary, '11-cancel-confirm-dialog-390x844.png');
    await _tap(tester, 'cancel-confirm-dismiss');
    expect(
      find.byKey(const ValueKey<String>('cancel-confirm-dialog')),
      findsNothing,
    );
  });

  testWidgets('截图 12-13 窄屏 320×640 默认/审批', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    addTearDown(tester.view.reset);
    await _open(tester, boundary, size: const Size(320, 640));
    expect(tester.takeException(), isNull);
    await _shot(tester, boundary, '12-narrow-320x640-default.png');
    await _tap(tester, 'mock-runtime-switch');
    expect(find.text('全局 runtime 开关：开'), findsOneWidget);
    await _tap(tester, 'task-item-t_mock_approval');
    await _reveal(tester, 'approval-card');
    expect(tester.takeException(), isNull);
    await _shot(tester, boundary, '13-narrow-320x640-approval.png');
    await _reveal(tester, 'approval-allow');
    expect(tester.takeException(), isNull);
    await _shot(tester, boundary, '14-narrow-320x640-approval-actions.png');
  });
}
