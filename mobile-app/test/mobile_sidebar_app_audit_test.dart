import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart' show ByteData, FontLoader, TextInputAction;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/fake_account_defaults.dart';

const double _dpr = 2;
const Size _canvas = Size(390, 844);
const EdgeInsets _phoneInsets = EdgeInsets.only(top: 44, bottom: 34);

Map<String, dynamic> _row(
  String id, {
  String? parentId,
  required String title,
  String status = 'active',
  bool pinned = false,
  bool archived = false,
  required String updatedAt,
}) => <String, dynamic>{
  'id': id,
  'parent_id': parentId,
  'title': title,
  'status': archived ? 'archived' : status,
  'pinned': archived ? false : pinned,
  'archived': archived,
  'created_at': updatedAt,
  'updated_at': updatedAt,
};

List<Map<String, dynamic>> _rows({int extras = 2, bool empty = false}) {
  if (empty) return <Map<String, dynamic>>[];
  return <Map<String, dynamic>>[
    _row(
      's-pin',
      title: '抖音生活服务-快鱼日报数据复盘超长标题用于验证省略号',
      pinned: true,
      updatedAt: '2026-12-17T20:30:00+0800',
    ),
    _row(
      's-pin-child',
      parentId: 's-pin',
      title: '置顶父会话下的未单独置顶子会话',
      updatedAt: '2026-12-17T20:29:00+0800',
    ),
    _row(
      's-arch',
      title: '已归档历史会话记录超长标题用于验证省略号',
      archived: true,
      updatedAt: '2026-12-17T20:20:00+0800',
    ),
    _row(
      's-arch-child',
      parentId: 's-arch',
      title: '归档父会话下未单独归档的子会话',
      updatedAt: '2026-12-17T20:19:00+0800',
    ),
    _row(
      's-a',
      title: 'PC验收Markdown渲染长标题展示测试',
      updatedAt: '2026-12-17T20:18:00+0800',
    ),
    _row(
      's-a-child',
      parentId: 's-a',
      title: '主会话下的普通子会话',
      updatedAt: '2026-12-17T20:17:00+0800',
    ),
    _row(
      's-run',
      title: '进行中长标题会话展示测试',
      status: 'running',
      updatedAt: '2026-12-17T20:16:00+0800',
    ),
    for (int i = 1; i <= extras; i++)
      _row(
        's-extra-$i',
        title: '额外会话 $i：用于验证列表滚动和底部安全区',
        updatedAt: '2026-12-17T19:${(59 - i).toString().padLeft(2, '0')}:00+0800',
      ),
  ];
}

class _AuditClient extends ApiClient with FakeAccountDefaults {
  _AuditClient({int extras = 2, bool empty = false})
    : rows = _rows(extras: extras, empty: empty),
      super(baseUrl: 'https://example.test', token: 'test-token');

  List<Map<String, dynamic>> rows;
  bool failActions = false;
  int fetchCalls = 0;
  final List<Map<String, dynamic>> patchFlagCalls = <Map<String, dynamic>>[];
  final List<Map<String, dynamic>> updateCalls = <Map<String, dynamic>>[];
  final List<String> deleteCalls = <String>[];

  Map<String, dynamic> _findRow(String id) =>
      rows.firstWhere((Map<String, dynamic> r) => r['id'] == id);

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    fetchCalls += 1;
    return parseSessionList(<String, dynamic>{
      'sessions': rows
          .map((Map<String, dynamic> r) => Map<String, dynamic>.from(r))
          .toList(),
    });
  }

  @override
  Future<SessionNode> patchSessionFlags(
    String id, {
    bool? pinned,
    bool? archived,
  }) async {
    if (failActions) {
      throw ApiException('服务端错误（HTTP 500）', statusCode: 500);
    }
    patchFlagCalls.add(<String, dynamic>{
      'id': id,
      'pinned': pinned,
      'archived': archived,
    });
    final Map<String, dynamic> r = _findRow(id);
    if (pinned != null) r['pinned'] = pinned;
    if (archived != null) {
      r['archived'] = archived;
      r['status'] = archived ? 'archived' : 'active';
    }
    return SessionNode.fromJson(Map<String, dynamic>.from(r));
  }

  @override
  Future<SessionNode> updateSession(
    String id, {
    String? title,
    String? parentId,
    bool clearParent = false,
    String? status,
  }) async {
    if (failActions) {
      throw ApiException('服务端错误（HTTP 500）', statusCode: 500);
    }
    updateCalls.add(<String, dynamic>{
      'id': id,
      'title': title,
      'parent_id': parentId,
      'clear_parent': clearParent,
      'status': status,
    });
    final Map<String, dynamic> r = _findRow(id);
    if (title != null) r['title'] = title;
    if (status != null) r['status'] = status;
    if (clearParent) {
      r['parent_id'] = null;
    } else if (parentId != null) {
      r['parent_id'] = parentId;
    }
    return SessionNode.fromJson(Map<String, dynamic>.from(r));
  }

  @override
  Future<void> archiveSession(String id) async {
    if (failActions) {
      throw ApiException('服务端错误（HTTP 500）', statusCode: 500);
    }
    deleteCalls.add(id);
    rows.removeWhere(
      (Map<String, dynamic> r) => r['id'] == id || r['parent_id'] == id,
    );
  }

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[];
  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async =>
      const <TaskRecord>[];
  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => const <ChatMessage>[];
}

Widget _host(
  ConversationPage page,
  GlobalKey boundary, {
  EdgeInsets padding = EdgeInsets.zero,
}) {
  return RepaintBoundary(
    key: boundary,
    child: SizedBox(
      width: _canvas.width * _dpr,
      height: _canvas.height * _dpr,
      child: Stack(
        alignment: Alignment.topLeft,
        textDirection: TextDirection.ltr,
        clipBehavior: Clip.none,
        children: [
          Positioned(
            left: 0,
            top: 0,
            width: _canvas.width,
            height: _canvas.height,
            child: Transform.scale(
              scale: _dpr,
              alignment: Alignment.topLeft,
              child: SizedBox(
                width: _canvas.width,
                height: _canvas.height,
                child: MaterialApp(
                  debugShowCheckedModeBanner: false,
                  theme: AppTheme.light(fontFamily: 'SimHei'),
                  builder: (BuildContext context, Widget? child) {
                    return MediaQuery(
                      data: MediaQuery.of(context).copyWith(
                        size: _canvas,
                        devicePixelRatio: _dpr,
                        padding: padding,
                        viewPadding: padding,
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
  _AuditClient client, {
  EdgeInsets padding = EdgeInsets.zero,
}) async {
  SharedPreferences.setMockInitialValues(<String, Object>{});
  tester.view.physicalSize = const Size(780, 1688);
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
      padding: padding,
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 360));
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

Offset _local(WidgetTester tester, Finder f) {
  final Offset p = tester.getTopLeft(f);
  return Offset(p.dx / _dpr, p.dy / _dpr);
}

Future<void> _tapCanvas(WidgetTester tester, Offset logical) async {
  await tester.tapAt(Offset(logical.dx * _dpr, logical.dy * _dpr));
}

Finder _rowFinder(String id) => find.byKey(ValueKey<String>('session-$id'));

Future<void> _longPressRow(WidgetTester tester, String id) async {
  final Finder row = _rowFinder(id);
  await tester.ensureVisible(row);
  await tester.pump();
  await tester.longPress(row);
  await _settle(tester);
  expect(find.byKey(const ValueKey<String>('session-menu')), findsOneWidget);
}

Finder _inRow(String id, String key) =>
    find.descendant(of: _rowFinder(id), matching: find.byKey(ValueKey<String>(key)));

double _lastSessionRowBottom(WidgetTester tester) {
  final Finder rows = find.byWidgetPredicate((Widget w) {
    final Key? k = w.key;
    if (k is! ValueKey<String>) return false;
    final String v = k.value;
    return v.startsWith('session-') &&
        v != 'session-panel' &&
        v != 'session-menu' &&
        !v.endsWith('-title') &&
        !v.endsWith('-icon') &&
        !v.endsWith('-running');
  });
  double lastBottom = 0;
  for (final Element e in rows.evaluate()) {
    final Finder f = find.byElementPredicate((Element x) => x == e);
    final double bottom = _local(tester, f).dy + tester.getSize(f).height;
    if (bottom > lastBottom) lastBottom = bottom;
  }
  return lastBottom;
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
    Directory('../../report/dev/assets/mobile-sidebar-app').createSync(
      recursive: true,
    );
  });

  testWidgets('AFTER 390x844：分组跟随/尺寸/热区/省略/对比度 + after-390.png', (
    WidgetTester tester,
  ) async {
    final GlobalKey boundary = GlobalKey();
    final _AuditClient client = _AuditClient();
    await _pump(tester, boundary, client);
    await _openDrawer(tester);
    expect(tester.takeException(), isNull);

    final Finder panel = find.byKey(const ValueKey<String>('session-panel'));
    final Finder header = find.byKey(const ValueKey<String>('drawer-header'));
    final Finder barrier = find.byType(BackdropFilter).last;
    final Finder pinLabel = find.byKey(
      const ValueKey<String>('session-group-label-pinned'),
    );
    final Finder activeLabel = find.byKey(
      const ValueKey<String>('session-group-label-active'),
    );
    final Finder archLabel = find.byKey(
      const ValueKey<String>('session-group-label-archived'),
    );
    final Finder pinRow = _rowFinder('s-pin');
    final Finder pinChild = _rowFinder('s-pin-child');
    final Finder archRow = _rowFinder('s-arch');
    final Finder archChild = _rowFinder('s-arch-child');
    final Finder activeRow = _rowFinder('s-a');
    final Finder activeChild = _rowFinder('s-a-child');
    final Finder pinTitleText = find.text(
      '抖音生活服务-快鱼日报数据复盘超长标题用于验证省略号',
    );
    final RenderParagraph titleRp = tester.renderObject<RenderParagraph>(
      pinTitleText,
    );
    final Finder titleBox = find.byKey(
      const ValueKey<String>('session-s-pin-title'),
    );
    final Finder newSub = _inRow('s-a', 'new-sub');
    final Finder promote = _inRow('s-a-child', 'promote-sub');
    final Finder search = find.byKey(const ValueKey<String>('nav-search'));

    // 尺寸
    expect(tester.getSize(panel).width, closeTo(327.6, 0.05));
    expect(tester.getSize(panel).height, 844);
    expect(tester.getSize(barrier), const Size(390, 844));
    expect(tester.getSize(header).height, 48);
    expect(tester.getSize(find.byKey(const ValueKey<String>('nav-工作台'))).height, 36);
    expect(
      tester.getSize(find.byKey(const ValueKey<String>('pin-chat'))).height,
      54,
    );
    expect(tester.getSize(search), const Size(40, 40));
    expect(tester.getSize(pinLabel).height, 18);
    expect(tester.getSize(activeLabel).height, 18);
    expect(tester.getSize(archLabel).height, 18);
    expect(tester.getSize(pinRow).height, 48);
    expect(tester.getSize(activeRow).height, 48);
    expect(tester.getSize(archRow).height, 48);

    // 分组顺序
    final double pinLabelY = _local(tester, pinLabel).dy;
    final double activeLabelY = _local(tester, activeLabel).dy;
    final double archLabelY = _local(tester, archLabel).dy;
    expect(pinLabelY, lessThan(activeLabelY));
    expect(activeLabelY, lessThan(archLabelY));

    // 置顶父会话 → 未单独置顶子会话必须同组、缩进 12、带提升按钮
    final double pinRowBottom =
        _local(tester, pinRow).dy + tester.getSize(pinRow).height;
    final double pinChildTop = _local(tester, pinChild).dy;
    expect(pinChildTop, closeTo(pinRowBottom, 0.01));
    expect(pinChildTop, lessThan(activeLabelY));
    expect(_local(tester, pinTitleText).dx, closeTo(58, 0.5));
    expect(
      _local(tester, find.text('置顶父会话下的未单独置顶子会话')).dx - 58,
      closeTo(12, 0.5),
    );
    expect(_inRow('s-pin-child', 'promote-sub'), findsOneWidget);
    expect(_inRow('s-pin-child', 'new-sub'), findsNothing);

    // 归档父会话 → 未单独归档子会话跟随进已归档组并缩进 12
    final double archRowBottom =
        _local(tester, archRow).dy + tester.getSize(archRow).height;
    expect(_local(tester, archChild).dy, closeTo(archRowBottom, 0.01));
    expect(_local(tester, archChild).dy, greaterThan(archLabelY));
    expect(
      _local(tester, find.text('归档父会话下未单独归档的子会话')).dx - 58,
      closeTo(12, 0.5),
    );
    expect(_inRow('s-arch-child', 'promote-sub'), findsOneWidget);

    // 普通父子仍同组，-active 组顺序在 arch 前
    final double activeChildBottom =
        _local(tester, activeChild).dy + tester.getSize(activeChild).height;
    expect(activeChildBottom, lessThan(archLabelY));

    // 无「返回主会话」入口
    expect(find.textContaining('返回主会话'), findsNothing);

    // 长标题：标题区宽度不再被 18dp 按钮挤压，单行省略且不溢出
    final double titleW = tester.getSize(titleBox).width;
    expect(titleW, inInclusiveRange(205, 220));
    expect(titleRp.didExceedMaxLines, isTrue);
    final Text titleWidget = tester.widget<Text>(pinTitleText);
    expect(titleWidget.maxLines, 1);
    expect(titleWidget.overflow, TextOverflow.ellipsis);
    expect(_local(tester, titleBox).dx + titleW, lessThanOrEqualTo(327.6 - 10));
    expect(tester.takeException(), isNull);

    // 操作按钮热区 ≥40×40，图标保持 16
    expect(tester.getSize(newSub), const Size(40, 40));
    expect(tester.getSize(promote), const Size(40, 40));
    expect(tester.getSize(_inRow('s-a', 'new-sub')), const Size(40, 40));
    final Icon plusIcon = tester.widget<Icon>(
      find.descendant(of: newSub, matching: find.byIcon(Icons.add)),
    );
    expect(plusIcon.size, 16);

    // 分组标题改用现有 text2 token（#6B6B73 白底对比度 5.28:1）
    final Text groupText = tester.widget<Text>(find.text('置顶'));
    expect(groupText.style?.color, AppColors.text2);

    // ignore: avoid_print
    print(
      'AFTER_390 panel=w${tester.getSize(panel).width.toStringAsFixed(1)}'
      ' h${tester.getSize(panel).height.toStringAsFixed(1)}'
      ' barrier=${tester.getSize(barrier).width.toStringAsFixed(0)}x${tester.getSize(barrier).height.toStringAsFixed(0)}'
      ' headerH=${tester.getSize(header).height}'
      ' navH=${tester.getSize(find.byKey(const ValueKey<String>('nav-工作台'))).height}'
      ' groupH=${tester.getSize(pinLabel).height}/${tester.getSize(activeLabel).height}/${tester.getSize(archLabel).height}'
      ' rowH=${tester.getSize(pinRow).height}/${tester.getSize(activeRow).height}/${tester.getSize(archRow).height}'
      ' pinChildY=$pinChildTop activeLabelY=$activeLabelY archLabelY=$archLabelY archChildY=${_local(tester, archChild).dy}'
      ' titleW=${titleW.toStringAsFixed(1)} titleExceeds=${titleRp.didExceedMaxLines}'
      ' newSub=${tester.getSize(newSub).width}x${tester.getSize(newSub).height}'
      ' promote=${tester.getSize(promote).width}x${tester.getSize(promote).height}'
      ' groupColor=${groupText.style?.color} returnToMain=${find.textContaining('返回主会话').evaluate().length}',
    );

    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile('../../report/dev/assets/mobile-sidebar-app/after-390.png'),
    );
  });

  testWidgets('展开/遮罩关闭/纵向滑动不误关/点会话自动收起无残留', (
    WidgetTester tester,
  ) async {
    final GlobalKey boundary = GlobalKey();
    final _AuditClient client = _AuditClient();
    await _pump(tester, boundary, client);

    // 左缘右滑打开
    await _openDrawer(tester);
    expect(find.byKey(const ValueKey<String>('session-panel')), findsOneWidget);

    // 点右侧遮罩关闭
    await _tapCanvas(tester, const Offset(370, 420));
    await _settle(tester);
    expect(find.byKey(const ValueKey<String>('session-panel')), findsNothing);

    // 重新打开后纵向拖动列表，不应误关抽屉
    await _openDrawer(tester);
    expect(find.byKey(const ValueKey<String>('session-panel')), findsOneWidget);
    await tester.dragFrom(
      const Offset(150 * _dpr, 500 * _dpr),
      const Offset(0, -140 * _dpr),
    );
    await _settle(tester);
    expect(find.byKey(const ValueKey<String>('session-panel')), findsOneWidget);

    // 点会话行：自动收起抽屉并进入该会话，无菜单/抽屉残留
    final Finder row = _rowFinder('s-a');
    await tester.ensureVisible(row);
    await tester.pump();
    await tester.tap(row);
    await _settle(tester);
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.byKey(const ValueKey<String>('session-panel')), findsNothing);
    expect(find.byKey(const ValueKey<String>('session-menu')), findsNothing);
    expect(find.byKey(const ValueKey<String>('session-menu-barrier')), findsNothing);
    expect(find.byKey(const ValueKey<String>('app-header')), findsOneWidget);
    expect(client.fetchCalls, greaterThan(0));
    expect(tester.takeException(), isNull);
  });

  testWidgets('安全区：顶部让状态栏、底部铺满手势条并可滚动/点遮罩关闭', (
    WidgetTester tester,
  ) async {
    final GlobalKey boundary = GlobalKey();
    final _AuditClient client = _AuditClient(extras: 20);
    await _pump(tester, boundary, client, padding: _phoneInsets);
    await _openDrawer(tester);
    expect(tester.takeException(), isNull);

    final Finder panel = find.byKey(const ValueKey<String>('session-panel'));
    final Finder header = find.byKey(const ValueKey<String>('drawer-header'));
    final Finder logo = find.byKey(const ValueKey<String>('drawer-logo'));
    final Finder barrier = find.byType(BackdropFilter).last;
    final Finder scroll = find.byKey(const ValueKey<String>('drawer-scroll'));
    final ScrollableState state = tester.state<ScrollableState>(
      find.descendant(of: scroll, matching: find.byType(Scrollable)),
    );

    // 面板与遮罩铺满 390×844，不再在 810 截断
    expect(_local(tester, panel).dy, 0);
    expect(tester.getSize(panel).width, closeTo(327.6, 0.05));
    expect(tester.getSize(panel).height, 844);
    expect(tester.getSize(barrier), const Size(390, 844));
    // 头部内容仍 48dp，顶部叠加 44dp 安全区 → 92dp；logo 不落在顶部 44dp 内
    expect(tester.getSize(header).height, 92);
    expect(_local(tester, header).dy, 0);
    expect(_local(tester, logo).dy, greaterThanOrEqualTo(44 + 8));
    // ignore: avoid_print
    print(
      'AFTER_SAFE panel=0..${_local(tester, panel).dy + tester.getSize(panel).height}'
      ' barrier=0..${_local(tester, barrier).dy + tester.getSize(barrier).height}'
      ' headerH=${tester.getSize(header).height} (content 48 + top 44)'
      ' logoTop=${_local(tester, logo).dy} (top inset 44)'
      ' maxScroll=${state.position.maxScrollExtent.toStringAsFixed(1)}',
    );
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/mobile-sidebar-app/after-safe-area.png',
      ),
    );

    // 滚动到底：最后一行底部必须留在手势条(34dp)+底部留白(8dp)上方
    for (int i = 0; i < 3; i++) {
      state.position.jumpTo(state.position.maxScrollExtent);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 120));
    }
    final double lastBottom = _lastSessionRowBottom(tester);
    final double panelBottom =
        _local(tester, panel).dy + tester.getSize(panel).height;
    // ignore: avoid_print
    print(
      'AFTER_SCROLL pixels=${state.position.pixels.toStringAsFixed(1)}'
      ' max=${state.position.maxScrollExtent.toStringAsFixed(1)}'
      ' lastBottom=${lastBottom.toStringAsFixed(1)} panelBottom=$panelBottom'
      ' bottomInset=34 listBottomPad=8 expectedMaxBottom=802',
    );
    expect(state.position.pixels, greaterThan(0));
    expect(lastBottom, lessThanOrEqualTo(802.5));
    expect(lastBottom, greaterThanOrEqualTo(800));
    expect(panelBottom, 844);
    expect(tester.takeException(), isNull);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile(
        '../../report/dev/assets/mobile-sidebar-app/after-scroll-bottom.png',
      ),
    );

    // 底部 34dp 手势条区域现在有遮罩：点底部右侧也能关闭抽屉
    await _tapCanvas(tester, const Offset(380, 835));
    await _settle(tester);
    expect(find.byKey(const ValueKey<String>('session-panel')), findsNothing);
  });

  testWidgets('置顶/归档/取消归档/重命名/删除同步 PATCH/DELETE 与失败提示', (
    WidgetTester tester,
  ) async {
    final GlobalKey boundary = GlobalKey();
    final _AuditClient client = _AuditClient();
    await _pump(tester, boundary, client);
    await _openDrawer(tester);

    // 置顶：PATCH pinned=true → 行移入置顶组
    await _longPressRow(tester, 's-run');
    await tester.tap(find.byKey(const ValueKey<String>('menu-pin')));
    await _settle(tester);
    expect(client.patchFlagCalls.last['id'], 's-run');
    expect(client.patchFlagCalls.last['pinned'], isTrue);
    expect(
      _local(tester, _rowFinder('s-run')).dy,
      lessThan(_local(tester, find.byKey(const ValueKey<String>('session-group-label-active'))).dy),
    );
    expect(find.text('已置顶'), findsOneWidget);

    // 取消置顶：PATCH pinned=false → 回到进行中
    await _longPressRow(tester, 's-run');
    expect(find.text('取消置顶'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey<String>('menu-pin')));
    await _settle(tester);
    expect(client.patchFlagCalls.last['pinned'], isFalse);
    expect(
      _local(tester, _rowFinder('s-run')).dy,
      greaterThan(_local(tester, find.byKey(const ValueKey<String>('session-group-label-active'))).dy),
    );

    // 归档：PATCH archived=true → 进入已归档组
    await _longPressRow(tester, 's-run');
    await tester.tap(find.byKey(const ValueKey<String>('menu-archive')));
    await _settle(tester);
    expect(client.patchFlagCalls.last['id'], 's-run');
    expect(client.patchFlagCalls.last['archived'], isTrue);
    expect(
      _local(tester, _rowFinder('s-run')).dy,
      greaterThan(_local(tester, find.byKey(const ValueKey<String>('session-group-label-archived'))).dy),
    );

    // 取消归档：菜单显示取消归档，PATCH archived=false → 回到进行中
    await _longPressRow(tester, 's-run');
    expect(find.byKey(const ValueKey<String>('menu-restore')), findsOneWidget);
    expect(find.byKey(const ValueKey<String>('menu-pin')), findsNothing);
    await tester.tap(find.byKey(const ValueKey<String>('menu-restore')));
    await _settle(tester);
    expect(client.patchFlagCalls.last['archived'], isFalse);
    expect(find.text('已取消归档'), findsOneWidget);

    // 重命名：菜单重命名 → 收起抽屉选中会话 → 标题编辑提交 PATCH
    await _longPressRow(tester, 's-a');
    await tester.tap(find.byKey(const ValueKey<String>('menu-rename')));
    await _settle(tester);
    expect(find.byKey(const ValueKey<String>('session-panel')), findsNothing);
    expect(find.byKey(const ValueKey<String>('title-field')), findsOneWidget);
    await tester.enterText(
      find.byKey(const ValueKey<String>('title-field')),
      '改名后的会话',
    );
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await _settle(tester);
    expect(client.updateCalls.last['id'], 's-a');
    expect(client.updateCalls.last['title'], '改名后的会话');
    expect(find.text('改名后的会话'), findsWidgets);

    // 删除：DELETE /api/v1/sessions/{id} → 本地移除父/子并 toast
    await _openDrawer(tester);
    await _longPressRow(tester, 's-a');
    await tester.tap(find.byKey(const ValueKey<String>('menu-delete')));
    await _settle(tester);
    expect(client.deleteCalls, contains('s-a'));
    expect(_rowFinder('s-a'), findsNothing);
    expect(_rowFinder('s-a-child'), findsNothing);
    expect(find.text('已删除'), findsOneWidget);

    // 失败路径：PATCH 500 时不本地假改并提示真实错误
    client.failActions = true;
    await _longPressRow(tester, 's-run');
    await tester.tap(find.byKey(const ValueKey<String>('menu-pin')));
    await _settle(tester);
    expect(find.textContaining('置顶失败：'), findsOneWidget);
    expect(
      _local(tester, _rowFinder('s-run')).dy,
      greaterThan(_local(tester, find.byKey(const ValueKey<String>('session-group-label-active'))).dy),
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('空状态文案保留且无返回主会话入口', (
    WidgetTester tester,
  ) async {
    final GlobalKey boundary = GlobalKey();
    final _AuditClient emptyClient = _AuditClient(empty: true);
    await _pump(tester, boundary, emptyClient);
    await _openDrawer(tester);
    expect(find.text('还没有会话'), findsOneWidget);
    expect(find.textContaining('返回主会话'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('长按菜单截图 after-menu.png', (WidgetTester tester) async {
    final GlobalKey boundary = GlobalKey();
    final _AuditClient client = _AuditClient();
    await _pump(tester, boundary, client);
    await _openDrawer(tester);
    await _longPressRow(tester, 's-a');
    expect(find.byKey(const ValueKey<String>('session-menu')), findsOneWidget);
    await expectLater(
      find.byKey(boundary),
      matchesGoldenFile('../../report/dev/assets/mobile-sidebar-app/after-menu.png'),
    );
  });
}