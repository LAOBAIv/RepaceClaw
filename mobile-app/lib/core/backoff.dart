import 'dart:math';

/// 指数退避：1s → 2s → 4s → 8s → 16s → 30s（封顶），带 ±jitter。
///
/// 测试里可以把 [jitterRatio] 设成 0，得到确定的序列。
class BackoffPolicy {
  BackoffPolicy({
    this.base = const Duration(seconds: 1),
    this.cap = const Duration(seconds: 30),
    this.jitterRatio = 0.2,
    this.maxAttempts = 6,
    Random? random,
  }) : _random = random ?? Random();

  /// 第 1 次重试的基准间隔。
  final Duration base;

  /// 间隔上限，超过即封顶。
  final Duration cap;

  /// 抖动比例：实际间隔落在 [d*(1-r), d*(1+r)]，且不超过 cap。
  final double jitterRatio;

  /// 最多重试几次，超过就停手（改由用户手动重连）。
  final int maxAttempts;

  final Random _random;

  /// 第 [attempt] 次重试（从 1 开始）的基准间隔，不带抖动。
  Duration baseDelayFor(int attempt) {
    final safeAttempt = attempt < 1 ? 1 : attempt;
    var millis = base.inMilliseconds * (1 << (safeAttempt - 1));
    if (millis > cap.inMilliseconds) {
      millis = cap.inMilliseconds;
    }
    // 防止 int 位移溢出
    if (millis <= 0) {
      millis = cap.inMilliseconds;
    }
    return Duration(milliseconds: millis);
  }

  /// 第 [attempt] 次重试实际使用的间隔（含抖动，且不超过 [cap]）。
  Duration delayFor(int attempt) {
    final baseMs = baseDelayFor(attempt).inMilliseconds;
    if (jitterRatio <= 0) {
      return Duration(milliseconds: baseMs);
    }
    final delta = baseMs * jitterRatio;
    final jittered = baseMs + (_random.nextDouble() * 2 - 1) * delta;
    final bounded = jittered.clamp(0, cap.inMilliseconds.toDouble());
    return Duration(milliseconds: bounded.round());
  }

  bool canRetry(int attempt) => attempt < maxAttempts;
}
