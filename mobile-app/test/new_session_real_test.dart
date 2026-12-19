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
import 'package:mobile_app/widgets/session_drawer.dart';
import 'package:shared_preferences/shared_preferences.dart';

const DeviceInfo _device = DeviceInfo(
  deviceId: 'dev-pc',
  displayName: '本机',
  kind: 'pc',
  os: 'windows',
  capabilities: <String>['shell'],
  status: 'online',
);

class _NewSessionClient extends ApiClient with FakeAccountDefaults {
  _NewSessionClient({super.token}) : super(baseUrl: 'https://example.test');

  bool failCreate = false;
  int createCalls = 0;
  int createTaskCalls = 0;
  final List<Map<String, dynamic>> createTaskArgs = <Map<String, dynamic>>[];

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    return const <SessionNode>[
      SessionNode(
        sessionId: 't1',
        title: '既有会话',
        status: 'done',
        updatedAt: '2026-12-15T09:30:00+0800',
      ),
    ];
  }

  @override
  Future<SessionNode> createSession({
    required String title,
    String? parentId,
    String? workspaceId,
    String? deviceId,
  }) async {
    createCalls += 1;
    if (failCreate) {
      throw ApiException('服务端错误（HTTP 500）', statusCode: 500);
    }
    return SessionNode(
      sessionId: 'srv-real-$createCalls',
      title: title,
      parentId: parentId,
      status: 'running',
      updatedAt: '2026-12-15T09:40:00+0800',
    );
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
      title: title ?? '新会话',
      status: status ?? 'running',
    );
  }

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[_device];

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async =>
      const <TaskRecord>[];

  @override
  Future<TaskRecord> createTask({
    required String instruction,
    String sessionId = 'default',
    String? deviceId,
    String? model,
    String? reasoningEffort,
    List<String>? fileIds,
  }) async {
    createTaskCalls += 1;
    createTaskArgs.add(<String, dynamic>{
      'instruction': instruction,
      'session_id': sessionId,
    });
    return TaskRecord(
      taskId: 'task-$createTaskCalls',
      sessionId: sessionId,
      status: 'running',
      instruction: instruction,
      createdAt: '2026-12-15T09:41:00+0800',
    );
  }

  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => const <ChatMessage>[];

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) => const Stream<TaskEvent>.empty();
}

Future<void> _pump(
  WidgetTester tester,
  _NewSessionClient client, {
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

Future<void> _openExisting(WidgetTester tester) async {
  await _openDrawer(tester);
  await tester.tap(find.byKey(const ValueKey<String>('session-t1-title')));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 320));
}

void main() {
  testWidgets('点铅笔立刻 POST 创建真实会话，设当前会话、更新树、清空输入并聚焦', (
    WidgetTester tester,
  ) async {
    final _NewSessionClient client = _NewSessionClient(token: 't');
    await _pump(tester, client);
    await _openExisting(tester);
    await tester.enterText(
      find.byKey(const ValueKey<String>('composer-input')),
      '残留输入',
    );
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey<String>('pencil-entry')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 320));

    expect(client.createCalls, 1);
    final TextField input = tester.widget<TextField>(
      find.byKey(const ValueKey<String>('composer-input')),
    );
    expect(input.controller!.text, isEmpty);
    expect(input.focusNode!.hasFocus, isTrue);
    expect(find.text('新会话'), findsOneWidget);

    await _openDrawer(tester);
    expect(
      find.byKey(const ValueKey<String>('session-srv-real-1')),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey<String>('session-t1')), findsOneWidget);
  });

  testWidgets('发送第一条消息复用刚创建的 session_id，不再创建第二个会话', (
    WidgetTester tester,
  ) async {
    final _NewSessionClient client = _NewSessionClient(token: 't');
    await _pump(tester, client);
    await _openExisting(tester);

    await tester.tap(find.byKey(const ValueKey<String>('pencil-entry')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 320));
    expect(client.createCalls, 1);

    await tester.enterText(
      find.byKey(const ValueKey<String>('composer-input')),
      '/run 第一条消息',
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('composer-send')));
    await tester.pump();

    expect(client.createTaskCalls, 1);
    expect(client.createTaskArgs.single['session_id'], 'srv-real-1');
    expect(client.createTaskArgs.single['instruction'], '第一条消息');
    expect(client.createCalls, 1, reason: '发送第一条消息不得再建一个会话');
  });

  testWidgets('创建失败保留原会话与输入，只提示可重试错误，不落本地假 ID', (
    WidgetTester tester,
  ) async {
    final _NewSessionClient client = _NewSessionClient(token: 't')
      ..failCreate = true;
    await _pump(tester, client);
    await _openExisting(tester);
    await tester.enterText(
      find.byKey(const ValueKey<String>('composer-input')),
      '保留内容',
    );
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey<String>('pencil-entry')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 320));

    expect(client.createCalls, 1);
    expect(find.textContaining('新建会话失败'), findsOneWidget);
    expect(find.text('重试'), findsOneWidget);
    final TextField input = tester.widget<TextField>(
      find.byKey(const ValueKey<String>('composer-input')),
    );
    expect(input.controller!.text, '保留内容');
    expect(find.text('既有会话'), findsOneWidget);

    await _openDrawer(tester);
    expect(find.byKey(const ValueKey<String>('session-t1')), findsOneWidget);
    expect(
      find.byWidgetPredicate(
        (Widget w) =>
            w.key is ValueKey<String> &&
            (w.key! as ValueKey<String>).value.startsWith('session-s-'),
      ),
      findsNothing,
      reason: '失败时不得插入本地临时假会话',
    );
    expect(
      find.descendant(
        of: find.byType(SessionDrawer),
        matching: find.text('新会话'),
      ),
      findsNothing,
    );
  });

  testWidgets('未登录时点铅笔不落假会话，给出明确失败提示', (
    WidgetTester tester,
  ) async {
    final _NewSessionClient client = _NewSessionClient();
    final String seed = json.encode(<Map<String, dynamic>>[
      const SessionNode(
        sessionId: 't1',
        title: '既有会话',
        status: 'done',
        updatedAt: '2026-12-15T09:30:00+0800',
      ).toJson(),
    ]);
    await _pump(
      tester,
      client,
      seed: <String, Object>{SessionTreeStore.treeKey: seed},
    );
    await _openExisting(tester);

    await tester.tap(find.byKey(const ValueKey<String>('pencil-entry')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 320));

    expect(client.createCalls, 0);
    expect(find.text('新建会话失败：请先登录'), findsOneWidget);
    await _openDrawer(tester);
    expect(find.byKey(const ValueKey<String>('session-t1')), findsOneWidget);
    expect(
      find.byWidgetPredicate(
        (Widget w) =>
            w.key is ValueKey<String> &&
            (w.key! as ValueKey<String>).value.startsWith('session-s-'),
      ),
      findsNothing,
    );
  });

  testWidgets('会话顶栏标题下不出现 session id 子节点，标题保持单行', (
    WidgetTester tester,
  ) async {
    final _NewSessionClient client = _NewSessionClient();
    final String seed = json.encode(<Map<String, dynamic>>[
      const SessionNode(
        sessionId: 't1',
        title: '既有会话',
        status: 'done',
        updatedAt: '2026-12-15T09:30:00+0800',
      ).toJson(),
    ]);
    await _pump(
      tester,
      client,
      seed: <String, Object>{SessionTreeStore.treeKey: seed},
    );
    await _openExisting(tester);

    final Finder headerTitle = find.byKey(
      const ValueKey<String>('header-title'),
    );
    expect(headerTitle, findsOneWidget);
    expect(
      find.descendant(of: headerTitle, matching: find.text('既有会话')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('header-session-id')),
      findsNothing,
      reason: '标题下不得再有会话 ID 小字节点',
    );
    expect(
      find.descendant(of: headerTitle, matching: find.byType(Text)),
      findsOneWidget,
      reason: '标题块只保留单行标题，不含下方会话 ID 文本',
    );
    expect(find.text('t1'), findsNothing);
  });

  testWidgets('输入区不再出现三角执行按钮，仅保留右下角发送键与简洁占位', (
    WidgetTester tester,
  ) async {
    final _NewSessionClient client = _NewSessionClient();
    final String seed = json.encode(<Map<String, dynamic>>[
      const SessionNode(
        sessionId: 't1',
        title: '既有会话',
        status: 'done',
        updatedAt: '2026-12-15T09:30:00+0800',
      ).toJson(),
    ]);
    await _pump(
      tester,
      client,
      seed: <String, Object>{SessionTreeStore.treeKey: seed},
    );
    await _openExisting(tester);

    expect(
      find.byKey(const ValueKey<String>('composer-run')),
      findsNothing,
      reason: '输入区底部不得再出现三角执行次按钮',
    );
    expect(find.byTooltip('在本机执行这条指令'), findsNothing);
    expect(
      find.byKey(const ValueKey<String>('composer-send')),
      findsOneWidget,
    );
    final TextField input = tester.widget<TextField>(
      find.byKey(const ValueKey<String>('composer-input')),
    );
    expect(input.decoration?.hintText, '发消息...');
  });
}