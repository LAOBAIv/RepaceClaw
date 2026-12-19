import 'dart:async';

import 'package:dio/dio.dart';

import '../core/api_client.dart';
import '../core/models.dart';

/// 一条会话的事件流：缓冲、订阅、断点续传位置、运行状态都在这里。
///
/// 多会话并发执行的关键是「按会话隔离」：每条会话一个 [SessionStream]，
/// 切会话只切视图，不动别人的订阅。
class SessionStream {
  SessionStream({required this.sessionId, required this.taskId});

  final String sessionId;
  String taskId;

  final List<TaskEvent> buffer = <TaskEvent>[];

  StreamSubscription<TaskEvent>? sub;
  CancelToken? token;

  /// 断线重连时的断点，避免把已经渲染过的事件再打一遍。
  String? lastEventId;

  int attempt = 0;

  /// 主动停止（点停止或页面销毁）后不再重连。
  bool stopped = false;

  /// 已经排了一次重连（延迟等待中），避免 onError / onDone 重复触发排两次。
  bool reconnecting = false;

  /// 重连等待计时器：停止 / 收尾 / 页面销毁时要取消，不留悬挂定时器。
  Timer? retryTimer;

  /// running / done / failed / canceled；null 表示还没开始。
  String? status;

  bool get isRunning => status == 'running';
}

/// 会话流管理器：同一连接上按 task_id + session_id 分发，每个会话独立缓冲。
class SessionStreamHub {
  SessionStreamHub({
    required this.client,
    required this.onEvent,
    this.maxRetry = 3,
  });

  final ApiClient client;

  /// 收到事件后回调页面刷新（sessionId + event）。
  final void Function(String sessionId, TaskEvent event) onEvent;

  final int maxRetry;

  final Map<String, SessionStream> _streams = <String, SessionStream>{};

  /// 最近一次事件时间，供报告与调试看时间线。
  final Map<String, DateTime> _lastEventAt = <String, DateTime>{};

  bool _disposed = false;

  SessionStream? streamOf(String sessionId) => _streams[sessionId];

  List<TaskEvent> eventsOf(String sessionId) =>
      _streams[sessionId]?.buffer ?? const <TaskEvent>[];

  String? statusOf(String sessionId) => _streams[sessionId]?.status;

  bool isRunning(String sessionId) => _streams[sessionId]?.isRunning ?? false;

  /// 当前同时运行的会话数（报告里的并发证据）。
  int get runningCount =>
      _streams.values.where((SessionStream s) => s.isRunning).length;

  DateTime? lastEventAt(String sessionId) => _lastEventAt[sessionId];

  /// 已被主动停止的会话（诊断与测试用）。
  List<String> get stoppedSessions => _streams.values
      .where((SessionStream s) => s.stopped)
      .map((SessionStream s) => s.sessionId)
      .toList();

  /// 打开（或复用）某条会话的事件流。同一会话同一任务重复调用是幂等的；
  /// 同一会话换了任务会替换旧订阅，其它会话的订阅完全不受影响。
  void open(String sessionId, String taskId) {
    if (_disposed) {
      return;
    }
    final SessionStream? prev = _streams[sessionId];
    final bool sameTask = prev != null && prev.taskId == taskId;
    if (prev != null && sameTask && !prev.stopped && prev.sub != null) {
      // 已经在跑：复用，绝不重开
      return;
    }
    if (prev != null) {
      prev.stopped = true;
      prev.retryTimer?.cancel();
      prev.retryTimer = null;
      prev.sub?.cancel();
      prev.token?.cancel('换任务');
    }
    final SessionStream stream = SessionStream(
      sessionId: sessionId,
      taskId: taskId,
    );
    stream.status = 'running';
    stream.attempt = sameTask ? prev.attempt : 0;
    stream.lastEventId = sameTask ? prev.lastEventId : null;
    _streams[sessionId] = stream;
    _listen(stream);
  }

  void _listen(SessionStream stream) {
    if (_disposed || stream.stopped) {
      return;
    }
    stream.reconnecting = false;
    final CancelToken token = CancelToken();
    stream.token = token;
    stream.sub = client
        .streamTaskEvents(
          stream.taskId,
          lastEventId: stream.lastEventId,
          cancelToken: token,
        )
        .listen(
          (TaskEvent event) {
            if (_disposed) {
              return;
            }
            stream.buffer.add(event);
            stream.lastEventId = event.id ?? stream.lastEventId;
            _lastEventAt[stream.sessionId] = DateTime.now();
            switch (event.event) {
              case 'done':
                stream.status = 'done';
                break;
              case 'error':
                stream.status = 'failed';
                break;
              default:
                stream.status = 'running';
            }
            onEvent(stream.sessionId, event);
          },
          onError: (Object _) => _reconnect(stream),
          onDone: () {
            stream.sub = null;
            // 服务端关流：收到 done / error（或被主动停止）才算正常收尾；
            // 状态仍是 running 说明是异常断流（没等到 done），按断线重连续传，
            // 否则会话会永久停在「进行中」、发送键永久是停止方块。
            if (!_disposed &&
                !stream.stopped &&
                _streams[stream.sessionId] == stream &&
                stream.status == 'running') {
              _reconnect(stream);
            }
          },
          cancelOnError: true,
        );
  }

  /// 断线重连：按会话各自重连，带 lastEventId 续传，已渲染的事件不会重来。
  /// 重试次数用尽置 failed，并通过 [onEvent] 回调页面刷新（会话不再卡 running）。
  void _reconnect(SessionStream stream) {
    if (_disposed || stream.stopped || _streams[stream.sessionId] != stream) {
      return;
    }
    if (stream.status != 'running') {
      return; // done / failed / canceled：终态或被停止，不重连
    }
    if (stream.reconnecting) {
      return; // 已经排过重连，不重复排
    }
    if (stream.attempt >= maxRetry) {
      stream.status = 'failed';
      // 通知页面刷新：合成一条 error 事件，让会话收尾为失败、退出 running。
      onEvent(
        stream.sessionId,
        TaskEvent(
          event: 'error',
          data: '',
          payload: <String, dynamic>{
            'status': 'failed',
            'reason': 'stream_reconnect_exhausted',
            'attempts': stream.attempt,
          },
        ),
      );
      return;
    }
    stream.attempt += 1;
    stream.reconnecting = true;
    stream.sub = null;
    stream.retryTimer?.cancel();
    final int attempt = stream.attempt;
    stream.retryTimer = Timer(Duration(milliseconds: 200 * attempt), () {
      stream.retryTimer = null;
      if (_disposed || stream.stopped || _streams[stream.sessionId] != stream) {
        return;
      }
      stream.reconnecting = false;
      if (stream.status != 'running') {
        return;
      }
      _listen(stream);
    });
  }

  /// 停某条会话：只断这条的订阅，缓冲保留，其它会话继续跑。
  void stop(String sessionId) {
    final SessionStream? stream = _streams[sessionId];
    if (stream == null) {
      return;
    }
    stream.stopped = true;
    stream.status = 'canceled';
    stream.reconnecting = false;
    stream.retryTimer?.cancel();
    stream.retryTimer = null;
    stream.sub?.cancel();
    stream.sub = null;
    stream.token?.cancel('停止');
  }

  /// 标记完成（服务端任务状态已结束、无需再订阅）。
  void markDone(String sessionId, String status) {
    final SessionStream? stream = _streams[sessionId];
    if (stream == null) {
      return;
    }
    stream.status = status;
    if (status != 'running') {
      stream.reconnecting = false;
      stream.retryTimer?.cancel();
      stream.retryTimer = null;
      stream.sub?.cancel();
      stream.sub = null;
    }
  }

  Future<void> disposeAll() async {
    _disposed = true;
    for (final SessionStream stream in _streams.values) {
      stream.stopped = true;
      stream.reconnecting = false;
      stream.retryTimer?.cancel();
      stream.retryTimer = null;
      await stream.sub?.cancel();
      stream.token?.cancel('页面关闭');
    }
    _streams.clear();
  }
}
