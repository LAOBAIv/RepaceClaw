import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

/// 推理强度三档：低 / 中 / 高，默认中。
///
/// [wire] 是请求体里的 `reasoning_effort` 取值（low / medium / high），
/// [label] 是 chip 与弹层上显示的中文短名。
enum ReasoningLevel {
  low('low', '低'),
  medium('medium', '中'),
  high('high', '高');

  const ReasoningLevel(this.wire, this.label);

  final String wire;
  final String label;

  /// 默认档：中。
  static const ReasoningLevel defaultLevel = ReasoningLevel.medium;

  /// 把持久化值或接口值解析成档位，未知值回落默认档。
  static ReasoningLevel parse(String? raw) {
    for (final ReasoningLevel level in values) {
      if (level.wire == raw) {
        return level;
      }
    }
    return defaultLevel;
  }
}

/// 按会话记住所选推理强度：`{sessionId: low|medium|high}`，存成一个 JSON 字符串。
class ReasoningPrefs {
  static const String key = 'repace_reasoning_v1';

  Future<Map<String, String>> loadAll() async {
    final SharedPreferences prefs = await SharedPreferences.getInstance();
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
        final String wire = '${v ?? ''}'.trim();
        if (sessionId.isNotEmpty && wire.isNotEmpty) {
          out[sessionId] = ReasoningLevel.parse(wire).wire;
        }
      });
      return out;
    } on FormatException {
      return <String, String>{};
    }
  }

  Future<void> saveAll(Map<String, String> bySession) async {
    final SharedPreferences prefs = await SharedPreferences.getInstance();
    await prefs.setString(key, jsonEncode(bySession));
  }
}