import 'dart:convert';

/// 把 `done` 帧里的 `result`（可能是 JSON 字符串、Map 或普通字符串）
/// 压成一行人类可读摘要；解析不出来就退回原始文本。
///
/// 契约里 `result` 的形态由工具决定（如 echo → `{"status":"ok","data":{"echo":"..."}}`），
/// 所以这里只做通用提炼：优先认 echo / stdout / error，其次按字段拼，最后 raw。
String summarizeResult(Object? result, {int maxLength = 120}) {
  if (result == null) {
    return '无结果回传';
  }

  Object? decoded = result;
  if (result is String) {
    final text = result.trim();
    if (text.isEmpty) {
      return '无结果回传';
    }
    final maybeJson = _tryDecode(text);
    if (maybeJson == null) {
      return _truncate(text, maxLength);
    }
    decoded = maybeJson;
  }

  if (decoded is Map) {
    final map = Map<String, dynamic>.from(decoded);
    final summary = _fromMap(map);
    if (summary != null && summary.isNotEmpty) {
      return _truncate(summary, maxLength);
    }
  }
  if (decoded is List) {
    return _truncate('${decoded.length} 项：${_compact(decoded)}', maxLength);
  }
  return _truncate(_compact(decoded), maxLength);
}

String? _fromMap(Map<String, dynamic> map) {
  final data = map['data'];
  if (data is Map) {
    final echo = data['echo'];
    if (echo != null) {
      return '回显：${_compact(echo)}';
    }
    final stdout = data['stdout'];
    if (stdout != null && stdout.toString().trim().isNotEmpty) {
      return '输出：${_compact(stdout).trim()}';
    }
  }

  final error = map['error'] ?? (data is Map ? data['error'] : null);
  if (error != null) {
    return '失败：${_compact(error)}';
  }

  final parts = <String>[];
  final status = map['status'];
  if (status != null) {
    parts.add(status.toString());
  }
  final elapsed = map['elapsed_ms'];
  if (elapsed != null) {
    parts.add('${elapsed}ms');
  }
  if (data != null) {
    parts.add(_compact(data));
  }
  if (parts.isNotEmpty) {
    return parts.join(' · ');
  }
  return map.isEmpty ? null : _compact(map);
}

Object? _tryDecode(String text) {
  if (!(text.startsWith('{') || text.startsWith('['))) {
    return null;
  }
  try {
    return json.decode(text);
  } on FormatException {
    return null;
  }
}

String _compact(Object? value) {
  if (value is String) {
    return value.replaceAll(RegExp(r'\s+'), ' ').trim();
  }
  try {
    return json.encode(value);
  } catch (_) {
    return value.toString();
  }
}

String _truncate(String text, int maxLength) {
  final oneLine = text.replaceAll(RegExp(r'\s+'), ' ').trim();
  if (oneLine.length <= maxLength) {
    return oneLine;
  }
  return '${oneLine.substring(0, maxLength)}…';
}
