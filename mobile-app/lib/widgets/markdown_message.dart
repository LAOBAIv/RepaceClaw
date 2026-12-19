import 'package:flutter/gestures.dart' show TapGestureRecognizer;
import 'package:flutter/services.dart' show Clipboard, ClipboardData;
import 'package:material_ui/material_ui.dart';

import '../core/file_transfer.dart' show SavedFileResult;
import '../core/reply_export.dart';
import '../theme/app_theme.dart';
import 'feature_ui.dart' show featureFmtBytes;

/// 过滤模型输出里的 DSML / XML 工具调用协议文本。
///
/// 服务端清洗是主修复；这里是前端兜底：即使服务端漏出完整的工具调用块，
/// 或流式输出停在半个标签 `<| | DSML` / `<invoke` 上，也不把内部协议当正文。
String sanitizeAssistantText(String raw) {
  if (raw.isEmpty) return raw;
  String s = raw.replaceAll('\r\n', '\n');

  // 1) DSML 协议块：`<|DSML|tool_calls>...</|DSML|tool_calls>`（允许嵌套，循环剥除）。
  // 先整体剥块再处理单标签，避免只删标签却把参数正文（如 secret）漏进正文。
  const String dsmlTags =
      r'(?:[a-zA-Z0-9_]+:)?(?:tool_calls?|function_calls?|invoke|parameter|'
      r'tool_response|tool_result|function_results?|tool_use(?:error)?)';
  final RegExp dsmlBlock = RegExp(
    '<[|｜]\\s*DSML\\s*[|｜]\\s*($dsmlTags)\\b[^>]*>[\\s\\S]*?</[|｜]\\s*DSML\\s*[|｜]\\s*\\1\\s*>',
    multiLine: true,
    caseSensitive: false,
  );
  for (int i = 0; i < 6; i++) {
    final String next = s.replaceAll(dsmlBlock, '');
    if (next == s) break;
    s = next;
  }
  // 流式未闭合的 `<|DSML|...>` 协议块：从第一个未闭合协议开标签截断。
  final RegExp dsmlOpen = RegExp(
    '<[|｜]\\s*DSML\\s*[|｜]\\s*$dsmlTags\\b[^>]*>',
    caseSensitive: false,
  );
  final Match? dsmlFirst = dsmlOpen.firstMatch(s);
  if (dsmlFirst != null) {
    s = s.substring(0, dsmlFirst.start);
  }

  // 1b) 完整工具调用块（允许嵌套，循环剥除）。
  const String tagNames =
      r'(?:[a-zA-Z0-9_]+:)?(?:tool_calls?|function_calls?|invoke|parameter|'
      r'tool_response|tool_result|function_results?|function_result|tool_use|tool_use_error)';
  final RegExp block = RegExp(
    '<($tagNames)\\b[^>]*>[\\s\\S]*?</\\1\\s*>',
    multiLine: true,
  );
  for (int i = 0; i < 6; i++) {
    final String next = s.replaceAll(block, '');
    if (next == s) break;
    s = next;
  }

  // 2) 特殊 token 片段：<｜tool▁calls▁begin｜>、<| | DSML | | calls> 等。
  s = s.replaceAll(RegExp(r'<[|｜][^<>]*[|｜]>'), '');
  s = s.replaceAll(RegExp(r'<[^<>]*DSML[^<>]*>', caseSensitive: false), '');
  s = s.replaceAll(RegExp(r'<[|｜][^<>]*$', multiLine: true), '');

  // 3) 没配对的协议开/闭标签（包括只剩闭合标签的情况）。
  s = s.replaceAll(
    RegExp('</?$tagNames\\b[^>]*>', multiLine: true, caseSensitive: false),
    '',
  );

  // 4) 流式未闭合：从最后一个协议块开头截断，避免闪出内部参数文本。
  final RegExp unclosedBlock = RegExp(
    '<$tagNames\\b[^>]*>(?![\\s\\S]*?</$tagNames\\s*>)',
    caseSensitive: false,
  );
  final Match? unclosed = unclosedBlock.firstMatch(s);
  if (unclosed != null) {
    s = s.substring(0, unclosed.start);
  }

  // 5) 末尾半个标签：例如 `<`、`<|`、`<| | DSML`、`<inv`、`<paramet`。
  final int lt = s.lastIndexOf('<');
  if (lt >= 0) {
    final String tail = s.substring(lt);
    if (_looksLikeProtocolTail(tail)) {
      s = s.substring(0, lt);
    }
  }

  // 6) 清理孤立协议残留行（如以 | | DSML | | 开头的残行）。
  final List<String> kept = <String>[];
  for (final String line in s.split('\n')) {
    final String t = line.trim();
    if (RegExp(
      r'^(?:<\s*)?[|｜]+\s*(?:DSML|tool|function|invoke|parameter)',
      caseSensitive: false,
    ).hasMatch(t)) {
      continue;
    }
    kept.add(line);
  }
  s = kept.join('\n');
  return s.trim();
}

bool _looksLikeProtocolTail(String tail) {
  if (tail.isEmpty || !tail.startsWith('<')) return false;
  // 已闭合标签或普通 md 自动链接不截断。
  if (tail.contains('>')) return false;
  final String low = tail.toLowerCase().replaceAll(RegExp(r'\s+'), '');
  if (low == '<') return true;
  const List<String> prefixes = <String>[
    '<|',
    '<｜',
    '<|dsml',
    '<｜dsml',
    '<dsml',
    '<tool',
    '<function',
    '<invoke',
    '<parameter',
    '<paramet',
    '<param',
    '<antml',
    '<function_calls',
    '<tool_calls',
    '<tool_call',
    '<function_call',
    '<tool_response',
    '<tool_result',
    '</',
    '<inv',
    '<par',
    '<fun',
    '<too',
  ];
  for (final String p in prefixes) {
    if (low == p || p.startsWith(low) || low.startsWith(p)) {
      return true;
    }
  }
  return false;
}

// ------------------------------------------------------------------ 块级解析

enum _MdBlockKind { paragraph, heading, code, quote, list, table, divider, url }

class _MdBlock {
  _MdBlock(
    this.kind, {
    this.text = '',
    this.language = '',
    this.level = 1,
    this.items = const <_MdListItem>[],
    this.table = const <List<String>>[],
  });

  final _MdBlockKind kind;
  final String text;
  final String language;
  final int level;
  final List<_MdListItem> items;
  final List<List<String>> table;
}

class _MdListItem {
  _MdListItem({
    required this.text,
    required this.ordered,
    required this.index,
    required this.depth,
  });

  final String text;
  final bool ordered;
  final int index;
  final int depth;
}

bool _isTableSeparator(String line) {
  final String t = line.trim();
  if (!t.contains('|') || !t.contains('-')) return false;
  final List<String> cells = _splitTableRow(t);
  if (cells.isEmpty) return false;
  for (final String c in cells) {
    final String v = c.trim();
    if (v.isEmpty) return false;
    if (!RegExp(r'^:?-{2,}:?$').hasMatch(v)) return false;
  }
  return true;
}

List<String> _splitTableRow(String line) {
  String t = line.trim();
  if (t.startsWith('|')) t = t.substring(1);
  if (t.endsWith('|')) t = t.substring(0, t.length - 1);
  return t.split('|').map((String e) => e.trim()).toList(growable: false);
}

List<_MdBlock> _parseBlocks(String source) {
  final List<String> lines = source.split('\n');
  final List<_MdBlock> blocks = <_MdBlock>[];
  int i = 0;
  while (i < lines.length) {
    final String line = lines[i];
    final String trimmed = line.trim();

    if (trimmed.isEmpty) {
      i++;
      continue;
    }

    // 代码围栏（流式未闭合时把剩余内容当代码块，容错不吞字）。
    final Match? fence = RegExp(r'^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)\s*$')
        .firstMatch(line);
    if (fence != null) {
      final String marker = fence.group(2)!;
      final String language = (fence.group(3) ?? '').trim();
      final List<String> code = <String>[];
      i++;
      while (i < lines.length) {
        final String cur = lines[i];
        if (RegExp(r'^\s*' + RegExp.escape(marker[0]) + r'{3,}\s*$')
            .hasMatch(cur)) {
          i++;
          break;
        }
        code.add(cur);
        i++;
      }
      blocks.add(
        _MdBlock(
          _MdBlockKind.code,
          text: code.join('\n'),
          language: language,
        ),
      );
      continue;
    }

    // 标题。
    final Match? heading = RegExp(r'^(#{1,6})\s+(.+)$').firstMatch(trimmed);
    if (heading != null) {
      blocks.add(
        _MdBlock(
          _MdBlockKind.heading,
          text: heading.group(2)!.trim(),
          level: heading.group(1)!.length,
        ),
      );
      i++;
      continue;
    }

    // 分割线。
    if (RegExp(r'^(\*\s*){3,}$|^(-\s*){3,}$|^(_\s*){3,}$').hasMatch(trimmed)) {
      blocks.add(_MdBlock(_MdBlockKind.divider));
      i++;
      continue;
    }

    // 表格：表头 + 分隔行。
    if (line.contains('|') && i + 1 < lines.length &&
        _isTableSeparator(lines[i + 1])) {
      final List<List<String>> rows = <List<String>>[
        _splitTableRow(line),
      ];
      i += 2;
      while (i < lines.length &&
          lines[i].trim().isNotEmpty &&
          lines[i].contains('|')) {
        rows.add(_splitTableRow(lines[i]));
        i++;
      }
      blocks.add(_MdBlock(_MdBlockKind.table, table: rows));
      continue;
    }

    // 引用。
    if (RegExp(r'^>\s?').hasMatch(trimmed)) {
      final List<String> quoted = <String>[];
      while (i < lines.length &&
          RegExp(r'^\s*>\s?').hasMatch(lines[i])) {
        quoted.add(lines[i].replaceFirst(RegExp(r'^\s*>\s?'), ''));
        i++;
      }
      blocks.add(_MdBlock(_MdBlockKind.quote, text: quoted.join('\n')));
      continue;
    }

    // 列表（有序 / 无序，支持缩进层级）。
    final Match? listMatch =
        RegExp(r'^(\s*)([-*+]|\d+[.)])\s+(.*)$').firstMatch(line);
    if (listMatch != null) {
      final List<_MdListItem> items = <_MdListItem>[];
      while (i < lines.length) {
        final Match? m =
            RegExp(r'^(\s*)([-*+]|\d+[.)])\s+(.*)$').firstMatch(lines[i]);
        if (m == null) break;
        final int spaces = m.group(1)!.replaceAll('\t', '  ').length;
        final String bullet = m.group(2)!;
        final bool ordered = RegExp(r'^\d').hasMatch(bullet);
        final int num = ordered
            ? int.tryParse(bullet.replaceAll(RegExp(r'[.)]'), '')) ?? 1
            : 0;
        items.add(
          _MdListItem(
            text: m.group(3)!,
            ordered: ordered,
            index: num,
            depth: spaces ~/ 2,
          ),
        );
        i++;
      }
      blocks.add(_MdBlock(_MdBlockKind.list, items: items));
      continue;
    }

    // 独占一行的长 URL：横向滚动，不撑破气泡。
    if (RegExp(r'^https?://\S+$').hasMatch(trimmed)) {
      blocks.add(_MdBlock(_MdBlockKind.url, text: trimmed));
      i++;
      continue;
    }

    // 段落：连续非空、非特殊行。
    final List<String> para = <String>[];
    while (i < lines.length) {
      final String cur = lines[i];
      final String t = cur.trim();
      if (t.isEmpty) break;
      if (para.isNotEmpty &&
          (RegExp(r'^(#{1,6})\s+').hasMatch(t) ||
              RegExp(r'^(\s*)([-*+]|\d+[.)])\s+').hasMatch(cur) ||
              RegExp(r'^>\s?').hasMatch(t) ||
              RegExp(r'^(`{3,}|~{3,})').hasMatch(t) ||
              (cur.contains('|') &&
                  i + 1 < lines.length &&
                  _isTableSeparator(lines[i + 1])))) {
        break;
      }
      para.add(cur);
      i++;
    }
    blocks.add(_MdBlock(_MdBlockKind.paragraph, text: para.join('\n').trim()));
  }
  return blocks;
}

// ------------------------------------------------------------------ 渲染组件

/// 豆包移动端风格 Markdown 消息渲染。
///
/// 支持段落、标题、有序/无序列表、引用、粗体/斜体、行内代码、
/// 代码块（语言标识 + 复制按钮）、表格（横向滚动）与链接。
class MarkdownMessage extends StatelessWidget {
  const MarkdownMessage({
    super.key,
    required this.text,
    this.textStyle,
    this.codeCopyKeyPrefix = 'markdown-copy',
    this.codeSaveKeyPrefix = 'markdown-save',
    this.onSaveFile,
  });

  final String text;
  final TextStyle? textStyle;
  final String codeCopyKeyPrefix;
  final String codeSaveKeyPrefix;

  /// 代码块保存通道；为空走原生下载目录并回读校验。
  final ExportSaveCallback? onSaveFile;

  @override
  Widget build(BuildContext context) {
    final String clean = sanitizeAssistantText(text);
    if (clean.trim().isEmpty) {
      return const SizedBox.shrink();
    }
    final List<_MdBlock> blocks = _parseBlocks(clean);
    final TextStyle base =
        textStyle ??
        AppText.mixed(
          const TextStyle(
            fontSize: 15.5,
            height: 1.7,
            color: AppColors.text,
          ),
        );
    int codeIndex = 0;
    int blockIndex = 0;
    final Map<CodeFileKind, int> codeKindCounts = <CodeFileKind, int>{};
    final List<Widget> children = <Widget>[];
    for (final _MdBlock block in blocks) {
      final Widget w = _buildBlock(
        context,
        block,
        base,
        blockIndex,
        () => codeIndex++,
        (String language, String code) {
          final CodeFileKind kind = inferCodeFileKind(language, code);
          final int occurrence = (codeKindCounts[kind] ?? 0) + 1;
          codeKindCounts[kind] = occurrence;
          return (
            fileName: codeFileName(kind, occurrence),
            mimeType: codeMimeType(kind),
          );
        },
      );
      if (blockIndex > 0) {
        children.add(SizedBox(height: block.kind == _MdBlockKind.code ? 10 : 8));
      }
      children.add(w);
      blockIndex++;
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: children,
    );
  }

  Widget _buildBlock(
    BuildContext context,
    _MdBlock block,
    TextStyle base,
    int blockIndex,
    int Function() nextCodeIndex,
    ({String fileName, String mimeType}) Function(String, String)
    nextCodeFile,
  ) {
    switch (block.kind) {
      case _MdBlockKind.paragraph:
        return _InlineText(
          text: block.text,
          style: base,
        );
      case _MdBlockKind.heading:
        final double size = switch (block.level) {
          1 => 20,
          2 => 18.5,
          3 => 17,
          4 => 16,
          _ => 15.5,
        };
        return Padding(
          padding: const EdgeInsets.only(top: 2, bottom: 1),
          child: _InlineText(
            text: block.text,
            style: AppText.mixed(
              base.copyWith(
                fontSize: size,
                fontWeight: FontWeight.w600,
                height: 1.4,
              ),
            ),
          ),
        );
      case _MdBlockKind.code:
        final ({String fileName, String mimeType}) target = nextCodeFile(
          block.language,
          block.text,
        );
        return _CodeBlock(
          index: nextCodeIndex(),
          language: block.language,
          code: block.text,
          copyKeyPrefix: codeCopyKeyPrefix,
          saveKeyPrefix: codeSaveKeyPrefix,
          fileName: target.fileName,
          mimeType: target.mimeType,
          onSaveFile: onSaveFile,
        );
      case _MdBlockKind.quote:
        return Container(
          width: double.infinity,
          padding: const EdgeInsets.fromLTRB(10, 4, 8, 4),
          decoration: const BoxDecoration(
            border: Border(
              left: BorderSide(color: AppColors.ring, width: 3),
            ),
          ),
          child: _InlineText(
            text: block.text,
            style: base.copyWith(color: AppColors.text2, fontSize: 14.5),
          ),
        );
      case _MdBlockKind.list:
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            for (final _MdListItem item in block.items)
              Padding(
                padding: EdgeInsets.only(
                  left: 2 + item.depth * 16.0,
                  top: 1,
                  bottom: 2,
                ),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    SizedBox(
                      width: item.ordered ? 24 : 16,
                      child: Text(
                        item.ordered ? '${item.index}.' : '•',
                        style: AppText.mixed(
                          base.copyWith(
                            fontWeight: FontWeight.w500,
                            color: AppColors.text2,
                          ),
                        ),
                      ),
                    ),
                    Expanded(
                      child: _InlineText(text: item.text, style: base),
                    ),
                  ],
                ),
              ),
          ],
        );
      case _MdBlockKind.table:
        return _MarkdownTable(rows: block.table, base: base);
      case _MdBlockKind.divider:
        return const Divider(
          height: 16,
          thickness: 0.5,
          color: AppColors.line,
        );
      case _MdBlockKind.url:
        return SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          physics: const BouncingScrollPhysics(),
          child: SelectableText(
            block.text,
            maxLines: 1,
            style: AppText.mono(
              base.copyWith(
                fontSize: 14,
                color: AppColors.text,
                decoration: TextDecoration.underline,
                decorationColor: AppColors.text2,
              ),
            ),
          ),
        );
    }
  }
}

class _InlineText extends StatelessWidget {
  const _InlineText({required this.text, required this.style});

  final String text;
  final TextStyle style;

  @override
  Widget build(BuildContext context) {
    return Text.rich(
      TextSpan(
        children: _parseInline(context, text, style, bold: false, italic: false),
      ),
      style: style,
      softWrap: true,
    );
  }
}

void _copyLink(BuildContext context, String url) {
  Clipboard.setData(ClipboardData(text: url));
  final ScaffoldMessengerState? messenger = ScaffoldMessenger.maybeOf(context);
  messenger?.hideCurrentSnackBar();
  messenger?.showSnackBar(
    const SnackBar(content: Text('已复制链接'), duration: Duration(seconds: 1)),
  );
}

List<InlineSpan> _parseInline(
  BuildContext context,
  String text,
  TextStyle base, {
  required bool bold,
  required bool italic,
}) {
  final List<InlineSpan> spans = <InlineSpan>[];
  final StringBuffer plain = StringBuffer();

  void flush() {
    if (plain.isNotEmpty) {
      spans.add(
        TextSpan(
          text: plain.toString(),
          style: base.copyWith(
            fontWeight: bold ? FontWeight.w600 : base.fontWeight,
            fontStyle: italic ? FontStyle.italic : base.fontStyle,
          ),
        ),
      );
      plain.clear();
    }
  }

  int i = 0;
  while (i < text.length) {
    final String ch = text[i];

    // 行内代码
    if (ch == '`') {
      final int end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        spans.add(
          TextSpan(
            text: text.substring(i + 1, end),
            style: AppText.mono(
              base.copyWith(
                fontSize: (base.fontSize ?? 15.5) - 1.5,
                color: AppColors.text,
                backgroundColor: AppColors.surfaceSunken,
              ),
            ),
          ),
        );
        i = end + 1;
        continue;
      }
    }

    // 链接 [label](url)
    if (ch == '[') {
      final int close = text.indexOf('](', i + 1);
      if (close > i) {
        final int end = text.indexOf(')', close + 2);
        if (end > close + 2) {
          final String label = text.substring(i + 1, close);
          final String url = text.substring(close + 2, end);
          flush();
          final TapGestureRecognizer recognizer = TapGestureRecognizer()
            ..onTap = () => _copyLink(context, url);
          spans.add(
            TextSpan(
              text: label.isEmpty ? url : label,
              style: base.copyWith(
                color: AppColors.text,
                decoration: TextDecoration.underline,
                decorationColor: AppColors.text2,
                fontWeight: FontWeight.w500,
              ),
              recognizer: recognizer,
            ),
          );
          i = end + 1;
          continue;
        }
      }
    }

    // 裸链接
    if (text.startsWith('http://', i) || text.startsWith('https://', i)) {
      int end = i;
      while (end < text.length && !RegExp(r'[\s，。；）)]').hasMatch(text[end])) {
        end++;
      }
      final String url = text.substring(i, end);
      flush();
      final TapGestureRecognizer recognizer = TapGestureRecognizer()
        ..onTap = () => _copyLink(context, url);
      spans.add(
        TextSpan(
          text: url,
          style: base.copyWith(
            decoration: TextDecoration.underline,
            decorationColor: AppColors.text2,
          ),
          recognizer: recognizer,
        ),
      );
      i = end;
      continue;
    }

    // 粗体
    if (text.startsWith('**', i) || text.startsWith('__', i)) {
      final String marker = text.substring(i, i + 2);
      final int end = text.indexOf(marker, i + 2);
      if (end > i + 2) {
        flush();
        spans.addAll(
          _parseInline(
            context,
            text.substring(i + 2, end),
            base,
            bold: true,
            italic: italic,
          ),
        );
        i = end + 2;
        continue;
      }
      // 未闭合的流式粗体：按粗体渲染到结尾，避免闪出星号。
      if (end < 0) {
        flush();
        spans.addAll(
          _parseInline(
            context,
            text.substring(i + 2),
            base,
            bold: true,
            italic: italic,
          ),
        );
        break;
      }
    }

    // 斜体
    if ((ch == '*' || ch == '_') &&
        i + 1 < text.length &&
        text[i + 1] != ' ' &&
        text[i + 1] != ch) {
      final int end = text.indexOf(ch, i + 1);
      if (end > i + 1) {
        flush();
        spans.addAll(
          _parseInline(
            context,
            text.substring(i + 1, end),
            base,
            bold: bold,
            italic: true,
          ),
        );
        i = end + 1;
        continue;
      }
    }

    plain.write(ch);
    i++;
  }
  flush();
  return spans;
}

class _CodeBlock extends StatefulWidget {
  const _CodeBlock({
    required this.index,
    required this.language,
    required this.code,
    required this.copyKeyPrefix,
    required this.saveKeyPrefix,
    required this.fileName,
    required this.mimeType,
    required this.onSaveFile,
  });

  final int index;
  final String language;
  final String code;
  final String copyKeyPrefix;
  final String saveKeyPrefix;
  final String fileName;
  final String mimeType;
  final ExportSaveCallback? onSaveFile;

  @override
  State<_CodeBlock> createState() => _CodeBlockState();
}

class _CodeBlockState extends State<_CodeBlock> {
  bool _saving = false;

  void _notify(String message, {Duration duration = const Duration(seconds: 1)}) {
    final ScaffoldMessengerState? messenger = ScaffoldMessenger.maybeOf(context);
    messenger?.hideCurrentSnackBar();
    messenger?.showSnackBar(
      SnackBar(content: Text(message), duration: duration),
    );
  }

  Future<void> _saveCode() async {
    if (_saving) return;
    setState(() => _saving = true);
    try {
      final SavedFileResult saved = await saveExportBytes(
        widget.fileName,
        utf8Bytes(widget.code),
        widget.mimeType,
        saver: widget.onSaveFile,
      );
      if (!mounted) return;
      final String shownName = saved.name.trim().isEmpty
          ? widget.fileName
          : saved.name;
      final String hashShort = saved.sha256.length > 8
          ? '${saved.sha256.substring(0, 8)}…'
          : saved.sha256;
      _notify(
        '已保存 $shownName（${featureFmtBytes(saved.size)}，SHA256 $hashShort）\n${saved.path}',
        duration: const Duration(seconds: 3),
      );
    } catch (e) {
      if (!mounted) return;
      _notify(
        '保存失败：${exportErrorText(e)}',
        duration: const Duration(seconds: 4),
      );
    } finally {
      if (mounted) {
        setState(() => _saving = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final String label = widget.language.isEmpty ? '代码' : widget.language;
    return Container(
      width: double.infinity,
      decoration: BoxDecoration(
        color: AppColors.eventCard,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: AppColors.eventLine, width: 0.5),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 4, 4, 2),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    label,
                    key: ValueKey<String>('markdown-code-lang-${widget.index}'),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppText.mono(
                      const TextStyle(
                        fontSize: 12,
                        height: 1.4,
                        color: AppColors.text2,
                      ),
                    ),
                  ),
                ),
                InkWell(
                  key: ValueKey<String>(
                    '${widget.copyKeyPrefix}-${widget.index}',
                  ),
                  onTap: () {
                    Clipboard.setData(ClipboardData(text: widget.code));
                    _notify('已复制代码');
                  },
                  borderRadius: BorderRadius.circular(8),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 8,
                      vertical: 6,
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        const Icon(
                          Icons.copy_outlined,
                          size: 14,
                          color: AppColors.text2,
                        ),
                        const SizedBox(width: 4),
                        Text(
                          '复制',
                          style: AppText.mixed(
                            const TextStyle(
                              fontSize: 12,
                              height: 1.4,
                              color: AppColors.text2,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                InkWell(
                  key: ValueKey<String>(
                    '${widget.saveKeyPrefix}-${widget.index}',
                  ),
                  onTap: _saving ? null : _saveCode,
                  borderRadius: BorderRadius.circular(8),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 8,
                      vertical: 6,
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        const Icon(
                          Icons.download_outlined,
                          size: 14,
                          color: AppColors.text2,
                        ),
                        const SizedBox(width: 4),
                        Text(
                          '保存',
                          style: AppText.mixed(
                            const TextStyle(
                              fontSize: 12,
                              height: 1.4,
                              color: AppColors.text2,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ),
          const Divider(height: 0.5, thickness: 0.5, color: AppColors.line),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            physics: const BouncingScrollPhysics(),
            padding: const EdgeInsets.fromLTRB(12, 8, 12, 10),
            child: Text(
              widget.code,
              maxLines: null,
              softWrap: false,
              style: AppText.mono(
                const TextStyle(
                  fontSize: 13.5,
                  height: 1.55,
                  color: AppColors.text,
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _MarkdownTable extends StatelessWidget {
  const _MarkdownTable({required this.rows, required this.base});

  final List<List<String>> rows;
  final TextStyle base;

  @override
  Widget build(BuildContext context) {
    if (rows.isEmpty) return const SizedBox.shrink();
    final int columns = rows.fold<int>(
      0,
      (int max, List<String> r) => r.length > max ? r.length : max,
    );
    final TextStyle cellStyle = AppText.mixed(
      base.copyWith(fontSize: 13.5, height: 1.5),
    );
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      physics: const BouncingScrollPhysics(),
      child: Table(
        defaultColumnWidth: const IntrinsicColumnWidth(),
        border: TableBorder.all(color: AppColors.line, width: 0.5),
        children: <TableRow>[
          for (int r = 0; r < rows.length; r++)
            TableRow(
              decoration: BoxDecoration(
                color: r == 0 ? AppColors.eventCard : AppColors.surface,
              ),
              children: <Widget>[
                for (int c = 0; c < columns; c++)
                  Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 10,
                      vertical: 7,
                    ),
                    child: ConstrainedBox(
                      constraints: const BoxConstraints(maxWidth: 220),
                      child: _InlineText(
                        text: c < rows[r].length ? rows[r][c] : '',
                        style: r == 0
                            ? cellStyle.copyWith(fontWeight: FontWeight.w600)
                            : cellStyle,
                      ),
                    ),
                  ),
              ],
            ),
        ],
      ),
    );
  }
}