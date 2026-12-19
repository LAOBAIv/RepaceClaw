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

const double _kDpr = 2;

const String _pinnedTitle = '抖音生活服务-快鱼日报数据复盘';
const String _activeTitle = 'PC验收Markdown渲染长标题';
const String _runningTitle = '进行中长标题会话展示测试';
const String _archivedTitle = '已归档历史会话记录长标题';

List<SessionNode> _sessions() => const <SessionNode>[
  SessionNode(
    sessionId: 's-pin',
    title: _pinnedTitle,
    status: 'done',
    pinned: true,
    updatedAt: '2026-12-17T20:12:00+0800',
  ),
  SessionNode(
    sessionId: 's-a',
    title: _activeTitle,
    status: 'done',
    updatedAt: '2026-12-17T20:10:00+0800',
  ),
  SessionNode(
    sessionId: 's-run',
    title: _runningTitle,
    status: 'running',
    updatedAt: '2026-12-17T20:09:00+0800',
  ),
  SessionNode(
    sessionId: 's-arch',
    title: _archivedTitle,
    status: 'done',
    archived: true,
    updatedAt: '2026-12-17T19:00:00+0800',
  ),
];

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

class _SidebarClient extends ApiClient with FakeAccountDefaults {
  _SidebarClient()
    : super(baseUrl: 'https://example.test', token: 'test-token');

  @override
  Future<List<DeviceInfo>> fetchDevices() async => _devices;

  @override
  Future<List<ModelOption>> fetchModels() async => kBuiltinModels;

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async =>
      _sessions();

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async =>
      const <TaskRecord>[];

  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => const <ChatMessage>[];

  @override
  Future<SkillsCatalog> fetchSkills() async =>
      const SkillsCatalog(skills: <SkillInfo>[]);

  @override
  Future<List<ConnectorInfo>> fetchConnectors() async =>
      const <ConnectorInfo>[];

  @override
  Future<List<DataObjectInfo>> fetchSessionFiles(String sessionId) async =>
      const <DataObjectInfo>[];

  @override
  Future<DataListResult> fetchDataObjects({
    String? q,
    String? kind,
    int limit = 200,
  }) async => const DataListResult(items: <DataObjectInfo>[], total: 0);
}

Widget _host(Widget page, GlobalKey boundary, {Size canvas = const Size(390, 844)}) {
  final double w = canvas.width * _kDpr;
  final double h = canvas.height * _kDpr;
  return RepaintBoundary(
    key: boundary,
    child: SizedBox(
      width: w,
      height: h,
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
              scale: _kDpr,
              alignment: Alignment.topLeft,
              child: SizedBox(
                width: canvas.width,
                height: canvas.height,
                child: MaterialApp(
                  debugShowCheckedModeBanner: false,
                  theme: AppTheme.light(fontFamily: 'SimHei'),
                  builder: (BuildContext context, Widget? child) {
                    return MediaQuery(
                      data: MediaQuery.of(context).copyWith(
                        size: canvas,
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
    Directory('../../report/dev/assets/app-sidebar-v2').createSync(recursive: true);
  });

  Future<void> pump(
    WidgetTester tester,
    GlobalKey boundary, {
    Size canvas = const Size(390, 844),
  }) async {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    tester.view.physicalSize = Size(canvas.width * _kDpr, canvas.height * _kDpr);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      _host(
        ConversationPage(
          client: _SidebarClient(),
          onLogout: () async {},
          sessionClock: DateTime(2026, 12, 17, 20, 30),
        ),
        boundary,
        canvas: canvas,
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

  testWidgets('侧栏 v2 实测：390×844 宽度/头部/导航/分组/会话行 + golden', (
    WidgetTester tester,
  ) async {
    final GlobalKey boundary = GlobalKey();
    await pump(tester, boundary);
    await openDrawer(tester);
    expect(tester.takeException(), isNull);

    Offset localTopLeft(Finder f) {
      final Offset p = tester.getTopLeft(f);
      return Offset(p.dx / _kDpr, p.dy / _kDpr);
    }

    final Finder panel = find.byKey(const ValueKey<String>('session-panel'));
    expect(panel, findsOneWidget);
    final Size panelSize = tester.getSize(panel);
    final double panelLeft = localTopLeft(panel).dx;

    final Finder header = find.byKey(const ValueKey<String>('drawer-header'));
    final Size headerSize = tester.getSize(header);

    final ListView scroll = tester.widget<ListView>(
      find.byKey(const ValueKey<String>('drawer-scroll')),
    );
    final EdgeInsets scrollPad = scroll.padding! as EdgeInsets;

    final Finder nav1 = find.byKey(const ValueKey<String>('nav-工作台'));
    final Finder nav2 = find.byKey(const ValueKey<String>('nav-定时任务'));
    final Finder nav4 = find.byKey(const ValueKey<String>('nav-文件管理'));
    final double navH = tester.getSize(nav1).height;
    final double navGap =
        localTopLeft(nav2).dy -
        (localTopLeft(nav1).dy + tester.getSize(nav1).height);
    final double pinGap =
        localTopLeft(find.byKey(const ValueKey<String>('pin-chat'))).dy -
        (localTopLeft(nav4).dy + tester.getSize(nav4).height);

    final Finder pinRow = find.byKey(const ValueKey<String>('session-s-pin'));
    final Finder activeRow = find.byKey(const ValueKey<String>('session-s-a'));
    final Finder runRow = find.byKey(const ValueKey<String>('session-s-run'));
    final Finder archRow = find.byKey(const ValueKey<String>('session-s-arch'));
    final Finder pinLabel = find.byKey(
      const ValueKey<String>('session-group-label-pinned'),
    );
    final Finder activeLabel = find.byKey(
      const ValueKey<String>('session-group-label-active'),
    );
    final Finder archLabel = find.byKey(
      const ValueKey<String>('session-group-label-archived'),
    );
    final Size pinLabelSize = tester.getSize(pinLabel);
    final Size activeLabelSize = tester.getSize(activeLabel);
    final Size archLabelSize = tester.getSize(archLabel);
    final double labelTopPad =
        localTopLeft(find.text('置顶')).dy - localTopLeft(pinLabel).dy;
    final double groupGap =
        localTopLeft(activeLabel).dy -
        (localTopLeft(pinRow).dy + tester.getSize(pinRow).height);
    final double groupToRow =
        localTopLeft(pinRow).dy -
        (localTopLeft(pinLabel).dy + pinLabelSize.height);

    final Finder circle = find.descendant(
      of: activeRow,
      matching: find.byWidgetPredicate((Widget w) {
        if (w is! Container) return false;
        final Decoration? d = w.decoration;
        return d is BoxDecoration &&
            d.shape == BoxShape.circle &&
            w.constraints?.maxWidth == 30.0;
      }),
    );
    final Size circleSize = tester.getSize(circle);
    final double rowDx = localTopLeft(activeRow).dx;
    final double rowW = tester.getSize(activeRow).width;
    final double iconDx = localTopLeft(circle).dx;
    final double titleDx = localTopLeft(find.text(_activeTitle)).dx;
    final Finder titleBox = find.byKey(
      const ValueKey<String>('session-s-a-title'),
    );
    final Finder pinTitleBox = find.byKey(
      const ValueKey<String>('session-s-pin-title'),
    );

    // ignore: avoid_print
    print(
      'SIDEBAR_V2 canvas=390x844 drawerWidth=${panelSize.width} '
      'drawerLeft=$panelLeft drawerFrac=${(panelSize.width / 390).toStringAsFixed(3)} '
      'headerH=${headerSize.height} navH=$navH navGap=$navGap navToPin=$pinGap '
      'groupH=${pinLabelSize.height}/${activeLabelSize.height}/${archLabelSize.height} '
      'groupTopPad=$labelTopPad groupGap=$groupGap groupToRow=$groupToRow '
      'rowH=${tester.getSize(activeRow).height}/${tester.getSize(pinRow).height}/'
      '${tester.getSize(runRow).height}/${tester.getSize(archRow).height} '
      'listPadL=${scrollPad.left} listPadR=${scrollPad.right} '
      'listPadTop=${scrollPad.top} listPadBottom=${scrollPad.bottom} '
      'rowLeft=$rowDx rowWidth=$rowW titleBoxW=${tester.getSize(titleBox).width} '
      'pinTitleBoxW=${tester.getSize(pinTitleBox).width} '
      'iconCircle=${circleSize.width} iconLeftInRow=${iconDx - rowDx} '
      'titleStartX=$titleDx titleFont=${tester.widget<Text>(find.text(_activeTitle)).style!.fontSize}',
    );

    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/app-sidebar-v2/'
        '${Platform.environment['SIDEBAR_V2_SHOT'] ?? 'after-sidebar.png'}',
      ),
    );
  });

  testWidgets('侧栏 v2：375/390/430 逻辑宽度均无横向溢出', (
    WidgetTester tester,
  ) async {
    for (final double w in <double>[375, 390, 430]) {
      final GlobalKey boundary = GlobalKey();
      await pump(tester, boundary, canvas: Size(w, 844));
      await openDrawer(tester);
      expect(tester.takeException(), isNull, reason: 'width=$w');
      final Finder panel = find.byKey(const ValueKey<String>('session-panel'));
      final double dw = tester.getSize(panel).width;
      expect(dw, closeTo(w * 0.84, 0.01), reason: 'width=$w');
      expect(dw, lessThanOrEqualTo(w));
      expect(find.byKey(const ValueKey<String>('drawer-scroll')), findsOneWidget);
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
      expect(tester.takeException(), isNull);
    }
  });
}
