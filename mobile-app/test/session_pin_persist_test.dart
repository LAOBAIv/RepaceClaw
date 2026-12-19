import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/services.dart' show ByteData, FontLoader;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_pin_store.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/core/settings_models.dart';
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

/// 模拟「PATCH 成功但服务端不持久化 pinned / 列表始终 pinned=false」的后端，
/// 用于验证 APP 侧按账号隔离的本地置顶覆盖能在刷新/重启后恢复。
class _PinClient extends ApiClient with FakeAccountDefaults {
  _PinClient({
    this.userId = 'alice',
    this.tenantId = 'tenant-a',
    List<Map<String, dynamic>>? seedRows,
  }) : super(
         token: 'token-$userId-$tenantId',
         baseUrl: 'https://example.test',
       ) {
    rows.addAll(
      (seedRows ??
              <Map<String, dynamic>>[
                <String, dynamic>{
                  'id': 's-run',
                  'parent_id': null,
                  'title': '进行中会话一',
                  'status': 'active',
                  'pinned': false,
                  'archived': false,
                  'created_at': '2026-12-17T09:00:00+0800',
                  'updated_at': '2026-12-17T09:30:00+0800',
                },
                <String, dynamic>{
                  'id': 's-run2',
                  'parent_id': null,
                  'title': '进行中会话二',
                  'status': 'active',
                  'pinned': false,
                  'archived': false,
                  'created_at': '2026-12-17T09:00:00+0800',
                  'updated_at': '2026-12-17T09:20:00+0800',
                },
                <String, dynamic>{
                  'id': 's-arch',
                  'parent_id': null,
                  'title': '已归档会话',
                  'status': 'archived',
                  'pinned': false,
                  'archived': true,
                  'created_at': '2026-12-16T09:00:00+0800',
                  'updated_at': '2026-12-16T09:00:00+0800',
                },
              ])
          .map((Map<String, dynamic> r) => Map<String, dynamic>.from(r)),
    );
  }

  final String userId;
  final String tenantId;
  final List<Map<String, dynamic>> rows = <Map<String, dynamic>>[];
  final List<Map<String, dynamic>> patchCalls = <Map<String, dynamic>>[];
  final List<String> deleteCalls = <String>[];
  int fetchCalls = 0;
  bool failPatch = false;

  @override
  Future<AccountProfile> fetchMe() async {
    return AccountProfile(
      userId: userId,
      displayName: userId,
      role: 'member',
      deptId: 'dept-1',
      deptName: '研发部',
      raw: <String, dynamic>{'tenant_id': tenantId},
    );
  }

  @override
  Future<List<ModelOption>> fetchModels() async => kBuiltinModels;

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

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    fetchCalls += 1;
    final List<Map<String, dynamic>> copy = rows
        .map((Map<String, dynamic> r) {
          final Map<String, dynamic> row = Map<String, dynamic>.from(r);
          row['pinned'] = false;
          return row;
        })
        .toList();
    return parseSessionList(<String, dynamic>{'sessions': copy});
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
    rows.removeWhere((Map<String, dynamic> r) => r['id'] == id);
  }
}

String _scope(String userId, String tenantId) {
  return SessionPinStore.scopeForProfile(
    AccountProfile(
      userId: userId,
      displayName: userId,
      raw: <String, dynamic>{'tenant_id': tenantId},
    ),
  );
}

Future<Map<String, dynamic>> _storedPins(String userId, String tenantId) async {
  final SharedPreferences prefs = await SharedPreferences.getInstance();
  final String? raw = prefs.getString(
    SessionPinStore.storageKey(_scope(userId, tenantId)),
  );
  if (raw == null || raw.trim().isEmpty) {
    return <String, dynamic>{};
  }
  return Map<String, dynamic>.from(jsonDecode(raw) as Map);
}

Future<void> _setUpPrefs([Map<String, Object>? seed]) async {
  SharedPreferences.setMockInitialValues(seed ?? <String, Object>{});
}

Future<void> _pumpPage(
  WidgetTester tester,
  _PinClient client, {
  Size size = const Size(390, 844),
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.light(),
      home: ConversationPage(
        client: client,
        onLogout: () async {},
        sessionClock: DateTime(2026, 12, 17, 9, 30),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 340));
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

Future<void> _longPressRow(WidgetTester tester, String id) async {
  await tester.longPress(find.byKey(ValueKey<String>('session-$id')));
  await _settle(tester);
}

Future<void> _tapMenu(WidgetTester tester, String key) async {
  await tester.tap(find.byKey(ValueKey<String>(key)));
  await _settle(tester);
}

double _labelY(WidgetTester tester, String kind) => tester
    .getTopLeft(find.byKey(ValueKey<String>('session-group-label-$kind')))
    .dy;

double _rowY(WidgetTester tester, String id) =>
    tester.getTopLeft(find.byKey(ValueKey<String>('session-$id'))).dy;

void _expectPinned(WidgetTester tester, String id) {
  expect(_rowY(tester, id), greaterThan(_labelY(tester, 'pinned')));
  expect(_rowY(tester, id), lessThan(_labelY(tester, 'archived')));
}

void _expectActive(WidgetTester tester, String id) {
  expect(_rowY(tester, id), greaterThan(_labelY(tester, 'active')));
  expect(_rowY(tester, id), lessThan(_labelY(tester, 'archived')));
}

Future<void> _restartApp(WidgetTester tester, _PinClient client) async {
  await tester.pumpWidget(const SizedBox.shrink());
  await tester.pump();
  await _pumpPage(tester, client);
  await _openDrawer(tester);
}

const double _kDpr = 2;

Widget _host(Widget page, GlobalKey boundary) {
  const Size canvas = Size(390, 844);
  return RepaintBoundary(
    key: boundary,
    child: SizedBox(
      width: canvas.width * _kDpr,
      height: canvas.height * _kDpr,
      child: Stack(
        alignment: Alignment.topLeft,
        textDirection: TextDirection.ltr,
        clipBehavior: Clip.none,
        children: <Widget>[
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
    Directory('../report/dev/assets/app-pinned-sessions').createSync(
      recursive: true,
    );
  });

  group('置顶覆盖合并与账号隔离', () {
    test('本地 true/false 覆盖服务端，归档与缺失 id 清理，服务端 true 种入本地', () {
      const List<SessionNode> rows = <SessionNode>[
        SessionNode(sessionId: 'a', title: 'A', status: 'done'),
        SessionNode(
          sessionId: 'b',
          title: 'B',
          status: 'done',
          pinned: true,
        ),
        SessionNode(
          sessionId: 'c',
          title: 'C',
          status: 'done',
          pinned: true,
          archived: true,
        ),
      ];
      final SessionPinMergeResult merged = mergeSessionPins(
        rows,
        <String, bool>{'a': true, 'b': false, 'gone': true, 'c': true},
        pruneMissing: true,
      );
      final Map<String, SessionNode> byId = <String, SessionNode>{
        for (final SessionNode n in merged.nodes) n.sessionId: n,
      };
      expect(byId['a']!.pinned, isTrue);
      expect(byId['b']!.pinned, isFalse);
      expect(byId['c']!.pinned, isFalse);
      expect(merged.overrides['a'], isTrue);
      expect(merged.overrides['b'], isFalse);
      expect(merged.overrides.containsKey('c'), isFalse);
      expect(merged.overrides.containsKey('gone'), isFalse);

      final SessionPinMergeResult seeded = mergeSessionPins(
        const <SessionNode>[
          SessionNode(
            sessionId: 'srv',
            title: '服务端置顶',
            status: 'done',
            pinned: true,
          ),
        ],
        <String, bool>{},
      );
      expect(seeded.nodes.single.pinned, isTrue);
      expect(seeded.overrides['srv'], isTrue);
    });

    test('用户与租户范围 key 不同，存储互不串', () async {
      await _setUpPrefs();
      final SessionPinStore store = SessionPinStore();
      final String a = _scope('alice', 'tenant-a');
      final String b = _scope('bob', 'tenant-a');
      final String c = _scope('alice', 'tenant-b');
      expect(<String>{a, b, c}.length, 3);
      await store.saveOverrides(a, <String, bool>{'s1': true});
      await store.saveOverrides(b, <String, bool>{'s2': true});
      expect(await store.loadOverrides(a), <String, bool>{'s1': true});
      expect(await store.loadOverrides(b), <String, bool>{'s2': true});
      expect(await store.loadOverrides(c), isEmpty);
    });
  });

  testWidgets('多会话置顶 → 刷新/重启仍置顶；取消置顶后重启仍取消', (
    WidgetTester tester,
  ) async {
    await _setUpPrefs();
    final _PinClient first = _PinClient(userId: 'alice', tenantId: 'tenant-a');
    await _pumpPage(tester, first);
    await _openDrawer(tester);

    // 服务端 pinned 恒为 false；连续置顶两个会话，APP 必须发真实 PATCH 并本地兜底。
    await _longPressRow(tester, 's-run');
    await _tapMenu(tester, 'menu-pin');
    await _longPressRow(tester, 's-run2');
    await _tapMenu(tester, 'menu-pin');
    expect(first.patchCalls.where((Map<String, dynamic> c) => c['pinned'] == true).length, 2);
    _expectPinned(tester, 's-run');
    _expectPinned(tester, 's-run2');

    final Map<String, dynamic> persisted = await _storedPins('alice', 'tenant-a');
    expect(persisted['s-run'], isTrue);
    expect(persisted['s-run2'], isTrue);
    File(
      '../report/dev/assets/app-pinned-sessions/storage-alice-pinned.json',
    ).writeAsStringSync(
      const JsonEncoder.withIndent('  ').convert(<String, dynamic>{
        'scope': _scope('alice', 'tenant-a'),
        'storage_key': SessionPinStore.storageKey(_scope('alice', 'tenant-a')),
        'overrides': persisted,
      }),
    );

    // 重启：新客户端从服务端重新拉取，行里 pinned 全是 false；仍应按本地覆盖恢复。
    final _PinClient second = _PinClient(userId: 'alice', tenantId: 'tenant-a');
    await _restartApp(tester, second);
    expect(second.fetchCalls, greaterThan(0));
    expect(find.text('置顶'), findsOneWidget);
    _expectPinned(tester, 's-run');
    _expectPinned(tester, 's-run2');

    // 取消置顶 s-run，只保留 s-run2 置顶。
    await _longPressRow(tester, 's-run');
    await _tapMenu(tester, 'menu-pin');
    expect(second.patchCalls.last['id'], 's-run');
    expect(second.patchCalls.last['pinned'], isFalse);
    _expectActive(tester, 's-run');
    _expectPinned(tester, 's-run2');
    final Map<String, dynamic> afterUnpin = await _storedPins(
      'alice',
      'tenant-a',
    );
    expect(afterUnpin['s-run'], isFalse);
    expect(afterUnpin['s-run2'], isTrue);

    // 再重启：取消置顶仍保持，s-run2 仍置顶。
    final _PinClient third = _PinClient(userId: 'alice', tenantId: 'tenant-a');
    await _restartApp(tester, third);
    _expectActive(tester, 's-run');
    _expectPinned(tester, 's-run2');
    expect(tester.takeException(), isNull);
  });

  testWidgets('切换用户/租户不串置顶，切回原用户恢复原置顶', (WidgetTester tester) async {
    await _setUpPrefs();
    final _PinClient alice = _PinClient(userId: 'alice', tenantId: 'tenant-a');
    await _pumpPage(tester, alice);
    await _openDrawer(tester);
    await _longPressRow(tester, 's-run');
    await _tapMenu(tester, 'menu-pin');
    expect((await _storedPins('alice', 'tenant-a'))['s-run'], isTrue);

    // 切换另一个用户：不应看到 alice 的置顶。
    final _PinClient bob = _PinClient(userId: 'bob', tenantId: 'tenant-a');
    await _restartApp(tester, bob);
    _expectActive(tester, 's-run');
    _expectActive(tester, 's-run2');
    await _longPressRow(tester, 's-run2');
    await _tapMenu(tester, 'menu-pin');
    expect((await _storedPins('bob', 'tenant-a'))['s-run2'], isTrue);

    // 切回 alice：只恢复 alice 的 s-run。
    final _PinClient aliceAgain = _PinClient(
      userId: 'alice',
      tenantId: 'tenant-a',
    );
    await _restartApp(tester, aliceAgain);
    _expectPinned(tester, 's-run');
    _expectActive(tester, 's-run2');

    // 同用户不同租户也不串。
    final _PinClient aliceOtherTenant = _PinClient(
      userId: 'alice',
      tenantId: 'tenant-b',
    );
    await _restartApp(tester, aliceOtherTenant);
    _expectActive(tester, 's-run');
    expect(tester.takeException(), isNull);
  });

  testWidgets('归档/删除成功路径清理对应 pinned id', (WidgetTester tester) async {
    await _setUpPrefs();
    final _PinClient client = _PinClient(userId: 'alice', tenantId: 'tenant-a');
    await _pumpPage(tester, client);
    await _openDrawer(tester);

    await _longPressRow(tester, 's-run');
    await _tapMenu(tester, 'menu-pin');
    await _longPressRow(tester, 's-run2');
    await _tapMenu(tester, 'menu-pin');
    expect(await _storedPins('alice', 'tenant-a'), containsPair('s-run', true));
    expect(
      await _storedPins('alice', 'tenant-a'),
      containsPair('s-run2', true),
    );

    // 归档：id 从置顶覆盖中清除，进入已归档分组。
    await _longPressRow(tester, 's-run');
    await _tapMenu(tester, 'menu-archive');
    final Map<String, dynamic> afterArchive = await _storedPins(
      'alice',
      'tenant-a',
    );
    expect(afterArchive.containsKey('s-run'), isFalse);
    expect(_rowY(tester, 's-run'), greaterThan(_labelY(tester, 'archived')));

    // 删除：id 同样从置顶覆盖中清除。
    await _longPressRow(tester, 's-run2');
    await _tapMenu(tester, 'menu-delete');
    expect(client.deleteCalls, <String>['s-run2']);
    final Map<String, dynamic> afterDelete = await _storedPins(
      'alice',
      'tenant-a',
    );
    expect(afterDelete.containsKey('s-run2'), isFalse);
    expect(find.byKey(const ValueKey<String>('session-s-run2')), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('390×844 真实 widget 截图：重启后服务端丢 pinned 仍保持置顶', (
    WidgetTester tester,
  ) async {
    await _setUpPrefs();
    SharedPreferences.setMockInitialValues(<String, Object>{});
    tester.view.physicalSize = const Size(390 * _kDpr, 844 * _kDpr);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final GlobalKey firstBoundary = GlobalKey();
    await tester.pumpWidget(
      _host(
        ConversationPage(
          client: _PinClient(userId: 'alice', tenantId: 'tenant-a'),
          onLogout: () async {},
          sessionClock: DateTime(2026, 12, 17, 9, 30),
        ),
        firstBoundary,
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 360));
    await _openDrawer(tester);
    await _longPressRow(tester, 's-run');
    await _tapMenu(tester, 'menu-pin');
    await _longPressRow(tester, 's-run2');
    await _tapMenu(tester, 'menu-pin');

    // 重启：新客户端列表 pinned 全为 false，本地覆盖恢复置顶。
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
    final GlobalKey afterBoundary = GlobalKey();
    await tester.pumpWidget(
      _host(
        ConversationPage(
          client: _PinClient(userId: 'alice', tenantId: 'tenant-a'),
          onLogout: () async {},
          sessionClock: DateTime(2026, 12, 17, 9, 30),
        ),
        afterBoundary,
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 360));
    await _openDrawer(tester);
    _expectPinned(tester, 's-run');
    _expectPinned(tester, 's-run2');
    expect(tester.takeException(), isNull);

    await expectLater(
      find.byKey(afterBoundary),
      matchesGoldenFile(
        '../../report/dev/assets/app-pinned-sessions/'
        'after-pin-restart-sidebar-390x844.png',
      ),
    );
  });
}