import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

/// 按会话记住所选模型：`{sessionId: modelId}`，存成一个 JSON 字符串。
///
/// 只存选择，不缓存模型清单——清单一律每次从 `GET /api/v1/models` 取，
/// 取不到就回落内置三档。
class ModelPrefs {
  static const String key = 'repace_model_v1';

  Future<Map<String, String>> loadAll() async {
    final prefs = await SharedPreferences.getInstance();
    final String? raw = prefs.getString(key);
    if (raw == null || raw.trim().isEmpty) {
      return <String, String>{};
    }
    try {
      final Object? decoded = jsonDecode(raw);
      if (decoded is! Map) {
        return <String, String>{};
      }
      final Map<String, String> out = <String, String>{};
      decoded.forEach((Object? k, Object? v) {
        final String sessionId = '$k';
        final String modelId = '${v ?? ''}'.trim();
        if (sessionId.isNotEmpty && modelId.isNotEmpty) {
          out[sessionId] = modelId;
        }
      });
      return out;
    } on FormatException {
      return <String, String>{};
    }
  }

  Future<void> saveAll(Map<String, String> bySession) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(key, jsonEncode(bySession));
  }
}
