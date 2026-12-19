import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_streams.dart';

/// 可推流的假客户端：每条任务一个 StreamController，测试自己决定什么时候推事件。
class _PushClient extends ApiClient {
  _PushClient() : super(baseUrl: 'https://example.test');

  final Map<String, StreamController<TaskEvent>> controllers =
      <String, StreamController<TaskEvent>>{};

  /// 每次订阅的 taskId 与断点位置，用来验证断线重连。
  final List<String> openedTasks = <String>[];
  final List<String?> openedLastIds = <String?>[];

  int get openCount => openedTasks.length;

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) {
    openedTasks.add(taskId);
    openedLastIds.add(lastEventId);
    final StreamController<TaskEvent> controller =
        StreamController<TaskEvent>();
    controllers[taskId] = controller;
    cancelToken?.whenCancel.then((_) {
      if (!controller.isClosed) {
        controller.close();
      }
    });
    return controller.stream;
  }

  void push(String taskId, TaskEvent event) {
    controllers[taskId]?.add(event);
  }

  void drop(String taskId) {
    controllers[taskId]?.addError(StateError('socket closed'));
  }
}

TaskEvent _event(String id, String name) =>
    TaskEvent(id: id, event: name, data: '{}');

void main() {
  late _PushClient client;
  late SessionStreamHub hub;
  late List<String> notified;

  setUp(() {
    client = _PushClient();
    notified = <String>[];
    hub = SessionStreamHub(
      client: client,
      onEvent: (String sessionId, TaskEvent event) => notified.add(sessionId),
    );
  });

  tearDown(() async {
    await hub.disposeAll();
  });

  test('两会话同时 running，各自缓冲互不覆盖', () async {
    hub.open('s-main', 'task-main');
    hub.open('s-sub', 'task-sub');

    expect(hub.isRunning('s-main'), isTrue);
    expect(hub.isRunning('s-sub'), isTrue);
    expect(hub.runningCount, 2);

    client.push('task-main', _event('1', 'observation'));
    client.push('task-sub', _event('1', 'plan'));
    client.push('task-sub', _event('2', 'observation'));
    await Future<void>.delayed(const Duration(milliseconds: 30));

    expect(hub.eventsOf('s-main').length, 1);
    expect(hub.eventsOf('s-sub').length, 2);
    expect(notified.where((String id) => id == 's-main').length, 1);
    expect(notified.where((String id) => id == 's-sub').length, 2);
  });

  test('停一个会话不影响另一个会话', () async {
    hub.open('s-a', 'task-a');
    hub.open('s-b', 'task-b');

    hub.stop('s-a');
    expect(hub.isRunning('s-a'), isFalse);
    expect(hub.isRunning('s-b'), isTrue);
    expect(hub.runningCount, 1);

    // a 已断，b 仍在收事件
    client.push('task-b', _event('9', 'observation'));
    await Future<void>.delayed(const Duration(milliseconds: 30));
    expect(hub.eventsOf('s-b').length, 1);
    // a 的清理标记没有被 b 牵连
    expect(hub.stoppedSessions, <String>['s-a']);
  });

  test('切会话（开另一条流）不中断已有订阅', () async {
    hub.open('s-1', 'task-1');
    client.push('task-1', _event('1', 'plan'));
    await Future<void>.delayed(const Duration(milliseconds: 20));

    // 模拟用户切到另一条会话
    hub.open('s-2', 'task-2');
    expect(client.openedTasks, <String>['task-1', 'task-2']);

    // 切走之后 s-1 还在跑
    client.push('task-1', _event('2', 'observation'));
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(hub.eventsOf('s-1').length, 2);
    expect(hub.eventsOf('s-2'), isEmpty);
    expect(hub.isRunning('s-1'), isTrue);
    expect(hub.isRunning('s-2'), isTrue);
  });

  test('断线重连按会话恢复订阅并带断点，缓冲不丢不重', () async {
    hub.open('s-r', 'task-r');
    client.push('task-r', _event('1', 'plan'));
    await Future<void>.delayed(const Duration(milliseconds: 20));

    client.drop('task-r');
    await Future<void>.delayed(const Duration(milliseconds: 400));

    expect(client.openCount, 2);
    expect(client.openedTasks.last, 'task-r');
    // 断点：第二条连接带上了 Last-Event-ID
    expect(client.openedLastIds.last, '1');
    // 缓冲保留，不重复渲染已收到的事件
    expect(hub.eventsOf('s-r').length, 1);

    client.push('task-r', _event('2', 'observation'));
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(hub.eventsOf('s-r').length, 2);
  });

  test('已完成会话断线后不再重连', () async {
    hub.open('s-d', 'task-d');
    client.push('task-d', _event('1', 'done'));
    await Future<void>.delayed(const Duration(milliseconds: 20));

    expect(hub.statusOf('s-d'), 'done');
    client.drop('task-d');
    await Future<void>.delayed(const Duration(milliseconds: 400));
    expect(client.openCount, 1);
  });

  test('两会话并发实测时间线：停掉 A 后 B 继续收事件', () async {
    final List<String> timeline = <String>[];
    final DateTime t0 = DateTime.now();
    String stamp() =>
        '+${DateTime.now().difference(t0).inMilliseconds}ms';

    final SessionStreamHub traced = SessionStreamHub(
      client: client,
      onEvent: (String sessionId, TaskEvent event) {
        timeline.add('${stamp()} $sessionId <- ${event.event}#${event.id}');
      },
    );

    traced.open('A', 'task-A');
    traced.open('B', 'task-B');
    timeline.add('${stamp()} open A+B，runningCount=${traced.runningCount}');

    client.push('task-A', _event('1', 'plan'));
    client.push('task-B', _event('1', 'plan'));
    await Future<void>.delayed(const Duration(milliseconds: 20));
    client.push('task-A', _event('2', 'observation'));
    client.push('task-B', _event('2', 'observation'));
    await Future<void>.delayed(const Duration(milliseconds: 20));

    traced.stop('A');
    timeline.add('${stamp()} stop A，runningCount=${traced.runningCount}');

    client.push('task-B', _event('3', 'tool_call'));
    await Future<void>.delayed(const Duration(milliseconds: 20));
    client.push('task-B', _event('4', 'done'));
    await Future<void>.delayed(const Duration(milliseconds: 20));

    timeline.add(
      '${stamp()} buffers A=${traced.eventsOf('A').length} '
      'B=${traced.eventsOf('B').length} '
      'status A=${traced.statusOf('A')} B=${traced.statusOf('B')}',
    );
    for (final String line in timeline) {
      // 时间线打印到日志，报告直接引用
      // ignore: avoid_print
      print('TIMELINE $line');
    }

    // A 停得比 B 早；A 之后的 B 事件照收，A 缓冲停在 2 条
    expect(traced.eventsOf('A').length, 2);
    expect(traced.eventsOf('B').length, 4);
    expect(traced.statusOf('B'), 'done');
    expect(traced.statusOf('A'), 'canceled');

    await traced.disposeAll();
  });
}
