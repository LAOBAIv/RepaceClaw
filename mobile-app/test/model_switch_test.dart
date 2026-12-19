import 'support/fake_account_defaults.dart';
import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

const DeviceInfo _device = DeviceInfo(
  deviceId: 'dev-cloud',
  displayName: '云电脑',
  kind: 'cloud',
  os: 'linux',
  capabilities: <String>['shell'],
  status: 'online',
);

/// 假渠道：模型清单可回真实 JSON、可抛 500；任务下发记录 model 字段。
class _ModelClient extends ApiClient with FakeAccountDefaults {
  _ModelClient({super.token, this.modelsRaw, this.modelsFail})
    : super(baseUrl: 'https://example.test');

  /// `GET /api/v1/models` 的原始响应体；null 表示接口不可用（404）。
  Object? modelsRaw;

  /// 非空则 fetchModels 抛这个异常，模拟 500 / 断网。
  ApiException? modelsFail;

  final List<Map<String, dynamic>> createCalls = <Map<String, dynamic>>[];

  int _seq = 0;

  @override
  Future<List<ModelOption>> fetchModels() async {
    final ApiException? err = modelsFail;
    if (err != null) {
      throw err;
    }
    final Object? raw = modelsRaw;
    if (raw == null) {
      throw ApiException('Not Found', statusCode: 404);
    }
    return parseModelList(raw);
  }

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[_device];

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async =>
      const <TaskRecord>[];

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    return parseSessionList(<String, dynamic>{
      'sessions': <Map<String, dynamic>>[
        <String, dynamic>{
          'id': 's-main',
          'parent_id': null,
          'workspace_id': 'ws-1',
          'title': '主会话甲',
          'status': 'running',
          'created_at': '2026-12-15T09:00:00+0800',
          'updated_at': '2026-12-15T09:30:00+0800',
        },
        <String, dynamic>{
          'id': 's-other',
          'parent_id': null,
          'workspace_id': 'ws-2',
          'title': '另一个会话',
          'status': 'running',
          'created_at': '2026-12-15T09:05:00+0800',
          'updated_at': '2026-12-15T09:05:00+0800',
        },
      ],
    });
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
      title: title ?? '会话',
      status: status ?? 'running',
      updatedAt: '2026-12-15T09:40:00+0800',
    );
  }

  @override
  Future<TaskRecord> createTask({
    required String instruction,
    String sessionId = 'default',
    String? deviceId,
    String? model,
    String? reasoningEffort,
    List<String>? fileIds,
  }) async {
    createCalls.add(<String, dynamic>{
      'instruction': instruction,
      'session_id': sessionId,
      'device_id': deviceId,
      'model': model,
      'reasoning_effort': reasoningEffort,
    });
    _seq += 1;
    return TaskRecord(
      taskId: 't-$_seq',
      sessionId: sessionId,
      status: 'submitted',
      deviceId: deviceId,
      instruction: instruction,
      createdAt: '2026-12-15T09:31:00+0800',
      startedAt: '2026-12-15T09:31:01+0800',
    );
  }

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) => const Stream<TaskEvent>.empty();
}

Future<void> _pump(
  WidgetTester tester,
  ApiClient client, {
  Map<String, Object> seed = const <String, Object>{},
}) async {
  SharedPreferences.setMockInitialValues(seed);
  tester.view.physicalSize = const Size(390, 844);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.light(),
      home: ConversationPage(
        client: client,
        onLogout: () async {},
        sessionClock: DateTime(2026, 12, 15, 9, 30),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
}

Future<void> _openDrawer(WidgetTester tester) async {
  await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 320));
}

Future<void> _tapSession(WidgetTester tester, String id) async {
  await _openDrawer(tester);
  await tester.tap(find.byKey(ValueKey<String>('session-$id')));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 120));
}

void main() {
  testWidgets('模型胶囊默认显示 DeepSeek Flash，点开浮层三档齐全', (WidgetTester tester) async {
    // 服务端没有模型接口：走 404 回落
    final _ModelClient client = _ModelClient(token: 't');
    await _pump(tester, client);

    expect(find.byKey(const ValueKey<String>('model-entry')), findsOneWidget);
    expect(find.text('DeepSeek Flash'), findsOneWidget);

    await tester.ensureVisible(find.byKey(const ValueKey<String>('model-entry')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('model-entry')));
    await tester.pump();

    expect(find.byKey(const ValueKey<String>('model-sheet')), findsOneWidget);
    expect(find.text('选择模型'), findsOneWidget);
    for (final String name in <String>[
      'DeepSeek Flash',
      'DeepSeek Chat',
      'DeepSeek Reasoner',
    ]) {
      expect(
        find.byKey(ValueKey<String>('model-row-${name.toLowerCase().replaceAll(' ', '-')}')),
        findsOneWidget,
      );
    }
    // 默认档带勾，说明行也在
    expect(
      find.byKey(const ValueKey<String>('model-check-deepseek-flash')),
      findsOneWidget,
    );
    expect(find.text('切换只影响当前会话后续发送'), findsOneWidget);
  });

  testWidgets('点选模型后胶囊更新、浮层关闭，并按会话写进 repace_model_v1', (
    WidgetTester tester,
  ) async {
    final _ModelClient client = _ModelClient(token: 't');
    await _pump(tester, client);

    await tester.ensureVisible(find.byKey(const ValueKey<String>('model-entry')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('model-entry')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('model-row-deepseek-chat')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 120));

    expect(find.byKey(const ValueKey<String>('model-sheet')), findsNothing);
    expect(find.text('DeepSeek Chat'), findsOneWidget);

    final SharedPreferences prefs = await SharedPreferences.getInstance();
    final String? raw = prefs.getString('repace_model_v1');
    expect(raw, isNotNull);
    final Map<String, dynamic> saved =
        jsonDecode(raw!) as Map<String, dynamic>;
    // 还没进过会话：落在 default 这个键上
    expect(saved['default'], 'deepseek-chat');
  });

  testWidgets('模型接口 500 回落内置三档，不报错不白屏且下发带 model', (
    WidgetTester tester,
  ) async {
    final _ModelClient client = _ModelClient(
      token: 't',
      modelsFail: ApiException('服务端 500', statusCode: 500),
    );
    await _pump(tester, client);

    // 回落成内置三档，默认 DeepSeek Flash，没有错误提示条
    expect(find.text('DeepSeek Flash'), findsOneWidget);
    expect(find.textContaining('模型'), findsNothing);

    await tester.ensureVisible(find.byKey(const ValueKey<String>('model-entry')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('model-entry')));
    await tester.pump();
    expect(find.byKey(const ValueKey<String>('model-row-deepseek-reasoner')), findsOneWidget);
    await tester.tap(
      find.byKey(const ValueKey<String>('model-row-deepseek-reasoner')),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 120));

    await tester.enterText(
      find.byKey(const ValueKey<String>('composer-input')),
      '/run 用推理档跑一遍',
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('composer-send')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 120));

    expect(client.createCalls, hasLength(1));
    expect(client.createCalls.single['model'], 'deepseek-reasoner');
    expect(client.createCalls.single['instruction'], '用推理档跑一遍');
  });

  testWidgets('模型按会话记忆：另一个会话仍是默认档，切回来恢复所选', (
    WidgetTester tester,
  ) async {
    final _ModelClient client = _ModelClient(
      token: 't',
      modelsRaw: <String, dynamic>{
        'models': <Map<String, dynamic>>[
          <String, dynamic>{'id': 'deepseek-flash', 'name': 'DeepSeek Flash', 'default': true},
          <String, dynamic>{'id': 'deepseek-chat', 'name': 'DeepSeek Chat'},
        ],
      },
    );
    await _pump(tester, client);

    // 在主会话里选 Chat
    await _tapSession(tester, 's-main');
    await tester.ensureVisible(find.byKey(const ValueKey<String>('model-entry')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('model-entry')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('model-row-deepseek-chat')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 120));
    expect(find.text('DeepSeek Chat'), findsOneWidget);

    final SharedPreferences prefs = await SharedPreferences.getInstance();
    final Map<String, dynamic> saved =
        jsonDecode(prefs.getString('repace_model_v1')!) as Map<String, dynamic>;
    expect(saved['s-main'], 'deepseek-chat');

    // 换到另一个会话：用默认档
    await _tapSession(tester, 's-other');
    expect(find.text('DeepSeek Flash'), findsOneWidget);

    // 切回主会话：恢复成 Chat
    await _tapSession(tester, 's-main');
    expect(find.text('DeepSeek Chat'), findsOneWidget);
  });
}
