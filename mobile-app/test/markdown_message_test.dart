import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:mobile_app/widgets/markdown_message.dart';

void main() {
  group('sanitizeAssistantText', () {
    test('剥除完整 DSML 工具调用块，不把协议文本当正文', () {
      const String raw =
          '先看结果。\n'
          '<|DSML|tool_calls>\n'
          '<|DSML|invoke name="search">\n'
          '<|DSML|parameter name="q">hello</|DSML|parameter>\n'
          '</|DSML|invoke>\n'
          '</|DSML|tool_calls>\n'
          '结论在这里。';
      final String clean = sanitizeAssistantText(raw);
      expect(clean, contains('先看结果。'));
      expect(clean, contains('结论在这里。'));
      expect(clean, isNot(contains('DSML')));
      expect(clean, isNot(contains('invoke')));
      expect(clean, isNot(contains('parameter')));
    });

    test('流式未闭合标签与末尾半个标签截断', () {
      const String raw1 = '正文开始\n<|DSML|tool_calls>\n<|DSML|invoke name="x">\n参数';
      final String c1 = sanitizeAssistantText(raw1);
      expect(c1, contains('正文开始'));
      expect(c1, isNot(contains('DSML')));
      expect(c1, isNot(contains('参数')));

      const String raw2 = '另一段正文<|DS';
      final String c2 = sanitizeAssistantText(raw2);
      expect(c2, contains('另一段正文'));
      expect(c2, isNot(contains('<|')));
    });

    test('保留普通 Markdown/HTML 文本里的尖括号非协议内容', () {
      const String raw = '结果是 <div>ok</div>，见 https://example.test/a?x=1&y=2';
      expect(sanitizeAssistantText(raw), raw);
    });
  });

  testWidgets('MarkdownMessage：标题/列表/粗体/代码块/表格/链接正常渲染，无原始 DSML', (
    WidgetTester tester,
  ) async {
    const String raw =
        '# 本周总结\n\n'
        '这是**粗体**和*斜体*，还有 `inline` 与 [官网](https://example.test)。\n\n'
        '- 第一项\n'
        '- 第二项\n\n'
        '1. 步骤一\n'
        '2. 步骤二\n\n'
        '> 引用一句话\n\n'
        '```dart\n'
        'final x = 1;\n'
        'print(x);\n'
        '```\n\n'
        '| 名称 | 数值 |\n'
        '| --- | --- |\n'
        '| Alpha | 100 |\n'
        '| Beta | 200 |\n\n'
        '<|DSML|tool_calls>\n<|DSML|invoke name="hidden">\n'
        '<|DSML|parameter name="p">secret</|DSML|parameter>\n'
        '</|DSML|invoke>\n</|DSML|tool_calls>\n'
        '结尾正常文本。';
    final String clean = sanitizeAssistantText(raw);
    expect(clean, isNot(contains('DSML')));
    expect(clean, isNot(contains('secret')));

    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.light(),
        home: Scaffold(
          body: SingleChildScrollView(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: MarkdownMessage(
                text: clean,
                textStyle: const TextStyle(fontSize: 15.5, height: 1.7),
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pump();

    expect(find.textContaining('本周总结'), findsWidgets);
    expect(find.textContaining('第一项'), findsWidgets);
    expect(find.textContaining('步骤一'), findsWidgets);
    expect(find.textContaining('引用一句话'), findsWidgets);
    expect(find.byKey(const ValueKey<String>('markdown-code-lang-0')), findsOneWidget);
    expect(find.text('复制'), findsOneWidget);
    expect(find.byType(Table), findsOneWidget);
    expect(find.textContaining('Alpha'), findsWidgets);
    expect(find.textContaining('结尾正常文本'), findsWidgets);
    expect(find.textContaining('DSML'), findsNothing);
    expect(find.textContaining('secret'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('流式未闭合代码块/粗体不抛异常、不吞字', (WidgetTester tester) async {
    const String partial = '正在输出 **加粗未闭合\n\n```python\nprint(1)';
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.light(),
        home: Scaffold(
          body: SingleChildScrollView(
            child: MarkdownMessage(text: partial),
          ),
        ),
      ),
    );
    await tester.pump();
    expect(find.textContaining('正在输出'), findsWidgets);
    expect(find.textContaining('加粗未闭合'), findsWidgets);
    expect(find.textContaining('print(1)'), findsWidgets);
    expect(tester.takeException(), isNull);
  });
}