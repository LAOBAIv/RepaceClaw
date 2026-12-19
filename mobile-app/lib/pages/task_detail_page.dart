import 'dart:async';

import 'package:dio/dio.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api_client.dart';
import '../core/backoff.dart';
import '../core/models.dart';
import '../widgets/connection_banner.dart';
import '../widgets/event_timeline.dart';

/// 任务详情：订阅 `GET /api/v1/tasks/{id}/events`，逐条渲染事件，
/// 收到 `done` 即停止读取；底部提供取消任务按钮。
class TaskDetailPage extends StatefulWidget {
  const TaskDetailPage({super.key, required this.client, required this.task});

  final ApiClient client;
  final TaskRecord task;

  @override
  State<TaskDetailPage> createState() => _TaskDetailPageState();
}

class _TaskDetailPageState extends State<TaskDetailPage> {
  final List<TaskEvent> _events = <TaskEvent>[];
  final ScrollController _scroll = ScrollController();

  StreamSubscription<TaskEvent>? _subscription;
  CancelToken? _cancelToken;
  late String _status = widget.task.status;
  bool _done = false;
  bool _canceling = false;
  String? _error;

  /// 连接状态：连接中 / 在线 / 重连中（带次数）/ 离线。
  StreamConnection _connection = StreamConnection.connecting;
  int _attempt = 0;

  /// 指数退避：1/2/4/8/16/30 秒（封顶）+ 抖动。
  final BackoffPolicy _backoff = BackoffPolicy();
  Timer? _retryTimer;
  Duration? _nextRetryDelay;

  @override
  void initState() {
    super.initState();
    _connect();
  }

  @override
  void dispose() {
    _retryTimer?.cancel();
    _subscription?.cancel();
    _cancelToken?.cancel('页面关闭');
    _scroll.dispose();
    super.dispose();
  }

  void _connect({String? lastEventId}) {
    _subscription?.cancel();
    final token = CancelToken();
    _cancelToken = token;
    _error = null;
    _connection = _attempt == 0
        ? StreamConnection.connecting
        : StreamConnection.reconnecting;

    _subscription = widget.client
        .streamTaskEvents(
          widget.task.taskId,
          lastEventId: lastEventId,
          cancelToken: token,
        )
        .listen(
          (event) {
            if (!mounted) {
              return;
            }
            setState(() {
              _events.add(event);
              _connection = StreamConnection.online;
              final status = event.payload['status'];
              if (status is String && status.isNotEmpty) {
                _status = status;
              }
              if (event.isTerminal) {
                _done = true;
              }
            });
            _scrollToBottom();
          },
          onError: (Object error) {
            if (!mounted) {
              return;
            }
            setState(() {
              _connection = StreamConnection.offline;
              _error = error is DioException
                  ? (error.message ?? error.toString())
                  : error.toString();
            });
            _scheduleRetry();
          },
          onDone: () {
            if (!mounted) {
              return;
            }
            setState(() {
              // 没等到 done 就被服务端关流，算离线，允许手动重连。
              if (!_done) {
                _connection = StreamConnection.offline;
                _error ??= '事件流被服务端关闭，但没有收到 done';
              }
            });
            if (!_done) {
              _scheduleRetry();
            }
          },
          cancelOnError: true,
        );
  }

  void _scrollToBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!_scroll.hasClients) {
        return;
      }
      _scroll.animateTo(
        _scroll.position.maxScrollExtent,
        duration: const Duration(milliseconds: 200),
        curve: Curves.easeOut,
      );
    });
  }

  Future<void> _cancelTask() async {
    setState(() => _canceling = true);
    try {
      final status = await widget.client.cancelTask(widget.task.taskId);
      if (!mounted) {
        return;
      }
      setState(() => _status = status);
      _showSnack('已发出取消请求，等待服务端 done 事件');
    } on ApiException catch (e) {
      if (mounted) {
        _showSnack('取消失败：${e.message}');
      }
    } catch (e) {
      if (mounted) {
        _showSnack('取消失败：$e');
      }
    } finally {
      if (mounted) {
        setState(() => _canceling = false);
      }
    }
  }

  void _showSnack(String text) {
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(text)));
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final statusColor = _statusColor(_status, theme);
    return Scaffold(
      appBar: AppBar(
        title: const Text('任务详情'),
        actions: [
          IconButton(
            tooltip: '重新订阅',
            onPressed: _done ? null : _reconnect,
            icon: const Icon(Icons.refresh),
          ),
        ],
      ),
      body: Column(
        children: [
          Container(
            width: double.infinity,
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 14),
            color: theme.colorScheme.surfaceContainerHighest.withValues(
              alpha: 0.35,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        widget.task.taskId,
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: theme.colorScheme.onSurfaceVariant,
                        ),
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    _Chip(label: _status, color: statusColor),
                  ],
                ),
                const SizedBox(height: 8),
                Text(
                  widget.task.instruction ?? '（未回传指令文本）',
                  style: theme.textTheme.bodyMedium,
                ),
                const SizedBox(height: 6),
                Text(
                  '事件 ${_events.length} 条 · ${_streamLabel()}',
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ),
              ],
            ),
          ),
          if (!_done)
            ConnectionBanner(
              state: _connection,
              attempt: _attempt,
              message: _connection == StreamConnection.reconnecting &&
                      _nextRetryDelay != null
                  ? '${_error ?? '事件流中断'}；'
                        '${_nextRetryDelay!.inMilliseconds}ms 后自动重连'
                  : _error,
              onReconnect: _reconnect,
            ),
          Expanded(
            child: EventTimeline(events: _events, controller: _scroll),
          ),
          SafeArea(
            top: false,
            child: Container(
              padding: const EdgeInsets.fromLTRB(16, 10, 16, 12),
              decoration: BoxDecoration(
                color: theme.colorScheme.surfaceContainerHighest.withValues(
                  alpha: 0.35,
                ),
                border: Border(
                  top: BorderSide(
                    color: theme.colorScheme.outlineVariant.withValues(
                      alpha: 0.3,
                    ),
                  ),
                ),
              ),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      _done
                          ? 'done 已到达，已停止读取事件流'
                          : '保持连接中，服务端每 15 秒发一次 keepalive',
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: theme.colorScheme.onSurfaceVariant,
                      ),
                    ),
                  ),
                  const SizedBox(width: 12),
                  FilledButton.tonalIcon(
                    onPressed: (_done || _canceling) ? null : _confirmCancel,
                    icon: Icon(
                      _done ? Icons.check : Icons.cancel_outlined,
                      size: 18,
                    ),
                    label: Text(
                      _done
                          ? '已结束'
                          : (_canceling ? '取消中…' : '取消任务'),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  /// 断线后按指数退避自动重连；次数用尽就停手，等用户手动点重连。
  void _scheduleRetry() {
    _retryTimer?.cancel();
    final next = _attempt + 1;
    if (!_backoff.canRetry(next)) {
      setState(() {
        _connection = StreamConnection.offline;
        _nextRetryDelay = null;
      });
      return;
    }
    final delay = _backoff.delayFor(next);
    setState(() {
      _connection = StreamConnection.reconnecting;
      _nextRetryDelay = delay;
    });
    _retryTimer = Timer(delay, () {
      if (!mounted) {
        return;
      }
      _attempt = next;
      _connect(lastEventId: _events.isEmpty ? null : _events.last.id);
    });
  }

  void _reconnect() {
    // 手动重连：清掉退避计时与计数，立刻重试
    _retryTimer?.cancel();
    _nextRetryDelay = null;
    final lastId = _events.isEmpty ? null : _events.last.id;
    setState(() {
      _attempt = 0;
      _error = null;
    });
    _connect(lastEventId: lastId);
  }

  Future<void> _confirmCancel() async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('取消这个任务？'),
        content: const Text('会向服务端发送取消请求，已经执行的步骤不会回滚。'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('继续等待'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('确认取消'),
          ),
        ],
      ),
    );
    if (confirmed == true) {
      await _cancelTask();
    }
  }

  String _streamLabel() {
    if (_done) {
      return '已完成，停止读取';
    }
    switch (_connection) {
      case StreamConnection.connecting:
        return '连接中';
      case StreamConnection.online:
        return '在线';
      case StreamConnection.reconnecting:
        return '重连中（第 $_attempt 次）';
      case StreamConnection.offline:
        return '离线';
    }
  }

  Color _statusColor(String status, ThemeData theme) {
    switch (status) {
      case 'completed':
        return const Color(0xFF43D17A);
      case 'failed':
        return const Color(0xFFFF6B6B);
      case 'canceled':
        return const Color(0xFFFFB648);
      case 'working':
        return const Color(0xFF5AA9FF);
      default:
        return theme.colorScheme.onSurfaceVariant;
    }
  }
}

class _Chip extends StatelessWidget {
  const _Chip({required this.label, required this.color});

  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.15),
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: color.withValues(alpha: 0.4)),
      ),
      child: Text(
        label,
        style: TextStyle(fontSize: 12, color: color, fontWeight: FontWeight.w600),
      ),
    );
  }
}
