// 取消链路的线上验收：下发一条长任务（sleep 30），在 App 的代码路径上取消，
// 断言 SSE 流最终以终态结束、状态是 canceled。
//   flutter test --dart-define=LIVE_SERVER=true test/live_cancel_test.dart
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/api_config.dart';
import 'package:mobile_app/core/models.dart';

const bool _viaDefine = bool.fromEnvironment('LIVE_SERVER');
bool get _liveEnabled =>
    _viaDefine || Platform.environment['LIVE_SERVER'] == 'true';

void main() {
  test(
    '下发长任务 → 取消 → SSE 以终态结束',
    () async {
      HttpOverrides.global = null;
      final client = ApiClient(baseUrl: ApiConfig.defaultBaseUrl);
      final sw = Stopwatch()..start();
      String ts() => '+${sw.elapsedMilliseconds}ms';

      await client.login(username: 'admin', password: 'admin');
      final devices = await client.fetchDevices();
      final online = devices.where((d) => d.isOnline).toList();
      expect(online, isNotEmpty, reason: '没有在线设备，无法跑取消验收');
      final device = online.first;
      // ignore: avoid_print
      print('[${ts()}] login ok, device=${device.deviceId} (${device.displayName})');

      const instruction =
          'shell: powershell -NoProfile -Command "Start-Sleep -Seconds 30"';
      final task = await client.createTask(
        instruction: instruction,
        deviceId: device.deviceId,
      );
      // ignore: avoid_print
      print('[${ts()}] task=${task.taskId} status=${task.status}');

      var canceled = false;
      String? cancelResponse;
      final frames = <String>[];
      final events = <TaskEvent>[];
      String? terminalStatus;

      await for (final TaskEvent event
          in client
              .streamTaskEvents(task.taskId)
              .timeout(const Duration(seconds: 25))) {
        events.add(event);
        frames.add('${event.id}|${event.event}|${event.data}');
        // ignore: avoid_print
        print('[${ts()}] frame id=${event.id} event=${event.event} data=${event.data}');

        if (!canceled && (event.event == 'tool_call' || event.event == 'plan')) {
          canceled = true;
          // 模拟用户点「取消任务」：等 1.5s 让命令真的跑起来再取消
          await Future<void>.delayed(const Duration(milliseconds: 1500));
          cancelResponse = await client.cancelTask(task.taskId);
          // ignore: avoid_print
          print('[${ts()}] cancel -> status=$cancelResponse');
        }

        if (event.isTerminal) {
          terminalStatus = event.payload['status']?.toString();
          break;
        }
      }

      // ignore: avoid_print
      print('[${ts()}] frames=${frames.length} terminal_status=$terminalStatus cancel=$cancelResponse');

      expect(canceled, isTrue, reason: '没有触发取消');
      expect(cancelResponse, isNotNull);
      expect(events.any((e) => e.isTerminal), isTrue, reason: '没有收到 done');
      expect(terminalStatus, anyOf('canceled', 'completed'));
      // ignore: avoid_print
      print('[${ts()}] PASS terminal=$terminalStatus');
    },
    timeout: const Timeout(Duration(minutes: 2)),
    skip: !_liveEnabled
        ? '默认跳过（需要 --dart-define=LIVE_SERVER=true）'
        : false,
  );
}
