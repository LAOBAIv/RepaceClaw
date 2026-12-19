import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/avatar_utils.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/settings_models.dart';
import 'package:mobile_app/pages/settings_detail_pages.dart';
import 'package:mobile_app/pages/settings_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:mobile_app/widgets/account_panel.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

final Uint8List kTinyPng = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
);

class _AvatarClient extends ApiClient {
  _AvatarClient()
    : super(token: 'test-token', baseUrl: 'https://ai.repaceclaw.com');

  AccountProfile profile = const AccountProfile(
    userId: 'admin',
    displayName: '管理员A',
    avatarUrl: '',
  );

  int uploadCalls = 0;
  int deleteCalls = 0;
  String? lastFilename;
  Completer<String>? uploadGate;
  String? uploadError;
  String? deleteError;
  String uploadResult = '/api/v1/auth/avatars/uploaded.png';

  @override
  Future<AccountProfile> fetchMe() async => profile;

  @override
  Future<SubscriptionInfo> fetchSubscription() async =>
      const SubscriptionInfo(planId: 'standard', planName: '标准版');

  @override
  Future<PlanCatalog> fetchPlans() async =>
      const PlanCatalog(plans: <PlanInfo>[], currentPlanId: 'standard');

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[];

  @override
  Future<UserPrefs> fetchPrefs() async =>
      const UserPrefs(<String, dynamic>{'font_size': 'medium', 'theme': 'light'});

  @override
  Future<String> uploadMyAvatar({
    required Uint8List bytes,
    required String filename,
    String? mimeType,
  }) async {
    uploadCalls += 1;
    lastFilename = filename;
    final String? error = uploadError;
    if (error != null) {
      throw ApiException(error, statusCode: 400);
    }
    final Completer<String>? gate = uploadGate;
    final String url = gate == null ? uploadResult : await gate.future;
    profile = profile.copyWith(avatarUrl: url);
    return url;
  }

  @override
  Future<String> deleteMyAvatar() async {
    deleteCalls += 1;
    final String? error = deleteError;
    if (error != null) {
      throw ApiException(error, statusCode: 500);
    }
    profile = profile.copyWith(avatarUrl: '');
    return '';
  }
}

AvatarPickedFile _pickedPng({String name = 'avatar.png', int? size}) {
  if (size != null && size > kAvatarMaxBytes) {
    return AvatarPickedFile.oversized(
      filename: name,
      mimeType: 'image/png',
      size: size,
    );
  }
  return AvatarPickedFile(filename: name, bytes: kTinyPng, mimeType: 'image/png');
}

Future<void> _pumpAccountPage(
  WidgetTester tester,
  _AvatarClient client,
  List<AccountProfile> updates, {
  required AccountProfile profile,
  AvatarPickCallback? picker,
}) async {
  client.profile = profile;
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.light(),
      home: AccountInfoPage(
        client: client,
        profile: profile,
        onUpdated: updates.add,
        pickAvatar: picker,
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  group('头像前端校验与 URL 解析', () {
    test('JPG/PNG/WebP 合法、GIF 拒绝、空文件与超过 2MB 拒绝', () {
      expect(
        validateAvatarFile(
          AvatarPickedFile(filename: 'a.JPG', bytes: Uint8List.fromList(<int>[1])),
        ),
        '',
      );
      expect(
        validateAvatarFile(
          AvatarPickedFile(
            filename: 'b.webp',
            bytes: Uint8List.fromList(<int>[1]),
            mimeType: 'image/webp',
          ),
        ),
        '',
      );
      expect(
        validateAvatarFile(
          AvatarPickedFile(
            filename: 'c.gif',
            bytes: Uint8List.fromList(<int>[1]),
            mimeType: 'image/gif',
          ),
        ),
        '仅支持 JPG、PNG、WebP 格式的图片',
      );
      expect(
        validateAvatarFile(
          AvatarPickedFile(filename: 'empty.png', bytes: Uint8List(0)),
        ),
        '文件为空',
      );
      final AvatarPickedFile huge = AvatarPickedFile(
        filename: 'huge.png',
        bytes: Uint8List(kAvatarMaxBytes + 1),
      );
      expect(validateAvatarFile(huge), '图片大小不能超过 2MB');
      expect(
        validateAvatarFile(
          AvatarPickedFile.oversized(
            filename: 'huge.jpg',
            size: kAvatarMaxBytes + 1,
            mimeType: 'image/jpeg',
          ),
        ),
        '图片大小不能超过 2MB',
      );
    });

    test('同源相对头像地址按控制面基址补全，绝对地址保持不变', () {
      expect(
        resolveAvatarUrl(
          'https://ai.repaceclaw.com',
          '/api/v1/auth/avatars/abc.png',
        ),
        'https://ai.repaceclaw.com/api/v1/auth/avatars/abc.png',
      );
      expect(resolveAvatarUrl('https://x.test/', ''), '');
      expect(
        resolveAvatarUrl('https://x.test/', 'http://cdn.test/a.png'),
        'http://cdn.test/a.png',
      );
      expect(
        ApiClient(baseUrl: 'https://x.test/', token: 't').resolveUrl(
          '/api/v1/auth/avatars/a.webp',
        ),
        'https://x.test/api/v1/auth/avatars/a.webp',
      );
    });
  });

  group('ApiClient 头像上传/删除契约', () {
    test('POST multipart 字段名 file + Bearer，DELETE 返回空头像', () async {
      final HttpOverrides? previousOverrides = HttpOverrides.current;
      HttpOverrides.global = null;
      final HttpServer server = await HttpServer.bind(
        InternetAddress.loopbackIPv4,
        0,
      );
      final List<Map<String, String>> seen = <Map<String, String>>[];
      server.listen((HttpRequest req) async {
        final List<int> raw = await req.fold<List<int>>(
          <int>[],
          (List<int> all, List<int> chunk) => all..addAll(chunk),
        );
        final String body = latin1.decode(raw);
        seen.add(<String, String>{
          'method': req.method,
          'path': req.uri.path,
          'auth': req.headers.value('authorization') ?? '',
          'contentType': req.headers.contentType?.mimeType ?? '',
          'body': body,
        });
        req.response.headers.contentType = ContentType.json;
        if (req.method == 'POST') {
          req.response.write(
            jsonEncode(<String, dynamic>{
              'avatar_url': '/api/v1/auth/avatars/new.png',
            }),
          );
        } else {
          req.response.write(jsonEncode(<String, dynamic>{'avatar_url': ''}));
        }
        await req.response.close();
      });
      try {
        final ApiClient client = ApiClient(
          baseUrl: 'http://${server.address.host}:${server.port}',
          token: 'avatar-token',
        );
        final String uploaded = await client.uploadMyAvatar(
          bytes: kTinyPng,
          filename: 'avatar.png',
          mimeType: 'image/png',
        );
        expect(uploaded, '/api/v1/auth/avatars/new.png');
        final String deleted = await client.deleteMyAvatar();
        expect(deleted, '');
        expect(seen, hasLength(2));
        expect(seen[0]['method'], 'POST');
        expect(seen[0]['path'], '/api/v1/auth/me/avatar');
        expect(seen[0]['auth'], 'Bearer avatar-token');
        expect(seen[0]['contentType'], 'multipart/form-data');
        expect(seen[0]['body'], contains('name="file"'));
        expect(seen[0]['body'], contains('filename="avatar.png"'));
        expect(seen[1]['method'], 'DELETE');
        expect(seen[1]['path'], '/api/v1/auth/me/avatar');
        expect(seen[1]['auth'], 'Bearer avatar-token');
      } finally {
        await server.close(force: true);
        HttpOverrides.global = previousOverrides;
      }
    });

    test('服务端 413 中文错误原样抛出（不伪造成功）', () async {
      final HttpOverrides? previousOverrides = HttpOverrides.current;
      HttpOverrides.global = null;
      final HttpServer server = await HttpServer.bind(
        InternetAddress.loopbackIPv4,
        0,
      );
      server.listen((HttpRequest req) async {
        await req.drain<void>();
        req.response.statusCode = 413;
        req.response.headers.contentType = ContentType.json;
        req.response.write(
          jsonEncode(<String, dynamic>{
            'ok': false,
            'data': null,
            'error': <String, dynamic>{
              'code': 'avatar_too_large',
              'message': '头像大小不能超过 2MB',
            },
          }),
        );
        await req.response.close();
      });
      try {
        final ApiClient client = ApiClient(
          baseUrl: 'http://${server.address.host}:${server.port}',
          token: 'avatar-token',
        );
        await expectLater(
          client.uploadMyAvatar(
            bytes: kTinyPng,
            filename: 'avatar.png',
            mimeType: 'image/png',
          ),
          throwsA(
            isA<ApiException>()
                .having((ApiException e) => e.statusCode, 'status', 413)
                .having((ApiException e) => e.message, 'message', '头像大小不能超过 2MB'),
          ),
        );
      } finally {
        await server.close(force: true);
        HttpOverrides.global = previousOverrides;
      }
    });
  });

  group('AccountAvatar 展示与回退', () {
    testWidgets('无图回退首字', (WidgetTester tester) async {
      await tester.pumpWidget(
        const MaterialApp(
          home: Scaffold(
            body: AccountAvatar(
              account: AccountEntry(id: 'admin', name: '管理员A', initial: '管'),
              size: 48,
            ),
          ),
        ),
      );
      expect(find.byKey(const ValueKey<String>('account-avatar-fallback')), findsOneWidget);
      expect(find.text('管'), findsOneWidget);
    });

    testWidgets('图片加载失败回退首字', (WidgetTester tester) async {
      await tester.pumpWidget(
        const MaterialApp(
          home: Scaffold(
            body: AccountAvatar(
              account: AccountEntry(
                id: 'admin',
                name: '管理员A',
                initial: '管',
                avatarUrl: 'https://invalid.test/avatar.png',
              ),
              size: 48,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey<String>('account-avatar-fallback')), findsOneWidget);
      expect(find.text('管'), findsOneWidget);
    });
  });

  group('AccountInfoPage 头像管理', () {
    testWidgets('选择图片出现内存预览，上传中禁用且防重复提交，成功后同步状态', (
      WidgetTester tester,
    ) async {
      final _AvatarClient client = _AvatarClient()
        ..uploadGate = Completer<String>();
      final List<AccountProfile> updates = <AccountProfile>[];
      await _pumpAccountPage(
        tester,
        client,
        updates,
        profile: const AccountProfile(
          userId: 'admin',
          displayName: '管理员A',
          deptName: '研发部',
        ),
        picker: () async => _pickedPng(),
      );

      await tester.tap(find.byKey(const ValueKey<String>('account-avatar-pick')));
      await tester.pumpAndSettle();
      expect(
        find.byKey(const ValueKey<String>('account-avatar-memory-image')),
        findsOneWidget,
      );
      expect(find.text('avatar.png · 68 B'), findsOneWidget);
      expect(
        find.byKey(const ValueKey<String>('account-avatar-message')),
        findsNothing,
      );

      await tester.tap(find.byKey(const ValueKey<String>('account-avatar-upload')));
      await tester.pump();
      expect(client.uploadCalls, 1);
      expect(find.text('上传中…'), findsOneWidget);
      final FilledButton busyButton = tester.widget<FilledButton>(
        find.byKey(const ValueKey<String>('account-avatar-upload')),
      );
      expect(busyButton.onPressed, isNull);
      final OutlinedButton disabledPick = tester.widget<OutlinedButton>(
        find.byKey(const ValueKey<String>('account-avatar-pick')),
      );
      expect(disabledPick.onPressed, isNull);

      // 上传中再次点击不应重复发起。
      await tester.tap(
        find.byKey(const ValueKey<String>('account-avatar-upload')),
        warnIfMissed: false,
      );
      await tester.pump();
      expect(client.uploadCalls, 1);

      client.uploadGate!.complete('/api/v1/auth/avatars/new.png');
      await tester.pumpAndSettle();
      expect(client.lastFilename, 'avatar.png');
      expect(find.text('头像已更新'), findsOneWidget);
      expect(updates, isNotEmpty);
      expect(updates.last.avatarUrl, '/api/v1/auth/avatars/new.png');
      expect(find.byKey(const ValueKey<String>('account-avatar-delete')), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('account-avatar-upload')), findsNothing);
    });

    testWidgets('非法类型/超 2MB 前端拦截，不调用上传', (WidgetTester tester) async {
      final _AvatarClient client = _AvatarClient();
      final List<AccountProfile> updates = <AccountProfile>[];
      AvatarPickedFile? next = AvatarPickedFile(
        filename: 'bad.gif',
        bytes: kTinyPng,
        mimeType: 'image/gif',
      );
      await _pumpAccountPage(
        tester,
        client,
        updates,
        profile: const AccountProfile(userId: 'admin', displayName: '管理员A'),
        picker: () async => next,
      );

      await tester.tap(find.byKey(const ValueKey<String>('account-avatar-pick')));
      await tester.pumpAndSettle();
      expect(find.text('仅支持 JPG、PNG、WebP 格式的图片'), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('account-avatar-upload')), findsNothing);
      expect(client.uploadCalls, 0);

      next = _pickedPng(name: 'huge.png', size: kAvatarMaxBytes + 1);
      await tester.tap(find.byKey(const ValueKey<String>('account-avatar-pick')));
      await tester.pumpAndSettle();
      expect(find.text('图片大小不能超过 2MB'), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('account-avatar-upload')), findsNothing);
      expect(client.uploadCalls, 0);
    });

    testWidgets('服务端上传失败展示中文错误、保留原头像且可重试', (
      WidgetTester tester,
    ) async {
      final _AvatarClient client = _AvatarClient()
        ..uploadError = 'PNG 文件头不完整';
      final List<AccountProfile> updates = <AccountProfile>[];
      await _pumpAccountPage(
        tester,
        client,
        updates,
        profile: const AccountProfile(
          userId: 'admin',
          displayName: '管理员A',
          avatarUrl: '/api/v1/auth/avatars/old.png',
        ),
        picker: () async => _pickedPng(name: 'broken.png'),
      );

      await tester.tap(find.byKey(const ValueKey<String>('account-avatar-pick')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey<String>('account-avatar-upload')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey<String>('account-avatar-error')), findsOneWidget);
      expect(find.text('PNG 文件头不完整'), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('account-avatar-message')), findsNothing);
      expect(updates.last.avatarUrl, '/api/v1/auth/avatars/old.png');
      final FilledButton retry = tester.widget<FilledButton>(
        find.byKey(const ValueKey<String>('account-avatar-upload')),
      );
      expect(retry.onPressed, isNotNull);
    });

    testWidgets('恢复默认头像调用 DELETE，成功后清空展示并回退首字', (
      WidgetTester tester,
    ) async {
      final _AvatarClient client = _AvatarClient();
      final List<AccountProfile> updates = <AccountProfile>[];
      await _pumpAccountPage(
        tester,
        client,
        updates,
        profile: const AccountProfile(
          userId: 'admin',
          displayName: '管理员A',
          avatarUrl: '/api/v1/auth/avatars/old.png',
        ),
        picker: () async => null,
      );
      await tester.tap(find.byKey(const ValueKey<String>('account-avatar-delete')));
      await tester.pumpAndSettle();
      expect(client.deleteCalls, 1);
      expect(find.text('已恢复默认头像'), findsOneWidget);
      expect(updates.last.avatarUrl, '');
      expect(find.byKey(const ValueKey<String>('account-avatar-delete')), findsNothing);
      expect(find.byKey(const ValueKey<String>('account-avatar-fallback')), findsOneWidget);
      expect(find.text('管'), findsOneWidget);
    });

    testWidgets('删除失败保留原头像并展示服务端中文错误', (WidgetTester tester) async {
      final _AvatarClient client = _AvatarClient()
        ..deleteError = '头像删除失败，请稍后重试';
      final List<AccountProfile> updates = <AccountProfile>[];
      await _pumpAccountPage(
        tester,
        client,
        updates,
        profile: const AccountProfile(
          userId: 'admin',
          displayName: '管理员A',
          avatarUrl: '/api/v1/auth/avatars/old.png',
        ),
        picker: () async => null,
      );
      await tester.tap(find.byKey(const ValueKey<String>('account-avatar-delete')));
      await tester.pumpAndSettle();
      expect(find.text('头像删除失败，请稍后重试'), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('account-avatar-message')), findsNothing);
      expect(updates.last.avatarUrl, '/api/v1/auth/avatars/old.png');
      expect(find.byKey(const ValueKey<String>('account-avatar-delete')), findsOneWidget);
    });

    testWidgets('设置页与上层账号状态在头像上传/删除后同步更新', (
      WidgetTester tester,
    ) async {
      final _AvatarClient client = _AvatarClient()
        ..profile = const AccountProfile(
          userId: 'admin',
          displayName: '管理员A',
          deptName: '研发部',
        );
      final List<AccountProfile> updates = <AccountProfile>[];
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
            profile: client.profile,
            onAccountUpdated: updates.add,
            pickAvatar: () async => _pickedPng(),
          ),
        ),
      );
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const ValueKey<String>('settings-row-account')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey<String>('account-avatar-pick')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey<String>('account-avatar-upload')));
      await tester.pumpAndSettle();
      expect(client.uploadCalls, 1);
      expect(updates, isNotEmpty);
      expect(updates.last.avatarUrl, '/api/v1/auth/avatars/uploaded.png');

      // 返回设置页，顶部账号卡已拿到同一头像地址。
      await tester.tap(find.byKey(const ValueKey<String>('feature-back')));
      await tester.pumpAndSettle();
      final Image image = tester.widget<Image>(
        find.descendant(
          of: find.byKey(const ValueKey<String>('settings-page')),
          matching: find.byWidgetPredicate(
            (Widget w) =>
                w is Image &&
                w.image is NetworkImage &&
                (w.image as NetworkImage).url ==
                    'https://ai.repaceclaw.com/api/v1/auth/avatars/uploaded.png',
          ),
        ),
      );
      expect(image.fit, BoxFit.cover);
    });

    testWidgets('重新进入（fetchMe）后恢复服务端头像地址', (WidgetTester tester) async {
      final _AvatarClient client = _AvatarClient();
      final List<AccountProfile> updates = <AccountProfile>[];
      await _pumpAccountPage(
        tester,
        client,
        updates,
        profile: const AccountProfile(userId: 'admin', displayName: '管理员A'),
        picker: () async => null,
      );
      expect(find.byKey(const ValueKey<String>('account-avatar-memory-image')), findsNothing);
      expect(find.byKey(const ValueKey<String>('account-avatar-fallback')), findsOneWidget);

      // 模拟重启/重新登录后再次拉取 /auth/me 已带头像。
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
      await _pumpAccountPage(
        tester,
        client,
        updates,
        profile: const AccountProfile(
          userId: 'admin',
          displayName: '管理员A',
          avatarUrl: '/api/v1/auth/avatars/restored.webp',
        ),
        picker: () async => null,
      );
      expect(find.byKey(const ValueKey<String>('account-avatar-delete')), findsOneWidget);
    });
  });
}