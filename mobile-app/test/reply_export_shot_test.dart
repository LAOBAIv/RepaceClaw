import 'dart:io';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/services.dart' show ByteData, FontLoader;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/file_transfer.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/reply_export.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/fake_account_defaults.dart';

const String _shotReply = '这是 HTML/CSS/JS 导出示例。\n\n'
    '```html\n'
    '<!DOCTYPE html>\n'
    '<html><body><h1>你好</h1></body></html>\n'
    '```\n\n'
    '```css\n'
    'body { color: #111; }\n'
    '```\n\n'
    '```js\n'
    'console.log("ok");\n'
    '```';

class _ShotClient extends ApiClient with FakeAccountDefaults {
  _ShotClient()
    : super(baseUrl: 'https://example.test', token: 'test-token');

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    return const <SessionNode>[
      SessionNode(
        sessionId: 's-export',
        title: '代码块导出示例',
        status: 'running',
        updatedAt: '2026-12-18T09:00:00+0800',
      ),
    ];
  }

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[];

  @override
  Future<List<ModelOption>> fetchModels() async => kBuiltinModels;

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async {
    return const <TaskRecord>[];
  }

  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async {
    if (sessionId != 's-export') return const <ChatMessage>[];
    return const <ChatMessage>[
      ChatMessage(
        messageId: 'm-u1',
        sessionId: 's-export',
        role: 'user',
        text: '给我一个网页示例',
        createdAt: '2026-12-18T09:00:00+0800',
      ),
      ChatMessage(
        messageId: 'm-a1',
        sessionId: 's-export',
        role: 'assistant',
        text: _shotReply,
        createdAt: '2026-12-18T09:00:05+0800',
      ),
    ];
  }

  @override
  Future<SessionNode> updateSession(
    String id, {
    String? title,
    String? parentId,
    bool clearParent = false,
    String? status,
  }) async {
    return SessionNode(
      sessionId: id,
      title: title ?? '代码块导出示例',
      status: status ?? 'running',
      updatedAt: '2026-12-18T09:00:00+0800',
    );
  }

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) => const Stream<TaskEvent>.empty();
}

Widget _host(
  Widget page,
  GlobalKey boundary, {
  required Size canvas,
}) {
  const double dpr = 2;
  return RepaintBoundary(
    key: boundary,
    child: SizedBox(
      width: canvas.width * dpr,
      height: canvas.height * dpr,
      child: Stack(
        alignment: Alignment.topLeft,
        textDirection: TextDirection.ltr,
        clipBehavior: Clip.none,
        children: [
          Positioned(
            left: 0,
            top: 0,
            width: canvas.width,
            height: canvas.height,
            child: Transform.scale(
              scale: dpr,
              alignment: Alignment.topLeft,
              child: SizedBox(
                width: canvas.width,
                height: canvas.height,
                child: Builder(
                  builder: (BuildContext _) {
                    final ThemeData base = AppTheme.light(fontFamily: 'SimHei');
                    return MaterialApp(
                      debugShowCheckedModeBanner: false,
                      theme: base.copyWith(
                        snackBarTheme: base.snackBarTheme.copyWith(
                          contentTextStyle: const TextStyle(
                            fontFamily: 'SimHei',
                            fontSize: 14,
                            color: Color(0xFFF7F7F8),
                          ),
                        ),
                      ),
                      builder: (BuildContext context, Widget? child) {
                        return MediaQuery(
                          data: MediaQuery.of(context).copyWith(
                            size: canvas,
                            devicePixelRatio: dpr,
                            padding: EdgeInsets.zero,
                            viewPadding: EdgeInsets.zero,
                          ),
                          child: child ?? const SizedBox.shrink(),
                        );
                      },
                      home: page,
                    );
                  },
                ),
              ),
            ),
          ),
        ],
      ),
    ),
  );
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
    final Uint8List mono = File('C:/Windows/Fonts/consola.ttf').readAsBytesSync();
    await (FontLoader('monospace')
          ..addFont(Future<ByteData>.value(ByteData.view(mono.buffer))))
        .load();
    final Uint8List latin = File('C:/Windows/Fonts/arial.ttf').readAsBytesSync();
    await (FontLoader('Arial')
          ..addFont(Future<ByteData>.value(ByteData.view(latin.buffer))))
        .load();
  });

  Future<void> settle(WidgetTester tester) async {
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 320));
  }

  Future<void> pumpConversation(
    WidgetTester tester,
    GlobalKey boundary,
    ExportSaveCallback onExport, {
    Size canvas = const Size(390, 844),
  }) async {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    tester.view.physicalSize = canvas * 2;
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      _host(
        ConversationPage(
          client: _ShotClient(),
          onLogout: () async {},
          onExportFile: onExport,
          sessionClock: DateTime(2026, 12, 18, 9, 30),
        ),
        boundary,
        canvas: canvas,
      ),
    );
    await settle(tester);
    await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
    await settle(tester);
    await settle(tester);
    await tester.tap(
      find.byKey(const ValueKey<String>('session-s-export-title')),
    );
    await settle(tester);
    await settle(tester);
    await tester.pump(const Duration(milliseconds: 120));
  }

  ExportSaveCallback successSaver() {
    return (String name, Uint8List bytes, String? mimeType) async {
      return SavedFileResult(
        name: name,
        path: 'Download/RepaceClaw/$name',
        uri: 'content://media/external/downloads/1',
        size: bytes.length,
        sha256: sha256Hex(bytes),
        verified: true,
      );
    };
  }

  testWidgets('截图：代码块保存前 390×844', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    await pumpConversation(tester, boundary, successSaver());
    expect(
      find.byKey(const ValueKey<String>('markdown-save-0')),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey<String>('chat-export-m-a1')), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/app-codeblock-export/before-save-390x844.png',
      ),
    );
  });

  testWidgets('截图：代码块保存成功 390×844', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    await pumpConversation(tester, boundary, successSaver());
    final Finder save = find.byKey(
      const ValueKey<String>('markdown-save-0'),
    );
    await tester.ensureVisible(save);
    await tester.pump();
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.textContaining('已保存 index.html'), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/app-codeblock-export/after-save-success-390x844.png',
      ),
    );
  });

  testWidgets('截图：保存失败错误路径 390×844', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    await pumpConversation(
      tester,
      boundary,
      (String name, Uint8List bytes, String? mimeType) async =>
          throw ExportVerificationException('磁盘空间不足'),
    );
    final Finder save = find.byKey(
      const ValueKey<String>('markdown-save-1'),
    );
    await tester.ensureVisible(save);
    await tester.pump();
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.textContaining('保存失败：磁盘空间不足'), findsOneWidget);
    expect(find.textContaining('已保存'), findsNothing);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/app-codeblock-export/save-error-390x844.png',
      ),
    );
  });

  testWidgets('截图：整条回复导出成功 390×844', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    await pumpConversation(tester, boundary, successSaver());
    final Finder export = find.byKey(
      const ValueKey<String>('chat-export-m-a1'),
    );
    await tester.ensureVisible(export);
    await tester.pump();
    await tester.tap(export);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.textContaining('已导出 reply-m-a1.md'), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/app-codeblock-export/reply-export-success-390x844.png',
      ),
    );
  });

  testWidgets('截图：375 / 430 宽度无横向溢出', (WidgetTester tester) async {
    for (final double width in <double>[375, 430]) {
      final GlobalKey boundary = GlobalKey();
      await pumpConversation(
        tester,
        boundary,
        successSaver(),
        canvas: Size(width, 844),
      );
      expect(tester.takeException(), isNull, reason: 'width=$width');
      await expectLater(
        find.byKey(boundary),
        matchesGoldenFile(
          '../../report/dev/assets/app-codeblock-export/'
          'before-save-${width.toInt()}x844.png',
        ),
      );
    }
  });
}