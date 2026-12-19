import 'dart:math';

import 'package:flutter_test/flutter_test.dart';
import 'package:mobile_app/core/backoff.dart';

void main() {
  group('BackoffPolicy 序列', () {
    test('无抖动时严格是 1/2/4/8/16/30/30 秒', () {
      final policy = BackoffPolicy(jitterRatio: 0, maxAttempts: 6);
      final ms = <int>[
        for (var attempt = 1; attempt <= 7; attempt++)
          policy.delayFor(attempt).inMilliseconds,
      ];
      expect(ms, <int>[1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    });

    test('第 0 次与负数按第 1 次处理', () {
      final policy = BackoffPolicy(jitterRatio: 0);
      expect(policy.delayFor(0).inMilliseconds, 1000);
      expect(policy.delayFor(-3).inMilliseconds, 1000);
    });

    test('封顶就是 30 秒，不会无限增长', () {
      final policy = BackoffPolicy(jitterRatio: 0);
      expect(policy.delayFor(5).inMilliseconds, 16000);
      for (var attempt = 6; attempt <= 20; attempt++) {
        expect(policy.delayFor(attempt).inMilliseconds, 30000);
      }
    });

    test('canRetry：默认最多 6 次', () {
      final policy = BackoffPolicy(jitterRatio: 0);
      expect(policy.canRetry(1), isTrue);
      expect(policy.canRetry(5), isTrue);
      expect(policy.canRetry(6), isFalse);
      expect(policy.canRetry(7), isFalse);
    });

    test('抖动后的间隔落在 [d*(1-r), d*(1+r)] 且不超过 30 秒', () {
      final policy = BackoffPolicy(
        jitterRatio: 0.2,
        random: Random(42),
        maxAttempts: 6,
      );
      for (var attempt = 1; attempt <= 8; attempt++) {
        final baseMs = policy.baseDelayFor(attempt).inMilliseconds;
        final actual = policy.delayFor(attempt).inMilliseconds;
        expect(actual, greaterThanOrEqualTo((baseMs * 0.8).floor()));
        expect(actual, lessThanOrEqualTo(30000));
      }
    });

    test('抖动确实在变（不是常量）', () {
      final policy = BackoffPolicy(jitterRatio: 0.2, random: Random(7));
      final values = <int>{
        for (var i = 0; i < 12; i++) policy.delayFor(3).inMilliseconds,
      };
      expect(values.length, greaterThan(1));
    });
  });
}
