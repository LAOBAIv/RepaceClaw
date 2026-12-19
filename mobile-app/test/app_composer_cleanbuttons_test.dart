import 'dart:io';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/services.dart' show ByteData, FontLoader;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/feature_models.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/fake_account_defaults.dart';

const double _kHeight = 844;
const double _kDpr = 2;
const String _shots = '../../report/dev/assets/app-composer-cleanbuttons';

const List<DeviceInfo> _devices = <DeviceInfo>[
  DeviceInfo(
    deviceId: 'dev-pc',
    displayName: 'DESKTOP-I64L1VM',
    kind: 'pc',
    os: 'windows',
    capabilities: <String>['shell'],
    status: 'online',
  ),
];

class _CleanClient extends ApiClient with FakeAccountDefaults {
  _CleanClient()
    : super(baseUrl: 'https://example.test', token: 'test-token');

  final List<Map<String, dynamic>> streamCalls = <Map<String, dynamic>>[];

  @override
  Future<List<DeviceInfo>> fetchDevices() async => _devices;

  @override
  Future<List<ModelOption>> fetchModels() async => kBuiltinModels;

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async =>
      const <SessionNode>[
        SessionNode(
          sessionId: 's-a',
          title: '会话A',
          status: 'done',
          updatedAt: '2026-12-17T20:10:00+0800',
        ),
      ];

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async =>
      const <TaskRecord>[];

  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => const <ChatMessage>[];

  @override
  Future<SkillsCatalog> fetchSkills() async => const SkillsCatalog(
    skills: <SkillInfo>[
      SkillInfo(
        id: 'skill-weekly',
        name: '周报生成',
        description: '按团队模板整理本周进展',
        enabled: true,
      ),
    ],
  );

  @override
  Future<List<ConnectorInfo>> fetchConnectors() async =>
      const <ConnectorInfo>[
        ConnectorInfo(
          id: 'c-github',
          name: 'GitHub',
          kind: 'oauth',
          desc: '仓库与 Issue 管理',
          status: 'enabled',
        ),
      ];

  @override
  Future<List<DataObjectInfo>> fetchSessionFiles(String sessionId) async =>
      const <DataObjectInfo>[];

  @override
  Future<SessionNode> createSession({
    required String title,
    String? parentId,
    String? workspaceId,
    String? deviceId,
  }) async => SessionNode(
    sessionId: 's-new',
    title: title,
    status: 'active',
    updatedAt: '2026-12-17T20:20:00+0800',
  );

  @override
  Future<SessionNode> updateSession(
    String id, {
    String? title,
    String? parentId,
    bool clearParent = false,
    String? status,
  }) async => SessionNode(
    sessionId: id,
    title: title ?? '会话A',
    status: status ?? 'done',
    updatedAt: '2026-12-17T20:20:00+0800',
  );

  @override
  Future<void> streamChat({
    required String sessionId,
    required String content,
    String? model,
    String? deviceId,
    String? reasoningEffort,
    String? agentId,
    List<String>? fileIds,
    required void Function(String delta) onDelta,
    void Function(ChatStreamMeta meta)? onMeta,
    void Function(ChatStreamDone done)? onDone,
    CancelToken? cancelToken,
  }) async {
    streamCalls.add(<String, dynamic>{
      'session_id': sessionId,
      'content': content,
      'device_id': deviceId,
    });
    onMeta?.call(ChatStreamMeta(sessionId: sessionId, model: model));
    onDelta('收到');
    onDone?.call(const ChatStreamDone());
  }
}

Widget _host(Widget page, GlobalKey boundary, double width) {
  return RepaintBoundary(
    key: boundary,
    child: SizedBox(
      width: width * _kDpr,
      height: _kHeight * _kDpr,
      child: Stack(
        alignment: Alignment.topLeft,
        textDirection: TextDirection.ltr,
        clipBehavior: Clip.none,
        children: [
          Positioned(
            left: 0,
            top: 0,
            width: width,
            height: _kHeight,
            child: Transform.scale(
              scale: _kDpr,
              alignment: Alignment.topLeft,
              child: SizedBox(
                width: width,
                height: _kHeight,
                child: MaterialApp(
                  debugShowCheckedModeBanner: false,
                  theme: AppTheme.light(fontFamily: 'SimHei'),
                  builder: (BuildContext context, Widget? child) {
                    return MediaQuery(
                      data: MediaQuery.of(context).copyWith(
                        size: Size(width, _kHeight),
                        devicePixelRatio: _kDpr,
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

Future<void> _pump(
  WidgetTester tester,
  GlobalKey boundary,
  double width,
) async {
  SharedPreferences.setMockInitialValues(<String, Object>{});
  tester.view.physicalSize = Size(width * _kDpr, _kHeight * _kDpr);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    _host(
      ConversationPage(
        client: _CleanClient(),
        onLogout: () async {},
        sessionClock: DateTime(2026, 12, 17, 20, 30),
      ),
      boundary,
      width,
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 360));
}

Future<void> _settle(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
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
    Directory(_shots).createSync(recursive: true);
  });

  for (final double width in <double>[375, 390, 430]) {
    testWidgets('输入栏清理按钮与发送同行 @${width.toInt()}×844', (
      WidgetTester tester,
    ) async {
      final GlobalKey boundary = GlobalKey();
      await _pump(tester, boundary, width);

      expect(tester.takeException(), isNull);
      Rect logicalRect(Finder f) {
        final Rect r = tester.getRect(f);
        return Rect.fromLTRB(
          r.left / _kDpr,
          r.top / _kDpr,
          r.right / _kDpr,
          r.bottom / _kDpr,
        );
      }
      final Finder card = find.byKey(
        const ValueKey<String>('composer-input-card'),
      );
      final Finder toolsRow = find.byKey(
        const ValueKey<String>('composer-tools-row'),
      );
      final Finder chipRow = find.byKey(
        const ValueKey<String>('composer-chip-row'),
      );
      final Finder more = find.byKey(
        const ValueKey<String>('composer-more-entry'),
      );
      final Finder send = find.byKey(const ValueKey<String>('composer-send'));

      final Map<String, String> entries = <String, String>{
        'composer-skill-entry': '技能',
        'composer-plugin-entry': '插件',
        'composer-file-entry': '文件',
      };
      final Map<String, Rect> entryRects = <String, Rect>{};
      for (final MapEntry<String, String> item in entries.entries) {
        final Finder outer = find.byKey(ValueKey<String>(item.key));
        final Finder visual = find.byKey(ValueKey<String>('${item.key}-visual'));
        expect(outer, findsOneWidget);
        expect(visual, findsOneWidget);

        final Container box = tester.widget<Container>(visual);
        final BoxDecoration deco = box.decoration! as BoxDecoration;
        expect(deco.color, Colors.transparent, reason: '${item.key} 背景透明');
        expect(deco.border, isNull, reason: '${item.key} 无外边框');
        expect(deco.boxShadow, isNull);

        final Rect visualRect = logicalRect(visual);
        final Rect outerRect = logicalRect(outer);
        expect(visualRect.height, 30);
        expect(outerRect.height, greaterThanOrEqualTo(40));
        expect(
          find.descendant(of: visual, matching: find.byType(Icon)),
          findsOneWidget,
        );
        final Finder label = find.descendant(
          of: visual,
          matching: find.text(item.value),
        );
        expect(label, findsOneWidget);

        // hover 不改变尺寸
        final TestGesture mouse = await tester.createGesture(
          kind: PointerDeviceKind.mouse,
        );
        await mouse.addPointer(location: outerRect.center);
        await tester.pump();
        await mouse.moveTo(outerRect.center);
        await tester.pump();
        expect(logicalRect(outer), outerRect);
        expect(logicalRect(visual), visualRect);
        await mouse.removePointer();
        await tester.pump();

        // InkWell 保留点击与键盘焦点能力，focus/hover 只画 overlay
        final InkWell ink = tester.widget<InkWell>(outer);
        expect(ink.onTap, isNotNull);
        expect(ink.focusColor, isNotNull);
        expect(ink.hoverColor, isNotNull);
        expect(ink.canRequestFocus, isTrue);

        entryRects[item.key] = outerRect;
      }

      final Rect cardRect = logicalRect(card);
      final Rect sendRect = logicalRect(send);
      final Rect moreRect = logicalRect(more);
      final Rect toolsRect = logicalRect(toolsRow);
      final Rect chipRect = logicalRect(chipRow);

      // 发送键与工具/能力按钮同一水平行，发送键在最右。
      expect((sendRect.center.dy - toolsRect.center.dy).abs(), lessThan(0.01));
      expect((sendRect.center.dy - chipRect.center.dy).abs(), lessThan(0.01));
      expect(sendRect.left, greaterThan(moreRect.right));
      expect(sendRect.right, lessThanOrEqualTo(cardRect.right));
      expect(sendRect.right, closeTo(cardRect.right - 9, 0.01));
      expect(moreRect.right, lessThan(sendRect.left));
      expect(moreRect.right, greaterThan(entryRects['composer-file-entry']!.right));

      // 375/390/430 三个入口初始均完整可见、无横向溢出
      for (final MapEntry<String, Rect> entry in entryRects.entries) {
        expect(entry.value.left, greaterThanOrEqualTo(cardRect.left));
        expect(entry.value.right, lessThanOrEqualTo(chipRect.right));
        expect(entry.value.right, lessThanOrEqualTo(moreRect.left));
      }
      expect(tester.takeException(), isNull);

      final Size cardSize = tester.getSize(card);
      final Size sendSize = tester.getSize(send);
      // ignore: avoid_print
      print(
        'CLEAN width=${width.toInt()} cardH=${cardSize.height} '
        'send=${sendSize.width}x${sendSize.height} sendRight=${sendRect.right} '
        'skill=${entryRects['composer-skill-entry']!.width} '
        'plugin=${entryRects['composer-plugin-entry']!.width} '
        'file=${entryRects['composer-file-entry']!.width} '
        'chipRight=${chipRect.right} moreRight=${moreRect.right} '
        'scroll=${tester.getSize(find.byKey(const ValueKey<String>('composer-tool-scroll'))).width} '
        'overflow=false',
      );

      await expectLater(
        find.byKey(boundary),
        matchesGoldenFile('$_shots/composer-${width.toInt()}.png'),
      );
    });
  }

  testWidgets('输入栏：技能/插件/文件面板与发送按钮可用 @390×844', (
    WidgetTester tester,
  ) async {
    final GlobalKey boundary = GlobalKey();
    final _CleanClient client = _CleanClient();
    SharedPreferences.setMockInitialValues(<String, Object>{});
    tester.view.physicalSize = const Size(390 * _kDpr, _kHeight * _kDpr);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      _host(
        ConversationPage(
          client: client,
          onLogout: () async {},
          sessionClock: DateTime(2026, 12, 17, 20, 30),
        ),
        boundary,
        390,
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 360));

    final Map<String, String> panels = <String, String>{
      'composer-skill-entry': 'composer-sheet-skills',
      'composer-plugin-entry': 'composer-sheet-plugins',
      'composer-file-entry': 'composer-sheet-files',
    };
    for (final MapEntry<String, String> item in panels.entries) {
      await tester.tap(find.byKey(ValueKey<String>(item.key)));
      await _settle(tester);
      expect(find.byKey(ValueKey<String>(item.value)), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey<String>('composer-sheet-close')));
      await _settle(tester);
    }

    // 发送键与工具行同行；输入文本后发送键激活，发送调用真实 streamChat。
    await tester.enterText(
      find.byKey(const ValueKey<String>('composer-input')),
      '你好',
    );
    await tester.pump();
    final GestureDetector send = tester.widget<GestureDetector>(
      find.byKey(const ValueKey<String>('composer-send')),
    );
    expect(send.onTap, isNotNull);
    await tester.tap(find.byKey(const ValueKey<String>('composer-send')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(client.streamCalls, hasLength(1));
    expect(client.streamCalls.single['content'], '你好');
    expect(client.streamCalls.single['device_id'], 'dev-pc');
    expect(find.text('收到'), findsWidgets);
  });
}