import 'package:shared_preferences/shared_preferences.dart';

/// 搜索历史：本地存最近 8 条关键字，最近的排最前。
///
/// 用一条 `List<String>` 存在 SharedPreferences（key 固定 [key]），
/// 与折叠状态、会话树互不影响；[prefs] 可注入，便于 widget test 用 mock。
class SearchHistory {
  SearchHistory({this.limit = 8, SharedPreferences? prefs}) : _injected = prefs;

  /// SharedPreferences 里的 key。
  static const String key = 'app_search_history_v1';

  /// 最多保留几条。
  final int limit;

  final SharedPreferences? _injected;

  Future<SharedPreferences> _prefs() async =>
      _injected ?? await SharedPreferences.getInstance();

  /// 读历史，最近的在前；读写异常时退化成空列表，不把异常抛给 UI。
  Future<List<String>> load() async {
    try {
      final SharedPreferences prefs = await _prefs();
      final List<String>? raw = prefs.getStringList(key);
      if (raw == null) {
        return const <String>[];
      }
      return raw
          .map((String e) => e.trim())
          .where((String e) => e.isNotEmpty)
          .take(limit)
          .toList(growable: false);
    } on Exception {
      return const <String>[];
    }
  }

  /// 记一条：去重（同词只留最前一条，忽略大小写）、去空白、超过 [limit] 截断。
  Future<List<String>> add(String query) async {
    final String q = query.trim();
    if (q.isEmpty) {
      return load();
    }
    final List<String> next = List<String>.of(await load())
      ..removeWhere((String e) => e.toLowerCase() == q.toLowerCase())
      ..insert(0, q);
    final List<String> capped = next.take(limit).toList(growable: false);
    try {
      final SharedPreferences prefs = await _prefs();
      await prefs.setStringList(key, capped);
    } on Exception {
      // 落盘失败不影响本次搜索，返回内存态即可
    }
    return capped;
  }

  /// 清空（「管理」按钮）。
  Future<void> clear() async {
    try {
      final SharedPreferences prefs = await _prefs();
      await prefs.remove(key);
    } on Exception {
      // 忽略
    }
  }
}
