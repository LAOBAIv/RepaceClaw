import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

import 'session_pin_store.dart';
import 'settings_models.dart';

/// 当前登录账号的本地 profile 缓存（按 token 指纹隔离，退出登录清理）。
///
/// 仅用于首屏秒显；唯一事实源始终是服务端 `GET /api/v1/auth/me`，
/// 任何一次刷新成功都必须覆盖这里（包括把 `avatar_url` 覆盖为空）。
class AccountProfileCache {
  AccountProfileCache({SharedPreferences? prefs}) : _injected = prefs;

  static const String keyPrefix = 'repace_profile_v1';

  final SharedPreferences? _injected;

  Future<SharedPreferences> _prefs() async =>
      _injected ?? await SharedPreferences.getInstance();

  static String storageKeyForToken(String token) =>
      '$keyPrefix:${SessionPinStore.tokenFingerprint(token)}';

  static Map<String, dynamic> toJson(AccountProfile profile) {
    final Map<String, dynamic> out = Map<String, dynamic>.from(profile.raw);
    out.addAll(<String, dynamic>{
      'user_id': profile.userId,
      'display_name': profile.displayName,
      'role': profile.role,
      'dept_id': profile.deptId,
      'dept_name': profile.deptName,
      'avatar_url': profile.avatarUrl,
    });
    return out;
  }

  Future<AccountProfile?> load(String token) async {
    final String trimmed = token.trim();
    if (trimmed.isEmpty) return null;
    try {
      final SharedPreferences prefs = await _prefs();
      final String? raw = prefs.getString(storageKeyForToken(trimmed));
      if (raw == null || raw.trim().isEmpty) return null;
      final Object? decoded = jsonDecode(raw);
      if (decoded is! Map) return null;
      final AccountProfile profile = AccountProfile.fromJson(
        Map<String, dynamic>.from(decoded),
      );
      if (profile.userId.isEmpty && profile.displayName.isEmpty) {
        return null;
      }
      return profile;
    } catch (_) {
      return null;
    }
  }

  Future<void> save(String token, AccountProfile profile) async {
    final String trimmed = token.trim();
    if (trimmed.isEmpty) return;
    try {
      final SharedPreferences prefs = await _prefs();
      await prefs.setString(
        storageKeyForToken(trimmed),
        jsonEncode(toJson(profile)),
      );
    } catch (_) {
      // 本地缓存失败不能影响账号刷新/上传主流程。
    }
  }

  Future<void> clearForToken(String token) async {
    final String trimmed = token.trim();
    if (trimmed.isEmpty) return;
    try {
      final SharedPreferences prefs = await _prefs();
      await prefs.remove(storageKeyForToken(trimmed));
    } catch (_) {
      // 清理失败不阻塞退出登录。
    }
  }
}
