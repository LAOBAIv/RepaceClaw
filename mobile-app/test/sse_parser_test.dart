import 'package:flutter_test/flutter_test.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/sse_parser.dart';

/// 一段贴近真实服务端的原始帧：以 `: keepalive` 注释开头，
/// 中间夹一次 keepalive，共 4 个事件，每个事件都带 id 和 event。
const String rawStream = ': keepalive\n'
    '\n'
    'id: 1\n'
    'event: plan\n'
    'data: {"device_id":"d1","steps":[{"step":1,"tool":"echo",'
    '"args":{"text":"hi"}}],"total":1}\n'
    '\n'
    'id: 2\n'
    'event: tool_call\n'
    'data: {"step":1,"tool":"echo","args":{"text":"hi"},"attempt":1}\n'
    '\n'
    ': keepalive\n'
    '\n'
    'id: 3\n'
    'event: observation\n'
    'data: {"step":1,"status":"ok","data":{"echo":"hi"},"elapsed_ms":12}\n'
    '\n'
    'id: 4\n'
    'event: done\n'
    'data: {"status":"completed","steps_total":1,"steps_done":1,'
    '"result":{"echo":"hi"},"ended_at":"2026-12-13T13:00:05+08:00"}\n'
    '\n';

List<SseFrame> parseAll(List<String> chunks) {
  final parser = SseParser();
  final frames = <SseFrame>[];
  for (final chunk in chunks) {
    frames.addAll(parser.addChunk(chunk));
  }
  frames.addAll(parser.flush());
  return frames;
}

void main() {
  group('SseParser 基本解析', () {
    test('keepalive 注释帧被忽略，4 个事件按序解析出 id/event/data', () {
      final frames = parseAll(<String>[rawStream]);

      expect(frames.length, 4, reason: 'keepalive 不应产生事件');
      expect(
        frames.map((f) => f.id).toList(),
        <String>['1', '2', '3', '4'],
      );
      expect(
        frames.map((f) => f.event).toList(),
        <String>['plan', 'tool_call', 'observation', 'done'],
      );
      expect(frames.first.data, contains('"device_id":"d1"'));
      expect(frames.last.data, contains('"steps_total":1'));
    });

    test('解析器记录 lastEventId，可用于断线续传', () {
      final parser = SseParser();
      parser.addChunk(rawStream);
      expect(parser.lastEventId, '4');
    });

    test('data 里的 JSON 能被解成 payload', () {
      final frames = parseAll(<String>[rawStream]);
      final plan = TaskEvent.fromFrame(frames[0]);
      expect(plan.payload['device_id'], 'd1');
      expect(plan.payload['total'], 1);
      expect(plan.isTerminal, isFalse);

      final done = TaskEvent.fromFrame(frames[3]);
      expect(done.payload['status'], 'completed');
      expect(done.payload['steps_done'], 1);
      expect(done.isTerminal, isTrue);
    });
  });

  group('SseParser 分片鲁棒性', () {
    test('逐字符喂入与整体喂入结果一致', () {
      final byChar = parseAll(rawStream.split(''));
      final whole = parseAll(<String>[rawStream]);

      expect(byChar.length, whole.length);
      for (var i = 0; i < whole.length; i++) {
        expect(byChar[i].id, whole[i].id);
        expect(byChar[i].event, whole[i].event);
        expect(byChar[i].data, whole[i].data);
      }
    });

    test('在任意位置切成两段，解析结果都一致', () {
      final expected = parseAll(<String>[rawStream]);
      expect(expected.length, 4);

      for (var split = 1; split < rawStream.length; split++) {
        final frames = parseAll(<String>[
          rawStream.substring(0, split),
          rawStream.substring(split),
        ]);
        expect(
          frames.length,
          expected.length,
          reason: 'split=$split 时事件数不一致',
        );
        for (var i = 0; i < expected.length; i++) {
          expect(frames[i].id, expected[i].id, reason: 'split=$split #$i id');
          expect(
            frames[i].event,
            expected[i].event,
            reason: 'split=$split #$i event',
          );
          expect(
            frames[i].data,
            expected[i].data,
            reason: 'split=$split #$i data',
          );
        }
      }
    });

    test(r'分片切在 \r\n 中间（\r 与 \n 分属两个 chunk）', () {
      final chunks = <String>[
        'id: 7\r',
        '\nevent: status\r',
        '\ndata: {"status":"working"}\r',
        '\n\r',
        '\n',
      ];
      final frames = parseAll(chunks);
      expect(frames.length, 1);
      expect(frames.single.id, '7');
      expect(frames.single.event, 'status');
      expect(frames.single.data, '{"status":"working"}');
    });

    test('CRLF 与纯 CR 换行都能识别', () {
      final crlf = parseAll(<String>[
        'id: 1\r\nevent: plan\r\ndata: a\r\n\r\n',
      ]);
      final cr = parseAll(<String>['id: 1\revent: plan\rdata: a\r\r']);
      expect(crlf.length, 1);
      expect(cr.length, 1);
      expect(cr.single.event, 'plan');
    });
  });

  group('SseParser 边界情况', () {
    test('多行 data 用换行拼接', () {
      final frames = parseAll(<String>[
        'id: 9\nevent: observation\ndata: first\ndata: second\n\n',
      ]);
      expect(frames.length, 1);
      expect(frames.single.data, 'first\nsecond');
    });

    test('流结束但没有空行收尾时，flush 能吐出残留事件', () {
      final parser = SseParser();
      final frames = parser.addChunk(
        'id: 5\nevent: done\ndata: {"status":"completed"}',
      );
      expect(frames, isEmpty, reason: '没有空行时事件尚未结束');
      final flushed = parser.flush();
      expect(flushed.length, 1);
      expect(flushed.single.event, 'done');
      expect(TaskEvent.fromFrame(flushed.single).isTerminal, isTrue);
    });

    test('只有 keepalive 时不产生任何事件', () {
      final frames = parseAll(<String>[': keepalive\n\n: keepalive\n\n']);
      expect(frames, isEmpty);
    });

    test('没有 event 字段时默认 message，且未带 id 的帧沿用上一个 id', () {
      final frames = parseAll(<String>[
        'id: 11\ndata: one\n\n',
        'data: two\n\n',
      ]);
      expect(frames.length, 2);
      expect(frames[0].event, 'message');
      expect(frames[1].event, 'message');
      expect(frames[1].id, '11');
    });

    test('data 不是 JSON 时 payload 退化为 raw 字段', () {
      final frame = const SseFrame(id: '1', event: 'status', data: 'plain');
      final event = TaskEvent.fromFrame(frame);
      expect(event.payload['raw'], 'plain');
    });
  });
}
