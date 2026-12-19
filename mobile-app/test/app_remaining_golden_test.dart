import 'dart:io';
import 'dart:typed_data';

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

const Size _kCanvas = Size(390, 844);
const double _kDpr = 2;

const List<DeviceInfo> _devices = <DeviceInfo>[
  DeviceInfo(
    deviceId: 'dev-pc',
    displayName: 'DESKTOP-I64L1VM',
    kind: 'pc',
    os: 'windows',
    capabilities: <String>['shell'],
    status: 'online',
  ),
  DeviceInfo(
    deviceId: 'dev-hw',
    displayName: 'HUAWEI-PC-LAOBAI',
    kind: 'pc',
    os: 'windows',
    capabilities: <String>[],
    status: 'offline',
  ),
  DeviceInfo(
    deviceId: 'dev-cloud',
    displayName: '云电脑',
    kind: 'cloud',
    os: 'linux',
    capabilities: <String>['shell'],
    status: 'online',
  ),
];

List<DataObjectInfo> _tenFiles() => <DataObjectInfo>[
  for (int i = 1; i <= 10; i++)
    DataObjectInfo(
      id: 'd-a-$i',
      title: 'A会话资料 $i.txt',
      kind: 'file',
      visibility: 'dept',
      tags: const <String>[],
      sizeBytes: 1024 * i,
      mime: 'text/plain',
      updatedAt: '2026-12-17T20:0${i % 10}:00+0800',
      boundAt: '2026-12-17T20:0${i % 10}:00+0800',
      sessionId: 's-a',
      sessionTitle: '会话A',
    ),
];

String _at(DateTime t) =>
    '${t.year}-${t.month.toString().padLeft(2, '0')}-'
    '${t.day.toString().padLeft(2, '0')}T'
    '${t.hour.toString().padLeft(2, '0')}:'
    '${t.minute.toString().padLeft(2, '0')}:'
    '${t.second.toString().padLeft(2, '0')}+0800';

class _ShotsClient extends ApiClient with FakeAccountDefaults {
  _ShotsClient()
    : super(baseUrl: 'https://example.test', token: 'test-token');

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
        SessionNode(
          sessionId: 's-b',
          title: '会话B',
          status: 'done',
          updatedAt: '2026-12-17T20:09:00+0800',
        ),
      ];

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async =>
      const <TaskRecord>[];

  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async {
    if (sessionId != 's-a') return const <ChatMessage>[];
    return <ChatMessage>[
      ChatMessage(
        messageId: 'm-u1',
        sessionId: 's-a',
        role: 'user',
        text: '把输出整理成表格，并给一段示例代码',
        createdAt: _at(DateTime(2026, 12, 17, 20, 1)),
      ),
      ChatMessage(
        messageId: 'm-a1',
        sessionId: 's-a',
        role: 'assistant',
        createdAt: _at(DateTime(2026, 12, 17, 20, 1, 6)),
        text:
            '## 输出摘要\n\n'
            '已完成 **3 项** 检查，结论如下：\n\n'
            '- Markdown 标题、列表、粗体均正常\n'
            '- 长内容在气泡内横向滚动\n'
            '1. 第一项任务\n'
            '2. 第二项任务\n\n'
            '> 引用：所有内容来自当前会话文件。\n\n'
            '| 文件 | 状态 | 大小 |\n'
            '| --- | --- | --- |\n'
            '| A会话资料 1.txt | 已绑定 | 1 KB |\n'
            '| A会话资料 2.txt | 已绑定 | 2 KB |\n\n'
            '```dart\n'
            'void main() {\n'
            '  print("hello repace");\n'
            '}\n'
            '```\n\n'
            '链接：[官网](https://example.test/docs)\n\n'
            '<|DSML|tool_calls>\n<|DSML|invoke name="never_show">\n'
            '<|DSML|parameter name="x">hidden</|DSML|parameter>\n'
            '</|DSML|invoke>\n</|DSML|tool_calls>\n'
            '以上。',
      ),
    ];
  }

  @override
  Future<SkillsCatalog> fetchSkills() async => const SkillsCatalog(
    skills: <SkillInfo>[
      SkillInfo(
        id: 'skill-weekly',
        name: '周报生成',
        description: '按团队模板整理本周进展',
        enabled: true,
      ),
      SkillInfo(
        id: 'skill-table',
        name: '表格助手',
        description: '把数据整理成表格',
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
        ConnectorInfo(
          id: 'c-notion',
          name: 'Notion',
          kind: 'mcp',
          desc: '知识库同步',
          status: 'disabled',
        ),
      ];

  @override
  Future<List<DataObjectInfo>> fetchSessionFiles(String sessionId) async {
    if (sessionId == 's-a') return _tenFiles();
    return const <DataObjectInfo>[];
  }

  @override
  Future<DataListResult> fetchDataObjects({
    String? q,
    String? kind,
    int limit = 200,
  }) async {
    return DataListResult(items: _tenFiles(), total: 10);
  }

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

  }

Widget _host(Widget page, GlobalKey boundary) {
  return RepaintBoundary(
    key: boundary,
    child: SizedBox(
      width: _kCanvas.width * _kDpr,
      height: _kCanvas.height * _kDpr,
      child: Stack(
        alignment: Alignment.topLeft,
        textDirection: TextDirection.ltr,
        clipBehavior: Clip.none,
        children: [
          Positioned(
            left: 0,
            top: 0,
            width: _kCanvas.width,
            height: _kCanvas.height,
            child: Transform.scale(
              scale: _kDpr,
              alignment: Alignment.topLeft,
              child: SizedBox(
                width: _kCanvas.width,
                height: _kCanvas.height,
                child: MaterialApp(
                  debugShowCheckedModeBanner: false,
                  theme: AppTheme.light(fontFamily: 'SimHei'),
                  builder: (BuildContext context, Widget? child) {
                    return MediaQuery(
                      data: MediaQuery.of(context).copyWith(
                        size: _kCanvas,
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
  });

  Future<void> pump(
    WidgetTester tester,
    GlobalKey boundary,
  ) async {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    tester.view.physicalSize = const Size(780, 1688);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      _host(
        ConversationPage(
          client: _ShotsClient(),
          onLogout: () async {},
          sessionClock: DateTime(2026, 12, 17, 20, 30),
        ),
        boundary,
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 360));
  }

  Future<void> settle(WidgetTester tester) async {
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 320));
  }

  Future<void> openDrawer(WidgetTester tester) async {
    await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
    await settle(tester);
  }

  Future<void> openSessionA(WidgetTester tester) async {
    await openDrawer(tester);
    await tester.tap(find.byKey(const ValueKey<String>('session-s-a-title')));
    await settle(tester);
  }

  Future<void> openOverflowOption(WidgetTester tester, String id) async {
    await tester.tap(find.byKey(const ValueKey<String>('composer-more-entry')));
    await settle(tester);
    await tester.tap(
      find.byKey(ValueKey<String>('composer-more-option-$id')),
    );
    await settle(tester);
  }

  testWidgets('截图：溢出 menu、技能/插件/文件紧凑面板', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    await pump(tester, boundary);

    await tester.tap(find.byKey(const ValueKey<String>('composer-more-entry')));
    await settle(tester);
    expect(find.byKey(const ValueKey<String>('composer-more-menu')), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/composer-entries/app-icon-spacing-overflow-menu.png',
      ),
    );
    await tester.tap(find.byKey(const ValueKey<String>('composer-more-option-skills')));
    await settle(tester);
    expect(find.byKey(const ValueKey<String>('composer-sheet-skills')), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/composer-entries/app-icon-spacing-skills-sheet.png',
      ),
    );
    await tester.tap(find.byKey(const ValueKey<String>('composer-sheet-close')));
    await settle(tester);

    await openOverflowOption(tester, 'plugins');
    expect(find.byKey(const ValueKey<String>('composer-sheet-plugins')), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/composer-entries/app-icon-spacing-plugins-sheet.png',
      ),
    );
  });

  testWidgets('截图：导航文件管理、文件弹层最近10条、查看文件全部管理', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    await pump(tester, boundary);

    await openDrawer(tester);
    expect(find.byKey(const ValueKey<String>('nav-文件管理')), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/file-entries/app-file-management-nav.png',
      ),
    );
    await tester.tap(find.byKey(const ValueKey<String>('session-s-a-title')));
    await settle(tester);

    await openOverflowOption(tester, 'files');
    expect(find.text('本会话文件 (10)'), findsOneWidget);
    expect(find.byKey(const ValueKey<String>('composer-file-upload')), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/file-entries/app-file-popover-recent.png',
      ),
    );
    await tester.tap(find.byKey(const ValueKey<String>('composer-sheet-close')));
    await settle(tester);

    await tester.tap(find.byKey(const ValueKey<String>('session-view-files')));
    await settle(tester);
    expect(find.byKey(const ValueKey<String>('session-files-page')), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/file-entries/app-view-files-all.png',
      ),
    );
  });

  testWidgets('截图：设备/模型/推理强度紧凑弹层', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    await pump(tester, boundary);

    await tester.ensureVisible(find.byKey(const ValueKey<String>('device-entry')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('device-entry')));
    await settle(tester);
    expect(find.byKey(const ValueKey<String>('device-popover')), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/selector-density/app-device-popover.png',
      ),
    );
    // 点浮层外的透明 barrier 关闭设备弹层
    await tester.tapAt(const Offset(760, 20));
    await settle(tester);
    expect(find.byKey(const ValueKey<String>('device-popover')), findsNothing);

    await openOverflowOption(tester, 'model');
    expect(find.byKey(const ValueKey<String>('model-sheet')), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/selector-density/app-model-sheet.png',
      ),
    );
    await tester.tap(find.byKey(const ValueKey<String>('model-sheet-barrier')));
    await settle(tester);

    await openOverflowOption(tester, 'reasoning');
    expect(find.byKey(const ValueKey<String>('reasoning-sheet')), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/selector-density/app-reasoning-sheet.png',
      ),
    );
  });

  testWidgets('截图：会话 Markdown 面板（代码块/表格/列表）无原始 DSML', (
    WidgetTester tester,
  ) async {
    final GlobalKey boundary = GlobalKey();
    await pump(tester, boundary);
    await openSessionA(tester);

    expect(find.textContaining('输出摘要'), findsWidgets);
    expect(find.textContaining('DSML'), findsNothing);
    expect(find.text('复制'), findsWidgets);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/chat-panel/app-chat-markdown-dsml.png',
      ),
    );
  });
}