import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

import 'session_tree.dart';
import 'settings_models.dart';

/// 固定会话置顶覆盖状态：`{sessionId: true/false}`。
///
/// 服务端 `pinned` 字段优先作为初始来源，但部分环境 PATCH 成功或列表刷新后
/// 不返回稳定 pinned，因此本地按「当前登录用户 + 租户」隔离保存覆盖值，
/// 启动、下拉刷新和重新拉取会话列表时合并恢复，不被服务端列表覆盖：
/// - `true`：用户置顶，即使服务端行 pinned=false 也保持置顶；
/// - `false`：用户取消置顶，即使服务端行仍返回 pinned=true 也保持取消；
/// - 归档或已从列表消失的会话 id 在合并时清理。
class SessionPinStore {
  SessionPinStore({SharedPreferences? prefs}) : _injected = prefs;

  static const String keyPrefix = 'repace_session_pins_v1';
  static const String scopeCacheKey = 'repace_session_pin_scope_v1';

  final SharedPreferences? _injected;

  Future<SharedPreferences> _prefs() async =>
      _injected ?? await SharedPreferences.getInstance();

  /// 稳定字符串指纹（FNV-1a 64-bit），只用于按登录 token 索引上次账号范围，
  /// 不把明文 token 写进存储 key。
  static String tokenFingerprint(String token) {
    BigInt hash = BigInt.parse('cbf29ce484222325', radix: 16);
    final BigInt prime = BigInt.parse('100000001b3', radix: 16);
    final BigInt mask = BigInt.parse('ffffffffffffffff', radix: 16);
    for (final int byte in utf8.encode(token)) {
      hash = ((hash ^ BigInt.from(byte)) * prime) & mask;
    }
    return hash.toRadixString(16).padLeft(16, '0');
  }

  static String tokenScope(String token) =>
      'token:${tokenFingerprint(token)}';

  static String _pickTenant(AccountProfile profile) {
    final Map<String, dynamic> raw = profile.raw;
    const List<String> keys = <String>[
      'tenant_id',
      'tenantId',
      'org_id',
      'orgId',
      'organization_id',
      'organizationId',
      'company_id',
      'companyId',
    ];
    for (final String key in keys) {
      final Object? value = raw[key];
      if (value != null && '$value'.trim().isNotEmpty) {
        return '$value'.trim();
      }
    }
    for (final String key in <String>['tenant', 'org', 'organization']) {
      final Object? value = raw[key];
      if (value is Map) {
        final Object? id = value['id'] ?? value['tenant_id'] ?? value['org_id'];
        if (id != null && '$id'.trim().isNotEmpty) {
          return '$id'.trim();
        }
      } else if (value != null && '$value'.trim().isNotEmpty) {
        return '$value'.trim();
      }
    }
    return '';
  }

  /// 账号隔离范围：用户 id + 租户/组织 id；同一浏览器换账号不串置顶。
  static String scopeForProfile(AccountProfile profile) {
    final String user = profile.userId.trim();
    final String tenant = _pickTenant(profile);
    return 'u=${Uri.encodeComponent(user)};t=${Uri.encodeComponent(tenant)}';
  }

  static String storageKey(String scope) => '$keyPrefix:$scope';

  Future<Map<String, bool>> loadOverrides(String scope) async {
    final SharedPreferences prefs = await _prefs();
    final String? raw = prefs.getString(storageKey(scope));
    if (raw == null || raw.trim().isEmpty) {
      return <String, bool>{};
    }
    try {
      final Object? decoded = jsonDecode(raw);
      if (decoded is! Map) {
        return <String, bool>{};
      }
      final Map<String, bool> out = <String, bool>{};
      decoded.forEach((Object? key, Object? value) {
        final String id = '$key'.trim();
        if (id.isEmpty) {
          return;
        }
        out[id] =
            value == true ||
            value == 1 ||
            value == '1' ||
            '$value'.toLowerCase() == 'true';
      });
      return out;
    } catch (_) {
      return <String, bool>{};
    }
  }

  Future<void> saveOverrides(String scope, Map<String, bool> overrides) async {
    final SharedPreferences prefs = await _prefs();
    await prefs.setString(storageKey(scope), jsonEncode(overrides));
  }

  Future<String?> loadScopeForToken(String token) async {
    final SharedPreferences prefs = await _prefs();
    final String? raw = prefs.getString(scopeCacheKey);
    if (raw == null || raw.trim().isEmpty) {
      return null;
    }
    try {
      final Object? decoded = jsonDecode(raw);
      if (decoded is! Map) {
        return null;
      }
      final Object? value = decoded[tokenFingerprint(token)];
      final String scope = value == null ? '' : '$value'.trim();
      return scope.isEmpty ? null : scope;
    } catch (_) {
      return null;
    }
  }

  Future<void> saveScopeForToken(String token, String scope) async {
    final SharedPreferences prefs = await _prefs();
    final String fingerprint = tokenFingerprint(token);
    Map<String, dynamic> map = <String, dynamic>{};
    final String? raw = prefs.getString(scopeCacheKey);
    if (raw != null && raw.trim().isNotEmpty) {
      try {
        final Object? decoded = jsonDecode(raw);
        if (decoded is Map) {
          map = Map<String, dynamic>.from(decoded);
        }
      } catch (_) {
        map = <String, dynamic>{};
      }
    }
    map[fingerprint] = scope;
    // 只保留最近 8 个登录 token 的账号范围映射，避免无限增长。
    while (map.length > 8) {
      map.remove(map.keys.first);
    }
    await prefs.setString(scopeCacheKey, jsonEncode(map));
  }
}

class SessionPinMergeResult {
  const SessionPinMergeResult({
    required this.nodes,
    required this.overrides,
  });

  final List<SessionNode> nodes;
  final Map<String, bool> overrides;
}

/// 把本地置顶覆盖合并进会话行：
/// - 本地有记录时以本地覆盖为准（true 置顶 / false 取消置顶）；
/// - 本地没有记录但服务端 `pinned=true` 时，顺手落成本地 true，后续服务端
///   丢字段也能恢复；
/// - 归档行强制 pinned=false 并清掉覆盖；[pruneMissing] 为 true 时清掉
///   已不在服务端列表里的会话 id。
SessionPinMergeResult mergeSessionPins(
  List<SessionNode> nodes,
  Map<String, bool> overrides, {
  bool pruneMissing = true,
  bool seedFromPinned = true,
}) {
  final Map<String, bool> next = Map<String, bool>.of(overrides);
  final Set<String> seen = <String>{};
  final List<SessionNode> out = <SessionNode>[];
  for (final SessionNode node in nodes) {
    seen.add(node.sessionId);
    if (node.archived) {
      next.remove(node.sessionId);
      out.add(node.pinned ? node.copyWith(pinned: false) : node);
      continue;
    }
    final bool? local = next[node.sessionId];
    final bool pinned = local ?? (seedFromPinned ? node.pinned : false);
    if (local == null && node.pinned && seedFromPinned) {
      next[node.sessionId] = true;
    }
    out.add(node.pinned == pinned ? node : node.copyWith(pinned: pinned));
  }
  if (pruneMissing) {
    next.removeWhere((String id, bool _) => !seen.contains(id));
  }
  return SessionPinMergeResult(
    nodes: List<SessionNode>.unmodifiable(out),
    overrides: Map<String, bool>.unmodifiable(next),
  );
}