import 'dart:async';
import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/file_transfer.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/reply_export.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:mobile_app/widgets/markdown_message.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/fake_account_defaults.dart';

const String _sampleReply = '# 页面示例\n\n'
    '下面是一份可直接打开的 HTML 和配套样式/脚本。\n\n'
    '```html\n'
    '<!DOCTYPE html>\n'
    '<html><head><title>你好</title></head><body>Hello</body></html>\n'
    '```\n\n'
    '```html\n'
    '<html><body>第二份 HTML</body></html>\n'
    '```\n\n'
    '```css\n'
    'body { color: #111; }\n'
    '```\n\n'
    '```js\n'
    'console.log("你好");\n'
    '```\n\n'
    '```json\n'
    '{"ok":true}\n'
    '```\n\n'
    '```python\n'
    'print("hi")\n'
    '```\n\n'
    '```dart\n'
    'void main() {}\n'
    '```\n\n'
    '结尾正文。';

class _ExportChatClient extends ApiClient with FakeAccountDefaults {
  _ExportChatClient()
    : super(baseUrl: 'https://example.test', token: 'test-token');

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    return const <SessionNode>[
      SessionNode(
        sessionId: 's-export',
        title: '导出测试会话',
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
        text: _sampleReply,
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
      title: title ?? '导出测试会话',
      status: status ?? 'done',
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

class _TaskReplyClient extends _ExportChatClient {
  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    return const <SessionNode>[
      SessionNode(
        sessionId: 's-task',
        title: '任务回复会话',
        status: 'running',
        updatedAt: '2026-12-18T09:00:00+0800',
      ),
    ];
  }

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async {
    if (sessionId != 's-task') return const <TaskRecord>[];
    return const <TaskRecord>[
      TaskRecord(
        taskId: 't-1',
        sessionId: 's-task',
        status: 'completed',
        instruction: '生成一个网页',
        result: '{"stdout":"# 任务回复\\n\\n正文内容"}',
        createdAt: '2026-12-18T09:00:00+0800',
        startedAt: '2026-12-18T09:00:01+0800',
        endedAt: '2026-12-18T09:00:03+0800',
      ),
    ];
  }

  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => const <ChatMessage>[];
}

void main() {
  group('reply_export 命名、嗅探与哈希', () {
    test('SHA-256 标准向量与 UTF-8 一致', () {
      expect(
        sha256Hex(utf8.encode('')),
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      );
      expect(
        sha256Hex(utf8.encode('abc')),
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      );
      expect(
        sha256Hex(utf8.encode('你好')),
        '670d9743542cae3ea7ebe36af56bd53648b0a1126162e78d81a32934a711302e',
      );
    });

    test('按语言/内容推导文件名，多个同类代码块加序号', () {
      expect(
        codeFileName(inferCodeFileKind('html', '<div></div>'), 1),
        'index.html',
      );
      expect(
        codeFileName(inferCodeFileKind('html', '<div></div>'), 2),
        'index-2.html',
      );
      expect(
        codeFileName(inferCodeFileKind('CSS', 'body{}'), 1),
        'style.css',
      );
      expect(
        codeFileName(inferCodeFileKind('javascript', 'let a=1;'), 1),
        'script.js',
      );
      expect(
        codeFileName(inferCodeFileKind('json', '{}'), 1),
        'data.json',
      );
      expect(
        codeFileName(inferCodeFileKind('python', 'print(1)'), 1),
        'main.py',
      );
      expect(
        codeFileName(inferCodeFileKind('dart', 'void main() {}'), 1),
        'code.txt',
      );
      expect(
        codeFileName(inferCodeFileKind('', '<!DOCTYPE html><html></html>'), 1),
        'index.html',
      );
      expect(
        codeFileName(inferCodeFileKind('', '{"a": 1}'), 1),
        'data.json',
      );
      expect(
        codeFileName(inferCodeFileKind('', 'not json {'), 1),
        'code.txt',
      );
      expect(
        codeMimeType(CodeFileKind.html),
        'text/html',
      );
      expect(replyExportFileName(sourceId: 'm/a 1'), 'reply-m_a_1.md');
    });

    test('保存通道回读：成功、哈希不一致与真实错误', () async {
      const MethodChannel channel = MethodChannel(
        'repaceclaw/mobile/file_transfer',
      );
      final TestDefaultBinaryMessenger messenger =
          TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
      addTearDown(() {
        messenger.setMockMethodCallHandler(channel, null);
      });

      MethodCall? captured;
      messenger.setMockMethodCallHandler(channel, (MethodCall call) async {
        captured = call;
        final Map<Object?, Object?> args =
            (call.arguments as Map<Object?, Object?>);
        final Uint8List bytes = args['bytes']! as Uint8List;
        return <String, Object?>{
          'name': args['name'],
          'path': 'Download/RepaceClaw/${args['name']}',
          'uri': 'content://downloads/1',
          'size': bytes.length,
          'sha256': sha256Hex(bytes),
          'verified': true,
        };
      });

      final SavedFileResult saved = await saveExportText(
        'index.html',
        '<!DOCTYPE html><html>你好</html>',
        'text/html',
      );
      expect(captured?.method, 'saveFileVerified');
      expect(captured?.arguments['mimeType'], 'text/html');
      expect(saved.name, 'index.html');
      expect(saved.path, 'Download/RepaceClaw/index.html');
      expect(saved.verified, isTrue);

      final String zeroHash = List<String>.filled(64, '0').join();
      messenger.setMockMethodCallHandler(channel, (MethodCall call) async {
        final Map<Object?, Object?> args =
            (call.arguments as Map<Object?, Object?>);
        final Uint8List bytes = args['bytes']! as Uint8List;
        return <String, Object?>{
          'name': args['name'],
          'path': 'Download/RepaceClaw/${args['name']}',
          'size': bytes.length,
          'sha256': zeroHash,
          'verified': true,
        };
      });
      await expectLater(
        saveExportText('index.html', '<html></html>', 'text/html'),
        throwsA(
          isA<ExportVerificationException>().having(
            (ExportVerificationException e) => e.message,
            'message',
            contains('SHA-256'),
          ),
        ),
      );

      messenger.setMockMethodCallHandler(channel, (MethodCall call) async {
        throw PlatformException(code: 'SAVE_FAILED', message: '存储空间不足');
      });
      try {
        await saveExportText('index.html', '<html></html>', 'text/html');
        fail('应抛出保存失败');
      } catch (e) {
        expect(exportErrorText(e), '存储空间不足');
      }
    });
  });

  group('MarkdownMessage 代码块下载', () {
    Future<void> pumpMarkdown(
      WidgetTester tester, {
      required ExportSaveCallback onSave,
      Size size = const Size(390, 3000),
    }) async {
      tester.view.physicalSize = size;
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light(),
          home: Scaffold(
            body: SingleChildScrollView(
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: MarkdownMessage(
                  text: _sampleReply,
                  onSaveFile: onSave,
                ),
              ),
            ),
          ),
        ),
      );
      await tester.pump();
    }

    testWidgets('保留复制并新增保存：按语言/序号生成文件名与原样 UTF-8', (
      WidgetTester tester,
    ) async {
      final List<Map<String, Object?>> calls = <Map<String, Object?>>[];
      SavedFileResult saver(
        String name,
        Uint8List bytes,
        String? mimeType,
      ) {
        calls.add(<String, Object?>{
          'name': name,
          'bytes': bytes,
          'mimeType': mimeType,
        });
        return SavedFileResult(
          name: name,
          path: 'Download/RepaceClaw/$name',
          size: bytes.length,
          sha256: sha256Hex(bytes),
          verified: true,
        );
      }

      await pumpMarkdown(tester, onSave: (name, bytes, mime) async {
        return saver(name, bytes, mime);
      });

      expect(find.text('复制'), findsNWidgets(7));
      expect(find.text('保存'), findsNWidgets(7));

      const List<List<String>> expected = <List<String>>[
        <String>['index.html', 'text/html'],
        <String>['index-2.html', 'text/html'],
        <String>['style.css', 'text/css'],
        <String>['script.js', 'text/javascript'],
        <String>['data.json', 'application/json'],
        <String>['main.py', 'text/x-python'],
        <String>['code.txt', 'text/plain'],
      ];
      for (int i = 0; i < expected.length; i++) {
        final Finder button = find.byKey(ValueKey<String>('markdown-save-$i'));
        await tester.ensureVisible(button);
        await tester.pump();
        await tester.tap(button);
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 50));
        expect(calls.length, i + 1);
        expect(calls[i]['name'], expected[i][0]);
        expect(calls[i]['mimeType'], expected[i][1]);
        final Uint8List bytes = calls[i]['bytes']! as Uint8List;
        final String decoded = utf8.decode(bytes);
        if (i == 0) {
          expect(
            decoded,
            '<!DOCTYPE html>\n'
            '<html><head><title>你好</title></head><body>Hello</body></html>',
          );
        } else if (i == 2) {
          expect(decoded, 'body { color: #111; }');
        }
        expect(sha256Hex(bytes), isNotEmpty);
      }
      expect(tester.takeException(), isNull);
    });

    testWidgets('点击保存不引起按钮/代码块尺寸跳动，失败不报假成功', (
      WidgetTester tester,
    ) async {
      final Completer<SavedFileResult> pending = Completer<SavedFileResult>();
      await pumpMarkdown(tester, onSave: (name, bytes, mime) => pending.future);
      final Finder button = find.byKey(const ValueKey<String>('markdown-save-0'));
      await tester.ensureVisible(button);
      await tester.pump();
      final Size before = tester.getSize(button);
      await tester.tap(button);
      await tester.pump();
      expect(tester.getSize(button), before);
      pending.complete(
        SavedFileResult(
          name: 'index.html',
          path: 'Download/RepaceClaw/index.html',
          size: 7,
          sha256: List<String>.filled(64, '0').join(),
          verified: true,
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(tester.getSize(button), before);
      expect(find.textContaining('保存失败：'), findsOneWidget);
      expect(find.textContaining('已保存'), findsNothing);

      await pumpMarkdown(
        tester,
        onSave: (name, bytes, mime) async =>
            throw ExportVerificationException('磁盘已满'),
      );
      final Finder failButton = find.byKey(
        const ValueKey<String>('markdown-save-0'),
      );
      await tester.ensureVisible(failButton);
      await tester.pump();
      await tester.tap(failButton);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
      expect(find.textContaining('保存失败：磁盘已满'), findsOneWidget);
      expect(find.textContaining('已保存'), findsNothing);
    });

    testWidgets('375/390/430 宽度无横向溢出', (WidgetTester tester) async {
      for (final double width in <double>[375, 390, 430]) {
        await pumpMarkdown(
          tester,
          onSave: (name, bytes, mime) async => SavedFileResult(
            name: name,
            path: 'Download/RepaceClaw/$name',
            size: bytes.length,
            sha256: sha256Hex(bytes),
            verified: true,
          ),
          size: Size(width, 3000),
        );
        expect(tester.takeException(), isNull, reason: 'width=$width');
        expect(
          find.byKey(const ValueKey<String>('markdown-save-0')),
          findsOneWidget,
        );
        expect(
          find.byKey(const ValueKey<String>('markdown-copy-0')),
          findsOneWidget,
        );
      }
    });
  });

  group('ConversationPage 整条回复导出', () {
    Future<void> pumpConversation(
      WidgetTester tester, {
      required ExportSaveCallback onExportFile,
      ApiClient? client,
      String sessionTitleKey = 'session-s-export-title',
    }) async {
      SharedPreferences.setMockInitialValues(<String, Object>{});
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light(),
          home: ConversationPage(
            client: client ?? _ExportChatClient(),
            onLogout: () async {},
            onExportFile: onExportFile,
            sessionClock: DateTime(2026, 12, 18, 9, 30),
          ),
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 320));
      // 打开侧栏并进入含 AI 回复的会话。
      await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 320));
      await tester.pump(const Duration(milliseconds: 320));
      await tester.tap(find.byKey(ValueKey<String>(sessionTitleKey)));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 320));
      await tester.pump(const Duration(milliseconds: 320));
      await tester.pump(const Duration(milliseconds: 120));
    }

    testWidgets('每条 AI 回复提供导出，内容与正文一致且代码块可保存', (
      WidgetTester tester,
    ) async {
      final List<Map<String, Object?>> saved = <Map<String, Object?>>[];
      await pumpConversation(
        tester,
        onExportFile: (String name, Uint8List bytes, String? mimeType) async {
          saved.add(<String, Object?>{
            'name': name,
            'bytes': bytes,
            'mimeType': mimeType,
          });
          return SavedFileResult(
            name: name,
            path: 'Download/RepaceClaw/$name',
            size: bytes.length,
            sha256: sha256Hex(bytes),
            verified: true,
          );
        },
      );

      final Finder exportButton = find.byKey(
        const ValueKey<String>('chat-export-m-a1'),
      );
      expect(exportButton, findsOneWidget);
      expect(
        find.byKey(const ValueKey<String>('chat-copy-m-a1')),
        findsOneWidget,
      );
      await tester.ensureVisible(exportButton);
      await tester.pump();
      await tester.tap(exportButton);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));

      expect(saved, isNotEmpty);
      expect(saved[0]['name'], 'reply-m-a1.md');
      expect(saved[0]['mimeType'], 'text/markdown');
      final Uint8List exportBytes = saved[0]['bytes']! as Uint8List;
      expect(utf8.decode(exportBytes), _sampleReply);
      expect(find.textContaining('已导出 reply-m-a1.md'), findsOneWidget);

      final Finder saveCode = find.byKey(
        const ValueKey<String>('markdown-save-0'),
      );
      await tester.ensureVisible(saveCode);
      await tester.pump(const Duration(milliseconds: 320));
      await tester.tap(saveCode);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
      expect(saved.length, 2);
      expect(saved[1]['name'], 'index.html');
      expect(saved[1]['mimeType'], 'text/html');
      expect(
        utf8.decode(saved[1]['bytes']! as Uint8List),
        '<!DOCTYPE html>\n'
        '<html><head><title>你好</title></head><body>Hello</body></html>',
      );
      expect(find.textContaining('已保存 index.html'), findsOneWidget);
    });

    testWidgets('任务回复也有整条导出入口，内容与正文一致', (
      WidgetTester tester,
    ) async {
      final List<Map<String, Object?>> saved = <Map<String, Object?>>[];
      await pumpConversation(
        tester,
        client: _TaskReplyClient(),
        sessionTitleKey: 'session-s-task-title',
        onExportFile: (String name, Uint8List bytes, String? mimeType) async {
          saved.add(<String, Object?>{'name': name, 'bytes': bytes});
          return SavedFileResult(
            name: name,
            path: 'Download/RepaceClaw/$name',
            size: bytes.length,
            sha256: sha256Hex(bytes),
            verified: true,
          );
        },
      );
      final Finder exportButton = find.byKey(
        const ValueKey<String>('reply-export-t-1'),
      );
      expect(exportButton, findsOneWidget);
      expect(find.byKey(const ValueKey<String>('reply-retry')), findsOneWidget);
      await tester.ensureVisible(exportButton);
      await tester.pump();
      await tester.tap(exportButton);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
      expect(saved, hasLength(1));
      expect(saved[0]['name'], 'reply-t-1.md');
      expect(
        utf8.decode(saved[0]['bytes']! as Uint8List),
        '# 任务回复\n\n正文内容',
      );
      expect(find.textContaining('已导出 reply-t-1.md'), findsOneWidget);
    });

    testWidgets('整条回复导出失败显示真实错误，不显示成功提示', (
      WidgetTester tester,
    ) async {
      await pumpConversation(
        tester,
        onExportFile: (name, bytes, mime) async =>
            throw ExportVerificationException('存储空间不足'),
      );
      final Finder exportButton = find.byKey(
        const ValueKey<String>('chat-export-m-a1'),
      );
      await tester.ensureVisible(exportButton);
      await tester.pump();
      await tester.tap(exportButton);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.textContaining('导出失败：存储空间不足'), findsOneWidget);
      expect(find.textContaining('已导出'), findsNothing);
    });
  });
}