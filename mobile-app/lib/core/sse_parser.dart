/// Server-Sent Events（SSE）帧解析。
///
/// 纯 Dart、无 Flutter 依赖，方便单元测试直接喂原始帧字符串。
/// 遵循 WHATWG 的 SSE 规范：
/// * `\n`、`\r\n`、`\r` 都算换行；
/// * 以 `:` 开头的行是注释，服务端每 15 秒发的 `: keepalive` 就属于这种，
///   不产生事件；
/// * 空行表示一个事件结束；
/// * 同一事件里多行 `data:` 用 `\n` 拼接；
/// * `id:` 在事件之间保持（last event id），`event:` 在事件结束后重置。
///
/// 因为网络分片会把一个帧切成两半（甚至切在 `\r\n` 中间），解析器保留
/// 未完成的行缓冲，[addChunk] 可以按任意大小反复调用。
class SseFrame {
  const SseFrame({
    this.id,
    this.event = 'message',
    this.data = '',
    this.retry,
  });

  /// 帧里的 `id:` 字段，即事件序号（断线续传时用）。
  final String? id;

  /// 帧里的 `event:` 字段，缺省是 `message`。
  final String event;

  /// 帧里的 `data:` 字段，多行已用 `\n` 拼接。
  final String data;

  /// 帧里的 `retry:` 字段（毫秒）。
  final int? retry;

  bool get isKeepAlive => false;

  @override
  String toString() => 'SseFrame(id: $id, event: $event, data: $data)';
}

class SseParser {
  final StringBuffer _line = StringBuffer();
  final StringBuffer _data = StringBuffer();

  String? _lastId;
  String? _eventType;
  int? _retry;
  bool _hasData = false;
  bool _pendingCR = false;

  /// 最近一次成功解析到的 `id:`，断线重连时作为 `Last-Event-ID` 回传。
  String? get lastEventId => _lastId;

  /// 追加一段原始文本，返回本次能完整解析出来的帧（可能是 0 个或多个）。
  List<SseFrame> addChunk(String chunk) {
    final frames = <SseFrame>[];
    for (var i = 0; i < chunk.length; i++) {
      final ch = chunk.codeUnitAt(i);
      if (_pendingCR) {
        _pendingCR = false;
        if (ch == _lf) continue; // \r\n 只算一次换行
      }
      if (ch == _cr) {
        _pendingCR = true;
        _endLine(frames);
      } else if (ch == _lf) {
        _endLine(frames);
      } else {
        _line.writeCharCode(ch);
      }
    }
    return frames;
  }

  /// 流结束时调用一次，把没有以空行收尾的残留事件吐出来。
  List<SseFrame> flush() {
    final frames = <SseFrame>[];
    if (_line.isNotEmpty) {
      _endLine(frames);
    }
    _dispatch(frames);
    _pendingCR = false;
    return frames;
  }

  void _endLine(List<SseFrame> frames) {
    final raw = _line.toString();
    _line.clear();

    // 空行 = 事件结束。
    if (raw.isEmpty) {
      _dispatch(frames);
      return;
    }
    // 注释行（含 ": keepalive"）。
    if (raw.startsWith(':')) {
      return;
    }

    var field = raw;
    var value = '';
    final colon = raw.indexOf(':');
    if (colon >= 0) {
      field = raw.substring(0, colon);
      value = raw.substring(colon + 1);
      if (value.startsWith(' ')) {
        value = value.substring(1);
      }
    }

    switch (field) {
      case 'id':
        if (!value.contains('\u0000')) {
          _lastId = value;
        }
        break;
      case 'event':
        _eventType = value;
        break;
      case 'data':
        if (_hasData) {
          _data.write('\n');
        }
        _data.write(value);
        _hasData = true;
        break;
      case 'retry':
        final parsed = int.tryParse(value.trim());
        if (parsed != null) {
          _retry = parsed;
        }
        break;
      default:
        break; // 未知字段按规范忽略
    }
  }

  void _dispatch(List<SseFrame> frames) {
    if (_hasData) {
      final type = _eventType;
      frames.add(
        SseFrame(
          id: _lastId,
          event: (type == null || type.isEmpty) ? 'message' : type,
          data: _data.toString(),
          retry: _retry,
        ),
      );
    }
    _data.clear();
    _hasData = false;
    _eventType = null;
    _retry = null;
  }

  static const int _cr = 0x0D;
  static const int _lf = 0x0A;
}
