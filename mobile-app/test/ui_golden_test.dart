import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/services.dart' show FontLoader, LogicalKeyboardKey;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:mobile_app/widgets/session_drawer.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// 逻辑画布 390×844、DPR 2 → 出图 780×1688。
const Size _kCanvas = Size(390, 844);
const double _kDpr = 2;

const DeviceInfo _cloudOnline = DeviceInfo(
  deviceId: 'dev-cloud',
  displayName: '云电脑',
  kind: 'cloud',
  os: 'linux',
  capabilities: <String>['shell', 'browser'],
  status: 'online',
);

const DeviceInfo _pcOnline = DeviceInfo(
  deviceId: 'dev-pc',
  displayName: 'DESKTOP-I64L1VM',
  kind: 'pc',
  os: 'windows',
  capabilities: <String>['shell'],
  status: 'online',
);

const DeviceInfo _pcOffline2 = DeviceInfo(
  deviceId: 'dev-hw',
  displayName: 'HUAWEI-PC-LAOBAI',
  kind: 'pc',
  os: 'windows',
  capabilities: <String>[],
  status: 'offline',
);

/// 服务端真实事件形状：plan 两步 + tool_call + observation。
List<TaskEvent> sampleEvents(String taskId) => <TaskEvent>[
  TaskEvent(
    id: '1',
    event: 'plan',
    data: '{"total":2}',
    payload: const <String, dynamic>{
      'total': 2,
      'steps': <Map<String, Object>>[
        <String, Object>{
          'step': 1,
          'tool': 'shell',
          'args': <String, Object>{'cmd': 'ls -la'},
        },
        <String, Object>{
          'step': 2,
          'tool': 'browser',
          'args': <String, Object>{'url': 'https://example.test'},
        },
      ],
    },
  ),
  TaskEvent(
    id: '2',
    event: 'tool_call',
    data: '{"tool":"shell"}',
    payload: const <String, dynamic>{
      'tool': 'shell',
      'attempt': 1,
      'args': <String, Object>{'cmd': 'ls -la'},
    },
  ),
  TaskEvent(
    id: '3',
    event: 'observation',
    data: '{"step":1}',
    payload: const <String, dynamic>{
      'step': 1,
      'elapsed_ms': 128,
      'status': 'ok',
      'data': <String, Object>{'exit_code': 0, 'stdout': 'README.md'},
    },
  ),
  TaskEvent(
    id: '4',
    event: 'done',
    data: '{"status":"completed"}',
    payload: const <String, dynamic>{
      'status': 'completed',
      'steps_done': 2,
      'steps_total': 2,
    },
  ),
];

TaskRecord _withStatus(TaskRecord t, String status) => TaskRecord(
  taskId: t.taskId,
  sessionId: t.sessionId,
  status: status,
  deviceId: t.deviceId,
  instruction: t.instruction,
  result: t.result,
  createdAt: t.createdAt,
  startedAt: t.startedAt,
  endedAt: status == 'running' ? null : t.endedAt,
);

/// 两条主会话同时在跑：t2 与 t3 都是 running，另有一条完成、一条失败。
List<TaskRecord> _multiRunningTasks() => _sampleTasks()
    .map((TaskRecord t) => t.taskId == 't3' ? _withStatus(t, 'running') : t)
    .toList();

class _FakeClient extends ApiClient {
  _FakeClient({List<DeviceInfo>? devices, List<TaskRecord>? tasks})
    : devices =
          devices ?? const <DeviceInfo>[_cloudOnline, _pcOnline, _pcOffline2],
      tasks = List<TaskRecord>.of(tasks ?? const <TaskRecord>[]),
      super(baseUrl: 'https://example.test');

  final List<DeviceInfo> devices;

  /// 可变：停止任务后服务端状态会变，页面重新拉列表要看到变化。
  final List<TaskRecord> tasks;

  /// 新建会话请求次数：铅笔必须走真实 `POST /api/v1/sessions`。
  int createSessionCalls = 0;

  @override
  Future<SessionNode> createSession({
    required String title,
    String? parentId,
    String? workspaceId,
    String? deviceId,
  }) async {
    createSessionCalls += 1;
    return SessionNode(
      sessionId: 'srv-golden-new',
      title: title,
      status: 'running',
      updatedAt: '2026-12-14T09:30:00+0800',
    );
  }

  @override
  Future<List<DeviceInfo>> fetchDevices() async => devices;

  /// 模型清单固定回落内置三档：出图不依赖网络，也不随服务端清单变化漂移。
  @override
  Future<List<ModelOption>> fetchModels() async {
    throw ApiException('Not Found', statusCode: 404);
  }

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async =>
      tasks;

  @override
  Future<String> cancelTask(String taskId) async {
    final int i = tasks.indexWhere((TaskRecord t) => t.taskId == taskId);
    if (i >= 0) {
      tasks[i] = _withStatus(tasks[i], 'canceled');
    }
    return 'canceled';
  }

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) {
    // 固定样本只模拟「跑到一半」：不带 done / error 终态事件，
    // 任务的最终状态由 fetchTask 决定，避免样本流把在跑的任务提前收尾。
    // 真机上 SSE 是长连接、在 done 之前不会关闭，所以用不关闭的 controller
    // 保真（若用有限流，流结束会被 onDone 判成异常断流并触发重连收尾）。
    final StreamController<TaskEvent> controller = StreamController<TaskEvent>();
    final List<TaskEvent> events = sampleEvents(taskId)
        .where((TaskEvent e) => e.event != 'done' && e.event != 'error')
        .toList(growable: false);
    scheduleMicrotask(() {
      for (final TaskEvent e in events) {
        if (!controller.isClosed) {
          controller.add(e);
        }
      }
    });
    cancelToken?.whenCancel.then((_) {
      if (!controller.isClosed) {
        controller.close();
      }
    });
    return controller.stream;
  }
}

/// 390×844 的内容按 2 倍缩放铺在 780×1688 的 RepaintBoundary 里。
///
/// `matchesGoldenFile` 没有 `devicePixelRatio` 参数、固定按 1:1 抓图，
/// 所以用「逻辑 390 + Transform.scale(2) + 780×1688 画布」达到同样的 DPR 2 效果，
/// 字形和图标都是 2 倍光栅，不是放大 1 倍图。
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

String _at(DateTime t) =>
    '${t.year}-${t.month.toString().padLeft(2, '0')}-'
    '${t.day.toString().padLeft(2, '0')}T'
    '${t.hour.toString().padLeft(2, '0')}:'
    '${t.minute.toString().padLeft(2, '0')}:'
    '${t.second.toString().padLeft(2, '0')}+0800';

List<TaskRecord> _sampleTasks() {
  // 固定时间基准，出图不会因为「当前第几分钟」而漂移
  final DateTime now = DateTime(2026, 12, 14, 9, 30);
  final DateTime today = now.subtract(const Duration(minutes: 20));
  final DateTime yesterday = now.subtract(const Duration(days: 1));
  final DateTime earlier = now.subtract(const Duration(days: 5));
  return <TaskRecord>[
    TaskRecord(
      taskId: 't1',
      sessionId: 'default',
      status: 'completed',
      instruction: '整理采访速记',
      deviceId: 'dev-cloud',
      createdAt: _at(today),
      startedAt: _at(today),
      endedAt: _at(today.add(const Duration(seconds: 6))),
      result: '{"stdout":"采访速记已按时间轴整理，输出到 notes/interview.md"}',
    ),
    TaskRecord(
      taskId: 't2',
      sessionId: 'default',
      status: 'running',
      instruction: '豆包工作使用教程',
      deviceId: 'dev-cloud',
      createdAt: _at(today.subtract(const Duration(hours: 3))),
      startedAt: _at(today.subtract(const Duration(hours: 3))),
    ),
    TaskRecord(
      taskId: 't3',
      sessionId: 'default',
      status: 'completed',
      instruction: 'workbuddy 生态合作',
      deviceId: 'dev-pc',
      createdAt: _at(yesterday),
      startedAt: _at(yesterday),
      endedAt: _at(yesterday.add(const Duration(seconds: 42))),
      result: '{"status":"ok"}',
    ),
    TaskRecord(
      taskId: 't4',
      sessionId: 'default',
      status: 'failed',
      instruction: '300736 评估报告',
      deviceId: 'dev-hw',
      createdAt: _at(earlier),
      startedAt: _at(earlier),
      endedAt: _at(earlier.add(const Duration(seconds: 12))),
      result: '{"error":"timeout"}',
    ),
  ];
}

/// 三分类样例：t1 置顶 / t2、t4 进行中（t2 运行中）/ t3 已归档。
/// 节点 id 与 [_sampleTasks] 对应，本地合并会保留 pinned / archived 标记。
List<SessionNode> _classifiedTree() => <SessionNode>[
  const SessionNode(
    sessionId: 't1',
    title: '整理采访速记',
    status: 'done',
    pinned: true,
    updatedAt: '2026-12-14T09:10:00+0800',
  ),
  const SessionNode(
    sessionId: 't2',
    title: '豆包工作使用教程',
    status: 'running',
    updatedAt: '2026-12-14T06:10:00+0800',
  ),
  const SessionNode(
    sessionId: 't3',
    title: 'workbuddy 生态合作',
    status: 'done',
    archived: true,
    updatedAt: '2026-12-13T09:30:00+0800',
  ),
  const SessionNode(
    sessionId: 't4',
    title: '300736 评估报告',
    status: 'done',
    updatedAt: '2026-12-09T09:30:00+0800',
  ),
];

/// 父子会话样例：t2 是主会话（进行中），挂两条子会话；其余任务仍是主会话。
List<SessionNode> _sampleTree() => <SessionNode>[
  SessionNode(
    sessionId: 't2',
    title: '豆包工作使用教程',
    status: 'running',
    workspaceId: 'ws-main-2',
    updatedAt: '2026-12-14T06:10:00+0800',
  ),
  SessionNode(
    sessionId: 'c1',
    parentId: 't2',
    title: '补充嘉宾背景',
    status: 'running',
    updatedAt: '2026-12-14T09:20:00+0800',
  ),
  SessionNode(
    sessionId: 'c2',
    parentId: 't2',
    title: '整理第二场',
    status: 'done',
    updatedAt: '2026-12-14T09:25:00+0800',
  ),
];

void main() {
  setUpAll(() async {
    // 图标字体：不加载的话所有 Icon 都是方块
    final Uint8List iconBytes = File(
      'C:/flutter/flutter/bin/cache/artifacts/material_fonts/MaterialIcons-Regular.otf',
    ).readAsBytesSync();
    await (FontLoader('MaterialIcons')
          ..addFont(Future<ByteData>.value(ByteData.view(iconBytes.buffer))))
        .load();

    // 中文：flutter_tester 默认字体（FlutterTest）每个字都是方块，
    // 所以把黑体注册成 'SimHei' 并在主题里显式指定这个族。
    final Uint8List cjk = File('C:/Windows/Fonts/simhei.ttf').readAsBytesSync();
    await (FontLoader('SimHei')
          ..addFont(Future<ByteData>.value(ByteData.view(cjk.buffer))))
        .load();

    // 拉丁主族：设备名 / 英文 / `·` 走 Arial（窄空格），中文逐字回退到 SimHei。
    final Uint8List latin = File('C:/Windows/Fonts/arial.ttf').readAsBytesSync();
    await (FontLoader('Arial')
          ..addFont(Future<ByteData>.value(ByteData.view(latin.buffer))))
        .load();

    final Uint8List mono = File(
      'C:/Windows/Fonts/consola.ttf',
    ).readAsBytesSync();
    await (FontLoader('monospace')
          ..addFont(Future<ByteData>.value(ByteData.view(mono.buffer))))
        .load();
  });

  Future<void> pumpPage(
    WidgetTester tester,
    GlobalKey boundary, {
    List<TaskRecord>? tasks,
    List<DeviceInfo>? devices,
    List<SessionNode>? tree,
    List<String> collapsed = const <String>[],
    _FakeClient? client,
  }) async {
    tester.view.physicalSize = const Size(780, 1688);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    final Map<String, Object> seed = <String, Object>{};
    if (tree != null) {
      seed[SessionTreeStore.treeKey] = json.encode(
        tree.map((SessionNode n) => n.toJson()).toList(),
      );
    }
    if (collapsed.isNotEmpty) {
      seed[SessionTreeStore.collapsedKey] = collapsed;
    }
    SharedPreferences.setMockInitialValues(seed);
    await tester.pumpWidget(
      _host(
        ConversationPage(
          client:
              client ??
              _FakeClient(devices: devices, tasks: tasks ?? _sampleTasks()),
          onLogout: () async {},
          // 固定时钟：抽屉右侧时间不随真实日期漂移
          sessionClock: DateTime(2026, 12, 14, 9, 30),
        ),
        boundary,
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 320));
  }

  /// 抽屉动画 260ms，多泵一点保证到位。
  Future<void> settle(WidgetTester tester) async {
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 320));
    await tester.pump(const Duration(milliseconds: 320));
  }

  /// 首页顶栏只有头像 + 品牌字，点它开左抽屉。
  Future<void> openLeftDrawer(WidgetTester tester) async {
    await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
    await settle(tester);
  }

  /// 打开第 n 条会话：先开抽屉，再点会话行。
  Future<void> openTask(WidgetTester tester, String taskId) async {
    await openLeftDrawer(tester);
    await tester.tap(find.byKey(ValueKey<String>('session-$taskId')));
    await settle(tester);
  }

  group('UI 渲染图（widget 渲染，不是真机截图）', () {
    testWidgets('app-ui-v8-chat：会话页（灰气泡 / 无气泡回复 / 共用时 / 重试）', (
      WidgetTester tester,
    ) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary);
      await openTask(tester, 't1');

      // 顶栏：返回 + 标题 + 铅笔（新建会话）+ 更多；铅笔是新建不是改名
      expect(find.byKey(const ValueKey<String>('back-entry')), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('header-title')), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('pencil-entry')), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('panel-entry')), findsOneWidget);
      // 六 key 计数：drawer / new-chat / title / collapse 都必须为 0
      expect(find.byKey(const ValueKey<String>('drawer-entry')), findsNothing);
      expect(
        find.byKey(const ValueKey<String>('new-chat-entry')),
        findsNothing,
      );
      expect(find.byKey(const ValueKey<String>('title-entry')), findsNothing);
      expect(find.byKey(const ValueKey<String>('collapse')), findsNothing);

      // 会话区：用户浅灰气泡 + 无描边回复 + 首行共用时 + 下方灰字重试
      expect(find.text('整理采访速记'), findsWidgets);
      expect(find.byKey(const ValueKey<String>('reply-duration')), findsOneWidget);
      expect(find.text('共用时 6 秒'), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('reply-retry')), findsOneWidget);
      expect(find.text('重试'), findsOneWidget);

      await expectLater(
        find.byKey(boundary),
        matchesGoldenFile('../../report/dev/shots/app-ui-v8-chat.png'),
      );
    });

    testWidgets('app-ui-v9-drawer：左抽屉（品牌字 / 四入口 / 置顶随手问 / 置顶·进行中·已归档三分类）', (
      WidgetTester tester,
    ) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary, tree: _classifiedTree());
      await openLeftDrawer(tester);

      expect(find.byKey(const ValueKey<String>('session-panel')), findsOneWidget);
      // 顶部只有纯文字品牌，没有箭头与按钮
      expect(find.text('RepaceClaw'), findsWidgets);
      expect(find.byIcon(Icons.chevron_right), findsNothing);
      expect(
        find.byKey(const ValueKey<String>('nav-search')),
        findsOneWidget,
      );

      // 四条常驻入口，行高 42（「新建会话」已从抽屉移除，入口只在首页铅笔）
      for (final String label in <String>[
        '工作台',
        '定时任务',
        '插件 · 技能',
        '文件管理',
      ]) {
        final Finder row = find.byKey(ValueKey<String>('nav-$label'));
        expect(row, findsOneWidget);
        expect(tester.getSize(row).height, 36);
      }

      // 置顶「随手问」：四入口之下、置顶分组之上，常驻高 54
      final Finder pin = find.byKey(const ValueKey<String>('pin-chat'));
      expect(pin, findsOneWidget);
      expect(find.text('随手问'), findsOneWidget);
      expect(find.text('随时开聊 · 不限主题'), findsOneWidget);
      expect(tester.getSize(pin).height, 54);
      expect(
        tester.getTopLeft(pin).dy,
        greaterThan(
          tester.getTopLeft(find.byKey(const ValueKey<String>('nav-文件管理'))).dy,
        ),
      );
      expect(
        tester.getTopLeft(pin).dy,
        lessThan(tester.getTopLeft(find.text('置顶')).dy),
      );
      // 左右内边距与入口对齐：左缘一致
      expect(
        tester.getTopLeft(pin).dx,
        tester.getTopLeft(find.byKey(const ValueKey<String>('nav-文件管理'))).dx,
      );

      // 三分类：置顶（t1）→ 进行中（t2 运行中、t4）→ 已归档（t3）；旧「已完成」已移除
      expect(find.text('已完成'), findsNothing);
      expect(find.text('置顶'), findsOneWidget);
      expect(find.text('进行中'), findsOneWidget);
      expect(find.text('已归档'), findsOneWidget);
      final Finder first = find.byKey(const ValueKey<String>('session-t1'));
      expect(tester.getSize(first).height, 48);
      // ignore: avoid_print
      print('rowHeight(t1) = ${tester.getSize(first).height}');
      expect(find.byKey(const ValueKey<String>('session-t2')), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('session-t3')), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('session-t4')), findsOneWidget);
      // 分组标题在各自行上方，三组依次向下
      final double pinnedY = tester.getTopLeft(find.text('置顶')).dy;
      final double activeY = tester.getTopLeft(find.text('进行中')).dy;
      final double archivedY = tester.getTopLeft(find.text('已归档')).dy;
      expect(pinnedY, lessThan(tester.getTopLeft(first).dy));
      expect(tester.getTopLeft(first).dy, lessThan(activeY));
      expect(
        tester.getTopLeft(find.byKey(const ValueKey<String>('session-t2'))).dy,
        greaterThan(activeY),
      );
      expect(
        tester.getTopLeft(find.byKey(const ValueKey<String>('session-t2'))).dy,
        lessThan(archivedY),
      );
      expect(
        tester.getTopLeft(find.byKey(const ValueKey<String>('session-t3'))).dy,
        greaterThan(archivedY),
      );
      // 只有运行中的 t2 显示小旋转指示
      expect(
        find.byKey(const ValueKey<String>('session-t2-running')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('session-t1-running')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey<String>('session-t3-running')),
        findsNothing,
      );

      await expectLater(
        find.byKey(boundary),
        matchesGoldenFile('../../report/dev/shots/app-ui-v9-drawer.png'),
      );
    });

    testWidgets('app-tree-expanded：子会话挂在主会话下方展开', (WidgetTester tester) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary, tree: _sampleTree());
      await openLeftDrawer(tester);

      // 主会话 t2 下挂 c1、c2
      final Finder main = find.byKey(const ValueKey<String>('session-t2'));
      final Finder child1 = find.byKey(const ValueKey<String>('session-c1'));
      final Finder child2 = find.byKey(const ValueKey<String>('session-c2'));
      expect(main, findsOneWidget);
      expect(child1, findsOneWidget);
      expect(child2, findsOneWidget);
      // 子会话缩进 12 逻辑像素；页面用 2 倍缩放画进 780×1688，全局坐标差为 24
      expect(tester.getSize(child1).height, 48);
      expect(
        tester.getTopLeft(find.text('补充嘉宾背景')).dx -
            tester.getTopLeft(find.text('豆包工作使用教程')).dx,
        12 * _kDpr,
      );
      // 子会话紧跟在主会话下方
      expect(
        tester.getTopLeft(child1).dy,
        greaterThan(tester.getTopLeft(main).dy),
      );

      await expectLater(
        find.byKey(boundary),
        matchesGoldenFile('../../report/dev/shots/app-tree-expanded.png'),
      );
    });

    testWidgets('app-tree-collapsed：折叠主会话后子会话收起', (WidgetTester tester) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(
        tester,
        boundary,
        tree: _sampleTree(),
        collapsed: const <String>['t2'],
      );
      await openLeftDrawer(tester);

      expect(find.byKey(const ValueKey<String>('session-t2')), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('session-c1')), findsNothing);
      expect(find.byKey(const ValueKey<String>('session-c2')), findsNothing);

      await expectLater(
        find.byKey(boundary),
        matchesGoldenFile('../../report/dev/shots/app-tree-collapsed.png'),
      );
    });
  });

  group('父子会话', () {
    Finder inRow(String row, String key) => find.descendant(
      of: find.byKey(ValueKey<String>('session-$row')),
      matching: find.byKey(ValueKey<String>(key)),
    );

    testWidgets('点折叠开关只收起该组，并写入本地', (WidgetTester tester) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary, tree: _sampleTree());
      await openLeftDrawer(tester);

      expect(find.byKey(const ValueKey<String>('session-c1')), findsOneWidget);
      await tester.tap(inRow('t2', 'session-toggle'));
      await settle(tester);

      expect(find.byKey(const ValueKey<String>('session-c1')), findsNothing);
      expect(find.byKey(const ValueKey<String>('session-c2')), findsNothing);
      // 其它主会话不受影响
      expect(find.byKey(const ValueKey<String>('session-t1')), findsOneWidget);

      final SharedPreferences prefs = await SharedPreferences.getInstance();
      expect(prefs.getStringList(SessionTreeStore.collapsedKey), <String>['t2']);

      // 再点一次展开
      await tester.tap(inRow('t2', 'session-toggle'));
      await settle(tester);
      expect(find.byKey(const ValueKey<String>('session-c1')), findsOneWidget);
    });

    testWidgets('点加号建子会话：收起抽屉、聚焦输入框', (WidgetTester tester) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary, tree: _sampleTree());
      await openLeftDrawer(tester);

      await tester.tap(inRow('t2', 'new-sub'));
      await settle(tester);
      await tester.pump(const Duration(milliseconds: 400));

      // 抽屉已收起，回到新会话，焦点在输入框
      expect(find.byKey(const ValueKey<String>('session-panel')), findsNothing);
      expect(find.text('有什么我能\n帮你的吗？'), findsOneWidget);
      final EditableText input = tester.widget<EditableText>(
        find.descendant(
          of: find.byKey(const ValueKey<String>('composer-input')),
          matching: find.byType(EditableText),
        ),
      );
      expect(input.focusNode.hasFocus, isTrue);

      // 新子会话挂在 t2 下，且已落盘
      await openLeftDrawer(tester);
      final Finder created = find.descendant(
        of: find.byType(SessionDrawer),
        matching: find.text('新会话'),
      );
      expect(created, findsOneWidget);
      expect(
        tester.getTopLeft(created).dx,
        greaterThan(
          tester.getTopLeft(find.byKey(const ValueKey<String>('session-t2'))).dx,
        ),
      );
      final SharedPreferences prefs = await SharedPreferences.getInstance();
      final String raw = prefs.getString(SessionTreeStore.treeKey) ?? '';
      expect(raw.contains('"parent_id":"t2"'), isTrue);
    });

    testWidgets('提升子会话为主会话：parentId 置空', (WidgetTester tester) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary, tree: _sampleTree());
      await openLeftDrawer(tester);

      await tester.tap(inRow('c1', 'promote-sub'));
      await settle(tester);

      final SharedPreferences prefs = await SharedPreferences.getInstance();
      final String raw = prefs.getString(SessionTreeStore.treeKey) ?? '';
      expect(raw.contains('"session_id":"c1","parent_id":null'), isTrue);

      // 提升后行首不再缩进，并且自己也能挂子会话
      await openLeftDrawer(tester);
      expect(
        tester.getTopLeft(find.byKey(const ValueKey<String>('session-c1'))).dx,
        tester.getTopLeft(find.byKey(const ValueKey<String>('session-t2'))).dx,
      );
      expect(
        tester.getTopLeft(find.text('补充嘉宾背景')).dx,
        tester.getTopLeft(find.text('豆包工作使用教程')).dx,
      );
      expect(inRow('c1', 'new-sub'), findsOneWidget);
    });
  });

  group('顶栏与入口', () {
    testWidgets('首页：头像 + 品牌字，头像进全屏设置页', (WidgetTester tester) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary);

      expect(find.byKey(const ValueKey<String>('avatar-entry')), findsOneWidget);
      expect(find.text('RepaceClaw'), findsOneWidget);
      // 首页不放三元素里的返回 / 更多
      expect(find.byKey(const ValueKey<String>('back-entry')), findsNothing);
      expect(find.byKey(const ValueKey<String>('panel-entry')), findsNothing);

      await tester.tap(find.byKey(const ValueKey<String>('avatar-entry')));
      await settle(tester);
      await tester.pump(const Duration(milliseconds: 400));

      expect(find.byKey(const ValueKey<String>('settings-back')), findsOneWidget);
      expect(
        find.byKey(const ValueKey<String>('settings-account-manage')),
        findsOneWidget,
      );
    });

    testWidgets('设备 chip 只弹浮层，不切主视图也不顶走会话', (WidgetTester tester) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary);
      await openTask(tester, 't1');

      await tester.ensureVisible(find.byKey(const ValueKey<String>('device-entry')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('device-entry')));
      await settle(tester);

      // 会话内容仍在原位
      expect(find.byKey(const ValueKey<String>('reply-duration')), findsOneWidget);
      expect(find.text('整理采访速记'), findsWidgets);
      // 浮层里的设备可选，会话页顶栏没被替换
      expect(find.byKey(const ValueKey<String>('back-entry')), findsOneWidget);
      expect(
        find.byKey(const ValueKey<String>('device-popover')),
        findsOneWidget,
      );
    });
  });

  group('多会话并发', () {
    testWidgets('app-multi-running：两条会话同时在跑，切会话不中断订阅', (
      WidgetTester tester,
    ) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary, tasks: _multiRunningTasks());

      await openTask(tester, 't2');
      await openTask(tester, 't3');
      // 切回 t2：缓冲还在（第 2 步），说明切会话没有取消上一条订阅
      await openTask(tester, 't2');
      expect(find.text('正在执行 · 第 2 步，共 2 步'), findsOneWidget);

      await openLeftDrawer(tester);
      final double activeY = tester.getTopLeft(find.text('进行中')).dy;
      // 两条运行中主会话都在「进行中」里，互不覆盖，各自显示运行中指示
      expect(find.text('已完成'), findsNothing);
      expect(
        tester.getTopLeft(find.byKey(const ValueKey<String>('session-t2'))).dy,
        greaterThan(activeY),
      );
      expect(
        tester.getTopLeft(find.byKey(const ValueKey<String>('session-t3'))).dy,
        greaterThan(activeY),
      );
      expect(
        find.byKey(const ValueKey<String>('session-t2-running')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('session-t3-running')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('session-t1-running')),
        findsNothing,
      );

      await expectLater(
        find.byKey(boundary),
        matchesGoldenFile('../../report/dev/shots/app-multi-running.png'),
      );
    });

    testWidgets('app-multi-stop：停掉其中一条，另一条仍在跑', (WidgetTester tester) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary, tasks: _multiRunningTasks());

      await openTask(tester, 't2');
      await openTask(tester, 't3');
      await openTask(tester, 't2');

      // 停当前会话（t2），t3 不应被牵连
      await tester.tap(find.byKey(const ValueKey<String>('composer-send')));
      await settle(tester);
      // 等提示条消失，图里不留 toast
      await tester.pump(const Duration(seconds: 5));
      await settle(tester);

      await openLeftDrawer(tester);
      final double activeY = tester.getTopLeft(find.text('进行中')).dy;
      expect(find.text('已完成'), findsNothing);
      // 停止后 t2、t3 仍在进行中分组（三分类按 pinned/archived），但只有 t3 还显示运行中指示
      expect(
        tester.getTopLeft(find.byKey(const ValueKey<String>('session-t2'))).dy,
        greaterThan(activeY),
      );
      expect(
        tester.getTopLeft(find.byKey(const ValueKey<String>('session-t3'))).dy,
        greaterThan(activeY),
      );
      expect(
        find.byKey(const ValueKey<String>('session-t2-running')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey<String>('session-t3-running')),
        findsOneWidget,
      );

      await expectLater(
        find.byKey(boundary),
        matchesGoldenFile('../../report/dev/shots/app-multi-stop.png'),
      );
    });
  });

  group('会话交互', () {
    testWidgets('标题单击进入修改，提交后顶部标题与列表同步', (WidgetTester tester) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary);
      await openTask(tester, 't1');

      // 单击标题立即进入编辑态（顶部标题旁铅笔同样可进入）
      await tester.tap(find.byKey(const ValueKey<String>('header-title')));
      await settle(tester);

      final Finder field = find.byKey(const ValueKey<String>('title-field'));
      expect(field, findsOneWidget);
      await tester.enterText(field, '周报汇总');
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await settle(tester);

      expect(find.text('周报汇总'), findsOneWidget);
      expect(field, findsNothing);
    });

    testWidgets('标题编辑中按 Esc 恢复原标题', (WidgetTester tester) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary);
      await openTask(tester, 't1');

      await tester.tap(find.byKey(const ValueKey<String>('header-title')));
      await settle(tester);
      await tester.enterText(
        find.byKey(const ValueKey<String>('title-field')),
        '不要这个名字',
      );
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await settle(tester);

      expect(find.byKey(const ValueKey<String>('title-field')), findsNothing);
      expect(find.text('不要这个名字'), findsNothing);
      // 回到打开这条会话时的原标题
      expect(find.text('整理采访速记'), findsWidgets);
    });

    testWidgets('运行中：首行显示执行进度，发送键变停止', (WidgetTester tester) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary);
      await openTask(tester, 't2');

      expect(find.byKey(const ValueKey<String>('reply-running')), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('reply-retry')), findsNothing);
      // 运行中不再显示「共用时」与重试，停止并入发送键
      expect(find.byKey(const ValueKey<String>('reply-duration')), findsNothing);
      expect(find.text('重试'), findsNothing);
      expect(
        find.descendant(
          of: find.byKey(const ValueKey<String>('composer-send')),
          matching: find.byKey(const ValueKey<String>('composer-stop-glyph')),
        ),
        findsOneWidget,
      );
    });

    testWidgets('会话区只有气泡，没有 EventTimeline', (WidgetTester tester) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary);
      await openTask(tester, 't1');

      // 时间线专属文案不再出现在会话区
      expect(find.text('执行计划 · 共 2 步'), findsNothing);
      expect(find.text('observation'), findsNothing);
      expect(find.text('共用时 6 秒'), findsOneWidget);
    });

    testWidgets('左缘右滑开抽屉，左滑收起', (WidgetTester tester) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary);

      expect(
        find.byKey(const ValueKey<String>('session-panel')),
        findsNothing,
      );

      await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
      await settle(tester);
      expect(
        find.byKey(const ValueKey<String>('session-panel')),
        findsOneWidget,
      );

      await tester.dragFrom(const Offset(200, 420), const Offset(-120, 0));
      await settle(tester);
      expect(
        find.byKey(const ValueKey<String>('session-panel')),
        findsNothing,
      );
    });

    testWidgets('搜索页按标题过滤会话（抽屉头搜索按钮进入整屏搜索页）', (
      WidgetTester tester,
    ) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary);
      await openLeftDrawer(tester);

      // 抽屉头搜索按钮 push 整屏搜索页（现行已验收实现，不再有内联搜索框）
      await tester.tap(find.byKey(const ValueKey<String>('nav-search')));
      await settle(tester);
      expect(find.byKey(const ValueKey<String>('search-sheet')), findsOneWidget);

      await tester.enterText(
        find.byKey(const ValueKey<String>('search-input')),
        '教程',
      );
      await settle(tester);

      expect(
        find.byKey(const ValueKey<String>('search-session-t2')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('search-session-t1')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey<String>('search-session-t4')),
        findsNothing,
      );
    });

    testWidgets('点置顶「随手问」收起抽屉并聚焦输入框', (WidgetTester tester) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary);
      await openTask(tester, 't1');
      await openLeftDrawer(tester);

      expect(find.byKey(const ValueKey<String>('pin-chat')), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey<String>('pin-chat')));
      await settle(tester);
      await tester.pump(const Duration(milliseconds: 400));

      expect(
        find.byKey(const ValueKey<String>('session-panel')),
        findsNothing,
      );
      // 回到新会话，焦点在输入框
      expect(find.text('有什么我能\n帮你的吗？'), findsOneWidget);
      final EditableText input = tester.widget<EditableText>(
        find.descendant(
          of: find.byKey(const ValueKey<String>('composer-input')),
          matching: find.byType(EditableText),
        ),
      );
      expect(input.focusNode.hasFocus, isTrue);
    });

    testWidgets('返回回到首页欢迎态', (WidgetTester tester) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary);
      await openTask(tester, 't1');

      await tester.tap(find.byKey(const ValueKey<String>('back-entry')));
      await settle(tester);

      expect(find.text('有什么我能\n帮你的吗？'), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('avatar-entry')), findsOneWidget);
    });
  });

  group('模型切换', () {
    testWidgets('app-model-chip：胶囊显示所选模型', (WidgetTester tester) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary);

      // 默认档
      expect(find.text('DeepSeek Flash'), findsOneWidget);
      await tester.ensureVisible(find.byKey(const ValueKey<String>('model-entry')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('model-entry')));
      await settle(tester);
      await tester.tap(
        find.byKey(const ValueKey<String>('model-row-deepseek-chat')),
      );
      await settle(tester);

      // 选完浮层收起，胶囊换成所选模型
      expect(find.byKey(const ValueKey<String>('model-sheet')), findsNothing);
      expect(find.text('DeepSeek Chat'), findsOneWidget);

      await expectLater(
        find.byKey(boundary),
        matchesGoldenFile('../../report/dev/shots/app-model-chip.png'),
      );
    });

    testWidgets('app-model-sheet：浮层展开三档 + 选中勾', (WidgetTester tester) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary);

      await tester.ensureVisible(find.byKey(const ValueKey<String>('model-entry')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('model-entry')));
      await settle(tester);
      await tester.tap(
        find.byKey(const ValueKey<String>('model-row-deepseek-chat')),
      );
      await settle(tester);
      // 再打开一次：三档齐全，当前档带勾
      await tester.ensureVisible(find.byKey(const ValueKey<String>('model-entry')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('model-entry')));
      await settle(tester);

      expect(find.byKey(const ValueKey<String>('model-sheet')), findsOneWidget);
      expect(find.text('选择模型'), findsOneWidget);
      for (final String id in <String>[
        'deepseek-flash',
        'deepseek-chat',
        'deepseek-reasoner',
      ]) {
        expect(find.byKey(ValueKey<String>('model-row-$id')), findsOneWidget);
      }
      expect(
        find.byKey(const ValueKey<String>('model-check-deepseek-chat')),
        findsOneWidget,
      );
      expect(find.text('切换只影响当前会话后续发送'), findsOneWidget);

      await expectLater(
        find.byKey(boundary),
        matchesGoldenFile('../../report/dev/shots/app-model-sheet.png'),
      );
    });
  });

  group('铅笔与改名', () {
    testWidgets('app-pencil-new-session：点铅笔新建会话，抽屉顶部多一条新会话', (
      WidgetTester tester,
    ) async {
      final GlobalKey boundary = GlobalKey();
      final _FakeClient client = _FakeClient(tasks: _sampleTasks());
      await pumpPage(tester, boundary, client: client);
      await openTask(tester, 't1');
      client.token = 'test-token';

      await tester.tap(find.byKey(const ValueKey<String>('pencil-entry')));
      await settle(tester);
      expect(client.createSessionCalls, 1);
      expect(find.byKey(const ValueKey<String>('title-field')), findsNothing);

      await openLeftDrawer(tester);
      final Finder created = find.descendant(
        of: find.byType(SessionDrawer),
        matching: find.text('新会话'),
      );
      expect(created, findsOneWidget);
      expect(
        tester.getTopLeft(created).dy,
        lessThan(tester.getTopLeft(find.byKey(const ValueKey<String>('session-t1'))).dy),
      );

      await expectLater(
        find.byKey(boundary),
        matchesGoldenFile('../../report/dev/shots/app-pencil-new-session.png'),
      );
    });

    testWidgets('app-rename-via-longpress：长按标题进入改名', (
      WidgetTester tester,
    ) async {
      final GlobalKey boundary = GlobalKey();
      await pumpPage(tester, boundary);
      await openTask(tester, 't1');

      await tester.longPress(find.byKey(const ValueKey<String>('header-title')));
      await settle(tester);

      expect(find.byKey(const ValueKey<String>('title-field')), findsOneWidget);

      await expectLater(
        find.byKey(boundary),
        matchesGoldenFile('../../report/dev/shots/app-rename-via-longpress.png'),
      );
    });
  });
}

