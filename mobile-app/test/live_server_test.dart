// 集成风格测试：直接打线上服务，验证「登录 → 设备列表 → 下发 echo → SSE 时间线到 done」。
//
// 默认跳过，普通 `flutter test` 保持离线：
//   flutter test --dart-define=LIVE_SERVER=true test/live_server_test.dart
//
// 复用的是 App 里真正在用的网络/解析代码路径（lib/core/api_client.dart +
// sse_parser.dart + models.dart），不是另写一套 HTTP/JSON。
import 'dart:async';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/api_config.dart';
import 'package:mobile_app/core/models.dart';

const bool _viaDefine = bool.fromEnvironment('LIVE_SERVER');

bool get _liveEnabled =>
    _viaDefine || Platform.environment['LIVE_SERVER'] == 'true';

const List<String> _expectedOrder = <String>[
  'status',
  'plan',
  'tool_call',
  'observation',
  'done',
];

/// 在任意深度的 JSON 里找 key 为 `echo` 的值，找不到返回 null。
String? _deepEcho(Object? node) {
  if (node is Map) {
    for (final MapEntry<Object?, Object?> e in node.entries) {
      if (e.key == 'echo') return '${e.value}';
      final String? nested = _deepEcho(e.value);
      if (nested != null) return nested;
    }
    return null;
  }
  if (node is List) {
    for (final Object? item in node) {
      final String? nested = _deepEcho(item);
      if (nested != null) return nested;
    }
  }
  return null;
}

String _deviceLine(DeviceInfo d) =>
    '${d.deviceId} | ${d.displayName} | kind=${d.kind} | ${d.os} | ${d.status}';

void main() {
  group('线上服务 M1 全链路', () {
    test('登录 → 设备列表 → 下发 echo → SSE 时间线到 done', () async {
      // flutter_test 会把 HttpClient 换成返回 400 的假实现，这里恢复真实网络。
      HttpOverrides.global = null;

      final client = ApiClient(baseUrl: ApiConfig.defaultBaseUrl);
      final sw = Stopwatch()..start();
      String ts() => '+${sw.elapsedMilliseconds}ms';

      // 1) 登录
      final LoginResult login = await client.login(
        username: 'admin',
        password: 'admin',
      );
      // ignore: avoid_print
      print('[${ts()}] login ok  user_id=${login.userId}  token_len=${login.token.length}');
      expect(login.token, isNotEmpty, reason: '登录未拿到 token');

      // 2) 设备列表
      final List<DeviceInfo> devices = await client.fetchDevices();
      // ignore: avoid_print
      print('[${ts()}] devices=${devices.length}');
      for (final DeviceInfo d in devices) {
        // ignore: avoid_print
        print('    - ${d.deviceId} | ${d.displayName} | ${d.os} | ${d.status}');
      }
      expect(devices, isNotEmpty, reason: '设备列表为空');

      final List<DeviceInfo> matched = devices
          .where(
            (DeviceInfo d) => '${d.deviceId} ${d.displayName}'
                .toUpperCase()
                .contains('DESKTOP-I64L1VM'),
          )
          .toList(growable: false);
      final DeviceInfo target = matched.isNotEmpty ? matched.first : devices.first;
      // ignore: avoid_print
      print(
        '[${ts()}] target=${target.deviceId}  '
        'desktop-i64l1vm_present=${matched.isNotEmpty}',
      );

      // 3) 下发任务
      const String instruction = 'echo: app-m1-e2e';
      final TaskRecord task = await client.createTask(
        instruction: instruction,
        deviceId: target.deviceId,
      );
      // ignore: avoid_print
      print(
        '[${ts()}] task created  task_id=${task.taskId}  '
        'status=${task.status}  device_id=${task.deviceId}',
      );
      expect(task.taskId, isNotEmpty);

      // 4) 订阅 SSE 事件流（与 TaskDetailPage 相同的 streamTaskEvents）
      final List<TaskEvent> events = <TaskEvent>[];
      final Map<String, int> arrivedAt = <String, int>{};
      String? abortedReason;

      try {
        await for (final TaskEvent event
            in client
                .streamTaskEvents(task.taskId)
                .timeout(const Duration(seconds: 20))) {
          events.add(event);
          arrivedAt[event.event] ??= sw.elapsedMilliseconds;
          // ignore: avoid_print
          print('[${ts()}] frame id=${event.id} event=${event.event} data=${event.data}');
          if (event.isTerminal) {
            break; // done 后停止读取
          }
        }
      } on TimeoutException catch (e) {
        abortedReason = 'SSE 读取超时：$e';
      } catch (e) {
        abortedReason = 'SSE 读取异常：$e';
      }

      // ignore: avoid_print
      print('[${ts()}] stream closed  events=${events.length}  reason=${abortedReason ?? 'done'}');
      expect(abortedReason, isNull, reason: abortedReason ?? '');
      expect(events, isNotEmpty, reason: '没有收到任何 SSE 帧');

      // 5) 五类帧按序到达
      final List<String> order = events.map((TaskEvent e) => e.event).toList();
      // ignore: avoid_print
      print('[${ts()}] event order = $order');

      final List<String> missing = <String>[];
      int previous = -1;
      for (final String name in _expectedOrder) {
        final int index = order.indexOf(name);
        if (index < 0) {
          missing.add(name);
          continue;
        }
        expect(
          index,
          greaterThan(previous),
          reason: '帧顺序错误：$name 出现在 $order',
        );
        previous = index;
      }
      expect(missing, isEmpty, reason: '缺少帧：$missing');

      // 6) done 带 echo 结果
      final TaskEvent done = events.firstWhere(
        (TaskEvent e) => e.event == 'done',
      );
      // ignore: avoid_print
      print('[${ts()}] done payload = ${done.data}');
      final String result = '${done.payload['result']}';
      expect(result, contains('app-m1-e2e'), reason: 'done.result 里没有回显内容');
      expect(done.payload['status']?.toString(), 'completed');
      expect(done.payload['steps_total'], isNotNull);

      // ignore: avoid_print
      print(
        '[${ts()}] PASS  frames=${order.join(',')}  done.status=${done.payload['status']}',
      );
    }, timeout: const Timeout(Duration(minutes: 3)), skip: !_liveEnabled ? '默认跳过（需要 --dart-define=LIVE_SERVER=true）' : false);

    // 云电脑链路验收：设备不写死 ID，按 display_name 选，选不到就明确失败。
    test('选中「云电脑」→ 下发 echo: hello-from-app → done.completed', () async {
      HttpOverrides.global = null;

      const String targetName = '云电脑';
      const String echoText = 'hello-from-app';

      final client = ApiClient(baseUrl: ApiConfig.defaultBaseUrl);
      final sw = Stopwatch()..start();
      String ts() => '+${sw.elapsedMilliseconds}ms';

      final LoginResult login = await client.login(
        username: 'admin',
        password: 'admin',
      );
      // ignore: avoid_print
      print('[${ts()}] login ok  user_id=${login.userId}');
      expect(login.token, isNotEmpty, reason: '登录未拿到 token');

      final List<DeviceInfo> devices = await client.fetchDevices();
      // ignore: avoid_print
      print('[${ts()}] devices=${devices.length}');
      for (final DeviceInfo d in devices) {
        // ignore: avoid_print
        print('    - ${_deviceLine(d)}');
      }

      final List<DeviceInfo> matched = devices
          .where((DeviceInfo d) => d.displayName.trim() == targetName)
          .toList(growable: false);
      // 找不到就失败，并把当时的设备列表打出来，绝不静默跳过或退回到别的设备。
      expect(
        matched,
        isNotEmpty,
        reason: '设备列表里没有 display_name 为「$targetName」的设备：'
            '${devices.map(_deviceLine).join(' / ')}',
      );
      final DeviceInfo target = matched.first;
      // ignore: avoid_print
      print('[${ts()}] target=${_deviceLine(target)}');
      expect(
        target.isOnline,
        isTrue,
        reason: '「$targetName」当前不是 online：${_deviceLine(target)}',
      );

      final TaskRecord task = await client.createTask(
        instruction: 'echo: $echoText',
        deviceId: target.deviceId,
      );
      // ignore: avoid_print
      print(
        '[${ts()}] task created  task_id=${task.taskId}  '
        'status=${task.status}  device_id=${task.deviceId}',
      );
      expect(task.taskId, isNotEmpty);

      final List<TaskEvent> events = <TaskEvent>[];
      String? abortedReason;
      try {
        await for (final TaskEvent event
            in client
                .streamTaskEvents(task.taskId)
                .timeout(const Duration(seconds: 40))) {
          events.add(event);
          // ignore: avoid_print
          print('[${ts()}] frame id=${event.id} event=${event.event} data=${event.data}');
          if (event.isTerminal) break;
        }
      } on TimeoutException catch (e) {
        abortedReason = 'SSE 读取超时：$e';
      } catch (e) {
        abortedReason = 'SSE 读取异常：$e';
      }
      // ignore: avoid_print
      print('[${ts()}] stream closed  events=${events.length}  '
          'reason=${abortedReason ?? 'done'}');
      expect(abortedReason, isNull, reason: abortedReason ?? '');

      final List<String> order = events.map((TaskEvent e) => e.event).toList();
      // ignore: avoid_print
      print('[${ts()}] event order = $order');

      // 断言 1：done.status = completed
      final List<TaskEvent> doneList =
          events.where((TaskEvent e) => e.event == 'done').toList(growable: false);
      expect(doneList, hasLength(1), reason: 'done 帧数量不对：$order');
      final TaskEvent done = doneList.single;
      // ignore: avoid_print
      print('[${ts()}] done payload = ${done.data}');
      expect(done.payload['status']?.toString(), 'completed');

      // 断言 2：result 里的 echo 值 = hello-from-app
      final String? echo = _deepEcho(done.payload['result']);
      // ignore: avoid_print
      print('[${ts()}] done.result.echo = $echo');
      expect(echo, echoText, reason: 'done.result 里的 echo 不是 $echoText');

      // 断言 3：事件序列里出现 plan 与 observation，且 plan 在 observation 之前
      final int planAt = order.indexOf('plan');
      final int obsAt = order.indexOf('observation');
      expect(planAt, greaterThanOrEqualTo(0), reason: '缺 plan 帧：$order');
      expect(obsAt, greaterThanOrEqualTo(0), reason: '缺 observation 帧：$order');
      expect(planAt, lessThan(obsAt), reason: 'plan 应早于 observation：$order');

      // ignore: avoid_print
      print('[${ts()}] PASS device=${target.displayName}  frames=${order.join(',')}  '
          'done.status=${done.payload['status']}  echo=$echo');
    }, timeout: const Timeout(Duration(minutes: 3)), skip: !_liveEnabled ? '默认跳过（需要 --dart-define=LIVE_SERVER=true）' : false);
  });
}
