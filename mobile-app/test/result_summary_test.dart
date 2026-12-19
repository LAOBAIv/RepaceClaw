import 'package:flutter_test/flutter_test.dart';
import 'package:mobile_app/core/result_summary.dart';

void main() {
  group('summarizeResult', () {
    test('echo 结果压成「回显：…」', () {
      const raw =
          '{"status": "ok", "data": {"echo": "app-m1-e2e"}, "elapsed_ms": 0}';
      expect(summarizeResult(raw), '回显：app-m1-e2e');
    });

    test('Map 形式同样能提炼', () {
      final map = <String, dynamic>{
        'status': 'ok',
        'data': <String, dynamic>{'echo': 'hi'},
      };
      expect(summarizeResult(map), '回显：hi');
    });

    test('stdout 结果压成「输出：…」', () {
      const raw = '{"status":"ok","data":{"stdout":"DESKTOP-I64L1VM\\n","stderr":"","code":0}}';
      expect(summarizeResult(raw), '输出：DESKTOP-I64L1VM');
    });

    test('error 结果压成「失败：…」', () {
      const raw = '{"error": "no_device"}';
      expect(summarizeResult(raw), '失败：no_device');
    });

    test('非 JSON 文本原样返回（超长截断）', () {
      expect(summarizeResult('plain text'), 'plain text');
      expect(summarizeResult('x' * 200).endsWith('…'), isTrue);
    });

    test('解析失败退回原始文本，不抛异常', () {
      expect(summarizeResult('{broken json'), '{broken json');
      expect(summarizeResult(null), '无结果回传');
      expect(summarizeResult('   '), '无结果回传');
    });
  });
}
