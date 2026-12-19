import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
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

/// 假渠道：保存服务端真实形状的行，PATCH 后按真实服务端语义改写
/// （archived=true 会把 pinned 清为 false），每次 fetchSessions 重新解析。
class _ClassifyClient extends ApiClient with FakeAccountDefaults {
  _ClassifyClient() : super(token: 't', baseUrl: 'https://example.test');

  final List<Map<String, dynamic>> rows = <Map<String, dynamic>>[
    <String, dynamic>{
      'id': 's-pin',
      'parent_id': null,
      'title': '置顶会话',
      'status': 'active',
      'pinned': true,
      'archived': false,
      'created_at': '2026-12-15T09:00:00+0800',
      'updated_at': '2026-12-15T09:30:00+0800',
    },
    <String, dynamic>{
      'id': 's-pin-child',
      'parent_id': 's-pin',
      'title': '置顶子会话',
      'status': 'active',
      'pinned': true,
      'archived': false,
      'created_at': '2026-12-15T09:05:00+0800',
      'updated_at': '2026-12-15T09:25:00+0800',
    },
    <String, dynamic>{
      'id': 's-run',
      'parent_id': null,
      'title': '进行中会话',
      'status': 'running',
      'pinned': false,
      'archived': false,
      'created_at': '2026-12-15T09:00:00+0800',
      'updated_at': '2026-12-15T09:20:00+0800',
    },
    <String, dynamic>{
      'id': 's-run-child',
      'parent_id': 's-run',
      'title': '运行子会话',
      'status': 'done',
      'pinned': false,
      'archived': false,
      'created_at': '2026-12-15T09:00:00+0800',
      'updated_at': '2026-12-15T09:10:00+0800',
    },
    <String, dynamic>{
      'id': 's-arch',
      'parent_id': null,
      'title': '已归档会话',
      'status': 'archived',
      'pinned': false,
      'archived': true,
      'created_at': '2026-12-15T09:00:00+0800',
      'updated_at': '2026-12-15T09:00:00+0800',
    },
  ];

  int fetchCalls = 0;
  bool failPatch = false;
  final List<Map<String, dynamic>> patchCalls = <Map<String, dynamic>>[];
  final List<String> deleteCalls = <String>[];

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    fetchCalls += 1;
    return parseSessionList(<String, dynamic>{
      'sessions': rows.map((Map<String, dynamic> r) => Map<String, dynamic>.from(r)).toList(),
    });
  }

  @override
  Future<SessionNode> patchSessionFlags(
    String id, {
    bool? pinned,
    bool? archived,
  }) async {
    patchCalls.add(<String, dynamic>{
      'id': id,
      'pinned': pinned,
      'archived': archived,
    });
    if (failPatch) {
      throw ApiException('PATCH 500', statusCode: 500);
    }
    final int at = rows.indexWhere((Map<String, dynamic> r) => r['id'] == id);
    if (at < 0) {
      throw ApiException('会话不存在', statusCode: 404);
    }
    final Map<String, dynamic> row = Map<String, dynamic>.from(rows[at]);
    if (pinned != null) {
      row['pinned'] = pinned;
    }
    if (archived != null) {
      row['archived'] = archived;
      row['status'] = archived ? 'archived' : 'active';
      if (archived) {
        row['pinned'] = false;
      }
    }
    rows[at] = row;
    return SessionNode.fromJson(row);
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
  _ClassifyClient client, {
  Size size = const Size(390, 844),
}) async {
  SharedPreferences.setMockInitialValues(<String, Object>{});
  tester.view.physicalSize = size;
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

Future<void> _settle(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
  await tester.pump(const Duration(milliseconds: 320));
}

Future<void> _longPressRow(WidgetTester tester, String id) async {
  await tester.longPress(
    find.byKey(ValueKey<String>('session-$id')),
  );
  await _settle(tester);
}

void main() {
  group('三分类分组算法', () {
    test('归档优先、置顶其次、每组内父子缩进且每个会话只出现一次', () {
      const List<SessionNode> nodes = <SessionNode>[
        SessionNode(
          sessionId: 'p1',
          title: '置顶父',
          status: 'done',
          pinned: true,
          updatedAt: '2026-12-15T10:00:00+0800',
        ),
        SessionNode(
          sessionId: 'pc',
          parentId: 'p1',
          title: '置顶子',
          status: 'done',
          pinned: true,
          updatedAt: '2026-12-15T09:50:00+0800',
        ),
        SessionNode(
          sessionId: 'a1',
          title: '活跃旧',
          status: 'done',
          updatedAt: '2026-12-15T09:00:00+0800',
        ),
        SessionNode(
          sessionId: 'a2',
          title: '活跃新',
          status: 'running',
          updatedAt: '2026-12-15T09:30:00+0800',
        ),
        SessionNode(
          sessionId: 'ac',
          parentId: 'a1',
          title: '活跃子',
          status: 'done',
          updatedAt: '2026-12-15T08:00:00+0800',
        ),
        SessionNode(
          sessionId: 'cross',
          parentId: 'ar1',
          title: '跨组子会话',
          status: 'done',
          updatedAt: '2026-12-15T09:40:00+0800',
        ),
        SessionNode(
          sessionId: 'ar1',
          title: '归档且置顶（归档优先）',
          status: 'done',
          pinned: true,
          archived: true,
          updatedAt: '2026-12-15T11:00:00+0800',
        ),
        SessionNode(
          sessionId: 'arc',
          parentId: 'ar1',
          title: '归档子',
          status: 'done',
          archived: true,
          updatedAt: '2026-12-15T10:30:00+0800',
        ),
      ];

      final SessionGroups groups = buildSessionGroups(nodes);
      expect(groups.pinned.map((SessionNode n) => n.sessionId), <String>[
        'p1',
        'pc',
      ]);
      expect(groups.active.map((SessionNode n) => n.sessionId), <String>[
        'a2',
        'a1',
        'ac',
      ]);
      expect(groups.archived.map((SessionNode n) => n.sessionId), <String>[
        'ar1',
        'arc',
        'cross',
      ]);
      // 跨组子会话跟随最顶层父会话归组（与 PC rootOf 口径一致），保留父子关系
      expect(groups.archived.last.isChild, isTrue);
      expect(groups.archived.last.parentId, 'ar1');
      expect(groups.active.first.parentId, isNull);
      // 三组并集恰好覆盖全部会话且不重复
      final List<String> all = <String>[
        ...groups.pinned.map((SessionNode n) => n.sessionId),
        ...groups.active.map((SessionNode n) => n.sessionId),
        ...groups.archived.map((SessionNode n) => n.sessionId),
      ];
      expect(all.length, nodes.length);
      expect(all.toSet().length, nodes.length);
    });
  });

  testWidgets('抽屉三分类：真实字段、分组顺序、父子缩进、运行中指示、旧文案消失', (
    WidgetTester tester,
  ) async {
    final _ClassifyClient client = _ClassifyClient();
    await _pump(tester, client);
    await _openDrawer(tester);

    expect(find.byKey(const ValueKey<String>('session-panel')), findsOneWidget);
    // 移除旧「新建会话」入口与旧「已完成」分组
    expect(find.text('新建会话'), findsNothing);
    expect(find.text('已完成'), findsNothing);

    expect(find.text('置顶'), findsOneWidget);
    expect(find.text('进行中'), findsOneWidget);
    expect(find.text('已归档'), findsOneWidget);

    final double pinnedY = tester.getTopLeft(find.text('置顶')).dy;
    final double activeY = tester.getTopLeft(find.text('进行中')).dy;
    final double archivedY = tester.getTopLeft(find.text('已归档')).dy;
    expect(pinnedY, lessThan(activeY));
    expect(activeY, lessThan(archivedY));

    // 三组内会话各就各位
    expect(
      tester.getTopLeft(find.byKey(const ValueKey<String>('session-s-pin'))).dy,
      greaterThan(pinnedY),
    );
    expect(
      tester.getTopLeft(find.byKey(const ValueKey<String>('session-s-pin'))).dy,
      lessThan(activeY),
    );
    expect(
      tester.getTopLeft(find.byKey(const ValueKey<String>('session-s-run'))).dy,
      greaterThan(activeY),
    );
    expect(
      tester.getTopLeft(find.byKey(const ValueKey<String>('session-s-run'))).dy,
      lessThan(archivedY),
    );
    expect(
      tester.getTopLeft(find.byKey(const ValueKey<String>('session-s-arch'))).dy,
      greaterThan(archivedY),
    );

    // 置顶分组内父子保持 12px 缩进
    expect(
      tester.getTopLeft(find.text('置顶子会话')).dx -
          tester.getTopLeft(find.text('置顶会话')).dx,
      12,
    );
    expect(
      tester.getTopLeft(find.byKey(const ValueKey<String>('session-s-pin-child'))).dy,
      greaterThan(
        tester.getTopLeft(find.byKey(const ValueKey<String>('session-s-pin'))).dy,
      ),
    );

    // 只有 status=running 的行显示旋转指示；active / done / archived 不显示
    expect(
      find.byKey(const ValueKey<String>('session-s-run-running')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('session-s-run-child-running')),
      findsNothing,
    );
    expect(
      find.byKey(const ValueKey<String>('session-s-pin-running')),
      findsNothing,
    );
    expect(
      find.byKey(const ValueKey<String>('session-s-arch-running')),
      findsNothing,
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('长按菜单真实置顶/取消置顶/归档/取消归档，失败回滚不本地假改', (
    WidgetTester tester,
  ) async {
    final _ClassifyClient client = _ClassifyClient();
    await _pump(tester, client);
    await _openDrawer(tester);

    // 置顶：PATCH {"pinned":true} 后重新拉列表重新分组
    await _longPressRow(tester, 's-run');
    expect(find.byKey(const ValueKey<String>('session-menu')), findsOneWidget);
    expect(find.byKey(const ValueKey<String>('menu-rename')), findsOneWidget);
    expect(find.byKey(const ValueKey<String>('menu-archive')), findsOneWidget);
    expect(find.byKey(const ValueKey<String>('menu-delete')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey<String>('menu-pin')));
    await _settle(tester);

    expect(client.patchCalls.last['id'], 's-run');
    expect(client.patchCalls.last['pinned'], isTrue);
    expect(client.patchCalls.last['archived'], isNull);
    expect(client.fetchCalls, greaterThan(1));
    // s-run 是唯一进行中主会话，置顶后其子会话跟随进置顶组，进行中分组自然消失
    expect(find.text('进行中'), findsNothing);
    final double pinnedLabelY = tester
        .getTopLeft(
          find.byKey(const ValueKey<String>('session-group-label-pinned')),
        )
        .dy;
    final double pinnedRunY = tester
        .getTopLeft(find.byKey(const ValueKey<String>('session-s-run')))
        .dy;
    expect(pinnedRunY, greaterThan(pinnedLabelY));
    expect(
      tester
          .getTopLeft(find.byKey(const ValueKey<String>('session-s-run-child')))
          .dy,
      greaterThan(pinnedRunY),
    );
    expect(find.text('已置顶'), findsOneWidget);

    // 取消置顶：菜单文案切换，PATCH pinned=false 后回到进行中
    await _longPressRow(tester, 's-run');
    expect(find.text('取消置顶'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey<String>('menu-pin')));
    await _settle(tester);
    expect(client.patchCalls.last['pinned'], isFalse);
    expect(
      tester.getTopLeft(find.byKey(const ValueKey<String>('session-s-run'))).dy,
      greaterThan(tester.getTopLeft(find.text('进行中')).dy),
    );

    // 归档：PATCH archived=true 后进入已归档分组
    await _longPressRow(tester, 's-run');
    await tester.tap(find.byKey(const ValueKey<String>('menu-archive')));
    await _settle(tester);
    expect(client.patchCalls.last['id'], 's-run');
    expect(client.patchCalls.last['archived'], isTrue);
    expect(
      tester.getTopLeft(find.byKey(const ValueKey<String>('session-s-run'))).dy,
      greaterThan(
        tester
            .getTopLeft(
              find.byKey(
                const ValueKey<String>('session-group-label-archived'),
              ),
            )
            .dy,
      ),
    );

    // 已归档行菜单出现「取消归档」而不是「归档」「置顶」
    await _longPressRow(tester, 's-run');
    expect(find.text('取消归档'), findsOneWidget);
    expect(find.byKey(const ValueKey<String>('menu-archive')), findsNothing);
    expect(find.byKey(const ValueKey<String>('menu-pin')), findsNothing);
    await tester.tap(find.byKey(const ValueKey<String>('menu-restore')));
    await _settle(tester);
    expect(client.patchCalls.last['archived'], isFalse);
    expect(
      tester.getTopLeft(find.byKey(const ValueKey<String>('session-s-run'))).dy,
      lessThan(
        tester
            .getTopLeft(
              find.byKey(
                const ValueKey<String>('session-group-label-archived'),
              ),
            )
            .dy,
      ),
    );
    // 取消归档后原父子缩进关系恢复
    expect(
      tester.getTopLeft(find.text('运行子会话')).dx -
          tester.getTopLeft(find.text('进行中会话')).dx,
      12,
    );

    // PATCH 失败：真实错误提示，列表分组不变（不本地假归档）
    client.failPatch = true;
    await _longPressRow(tester, 's-run');
    await tester.tap(find.byKey(const ValueKey<String>('menu-archive')));
    await _settle(tester);
    expect(find.textContaining('归档失败：PATCH 500'), findsOneWidget);
    expect(
      tester.getTopLeft(find.byKey(const ValueKey<String>('session-s-run'))).dy,
      lessThan(
        tester
            .getTopLeft(
              find.byKey(
                const ValueKey<String>('session-group-label-archived'),
              ),
            )
            .dy,
      ),
    );
    client.failPatch = false;

    // 删除沿用现有 DELETE /api/v1/sessions/{id}，行从列表移出
    await _longPressRow(tester, 's-run');
    await tester.tap(find.byKey(const ValueKey<String>('menu-delete')));
    await _settle(tester);
    expect(client.deleteCalls, <String>['s-run']);
    expect(find.byKey(const ValueKey<String>('session-s-run')), findsNothing);
  });

  testWidgets('搜索跨置顶/进行中/已归档三组过滤，清空后恢复空搜索态', (
    WidgetTester tester,
  ) async {
    final _ClassifyClient client = _ClassifyClient();
    await _pump(tester, client);
    await _openDrawer(tester);
    await tester.tap(find.byKey(const ValueKey<String>('nav-search')));
    await _settle(tester);
    expect(find.byKey(const ValueKey<String>('search-sheet')), findsOneWidget);

    Future<void> search(String keyword) async {
      await tester.enterText(
        find.byKey(const ValueKey<String>('search-input')),
        keyword,
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 80));
    }

    await search('置顶会话');
    expect(
      find.byKey(const ValueKey<String>('search-session-s-pin')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('search-session-s-run')),
      findsNothing,
    );

    await search('运行子会话');
    expect(
      find.byKey(const ValueKey<String>('search-session-s-run-child')),
      findsOneWidget,
    );

    await search('已归档会话');
    expect(
      find.byKey(const ValueKey<String>('search-session-s-arch')),
      findsOneWidget,
    );

    await search('不存在的关键词');
    expect(find.text('没有匹配的内容'), findsOneWidget);

    await search('');
    expect(
      find.byKey(const ValueKey<String>('search-session-s-arch')),
      findsNothing,
    );
    // 清空后回到空输入态（快捷创建/最近对话），三组会话仍在底下列表可再检索
    expect(find.text('快捷创建'), findsOneWidget);
    await search('已归档会话');
    expect(
      find.byKey(const ValueKey<String>('search-session-s-arch')),
      findsOneWidget,
    );
  });
}