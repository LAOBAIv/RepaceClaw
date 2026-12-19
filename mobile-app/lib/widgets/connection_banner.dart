import 'package:material_ui/material_ui.dart';

/// 事件流连接状态。
enum StreamConnection {
  /// 正在建立连接（还没有收到任何帧）。
  connecting,

  /// 已连上，并且在持续收帧。
  online,

  /// 断线后自动重连中，带尝试次数。
  reconnecting,

  /// 已断开且不再自动重试，需要用户手动重连。
  offline,
}

/// 连接状态横幅：connecting / online / reconnecting（含次数）/ offline，
/// 断开时提供「手动重连」入口。
class ConnectionBanner extends StatelessWidget {
  const ConnectionBanner({
    super.key,
    required this.state,
    this.attempt = 0,
    this.message,
    this.onReconnect,
  });

  final StreamConnection state;

  /// reconnecting 时的第几次尝试。
  final int attempt;

  /// 附加说明（错误原因等）。
  final String? message;

  final VoidCallback? onReconnect;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final visual = _visualFor(theme);
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.fromLTRB(14, 10, 14, 0),
      padding: const EdgeInsets.fromLTRB(12, 9, 8, 9),
      decoration: BoxDecoration(
        color: visual.color.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: visual.color.withValues(alpha: 0.35)),
      ),
      child: Row(
        children: [
          _indicator(visual),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  visual.title,
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: visual.color,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                if (visual.subtitle != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 2),
                    child: Text(
                      visual.subtitle!,
                      style: theme.textTheme.labelSmall?.copyWith(
                        color: theme.colorScheme.onSurfaceVariant,
                      ),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
              ],
            ),
          ),
          if (state == StreamConnection.offline && onReconnect != null)
            TextButton(
              onPressed: onReconnect,
              child: const Text('重新连接'),
            ),
        ],
      ),
    );
  }

  Widget _indicator(({Color color, String title, String? subtitle}) visual) {
    if (state == StreamConnection.connecting ||
        state == StreamConnection.reconnecting) {
      return SizedBox(
        width: 14,
        height: 14,
        child: CircularProgressIndicator(
          strokeWidth: 2,
          color: visual.color,
        ),
      );
    }
    return Container(
      width: 10,
      height: 10,
      margin: const EdgeInsets.symmetric(horizontal: 2),
      decoration: BoxDecoration(color: visual.color, shape: BoxShape.circle),
    );
  }

  ({Color color, String title, String? subtitle}) _visualFor(ThemeData theme) {
    switch (state) {
      case StreamConnection.connecting:
        return (
          color: const Color(0xFF5AA9FF),
          title: '连接中…',
          subtitle: message ?? '正在订阅事件流',
        );
      case StreamConnection.online:
        return (
          color: const Color(0xFF43D17A),
          title: '已连接',
          subtitle: message ?? '事件流在线，服务端每 15 秒发一次 keepalive',
        );
      case StreamConnection.reconnecting:
        return (
          color: const Color(0xFFFFB648),
          title: '重连中 · 第 $attempt 次',
          subtitle: message ?? '事件流中断，正在用 Last-Event-ID 续传',
        );
      case StreamConnection.offline:
        return (
          color: theme.colorScheme.error,
          title: '已离线',
          subtitle: message ?? '事件流已断开，可手动重连',
        );
    }
  }
}
