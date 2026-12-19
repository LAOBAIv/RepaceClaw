import 'dart:io';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/services.dart' show FontLoader;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/pages/session_list_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

const DeviceInfo _cloudOnline = DeviceInfo(
  deviceId: 'dev-cloud',
  displayName: '云端电脑-中控本机',
  kind: 'cloud',
  os: 'windows',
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

const DeviceInfo _pcOffline = DeviceInfo(
  deviceId: 'dev-offline',
  displayName: 'smoke-pc',
  kind: 'pc',
  os: 'windows',
  capabilities: <String>[],
  status: 'offline',
);

const TaskRecord _task1 = TaskRecord(
  taskId: 't1',
  sessionId: 'default',
  status: 'completed',
  instruction: 'echo: 第一条任务',
  deviceId: 'dev-cloud',
  createdAt: '2026-12-13T19:20:00+0800',
  result: '{"status":"ok","data":{"echo":"第一条任务"}}',
);

const TaskRecord _task2 = TaskRecord(
  taskId: 't2',
  sessionId: 'default',
  status: 'canceled',
  instruction: 'shell: sleep 30',
  deviceId: 'dev-cloud',
  createdAt: '2026-12-13T19:10:00+0800',
  result: '{"error":"canceled"}',
);

class _FakeClient extends ApiClient {
  _FakeClient({this.devices = const <DeviceInfo>[], List<TaskRecord>? tasks})
    : tasks = tasks ?? const <TaskRecord>[],
      super(baseUrl: 'https://example.test');

  final List<DeviceInfo> devices;
  List<TaskRecord> tasks;
  Map<String, dynamic>? lastCreateBody;

  @override
  Future<List<DeviceInfo>> fetchDevices() async => devices;

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async =>
      tasks;

  @override
  Future<TaskRecord> createTask({
    required String instruction,
    String sessionId = 'default',
    String? deviceId,
    String? model,
    String? reasoningEffort,
    List<String>? fileIds,
  }) async {
    lastCreateBody = <String, dynamic>{
      'instruction': instruction,
      'session_id': sessionId,
      'device_id': deviceId,
      'model': model,
      'reasoning_effort': reasoningEffort,
    };
    return TaskRecord(
      taskId: 't_new',
      sessionId: sessionId,
      status: 'submitted',
      instruction: instruction,
      deviceId: deviceId,
      createdAt: '2026-12-13T19:30:00+0800',
    );
  }

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) => const Stream<TaskEvent>.empty();
}

Future<_FakeClient> _pumpPage(
  WidgetTester tester, {
  List<DeviceInfo> devices = const <DeviceInfo>[_cloudOnline, _pcOnline],
  List<TaskRecord> tasks = const <TaskRecord>[],
}) async {
  SharedPreferences.setMockInitialValues(<String, Object>{});
  final client = _FakeClient(devices: devices, tasks: tasks);
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.light(),
      home: ConversationPage(client: client, onLogout: () async {}),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  return client;
}

void main() {
  setUpAll(() async {
    // 图标字体：不加载的话 Icon 会渲染成方块，find 得到但截图不可看
    final Uint8List iconBytes = File(
      'C:/flutter/flutter/bin/cache/artifacts/material_fonts/MaterialIcons-Regular.otf',
    ).readAsBytesSync();
    await (FontLoader('MaterialIcons')
          ..addFont(Future<ByteData>.value(ByteData.view(iconBytes.buffer))))
        .load();
  });

  group('M4 设备与会话', () {
    testWidgets('设备浮层里离线设备显示「平台 · 离线」', (WidgetTester tester) async {
      await _pumpPage(
        tester,
        devices: const <DeviceInfo>[_cloudOnline, _pcOffline],
      );

      expect(find.text('云电脑'), findsOneWidget);

      // v8 起 chip 单击就地弹设备浮层（不切主视图，也不把会话顶走）
      await tester.ensureVisible(find.byKey(const ValueKey<String>('device-entry')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('device-entry')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));

      // v5：设备列表贴在 chip 上方（PC `.chip-pop`），不再有底部 sheet 的「选择设备」标题
      expect(find.text('选择设备'), findsOneWidget);
      expect(find.text('smoke-pc'), findsOneWidget);
      expect(find.text('Windows · 离线'), findsOneWidget);
      // 云电脑那台：名称在自家行里，副行不重复「云电脑」
      expect(find.text('云端电脑-中控本机'), findsOneWidget);
      expect(find.text('Windows · 在线'), findsWidgets);
      expect(find.textContaining('· 云电脑 ·'), findsNothing);
    });

    testWidgets('切换设备后新建任务带新 device_id', (WidgetTester tester) async {
      final client = await _pumpPage(tester);

      await tester.ensureVisible(find.byKey(const ValueKey<String>('device-entry')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('device-entry')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
      await tester.tap(find.text('DESKTOP-I64L1VM'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));

      expect(find.text('DESKTOP-I64L1VM'), findsOneWidget);

      await tester.enterText(
        find.byKey(const ValueKey<String>('composer-input')),
        '/run echo: m4',
      );
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey<String>('composer-send')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));

      expect(client.lastCreateBody, isNotNull);
      expect(client.lastCreateBody!['device_id'], 'dev-pc');
      expect(client.lastCreateBody!['instruction'], 'echo: m4');
    });

    testWidgets('没有在线设备时不再显示状态文案，输入禁用且发送不发请求', (WidgetTester tester) async {
      final client = await _pumpPage(
        tester,
        devices: const <DeviceInfo>[_pcOffline],
      );

      // 第二版样式：输入区顶部信息行去掉在线状态文案与占位，只保留三个 chip
      expect(find.text('没有在线设备，请先在设备上登录'), findsNothing);
      expect(find.text('在线，可直接接收任务'), findsNothing);
      final TextField composer = tester.widget<TextField>(
        find.byKey(const ValueKey<String>('composer-input')),
      );
      expect(composer.enabled, isFalse);
      expect(find.byKey(const ValueKey<String>('composer-run')), findsNothing);
      await tester.tap(find.byKey(const ValueKey<String>('composer-send')));
      await tester.pump();
      expect(client.lastCreateBody, isNull);
    });

    testWidgets('头像进全屏设置页：真实账号信息与可用条目分组', (WidgetTester tester) async {
      await _pumpPage(tester);

      // v8 起点头像进全屏设置页（账号面板被设置页取代）
      await tester.tap(find.byKey(const ValueKey<String>('avatar-entry')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 320));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));

      double topOf(String text) =>
          tester.getTopLeft(find.text(text).first).dy;

      expect(find.byKey(const ValueKey<String>('settings-back')), findsOneWidget);
      expect(
        find.byKey(const ValueKey<String>('settings-account-manage')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('settings-account-name')),
        findsOneWidget,
      );
      expect(find.text('未登录'), findsWidgets);
      expect(find.text('订阅与额度管理'), findsOneWidget);
      expect(find.text('外观与字号'), findsOneWidget);
      expect(find.text('模型'), findsOneWidget);
      expect(find.text('豆包形象'), findsNothing);
      expect(find.text('开启新话题'), findsNothing);
      expect(find.text('标准套餐'), findsNothing);
      expect(find.textContaining('待接入'), findsNothing);
      expect(find.textContaining('只做界面'), findsNothing);
      expect(topOf('订阅与额度管理') < topOf('外观与字号'), isTrue);

      // 第三组卡片在首屏下方，滚到底再断言
      await tester.scrollUntilVisible(find.text('退出登录'), 200);
      await tester.pumpAndSettle();
      expect(find.text('通知设置'), findsOneWidget);
      expect(find.text('安全会话'), findsOneWidget);
      expect(find.text('可用设备'), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('settings-logout')), findsOneWidget);
    });
  });

  group('会话列表', () {
    testWidgets('高亮跟随 activeTaskId，点击返回所点任务', (WidgetTester tester) async {
      TaskRecord? popped;
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light(),
          home: Builder(
            builder: (context) => Scaffold(
              body: Center(
                child: TextButton(
                  onPressed: () async {
                    popped = await Navigator.of(context).push<TaskRecord>(
                      MaterialPageRoute<TaskRecord>(
                        builder: (_) => const SessionListPage(
                          tasks: <TaskRecord>[_task1, _task2],
                          activeTaskId: 't1',
                        ),
                      ),
                    );
                  },
                  child: const Text('打开任务'),
                ),
              ),
            ),
          ),
        ),
      );

      await tester.tap(find.text('打开任务'));
      await tester.pumpAndSettle();

      FontWeight? weightOf(String key) => tester
          .widget<Text>(
            find
                .descendant(
                  of: find.byKey(ValueKey<String>('session-$key')),
                  matching: find.textContaining(
                    key == 't1' ? '第一条任务' : 'sleep 30',
                  ),
                )
                .first,
          )
          .style
          ?.fontWeight;

      // active-row-white v2：默认当前选中行即白底，标题全部常规 w500，不依赖焦点。
      expect(weightOf('t1'), FontWeight.w500);
      expect(weightOf('t2'), FontWeight.w500);
      Material rowMaterialOf(String key) => tester.widget<Material>(
        find
            .ancestor(
              of: find.byKey(ValueKey<String>('session-$key')),
              matching: find.byType(Material),
            )
            .first,
      );
      expect(rowMaterialOf('t1').color, AppSidebarTokens.rowSelectedColor);
      expect(rowMaterialOf('t2').color, Colors.transparent);

      // 列表行不再绑定焦点门控：选中态由 currentId 决定。
      final InkWell t1Ink = tester.widget<InkWell>(
        find.byKey(const ValueKey<String>('session-t1')),
      );
      expect(t1Ink.focusNode, isNull);

      await tester.tap(find.byKey(const ValueKey<String>('session-t2')));
      await tester.pumpAndSettle();

      expect(popped?.taskId, 't2');
    });
  });
}
