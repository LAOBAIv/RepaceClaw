import 'support/fake_account_defaults.dart';
import 'dart:io';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:dio/dio.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart' show FontLoader;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

const String _outDir = r'D:\agent-workspace\report\dev\assets\style-opt';

class _OptShotClient extends ApiClient with FakeAccountDefaults {
  _OptShotClient() : super(token: 't', baseUrl: 'https://example.test');

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    return const <SessionNode>[
      SessionNode(
        sessionId: 't2',
        title: '豆包工作使用教程',
        status: 'running',
        updatedAt: '2026-12-15T09:30:00+0800',
      ),
      SessionNode(
        sessionId: 'c1',
        parentId: 't2',
        title: '补充嘉宾背景',
        status: 'done',
        updatedAt: '2026-12-15T09:20:00+0800',
      ),
      SessionNode(
        sessionId: 't1',
        title: '整理采访速记',
        status: 'done',
        updatedAt: '2026-12-15T09:00:00+0800',
      ),
    ];
  }

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async =>
      const <TaskRecord>[];

  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => const <ChatMessage>[];

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) => const Stream<TaskEvent>.empty();
}

Future<void> _loadFonts() async {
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
}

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
  setUpAll(_loadFonts);

  testWidgets('shot drawer opt open and closed', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    SharedPreferences.setMockInitialValues(<String, Object>{});
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      RepaintBoundary(
        key: boundary,
        child: MaterialApp(
          debugShowCheckedModeBanner: false,
          theme: AppTheme.light(fontFamily: 'SimHei'),
          home: ConversationPage(
            client: _OptShotClient(),
            onLogout: () async {},
            sessionClock: DateTime(2026, 12, 15, 9, 30),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 360));

    await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 320));
    await tester.pump(const Duration(milliseconds: 320));
    await _shot(tester, boundary, '$_outDir\\app-drawer-opt-open.png');

    await tester.tapAt(const Offset(390 * 0.92, 422));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    await _shot(tester, boundary, '$_outDir\\app-drawer-opt-closed.png');
  });
}