import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/account_profile_store.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/avatar_utils.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/profile_cache.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/core/settings_models.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/pages/settings_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:mobile_app/widgets/account_panel.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/fake_account_defaults.dart';

const String _baseUrl = 'https://ai.repaceclaw.com';
const String _token = 'sync-token';
final Uint8List _tinyPng = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
);

class _SyncClient extends ApiClient with FakeAccountDefaults {
  _SyncClient() : super(token: _token, baseUrl: _baseUrl);

  AccountProfile me = const AccountProfile(
    userId: 'admin',
    displayName: '管理员A',
    deptName: '研发部',
    avatarUrl: '',
  );

  int fetchMeCalls = 0;
  Completer<AccountProfile>? fetchGate;
  int uploadCalls = 0;
  int deleteCalls = 0;

  @override
  Future<AccountProfile> fetchMe() async {
    fetchMeCalls += 1;
    final Completer<AccountProfile>? gate = fetchGate;
    if (gate != null) {
      return gate.future;
    }
    return me;
  }

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[
    DeviceInfo(
      deviceId: 'dev-pc',
      displayName: 'DESKTOP-I64L1VM',
      kind: 'pc',
      os: 'windows',
      capabilities: <String>['shell'],
      status: 'online',
    ),
  ];

  @override
  Future<List<ModelOption>> fetchModels() async => kBuiltinModels;

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async =>
      const <SessionNode>[];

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
  Future<String> uploadMyAvatar({
    required Uint8List bytes,
    required String filename,
    String? mimeType,
  }) async {
    uploadCalls += 1;
    const String url = '/api/v1/auth/avatars/uploaded.png';
    me = me.copyWith(
      avatarUrl: url,
      raw: <String, dynamic>{...me.raw, 'avatar_url': url},
    );
    return url;
  }

  @override
  Future<String> deleteMyAvatar() async {
    deleteCalls += 1;
    me = me.copyWith(
      avatarUrl: '',
      raw: <String, dynamic>{...me.raw, 'avatar_url': ''},
    );
    return '';
  }
}

AccountProfile _profile(String avatar, {String name = '管理员A'}) =>
    AccountProfile(
      userId: 'admin',
      displayName: name,
      deptName: '研发部',
      avatarUrl: avatar,
      raw: <String, dynamic>{
        'user_id': 'admin',
        'display_name': name,
        'avatar_url': avatar,
      },
    );

Future<void> _pumpConversation(WidgetTester tester, _SyncClient client) async {
  SharedPreferences.setMockInitialValues(<String, Object>{});
  tester.view.physicalSize = const Size(390, 844);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.light(),
      home: ConversationPage(client: client, onLogout: () async {}),
    ),
  );
  await tester.pumpAndSettle();
}

bool _hasNetworkAvatarUrl(String expected) {
  return find
      .byWidgetPredicate((Widget w) {
        if (w is! Image) return false;
        final ImageProvider provider = w.image;
        return provider is NetworkImage && provider.url == expected;
      })
      .evaluate()
      .isNotEmpty;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('AccountProfileCache', () {
    testWidgets('缓存按 token 隔离，可写入、读取、清空', (tester) async {
      SharedPreferences.setMockInitialValues(<String, Object>{});
      final AccountProfileCache cache = AccountProfileCache();
      await cache.save('token-a', _profile('/api/v1/auth/avatars/a.png'));
      final AccountProfile? loaded = await cache.load('token-a');
      expect(loaded?.avatarUrl, '/api/v1/auth/avatars/a.png');
      expect(loaded?.displayName, '管理员A');
      expect(await cache.load('token-b'), isNull);
      await cache.clearForToken('token-a');
      expect(await cache.load('token-a'), isNull);
    });
  });

  group('AccountProfileStore 同步策略', () {
    testWidgets('启动先读缓存秒显，再用 /auth/me 强制覆盖（缓存不遮蔽刷新）', (
      WidgetTester tester,
    ) async {
      SharedPreferences.setMockInitialValues(<String, Object>{});
      final AccountProfileCache cache = AccountProfileCache();
      await cache.save(_token, _profile('/api/v1/auth/avatars/old.png'));
      final _SyncClient client = _SyncClient()
        ..me = _profile('/api/v1/auth/avatars/new.png')
        ..fetchGate = Completer<AccountProfile>();
      final AccountProfileStore store = AccountProfileStore(
        client: client,
        cache: cache,
      );
      final Future<AccountProfile?> starting = store.start();
      await tester.pump();
      await tester.pump();
      expect(store.profile?.avatarUrl, '/api/v1/auth/avatars/old.png');
      client.fetchGate!.complete(client.me);
      final AccountProfile? result = await starting;
      expect(result?.avatarUrl, '/api/v1/auth/avatars/new.png');
      expect(store.profile?.avatarUrl, '/api/v1/auth/avatars/new.png');
      expect(
        (await cache.load(_token))?.avatarUrl,
        '/api/v1/auth/avatars/new.png',
      );
      store.dispose();
    });

    testWidgets('外部端修改 avatar_url 后刷新更新全局状态、缓存并清错误', (
      WidgetTester tester,
    ) async {
      SharedPreferences.setMockInitialValues(<String, Object>{});
      final AccountProfileCache cache = AccountProfileCache();
      final _SyncClient client = _SyncClient()
        ..me = _profile('/api/v1/auth/avatars/from-pc.png');
      final AccountProfileStore store = AccountProfileStore(
        client: client,
        cache: cache,
      );
      int notifications = 0;
      store.addListener(() => notifications += 1);
      await store.start();
      expect(store.profile?.avatarUrl, '/api/v1/auth/avatars/from-pc.png');

      // 模拟服务端短暂不可用：保留上次成功 profile 并进入错误态。
      client.me = _profile('/api/v1/auth/avatars/from-app.png');
      client.fetchGate = Completer<AccountProfile>();
      final Future<AccountProfile?> failing = store.refresh(force: true);
      client.fetchGate!.completeError(ApiException('网络暂时不可用'));
      await failing;
      expect(store.error, '网络暂时不可用');
      expect(store.profile?.avatarUrl, '/api/v1/auth/avatars/from-pc.png');

      // 恢复正常且外端已改为 from-app：刷新应覆盖、写缓存并清错误。
      client.fetchGate = null;
      await store.refresh(force: true);
      expect(store.error, isNull);
      expect(store.profile?.avatarUrl, '/api/v1/auth/avatars/from-app.png');
      expect(
        (await cache.load(_token))?.avatarUrl,
        '/api/v1/auth/avatars/from-app.png',
      );
      expect(notifications, greaterThanOrEqualTo(3));

      // 外端删除头像（avatar_url=""）：刷新后必须覆盖为空，不能保留旧图。
      client.me = _profile('');
      await store.refresh(force: true);
      expect(store.profile?.avatarUrl, '');
      expect((await cache.load(_token))?.avatarUrl, '');
      store.dispose();
    });

    testWidgets('single-flight：并发 refresh 只发一次 /auth/me', (
      WidgetTester tester,
    ) async {
      SharedPreferences.setMockInitialValues(<String, Object>{});
      final _SyncClient client = _SyncClient()
        ..fetchGate = Completer<AccountProfile>();
      final AccountProfileStore store = AccountProfileStore(
        client: client,
        cache: AccountProfileCache(),
      );
      final Future<AccountProfile?> a = store.refresh(force: true);
      final Future<AccountProfile?> b = store.refresh(force: true);
      final Future<AccountProfile?> c = store.refresh();
      expect(identical(a, b), isTrue);
      expect(identical(b, c), isTrue);
      expect(client.fetchMeCalls, 1);
      client.fetchGate!.complete(_profile('/api/v1/auth/avatars/one.png'));
      await Future.wait<AccountProfile?>(<Future<AccountProfile?>>[a, b, c]);
      expect(client.fetchMeCalls, 1);
      expect(store.profile?.avatarUrl, '/api/v1/auth/avatars/one.png');
      store.dispose();
    });

    testWidgets('本地上传/删除更新缓存，且迟到的旧 /me 响应不能回弹覆盖', (WidgetTester tester) async {
      SharedPreferences.setMockInitialValues(<String, Object>{});
      final AccountProfileCache cache = AccountProfileCache();
      final _SyncClient client = _SyncClient()
        ..me = _profile('/api/v1/auth/avatars/before.png');
      final AccountProfileStore store = AccountProfileStore(
        client: client,
        cache: cache,
      );
      await store.start();

      client.fetchGate = Completer<AccountProfile>();
      final Future<AccountProfile?> stale = store.refresh();
      await tester.pump();
      // 轮询在途时本端上传成功，立刻更新全局与缓存。
      final AccountProfile local = _profile('/api/v1/auth/avatars/local.png');
      await store.applyLocalProfile(local);
      expect(store.profile?.avatarUrl, '/api/v1/auth/avatars/local.png');
      expect(
        (await cache.load(_token))?.avatarUrl,
        '/api/v1/auth/avatars/local.png',
      );
      // 旧请求随后返回旧头像：不得覆盖本地最新结果。
      client.fetchGate!.complete(_profile('/api/v1/auth/avatars/before.png'));
      await stale;
      expect(store.profile?.avatarUrl, '/api/v1/auth/avatars/local.png');
      expect(
        (await cache.load(_token))?.avatarUrl,
        '/api/v1/auth/avatars/local.png',
      );

      // 本端删除：缓存也同步为空。
      await store.applyLocalProfile(_profile(''));
      expect(store.profile?.avatarUrl, '');
      expect((await cache.load(_token))?.avatarUrl, '');
      store.dispose();
    });

    testWidgets('前台 30s 单飞轮询，后台暂停，resumed 立即刷新且 2s 内合并', (
      WidgetTester tester,
    ) async {
      SharedPreferences.setMockInitialValues(<String, Object>{});
      DateTime now = DateTime(2026, 12, 19, 10);
      final _SyncClient client = _SyncClient()
        ..me = _profile('/api/v1/auth/avatars/a.png');
      final AccountProfileStore store = AccountProfileStore(
        client: client,
        cache: AccountProfileCache(),
        now: () => now,
      );
      await store.start();
      expect(client.fetchMeCalls, 1);
      expect(store.isPolling, isTrue);

      // 前台停留 30 秒自动刷新。
      client.me = _profile('/api/v1/auth/avatars/b.png');
      await tester.pump(const Duration(seconds: 30));
      await tester.pump();
      expect(client.fetchMeCalls, 2);
      expect(store.profile?.avatarUrl, '/api/v1/auth/avatars/b.png');

      // 进入后台/失活：轮询停止，profile 不清空。
      store.didChangeAppLifecycleState(AppLifecycleState.paused);
      expect(store.isPolling, isFalse);
      await tester.pump(const Duration(seconds: 90));
      expect(client.fetchMeCalls, 2);
      expect(store.profile?.avatarUrl, '/api/v1/auth/avatars/b.png');

      // 切回前台：立即刷新；2 秒内再次 resumed 合并为一次请求。
      now = now.add(const Duration(seconds: 90));
      client.me = _profile('/api/v1/auth/avatars/c.png');
      store.didChangeAppLifecycleState(AppLifecycleState.resumed);
      await tester.pump();
      expect(store.isPolling, isTrue);
      expect(client.fetchMeCalls, 3);
      expect(store.profile?.avatarUrl, '/api/v1/auth/avatars/c.png');

      store.didChangeAppLifecycleState(AppLifecycleState.resumed);
      await tester.pump();
      expect(client.fetchMeCalls, 3);

      now = now.add(const Duration(milliseconds: 2100));
      client.me = _profile('/api/v1/auth/avatars/d.png');
      store.didChangeAppLifecycleState(AppLifecycleState.resumed);
      await tester.pump();
      expect(client.fetchMeCalls, 4);
      expect(store.profile?.avatarUrl, '/api/v1/auth/avatars/d.png');
      store.dispose();
    });
  });

  group('AccountAvatar 失败态重置', () {
    testWidgets('avatarUrl 变更后重新发起加载（key 随 URL 重置失败态）', (
      WidgetTester tester,
    ) async {
      SharedPreferences.setMockInitialValues(<String, Object>{});
      await tester.pumpWidget(
        const MaterialApp(
          home: Scaffold(
            body: AccountAvatar(
              account: AccountEntry(
                id: 'admin',
                name: '管理员A',
                initial: '管',
                avatarUrl: 'https://ai.repaceclaw.com/old-broken.png',
              ),
              size: 48,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(
        find.byKey(const ValueKey<String>('account-avatar-fallback')),
        findsOneWidget,
      );
      await tester.pumpWidget(
        const MaterialApp(
          home: Scaffold(
            body: AccountAvatar(
              account: AccountEntry(
                id: 'admin',
                name: '管理员A',
                initial: '管',
                avatarUrl: 'https://ai.repaceclaw.com/new-ok.png',
              ),
              size: 48,
            ),
          ),
        ),
      );
      await tester.pump();
      expect(
        find.byKey(
          const ValueKey<String>(
            'account-avatar-network:https://ai.repaceclaw.com/new-ok.png',
          ),
        ),
        findsOneWidget,
      );
      await tester.pumpAndSettle();
    });
  });

  group('ConversationPage / Settings 跨端同步', () {
    testWidgets('另一个端改头像后：前台 30s 自动更新顶栏与缓存，删除后回退首字', (
      WidgetTester tester,
    ) async {
      final _SyncClient client = _SyncClient()
        ..me = _profile('/api/v1/auth/avatars/old.png');
      await _pumpConversation(tester, client);
      expect(
        _hasNetworkAvatarUrl('$_baseUrl/api/v1/auth/avatars/old.png'),
        isTrue,
      );
      expect(
        (await AccountProfileCache().load(_token))?.avatarUrl,
        '/api/v1/auth/avatars/old.png',
      );

      // 其它端上传新头像：APP 前台停留 30 秒轮询自动同步，无需重登。
      client.me = _profile('/api/v1/auth/avatars/from-pc.png');
      await tester.pump(const Duration(seconds: 30));
      await tester.pump();
      expect(client.fetchMeCalls, greaterThanOrEqualTo(2));
      expect(
        _hasNetworkAvatarUrl('$_baseUrl/api/v1/auth/avatars/from-pc.png'),
        isTrue,
      );
      expect(
        (await AccountProfileCache().load(_token))?.avatarUrl,
        '/api/v1/auth/avatars/from-pc.png',
      );

      // 其它端删除头像：下一次轮询覆盖为空，界面回退首字。
      client.me = _profile('');
      await tester.pump(const Duration(seconds: 30));
      await tester.pumpAndSettle();
      expect(
        _hasNetworkAvatarUrl('$_baseUrl/api/v1/auth/avatars/from-pc.png'),
        isFalse,
      );
      expect(
        find.byKey(const ValueKey<String>('account-avatar-fallback')),
        findsWidgets,
      );
      expect((await AccountProfileCache().load(_token))?.avatarUrl, '');
    });

    testWidgets('切回前台 resumed ≤3s 刷新新头像；后台期间不轮询', (WidgetTester tester) async {
      final _SyncClient client = _SyncClient()
        ..me = _profile('/api/v1/auth/avatars/old.png');
      await _pumpConversation(tester, client);
      final int before = client.fetchMeCalls;

      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      await tester.pump();
      client.me = _profile('/api/v1/auth/avatars/from-pc-resume.png');
      await tester.pump(const Duration(seconds: 90));
      expect(client.fetchMeCalls, before);

      // 真实时钟：resumed 刷新带 2 秒合并窗口，等待超过 2 秒后再切回前台。
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 2100)),
      );
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      await tester.pump();
      expect(client.fetchMeCalls, before + 1);
      expect(
        _hasNetworkAvatarUrl(
          '$_baseUrl/api/v1/auth/avatars/from-pc-resume.png',
        ),
        isTrue,
      );
    });

    testWidgets('每次进入设置页/账号管理强制刷新 /auth/me', (WidgetTester tester) async {
      final _SyncClient client = _SyncClient()
        ..me = _profile('/api/v1/auth/avatars/a.png');
      await _pumpConversation(tester, client);
      final int afterStart = client.fetchMeCalls;

      // 外部端改成 B 后进入设置页：立即刷新并拿到 B。
      client.me = _profile('/api/v1/auth/avatars/b.png');
      await tester.tap(find.byKey(const ValueKey<String>('avatar-entry')));
      await tester.pumpAndSettle();
      expect(client.fetchMeCalls, greaterThan(afterStart));
      expect(
        find.byKey(const ValueKey<String>('settings-page')),
        findsOneWidget,
      );
      expect(
        (await AccountProfileCache().load(_token))?.avatarUrl,
        '/api/v1/auth/avatars/b.png',
      );

      // 外部端改成 C 后进入账号管理：再次强制刷新并拿到 C。
      final int afterSettings = client.fetchMeCalls;
      client.me = _profile('/api/v1/auth/avatars/c.png');
      await tester.tap(
        find.byKey(const ValueKey<String>('settings-account-manage')),
      );
      await tester.pumpAndSettle();
      expect(client.fetchMeCalls, greaterThan(afterSettings));
      expect(find.text('账号信息'), findsOneWidget);
      expect(
        (await AccountProfileCache().load(_token))?.avatarUrl,
        '/api/v1/auth/avatars/c.png',
      );
    });

    testWidgets('本端上传/删除经 store 同步设置页、账号管理页与缓存并回退首字', (
      WidgetTester tester,
    ) async {
      SharedPreferences.setMockInitialValues(<String, Object>{});
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      final _SyncClient client = _SyncClient();
      final AccountProfileCache cache = AccountProfileCache();
      final AccountProfileStore store = AccountProfileStore(
        client: client,
        cache: cache,
      );
      await store.start();
      addTearDown(store.dispose);
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light(),
          home: SettingsPage(
            client: client,
            account: const AccountEntry(
              id: 'admin',
              name: '管理员A',
              initial: '管',
            ),
            profile: store.profile,
            profileStore: store,
            pickAvatar: () async => AvatarPickedFile(
              filename: 'avatar.png',
              bytes: _tinyPng,
              mimeType: 'image/png',
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const ValueKey<String>('settings-account-manage')),
      );
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const ValueKey<String>('account-avatar-pick')),
      );
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const ValueKey<String>('account-avatar-upload')),
      );
      await tester.pumpAndSettle();
      expect(client.uploadCalls, 1);
      expect(store.profile?.avatarUrl, '/api/v1/auth/avatars/uploaded.png');
      expect(
        (await cache.load(_token))?.avatarUrl,
        '/api/v1/auth/avatars/uploaded.png',
      );
      expect(find.text('头像已更新'), findsOneWidget);

      // 返回设置页：账号卡也读取同一 store，已切换为上传后的头像地址。
      await tester.tap(find.byKey(const ValueKey<String>('feature-back')));
      await tester.pump();
      expect(
        _hasNetworkAvatarUrl('$_baseUrl/api/v1/auth/avatars/uploaded.png'),
        isTrue,
      );

      // 再次进入账号管理并删除头像：store/缓存清空，账号页回退首字。
      await tester.tap(
        find.byKey(const ValueKey<String>('settings-account-manage')),
      );
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const ValueKey<String>('account-avatar-delete')),
      );
      await tester.pumpAndSettle();
      expect(client.deleteCalls, 1);
      expect(store.profile?.avatarUrl, '');
      expect((await cache.load(_token))?.avatarUrl, '');
      expect(find.text('已恢复默认头像'), findsOneWidget);
      expect(
        find.byKey(const ValueKey<String>('account-avatar-fallback')),
        findsOneWidget,
      );
    });

    testWidgets('设置页打开期间外端改头像，30s 轮询自动刷新账号卡', (WidgetTester tester) async {
      final _SyncClient client = _SyncClient()
        ..me = _profile('/api/v1/auth/avatars/before-settings.png');
      await _pumpConversation(tester, client);
      await tester.tap(find.byKey(const ValueKey<String>('avatar-entry')));
      await tester.pumpAndSettle();
      expect(
        find.byKey(const ValueKey<String>('settings-page')),
        findsOneWidget,
      );

      client.me = _profile('/api/v1/auth/avatars/while-settings.png');
      await tester.pump(const Duration(seconds: 30));
      await tester.pump();
      expect(
        (await AccountProfileCache().load(_token))?.avatarUrl,
        '/api/v1/auth/avatars/while-settings.png',
      );
      expect(
        _hasNetworkAvatarUrl(
          '$_baseUrl/api/v1/auth/avatars/while-settings.png',
        ),
        isTrue,
      );
    });
  });
}
