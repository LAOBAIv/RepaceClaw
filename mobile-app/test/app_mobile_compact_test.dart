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
          sessionId: 's-pin',
          title: '抖音生活服务-快鱼日报',
          status: 'done',
          pinned: true,
          updatedAt: '2026-12-17T20:12:00+0800',
        ),
        SessionNode(
          sessionId: 's-a',
          title: '会话A',
          status: 'done',
          updatedAt: '2026-12-17T20:10:00+0800',
        ),
        SessionNode(
          sessionId: 's-run',
          title: 'PC验收Markdown渲染',
          status: 'running',
          updatedAt: '2026-12-17T20:09:00+0800',
        ),
        SessionNode(
          sessionId: 's-arch',
          title: '已归档会话',
          status: 'done',
          archived: true,
          updatedAt: '2026-12-17T19:00:00+0800',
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
    Directory(
      '../../../report/dev/assets/app-mobile-compact',
    ).createSync(recursive: true);
  });

  Future<void> pump(WidgetTester tester, GlobalKey boundary) async {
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

  Future<void> openOverflowOption(WidgetTester tester, String id) async {
    await tester.tap(find.byKey(const ValueKey<String>('composer-more-entry')));
    await settle(tester);
    await tester.tap(
      find.byKey(ValueKey<String>('composer-more-option-$id')),
    );
    await settle(tester);
  }

  const String shots = '../../report/dev/assets/app-mobile-compact';

  testWidgets('实测：390×844 首页/输入区/菜单/面板/选择器/侧栏紧凑尺寸', (
    WidgetTester tester,
  ) async {
    final GlobalKey boundary = GlobalKey();
    await pump(tester, boundary);

    final Size header = tester.getSize(
      find.byKey(const ValueKey<String>('app-header')),
    );
    final Size suggestion = tester.getSize(
      find.byKey(const ValueKey<String>('home-suggestion-0')),
    );
    final double suggestionLeft =
        tester
            .getTopLeft(find.byKey(const ValueKey<String>('home-suggestion-0')))
            .dx /
        _kDpr;
    final Size composerBar = tester.getSize(
      find.byKey(const ValueKey<String>('composer-bar')),
    );
    final Size inputCard = tester.getSize(
      find.byKey(const ValueKey<String>('composer-input-card')),
    );
    final Size deviceOuter = tester.getSize(
      find.byKey(const ValueKey<String>('device-entry')),
    );
    final Size deviceVisual = tester.getSize(
      find.byKey(const ValueKey<String>('device-chip-visual')),
    );
    final Size moreOuter = tester.getSize(
      find.byKey(const ValueKey<String>('composer-more-entry')),
    );
    final Size moreVisual = tester.getSize(
      find.byKey(const ValueKey<String>('composer-more-visual')),
    );
    // ignore: avoid_print
    print(
      'COMPACT_BASE header=${header.height} suggestionH=${suggestion.height} '
      'suggestionLeft=$suggestionLeft composerBarH=${composerBar.height} '
      'inputCardH=${inputCard.height} deviceOuter=${deviceOuter.height} '
      'deviceVisual=${deviceVisual.height} moreOuter=${moreOuter.width}x${moreOuter.height} '
      'moreVisual=${moreVisual.width}x${moreVisual.height}',
    );
    expect(header.height, 48);
    expect(suggestion.height, 40);
    expect(suggestionLeft, 12);
    expect(composerBar.height, lessThanOrEqualTo(116));
    expect(inputCard.height, 86);
    expect(deviceOuter.height, 40);
    expect(deviceVisual.height, 30);
    expect(moreVisual.width, 32);
    expect(moreVisual.height, 32);

    await tester.tap(find.byKey(const ValueKey<String>('composer-more-entry')));
    await settle(tester);
    final Size moreTitlebar = tester.getSize(
      find.byKey(const ValueKey<String>('composer-more-titlebar')),
    );
    final Size moreOption = tester.getSize(
      find.byKey(const ValueKey<String>('composer-more-option-reasoning')),
    );
    expect(moreTitlebar.height, 44);
    expect(moreOption.height, 44);
    await tester.tap(find.byKey(const ValueKey<String>('composer-more-close')));
    await settle(tester);

    await openOverflowOption(tester, 'skills');
    final Size sheetTitlebar = tester.getSize(
      find.byKey(const ValueKey<String>('composer-sheet-titlebar')),
    );
    final Size skillRow = tester.getSize(
      find.byKey(const ValueKey<String>('composer-skill-row-skill-table')),
    );
    expect(sheetTitlebar.height, 44);
    expect(skillRow.height, 46);
    await tester.tap(find.byKey(const ValueKey<String>('composer-sheet-close')));
    await settle(tester);

    await openOverflowOption(tester, 'plugins');
    final Size pluginRow = tester.getSize(
      find.byKey(const ValueKey<String>('composer-connector-row-c-github')),
    );
    final Size pluginAction = tester.getSize(
      find.byKey(const ValueKey<String>('composer-plugin-add')),
    );
    expect(pluginRow.height, 46);
    expect(pluginAction.height, 46);
    await tester.tap(find.byKey(const ValueKey<String>('composer-sheet-close')));
    await settle(tester);

    await tester.ensureVisible(find.byKey(const ValueKey<String>('device-entry')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('device-entry')));
    await settle(tester);
    final Size devicePopover = tester.getSize(
      find.byKey(const ValueKey<String>('device-popover')),
    );
    final Size deviceRow = tester.getSize(
      find.byKey(const ValueKey<String>('device-row-dev-pc')),
    );
    expect(devicePopover.height, lessThanOrEqualTo(844 * 0.60 + 0.01));
    expect(deviceRow.height, 44);
    await tester.tapAt(const Offset(760, 20));
    await settle(tester);

    await openOverflowOption(tester, 'model');
    final Size modelTitlebar = tester.getSize(
      find.byKey(const ValueKey<String>('model-sheet-titlebar')),
    );
    final Size modelRow = tester.getSize(
      find.byKey(const ValueKey<String>('model-row-deepseek-flash')),
    );
    expect(modelTitlebar.height, 44);
    expect(modelRow.height, 46);
    await tester.tapAt(const Offset(760, 20));
    await settle(tester);

    await openOverflowOption(tester, 'reasoning');
    final Size reasoningTitlebar = tester.getSize(
      find.byKey(const ValueKey<String>('reasoning-sheet-titlebar')),
    );
    final Size reasoningRow = tester.getSize(
      find.byKey(const ValueKey<String>('reasoning-row-medium')),
    );
    expect(reasoningTitlebar.height, 44);
    expect(reasoningRow.height, 44);
    await tester.tapAt(const Offset(760, 20));
    await settle(tester);

    await openDrawer(tester);
    final Size navRow = tester.getSize(
      find.byKey(const ValueKey<String>('nav-工作台')),
    );
    final Size sessionRow = tester.getSize(
      find.byKey(const ValueKey<String>('session-s-pin')),
    );
    final Size groupLabel = tester.getSize(
      find.byKey(const ValueKey<String>('session-group-label-pinned')),
    );
    // ignore: avoid_print
    print(
      'COMPACT_DRAWER navH=${navRow.height} sessionRowH=${sessionRow.height} '
      'groupLabelH=${groupLabel.height}',
    );
    expect(navRow.height, 36);
    expect(sessionRow.height, 48);
    expect(groupLabel.height, 18);
  });

  testWidgets('截图：首页 390×844', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    await pump(tester, boundary);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile('$shots/home.png'),
    );
  });

  testWidgets('截图：侧栏（置顶/进行中/已归档）390×844', (
    WidgetTester tester,
  ) async {
    final GlobalKey boundary = GlobalKey();
    await pump(tester, boundary);
    await openDrawer(tester);
    expect(
      find.byKey(const ValueKey<String>('session-group-label-pinned')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('session-group-label-active')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('session-group-label-archived')),
      findsOneWidget,
    );
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile('$shots/sidebar.png'),
    );
  });

  testWidgets('截图：更多菜单、技能/插件/文件面板 390×844', (
    WidgetTester tester,
  ) async {
    final GlobalKey boundary = GlobalKey();
    await pump(tester, boundary);

    await tester.tap(find.byKey(const ValueKey<String>('composer-more-entry')));
    await settle(tester);
    expect(find.byKey(const ValueKey<String>('composer-more-menu')), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile('$shots/more-menu.png'),
    );

    await tester.tap(
      find.byKey(const ValueKey<String>('composer-more-option-skills')),
    );
    await settle(tester);
    expect(find.byKey(const ValueKey<String>('composer-sheet-skills')), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile('$shots/skills-sheet.png'),
    );
    await tester.tap(find.byKey(const ValueKey<String>('composer-sheet-close')));
    await settle(tester);

    await openOverflowOption(tester, 'plugins');
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile('$shots/plugins-sheet.png'),
    );
    await tester.tap(find.byKey(const ValueKey<String>('composer-sheet-close')));
    await settle(tester);

    await openDrawer(tester);
    await tester.tap(find.byKey(const ValueKey<String>('session-s-a-title')));
    await settle(tester);
    await openOverflowOption(tester, 'files');
    expect(find.text('本会话文件 (10)'), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile('$shots/files-sheet.png'),
    );
  });

  testWidgets('截图：设备/模型/推理选择器 390×844', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    await pump(tester, boundary);

    await tester.ensureVisible(find.byKey(const ValueKey<String>('device-entry')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('device-entry')));
    await settle(tester);
    expect(find.byKey(const ValueKey<String>('device-popover')), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile('$shots/device-popover.png'),
    );
    await tester.tapAt(const Offset(760, 20));
    await settle(tester);

    await openOverflowOption(tester, 'model');
    expect(find.byKey(const ValueKey<String>('model-sheet')), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile('$shots/model-sheet.png'),
    );
    await tester.tapAt(const Offset(760, 20));
    await settle(tester);

    await openOverflowOption(tester, 'reasoning');
    expect(find.byKey(const ValueKey<String>('reasoning-sheet')), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile('$shots/reasoning-sheet.png'),
    );
  });
}

