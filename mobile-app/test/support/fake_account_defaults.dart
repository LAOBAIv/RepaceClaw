import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/feature_models.dart';
import 'package:mobile_app/core/settings_models.dart';

/// 已登录测试用的最小账号/偏好桩：避免未覆写的假客户端发起真实网络请求。
mixin FakeAccountDefaults on ApiClient {
  @override
  Future<AccountProfile> fetchMe() async {
    return const AccountProfile(
      userId: 'test-admin',
      displayName: '测试账号',
    );
  }

  @override
  Future<UserPrefs> fetchPrefs() async {
    return const UserPrefs(<String, dynamic>{
      'font_size': 'medium',
      'memory_enabled': false,
    });
  }

  @override
  Future<List<DataObjectInfo>> fetchSessionFiles(String sessionId) async =>
      const <DataObjectInfo>[];

  @override
  Future<List<DataObjectInfo>> bindSessionFiles(
    String sessionId,
    List<String> dataIds,
  ) async => const <DataObjectInfo>[];

  @override
  Future<void> unbindSessionFile(String sessionId, String dataId) async {}
}