/// 会话输入区附带的技能 / 插件上下文。
///
/// 发送时按固定顺序拼接：
/// `[使用技能：...]\n` + `[使用插件：...]\n` + 原文。
/// 文件不再拼「请参考文件」文本，而是通过请求体的 `file_ids` 数组交给服务端
/// 读取文件内容并注入模型上下文（聊天与任务接口共用同一口径）。
class ComposerAttachments {
  const ComposerAttachments({
    this.skills = const <String>[],
    this.connectors = const <String>[],
  });

  final List<String> skills;
  final List<String> connectors;

  bool get isEmpty => skills.isEmpty && connectors.isEmpty;

  static List<String> _clean(List<String> input) {
    final List<String> out = <String>[];
    for (final String raw in input) {
      final String value = raw.trim();
      if (value.isNotEmpty && !out.contains(value)) {
        out.add(value);
      }
    }
    return out;
  }

  /// 把选中的技能、插件拼进要发送的正文/指令；原文之后不再附加文件文本。
  String applyTo(String text) {
    final List<String> skillNames = _clean(skills);
    final List<String> connectorNames = _clean(connectors);
    final StringBuffer buffer = StringBuffer();
    if (skillNames.isNotEmpty) {
      buffer.write('[使用技能：${skillNames.join('、')}]\n');
    }
    if (connectorNames.isNotEmpty) {
      buffer.write('[使用插件：${connectorNames.join('、')}]\n');
    }
    buffer.write(text);
    return buffer.toString();
  }
}