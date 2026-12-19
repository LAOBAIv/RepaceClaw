import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/services.dart'
    show ByteData, FontLoader, LogicalKeyboardKey;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:mobile_app/widgets/session_drawer.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/fake_account_defaults.dart';

const DeviceInfo _device = DeviceInfo(
  deviceId: 'dev-pc',
  displayName: '本机',
  kind: 'pc',
  os: 'windows',
  capabilities: <String>['shell'],
  status: 'online',
);

class _TitleFixture {
  const _TitleFixture(this.id, this.title, this.instruction);
  final String id;
  final String title;
  final String instruction;
}

/// 三条真实形态的会话：服务端 session.title 已由首条消息自动生成，
/// 与任务 instruction 原文不同（线上出现列表标题/顶部标题不一致的根源）。
const List<_TitleFixture> _fixtures = <_TitleFixture>[
  _TitleFixture('s-weekly', '周报汇总', '帮我整理本周项目进展并写一份周报发给团队'),
  _TitleFixture('s-api', '接口排查', '排查 /api/v1/sessions 标题不一致的问题并修复'),
  _TitleFixture('s-trip', '周末旅行', '帮我规划南京到杭州两天的周末行程和预算'),
];

class _TitleClient extends ApiClient with FakeAccountDefaults {
  _TitleClient() : super(baseUrl: 'https://example.test') {
    token = 'test-token';
  }

  bool failUpdate = false;
  int failOnce = 0;
  final List<Map<String, dynamic>> updates = <Map<String, dynamic>>[];
  final Map<String, String> serverTitles = <String, String>{
    for (final _TitleFixture f in _fixtures) f.id: f.title,
  };

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    return parseSessionList(<String, dynamic>{
      'sessions': <Map<String, dynamic>>[
        for (int i = 0; i < _fixtures.length; i++)
          <String, dynamic>{
            'id': _fixtures[i].id,
            'title': serverTitles[_fixtures[i].id],
            'status': 'done',
            'updated_at': '2026-12-18T10:0${9 - i}:00+0800',
          },
      ],
    });
  }

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async {
    final List<TaskRecord> all = <TaskRecord>[
      for (int i = 0; i < _fixtures.length; i++)
        TaskRecord(
          taskId: 'task-${_fixtures[i].id}',
          sessionId: _fixtures[i].id,
          status: 'done',
          instruction: _fixtures[i].instruction,
          result: '已完成',
          createdAt: '2026-12-18T10:0${i + 1}:00+0800',
          endedAt: '2026-12-18T10:0${i + 8}:00+0800',
        ),
    ];
    if (sessionId == 'default') {
      return all;
    }
    return all
        .where(
          (TaskRecord t) =>
              t.sessionId == sessionId || t.taskId == sessionId,
        )
        .toList(growable: false);
  }

  @override
  Future<SessionNode> updateSession(
    String id, {
    String? title,
    String? parentId,
    bool clearParent = false,
    String? status,
  }) async {
    updates.add(<String, dynamic>{'id': id, 'title': title, 'status': status});
    if (failUpdate || failOnce > 0) {
      if (failOnce > 0) {
        failOnce -= 1;
      }
      throw ApiException('服务端 500：改名失败');
    }
    final String? nextTitle = title ?? serverTitles[id];
    if (nextTitle != null) {
      serverTitles[id] = nextTitle;
    }
    return SessionNode(
      sessionId: id,
      title: nextTitle ?? '新会话',
      status: status ?? 'done',
      updatedAt: '2026-12-18T11:00:00+0800',
    );
  }

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[_device];

  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => const <ChatMessage>[];

  @override
  Future<List<ModelOption>> fetchModels() async =>
      throw ApiException('Not Found', statusCode: 404);
}

Future<void> _pump(WidgetTester tester, _TitleClient client) async {
  SharedPreferences.setMockInitialValues(<String, Object>{});
  tester.view.physicalSize = const Size(390, 844);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.light(),
      home: ConversationPage(
        client: client,
        onLogout: () async {},
        sessionClock: DateTime(2026, 12, 18, 10, 30),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 400));
  await tester.pump(const Duration(milliseconds: 400));
}

Future<void> _settle(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 320));
}

Future<void> _openDrawer(WidgetTester tester) async {
  await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
  await _settle(tester);
}

Future<void> _closeDrawer(WidgetTester tester) async {
  // 390 逻辑宽度与 @2x golden 画布（780×1688）都要落在右侧 16% 遮罩上
  await tester.tapAt(
    Offset(tester.view.physicalSize.width - 10, 420),
  );
  await _settle(tester);
}

Future<void> _openViaWork(WidgetTester tester, _TitleFixture f) async {
  await tester.tap(find.text('工作'));
  await _settle(tester);
  await tester.tap(find.text(f.instruction));
  await _settle(tester);
}

Future<void> _pumpGolden(
  WidgetTester tester,
  _TitleClient client,
  GlobalKey boundary,
) async {
  SharedPreferences.setMockInitialValues(<String, Object>{});
  tester.view.physicalSize = const Size(780, 1688);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    RepaintBoundary(
      key: boundary,
      child: SizedBox(
        width: 780,
        height: 1688,
        child: Stack(
          alignment: Alignment.topLeft,
          textDirection: TextDirection.ltr,
          clipBehavior: Clip.none,
          children: [
            Positioned(
              left: 0,
              top: 0,
              width: 390,
              height: 844,
              child: Transform.scale(
                scale: 2,
                alignment: Alignment.topLeft,
                child: SizedBox(
                  width: 390,
                  height: 844,
                  child: MaterialApp(
                    debugShowCheckedModeBanner: false,
                    theme: AppTheme.light(fontFamily: 'SimHei'),
                    builder: (BuildContext context, Widget? child) {
                      return MediaQuery(
                        data: MediaQuery.of(context).copyWith(
                          size: const Size(390, 844),
                          devicePixelRatio: 2,
                          padding: EdgeInsets.zero,
                          viewPadding: EdgeInsets.zero,
                        ),
                        child: child ?? const SizedBox.shrink(),
                      );
                    },
                    home: ConversationPage(
                      client: client,
                      onLogout: () async {},
                      sessionClock: DateTime(2026, 12, 18, 10, 30),
                    ),
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 400));
  await tester.pump(const Duration(milliseconds: 400));
}

String _headerTitle(WidgetTester tester) {
  final Finder text = find.descendant(
    of: find.byKey(const ValueKey<String>('header-title')),
    matching: find.byType(Text),
  );
  expect(text, findsOneWidget);
  return tester.widget<Text>(text).data ?? '';
}

String _rowTitle(WidgetTester tester, String id) {
  final Finder text = find.descendant(
    of: find.byKey(ValueKey<String>('session-$id-title')),
    matching: find.byType(Text),
  );
  expect(text, findsOneWidget);
  return tester.widget<Text>(text).data ?? '';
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
    final Uint8List mono = File('C:/Windows/Fonts/consola.ttf').readAsBytesSync();
    await (FontLoader('monospace')
          ..addFont(Future<ByteData>.value(ByteData.view(mono.buffer))))
        .load();
  });

  test('ApiClient.updateSession 真实发出 PATCH /api/v1/sessions/{id} 并解析返回标题', () async {
    // flutter_test 默认把 HttpClient 拦成 400；本用例只连本机回环端口，临时放开。
    final HttpOverrides? previousOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    final HttpServer server = await HttpServer.bind(
      InternetAddress.loopbackIPv4,
      0,
    );
    String? method;
    String? path;
    String? authorization;
    Map<String, dynamic>? requestBody;
    server.listen((HttpRequest req) async {
      method = req.method;
      path = req.uri.path;
      authorization = req.headers.value('authorization');
      final String rawBody = await utf8.decoder.bind(req).join();
      requestBody = jsonDecode(rawBody) as Map<String, dynamic>;
      req.response.statusCode = 200;
      req.response.headers.contentType = ContentType.json;
      req.response.write(
        jsonEncode(<String, dynamic>{
          'id': 's-weekly',
          'title': '周报汇总（真实PATCH）',
          'status': 'done',
          'updated_at': '2026-12-18T11:00:00+0800',
        }),
      );
      await req.response.close();
    });
    try {
      final ApiClient client = ApiClient(
        baseUrl: 'http://${server.address.host}:${server.port}',
        token: 'test-token',
      );
      final SessionNode updated = await client.updateSession(
        's-weekly',
        title: '周报汇总（真实PATCH）',
      );
      expect(method, 'PATCH');
      expect(path, '/api/v1/sessions/s-weekly');
      expect(authorization, 'Bearer test-token');
      expect(requestBody, <String, dynamic>{'title': '周报汇总（真实PATCH）'});
      expect(updated.sessionId, 's-weekly');
      expect(updated.title, '周报汇总（真实PATCH）');
    } finally {
      await server.close(force: true);
      HttpOverrides.global = previousOverrides;
    }
  });

  testWidgets('复现：工作页点开任务后顶部标题取 instruction，列表取 session.title（三条均不一致）', (
    WidgetTester tester,
  ) async {
    final _TitleClient client = _TitleClient();
    await _pump(tester, client);

    final List<String> mismatches = <String>[];
    for (final _TitleFixture f in _fixtures) {
      await tester.tap(find.text('工作'));
      await _settle(tester);
      await tester.tap(find.text(f.instruction));
      await _settle(tester);
      final String header = _headerTitle(tester);
      await _openDrawer(tester);
      final String row = _rowTitle(tester, f.id);
      await _closeDrawer(tester);
      if (header != row) {
        mismatches.add('${f.id}: header=$header | list=$row');
      }
      await tester.tap(find.byKey(const ValueKey<String>('back-entry')));
      await _settle(tester);
    }
    expect(mismatches, isEmpty, reason: mismatches.join('\n'));
  });

  testWidgets('顶部标题单击立即弹出编辑输入框；标题旁铅笔入口 18px 与 PC 同形', (
    WidgetTester tester,
  ) async {
    final _TitleClient client = _TitleClient();
    await _pump(tester, client);
    await _openViaWork(tester, _fixtures.first);

    // 标题右侧铅笔：32×32 热区，图标 18×18，线宽 1.7，主文字色，tooltip=编辑标题
    final Finder editEntry = find.byKey(
      const ValueKey<String>('title-edit-entry'),
    );
    expect(editEntry, findsOneWidget);
    expect(tester.getSize(editEntry), const Size(32, 32));
    expect(find.byTooltip('编辑标题'), findsOneWidget);
    final Finder editIcon = find.byKey(
      const ValueKey<String>('title-edit-icon'),
    );
    expect(editIcon, findsOneWidget);
    expect(tester.getSize(editIcon), const Size(18, 18));
    final CustomPaint paint = tester.widget<CustomPaint>(
      find.descendant(of: editIcon, matching: find.byType(CustomPaint)),
    );
    final dynamic painter = paint.painter;
    expect(painter.color, AppColors.text);
    expect(painter.strokeWidth, 1.7);

    // 单击标题即进入编辑态（不再是双击/长按才生效）
    await tester.tap(find.byKey(const ValueKey<String>('header-title')));
    await _settle(tester);
    final Finder field = find.byKey(const ValueKey<String>('title-field'));
    expect(field, findsOneWidget);
    final TextField tf = tester.widget<TextField>(field);
    expect(tf.autofocus, isTrue);
    expect(tf.controller?.text, '周报汇总');

    // Esc 取消回到原标题，不触发 PATCH
    await tester.enterText(field, '不要这个名字');
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await _settle(tester);
    expect(field, findsNothing);
    expect(_headerTitle(tester), '周报汇总');
    expect(client.updates, isEmpty);
  });

  testWidgets('点标题旁铅笔也进入编辑态', (WidgetTester tester) async {
    final _TitleClient client = _TitleClient();
    await _pump(tester, client);
    await _openViaWork(tester, _fixtures.first);

    await tester.tap(find.byKey(const ValueKey<String>('title-edit-entry')));
    await _settle(tester);
    expect(find.byKey(const ValueKey<String>('title-field')), findsOneWidget);
  });

  testWidgets('改名提交后 PATCH 服务端，顶部标题与列表标题立即同步并落盘', (
    WidgetTester tester,
  ) async {
    final _TitleClient client = _TitleClient();
    await _pump(tester, client);
    await _openViaWork(tester, _fixtures.first);
    expect(_headerTitle(tester), '周报汇总');

    await tester.tap(find.byKey(const ValueKey<String>('header-title')));
    await _settle(tester);
    await tester.enterText(
      find.byKey(const ValueKey<String>('title-field')),
      '周报汇总（已修订）',
    );
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await _settle(tester);

    expect(client.updates, hasLength(1));
    expect(client.updates.single['id'], 's-weekly');
    expect(client.updates.single['title'], '周报汇总（已修订）');
    expect(find.byKey(const ValueKey<String>('title-field')), findsNothing);
    expect(_headerTitle(tester), '周报汇总（已修订）');

    await _openDrawer(tester);
    expect(_rowTitle(tester, 's-weekly'), '周报汇总（已修订）');
    await _closeDrawer(tester);

    final SharedPreferences prefs = await SharedPreferences.getInstance();
    final String stored =
        prefs.getString(SessionTreeStore.treeKey) ?? '';
    expect(stored, contains('周报汇总（已修订）'));
    expect(stored, isNot(contains('"title":"周报汇总"')));
  });

  testWidgets('改名失败真实提示并回滚顶部与列表，不留假更新', (
    WidgetTester tester,
  ) async {
    final _TitleClient client = _TitleClient()..failOnce = 1;
    await _pump(tester, client);
    await _openViaWork(tester, _fixtures.first);

    await tester.tap(find.byKey(const ValueKey<String>('title-edit-entry')));
    await _settle(tester);
    await tester.enterText(
      find.byKey(const ValueKey<String>('title-field')),
      '失败的新名字',
    );
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await _settle(tester);

    expect(client.updates, hasLength(1));
    expect(find.textContaining('改名同步失败：服务端 500：改名失败'), findsOneWidget);
    expect(find.widgetWithText(SnackBarAction, '重试'), findsOneWidget);
    expect(_headerTitle(tester), '周报汇总');
    await _openDrawer(tester);
    expect(_rowTitle(tester, 's-weekly'), '周报汇总');
  });

  testWidgets('切换会话不串标题；拉取远端/自动生成的新标题时列表与顶部同步', (
    WidgetTester tester,
  ) async {
    final _TitleClient client = _TitleClient();
    await _pump(tester, client);
    await _openViaWork(tester, _fixtures.first);

    // 改名 s-weekly 后切到 s-api，再切回来：各自标题独立且列表/顶部一致
    await tester.tap(find.byKey(const ValueKey<String>('header-title')));
    await _settle(tester);
    await tester.enterText(
      find.byKey(const ValueKey<String>('title-field')),
      '周报汇总 改',
    );
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await _settle(tester);

    await _openDrawer(tester);
    await tester.tap(find.byKey(const ValueKey<String>('session-s-api-title')));
    await _settle(tester);
    expect(_headerTitle(tester), '接口排查');
    await _openDrawer(tester);
    expect(_rowTitle(tester, 's-api'), '接口排查');
    await tester.tap(
      find.byKey(const ValueKey<String>('session-s-weekly-title')),
    );
    await _settle(tester);
    expect(_headerTitle(tester), '周报汇总 改');

    // 服务端自动生成新标题后刷新：左栏与顶部一起更新
    client.serverTitles['s-weekly'] = '周报汇总（服务端自动标题）';
    await _openDrawer(tester);
    final SessionDrawer drawer = tester.widget<SessionDrawer>(
      find.byType(SessionDrawer),
    );
    await tester.runAsync(drawer.onRefresh);
    await _settle(tester);
    expect(_rowTitle(tester, 's-weekly'), '周报汇总（服务端自动标题）');
    await _closeDrawer(tester);
    expect(_headerTitle(tester), '周报汇总（服务端自动标题）');
  });

  testWidgets('390×844 出图：列表/顶部一致、单击弹出输入框、改名后两处同步', (
    WidgetTester tester,
  ) async {
    EditableText.debugDeterministicCursor = true;
    addTearDown(() => EditableText.debugDeterministicCursor = false);
    final _TitleClient client = _TitleClient();
    final GlobalKey boundary = GlobalKey();
    await _pumpGolden(tester, client, boundary);
    await _openViaWork(tester, _fixtures.first);
    expect(_headerTitle(tester), '周报汇总');

    // 1) 之前不一致的会话：从工作页打开后顶部显示 session.title「周报汇总」
    expect(tester.takeException(), isNull);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/title-edit-app/after-header-390x844.png',
      ),
    );

    // 2) 抽屉列表同一会话标题也是「周报汇总」
    await _openDrawer(tester);
    expect(_rowTitle(tester, 's-weekly'), '周报汇总');
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/title-edit-app/after-drawer-list-390x844.png',
      ),
    );
    await _closeDrawer(tester);

    // 3) 单击顶部标题弹出原地输入框
    await tester.tap(find.byKey(const ValueKey<String>('header-title')));
    await _settle(tester);
    final Finder field = find.byKey(const ValueKey<String>('title-field'));
    expect(field, findsOneWidget);
    await tester.enterText(field, '周报汇总（已修订）');
    await tester.pump();
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/title-edit-app/after-edit-input-390x844.png',
      ),
    );

    // 4) 提交改名：PATCH 成功，顶部标题立即更新
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await _settle(tester);
    expect(client.updates.single['title'], '周报汇总（已修订）');
    expect(_headerTitle(tester), '周报汇总（已修订）');
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/title-edit-app/after-renamed-header-390x844.png',
      ),
    );

    // 5) 抽屉列表同步更新为同一新标题
    await _openDrawer(tester);
    expect(_rowTitle(tester, 's-weekly'), '周报汇总（已修订）');
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/title-edit-app/after-renamed-drawer-list-390x844.png',
      ),
    );
  });
}