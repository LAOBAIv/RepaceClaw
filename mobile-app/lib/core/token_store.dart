import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// token 持久化。
///
/// 首选 `flutter_secure_storage`（Android 上走 Keystore 加密）；
/// 如果插件在当前设备上不可用（比如缺少生物识别/密钥库异常），
/// 退回 `SharedPreferences` 明文保存，并把实际后端记录在 [backend] 里，
/// 便于界面上如实提示。
class TokenStore {
  static const String _tokenKey = 'auth_token';
  static const String _baseUrlKey = 'api_base_url';

  final FlutterSecureStorage _secure = const FlutterSecureStorage();

  /// `flutter_secure_storage` 或 `shared_preferences`，登录成功后确定。
  String backend = 'unknown';

  Future<void> save(String token) async {
    try {
      await _secure.write(key: _tokenKey, value: token);
      backend = 'flutter_secure_storage';
    } catch (_) {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(_tokenKey, token);
      backend = 'shared_preferences';
    }
  }

  Future<String?> read() async {
    try {
      final value = await _secure.read(key: _tokenKey);
      if (value != null && value.isNotEmpty) {
        backend = 'flutter_secure_storage';
        return value;
      }
    } catch (_) {
      // 落到下面的 SharedPreferences 兜底
    }
    final prefs = await SharedPreferences.getInstance();
    final value = prefs.getString(_tokenKey);
    if (value != null && value.isNotEmpty) {
      backend = 'shared_preferences';
      return value;
    }
    return null;
  }

  Future<void> clear() async {
    try {
      await _secure.delete(key: _tokenKey);
    } catch (_) {
      // 忽略：可能本来就没写过
    }
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(_tokenKey);
  }

  Future<String?> readBaseUrl() async {
    final prefs = await SharedPreferences.getInstance();
    final value = prefs.getString(_baseUrlKey);
    if (value == null || value.isEmpty) {
      return null;
    }
    return value;
  }

  Future<void> saveBaseUrl(String baseUrl) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_baseUrlKey, baseUrl);
  }
}
