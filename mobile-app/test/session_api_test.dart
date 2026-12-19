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

/// 假渠道：会话接口可返回原始 JSON（走真实 parseSessionList），也可抛 500。
class _SessionClient extends ApiClient {
  _SessionClient({this.raw, this.failWith, super.token})
    : super(baseUrl: 'https://example.test');

  /// 服务端原始响应体（`{sessions:[...]}` 或数组）。
  Object? raw;

  /// 非空则 fetchSessions 抛这个异常，模拟 500 / 断网。
  ApiException? failWith;

  final List<Map<String, dynamic>> createCalls = <Map<String, dynamic>>[];
  final List<Map<String, dynamic>> updateCalls = <Map<String, dynamic>>[];
  final List<String> deleteCalls = <String>[];

  int _seq = 0;

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    final ApiException? err = failWith;
    if (err != null) {
      throw err;
    }
    return parseSessionList(raw);
  }

  @override
  Future<SessionNode> createSession({
    required String title,
    String? parentId,
    String? workspaceId,
    String? deviceId,
  }) async {
    createCalls.add(<String, dynamic>{
      'title': title,
      'parent_id': parentId,
      'workspace_id': workspaceId,
      'device_id': deviceId,
    });
    _seq += 1;
    return SessionNode(
      sessionId: 'created-$_seq',
      parentId: parentId,
      workspaceId: workspaceId,
      title: title,
      status: 'running',
      updatedAt: '2026-12-15T10:00:0$_seq+0800',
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
    updateCalls.add(<String, dynamic>{
      'id': id,
      'title': title,
      'parent_id': parentId,
      'clear_parent': clearParent,
      'status': status,
    });
    return SessionNode(
      sessionId: id,
      title: title ?? '被提升的会话',
      status: status ?? 'running',
      workspaceId: 'ws-$id',
      updatedAt: '2026-12-15T10:10:00+0800',
    );
  }

  @override
  Future<void> archiveSession(String id) async {
    deleteCalls.add(id);
  }

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[_device];

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async =>
      const <TaskRecord>[];

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) => const Stream<TaskEvent>.empty();
}

Map<String, dynamic> _row(
  String id, {
  String? parentId,
  String title = '会话',
  String status = 'running',
  String? workspaceId,
  String updatedAt = '2026-12-15T09:30:00+0800',
  bool pinned = false,
  bool archived = false,
}) => <String, dynamic>{
  'id': id,
  'parent_id': parentId,
  'workspace_id': workspaceId,
  'title': title,
  'status': status,
  'created_at': '2026-12-15T09:00:00+0800',
  'updated_at': updatedAt,
  'pinned': pinned,
  'archived': archived,
};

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

void main() {
  testWidgets('拉取组装两级树：主会话在上、子会话挂下面', (WidgetTester tester) async {
    final _SessionClient client = _SessionClient(
      token: 'test-token',
      raw: <String, dynamic>{
        'sessions': <Map<String, dynamic>>[
          _row('s-child', parentId: 's-main', title: '子会话甲', updatedAt: '2026-12-15T09:20:00+0800'),
          _row('s-main', title: '主会话甲', workspaceId: 'ws-1', updatedAt: '2026-12-15T09:30:00+0800'),
          _row('s-old', title: '老会话', status: 'done', updatedAt: '2026-12-14T09:00:00+0800'),
        ],
      },
    );
    await _pump(tester, client);
    await _openDrawer(tester);

    expect(find.byKey(const ValueKey<String>('session-s-main')), findsOneWidget);
    expect(find.byKey(const ValueKey<String>('session-s-child')), findsOneWidget);
    // 子会话紧跟在主会话下方
    expect(
      tester.getTopLeft(find.byKey(const ValueKey<String>('session-s-child'))).dy,
      greaterThan(
        tester.getTopLeft(find.byKey(const ValueKey<String>('session-s-main'))).dy,
      ),
    );
    // 子会话缩进（左缘比主会话靠右）
    expect(
      tester.getTopLeft(find.text('子会话甲')).dx,
      greaterThan(tester.getTopLeft(find.text('主会话甲')).dx),
    );
  });

  testWidgets('新建子会话带 parent_id 与继承的 workspace_id', (
    WidgetTester tester,
  ) async {
    final _SessionClient client = _SessionClient(
      token: 'test-token',
      raw: <String, dynamic>{
        'sessions': <Map<String, dynamic>>[
          _row('s-main', title: '主会话甲', workspaceId: 'ws-main'),
        ],
      },
    );
    await _pump(tester, client);
    await _openDrawer(tester);

    await tester.tap(
      find.descendant(
        of: find.byKey(const ValueKey<String>('session-s-main')),
        matching: find.byKey(const ValueKey<String>('new-sub')),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 320));
    await tester.pump(const Duration(milliseconds: 400));

    expect(client.createCalls.length, 1);
    expect(client.createCalls.single['parent_id'], 's-main');
    expect(client.createCalls.single['workspace_id'], 'ws-main');
    expect(client.createCalls.single['title'], '新会话');
  });

  testWidgets('提升子会话：PATCH parent_id 置空', (WidgetTester tester) async {
    final _SessionClient client = _SessionClient(
      token: 'test-token',
      raw: <String, dynamic>{
        'sessions': <Map<String, dynamic>>[
          _row('s-main', title: '主会话甲'),
          _row('s-child', parentId: 's-main', title: '子会话甲', updatedAt: '2026-12-15T09:20:00+0800'),
        ],
      },
    );
    await _pump(tester, client);
    await _openDrawer(tester);

    await tester.tap(
      find.descendant(
        of: find.byKey(const ValueKey<String>('session-s-child')),
        matching: find.byKey(const ValueKey<String>('promote-sub')),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 320));
    await tester.pump(const Duration(milliseconds: 400));

    expect(client.updateCalls.length, 1);
    expect(client.updateCalls.single['id'], 's-child');
    expect(client.updateCalls.single['clear_parent'], isTrue);
    expect(client.updateCalls.single['parent_id'], isNull);
  });

  testWidgets('接口 500：回落本地缓存并给出可重试提示', (WidgetTester tester) async {
    final List<SessionNode> cached = <SessionNode>[
      const SessionNode(
        sessionId: 'cached-main',
        title: '缓存里的主会话',
        status: 'running',
        workspaceId: 'ws-cache',
        updatedAt: '2026-12-15T08:00:00+0800',
      ),
    ];
    final _SessionClient client = _SessionClient(
      token: 'test-token',
      failWith: ApiException('服务端错误（HTTP 500）', statusCode: 500),
    );
    await _pump(
      tester,
      client,
      seed: <String, Object>{
        SessionTreeStore.treeKey: json.encode(
          cached.map((SessionNode n) => n.toJson()).toList(),
        ),
      },
    );
    await _openDrawer(tester);

    // 缓存树照常渲染，页面没崩
    expect(
      find.byKey(const ValueKey<String>('session-cached-main')),
      findsOneWidget,
    );
    // 提示里带重试
    expect(find.textContaining('会话列表拉取失败'), findsOneWidget);
    expect(find.text('重试'), findsOneWidget);
  });

  test('archived 保留并解析 pinned/archived，active 不当作运行中', () {
    final List<SessionNode> parsed = parseSessionList(<String, dynamic>{
      'sessions': <Map<String, dynamic>>[
        _row('s-1', title: '置顶的', status: 'active', pinned: true),
        _row('s-2', title: '已归档的', status: 'archived', archived: true),
        _row('s-3', title: '普通活跃的', status: 'active'),
        _row('s-4', title: '真在跑的', status: 'running'),
      ],
    });
    expect(parsed.map((SessionNode n) => n.sessionId), <String>[
      's-1',
      's-2',
      's-3',
      's-4',
    ]);
    expect(parsed[0].pinned, isTrue);
    expect(parsed[0].archived, isFalse);
    // 服务端 active = 未归档普通会话，不能显示运行中指示
    expect(parsed[0].status, 'done');
    expect(parsed[2].status, 'done');
    expect(parsed[3].status, 'running');
    expect(parsed[1].archived, isTrue);
    expect(parsed[1].status, 'done');
    // 裸数组也认，字段用 id 也能解析
    final List<SessionNode> bare = parseSessionList(<Map<String, dynamic>>[
      _row('s-4', title: '裸数组里的'),
    ]);
    expect(bare.single.sessionId, 's-4');
    expect(bare.single.status, 'running');
    // 归档行也返回节点（带 archived 标记），供「已归档」分组使用
    final SessionNode? archived = sessionNodeFromApi(
      _row('s-5', status: 'archived'),
    );
    expect(archived, isNotNull);
    expect(archived!.archived, isTrue);
  });
}
