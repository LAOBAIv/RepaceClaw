import 'support/fake_account_defaults.dart';
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/feature_models.dart';
import 'package:mobile_app/core/file_transfer.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/pages/data_library_page.dart';
import 'package:mobile_app/pages/devices_page.dart';
import 'package:mobile_app/pages/plugins_page.dart';
import 'package:mobile_app/pages/schedules_page.dart';
import 'package:mobile_app/pages/workbench_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _FakeClient extends ApiClient with FakeAccountDefaults {
  _FakeClient() : super(token: 't', baseUrl: 'https://example.test');

  List<DeviceInfo> devices = const <DeviceInfo>[
    DeviceInfo(
      deviceId: 'dev-pc',
      displayName: 'DESKTOP-I64L1VM',
      kind: 'pc',
      os: 'windows',
      capabilities: <String>['shell'],
      status: 'online',
      lastSeenAt: '2026-12-16T09:00:00+0800',
    ),
    DeviceInfo(
      deviceId: 'dev-mac',
      displayName: 'MacBook',
      kind: 'pc',
      os: 'macos',
      capabilities: <String>['shell'],
      status: 'offline',
    ),
  ];

  List<SessionNode> sessions = const <SessionNode>[
    SessionNode(
      sessionId: 's-1',
      title: '周报整理',
      status: 'running',
      updatedAt: '2026-12-16T09:30:00+0800',
    ),
    SessionNode(
      sessionId: 's-2',
      title: '竞品访谈',
      status: 'done',
      updatedAt: '2026-12-15T09:30:00+0800',
    ),
  ];

  List<TaskRecord> tasks = const <TaskRecord>[
    TaskRecord(
      taskId: 'task-1',
      sessionId: 's-1',
      status: 'running',
      instruction: '整理周报',
      createdAt: '2026-12-16T09:20:00+0800',
    ),
    TaskRecord(
      taskId: 'task-2',
      sessionId: 's-2',
      status: 'done',
      instruction: '整理访谈',
      createdAt: '2026-12-15T09:20:00+0800',
    ),
  ];

  ModelCatalog catalog = const ModelCatalog(
    defaultId: 'deepseek-chat',
    models: <ModelInfoDetail>[
      ModelInfoDetail(
        id: 'deepseek-chat',
        name: 'DeepSeek Chat',
        isDefault: true,
        enabled: true,
        context: '128k',
        priceIn: 1,
        priceOut: 2,
      ),
    ],
  );

  ModelQuota quota = const ModelQuota(
    used: 40,
    limit: 100,
    unit: 'credits',
    byModel: <ModelQuotaRow>[ModelQuotaRow(id: 'deepseek-chat', used: 40)],
  );

  List<ScheduleInfo> schedules = <ScheduleInfo>[
    const ScheduleInfo(
      id: 'sch-1',
      title: '每日晨报',
      cron: '0 9 * * *',
      prompt: '汇总今日待办',
      deviceId: 'dev-pc',
      enabled: true,
      lastRunAt: '2026-12-16T09:00:00+0800',
      nextRunAt: '2026-12-17T09:00:00+0800',
      lastTaskId: 'task-old',
      lastError: '上次设备离线',
    ),
  ];
  int _nextSchedule = 2;
  bool failSchedules = false;
  String? createdScheduleCron;
  String? createdScheduleTitle;
  String? createdSchedulePrompt;
  String? createdScheduleDevice;
  Map<String, dynamic>? lastSchedulePatch;
  int runCalls = 0;
  int deleteScheduleCalls = 0;

  List<ConnectorInfo> connectors = const <ConnectorInfo>[
    ConnectorInfo(
      id: 'c-github',
      name: 'GitHub',
      version: '1.0',
      kind: 'oauth',
      desc: '仓库与 Issue',
      status: 'enabled',
      raw: <String, dynamic>{
        'id': 'c-github',
        'name': 'GitHub',
        'status': 'enabled',
        'secrets': 'hidden',
      },
    ),
  ];
  bool failConnectors = false;
  String? toggledConnectorId;
  String? toggledConnectorStatus;

  SkillsCatalog skills = const SkillsCatalog(
    skills: <SkillInfo>[
      SkillInfo(
        id: 'skill-weekly',
        name: '周报生成',
        description: '按模板生成周报',
        version: '2.0',
        enabled: true,
        raw: <String, dynamic>{'id': 'skill-weekly', 'name': '周报生成'},
      ),
    ],
  );
  bool failSkills = false;

  List<DataObjectInfo> dataItems = <DataObjectInfo>[
    const DataObjectInfo(
      id: 'd-1',
      title: '访谈纪要',
      kind: 'file',
      visibility: 'private',
      tags: <String>['访谈', '周报'],
      sizeBytes: 2048,
      mime: 'text/plain',
      updatedAt: '2026-12-16T09:00:00+0800',
    ),
    const DataObjectInfo(
      id: 'd-2',
      title: '共享知识',
      kind: 'knowledge',
      visibility: 'dept',
      tags: <String>['知识'],
      sizeBytes: 512,
      mime: 'application/json',
    ),
  ];
  bool failData = false;
  String? lastDataQuery;
  String? lastDataKind;
  PickedUploadFile? uploadToReturn;
  Map<String, dynamic>? lastPatchData;
  int deleteDataCalls = 0;
  final List<Map<String, String>> unbindCalls = <Map<String, String>>[];
  int downloadCalls = 0;
  bool failDownload = false;

  @override
  Future<List<DeviceInfo>> fetchDevices() async => devices;

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async => sessions;

  @override
  Future<List<ModelOption>> fetchModels() async {
    return catalog.models
        .map(
          (ModelInfoDetail m) =>
              ModelOption(id: m.id, name: m.name, isDefault: m.isDefault),
        )
        .toList();
  }

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async =>
      tasks;

  @override
  Future<TaskRecord> fetchTask(String taskId) async {
    return tasks.firstWhere(
      (TaskRecord t) => t.taskId == taskId,
      orElse: () => TaskRecord(taskId: taskId, sessionId: 's-1', status: 'done'),
    );
  }

  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => const <ChatMessage>[];

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) => const Stream<TaskEvent>.empty();

  @override
  Future<List<TaskRecord>> fetchAllTasks({int limit = 100}) async => tasks;

  @override
  Future<ModelCatalog> fetchModelDetails() async => catalog;

  @override
  Future<ModelQuota> fetchModelQuota() async => quota;

  @override
  Future<List<ScheduleInfo>> fetchSchedules() async {
    if (failSchedules) {
      throw ApiException('schedules db down', statusCode: 500);
    }
    return List<ScheduleInfo>.of(schedules);
  }

  @override
  Future<ScheduleInfo> createSchedule({
    required String title,
    required String cron,
    required String prompt,
    String? deviceId,
    bool enabled = true,
  }) async {
    createdScheduleTitle = title;
    createdScheduleCron = cron;
    createdSchedulePrompt = prompt;
    createdScheduleDevice = deviceId;
    final ScheduleInfo info = ScheduleInfo(
      id: 'sch-${_nextSchedule++}',
      title: title,
      cron: cron,
      prompt: prompt,
      deviceId: deviceId,
      enabled: enabled,
      nextRunAt: '2026-12-17T09:00:00+0800',
    );
    schedules = <ScheduleInfo>[...schedules, info];
    return info;
  }

  @override
  Future<ScheduleInfo> patchSchedule(
    String id, {
    String? title,
    String? cron,
    String? prompt,
    String? deviceId,
    bool clearDevice = false,
    bool? enabled,
  }) async {
    lastSchedulePatch = <String, dynamic>{
      'id': id,
      'title': title,
      'cron': cron,
      'prompt': prompt,
      'deviceId': deviceId,
      'clearDevice': clearDevice,
      'enabled': enabled,
    };
    ScheduleInfo? updated;
    schedules = schedules.map((ScheduleInfo s) {
      if (s.id != id) {
        return s;
      }
      updated = ScheduleInfo(
        id: s.id,
        title: title ?? s.title,
        cron: cron ?? s.cron,
        prompt: prompt ?? s.prompt,
        deviceId: clearDevice ? null : (deviceId ?? s.deviceId),
        enabled: enabled ?? s.enabled,
        lastRunAt: s.lastRunAt,
        nextRunAt: s.nextRunAt,
        lastTaskId: s.lastTaskId,
        lastError: s.lastError,
      );
      return updated!;
    }).toList();
    return updated!;
  }

  @override
  Future<void> deleteSchedule(String id) async {
    deleteScheduleCalls++;
    schedules = schedules.where((ScheduleInfo s) => s.id != id).toList();
  }

  @override
  Future<Map<String, dynamic>> runSchedule(String id) async {
    runCalls++;
    return <String, dynamic>{'task_id': 'task-run-$id'};
  }

  @override
  Future<List<ConnectorInfo>> fetchConnectors() async {
    if (failConnectors) {
      throw ApiException('connector upstream timeout', statusCode: 504);
    }
    return List<ConnectorInfo>.of(connectors);
  }

  @override
  Future<void> updateConnectorStatus(String id, String status) async {
    toggledConnectorId = id;
    toggledConnectorStatus = status;
    connectors = connectors.map((ConnectorInfo c) {
      if (c.id != id) {
        return c;
      }
      return ConnectorInfo(
        id: c.id,
        name: c.name,
        version: c.version,
        kind: c.kind,
        desc: c.desc,
        status: status,
        raw: <String, dynamic>{...c.raw, 'status': status},
      );
    }).toList();
  }

  @override
  Future<SkillsCatalog> fetchSkills() async {
    if (failSkills) {
      throw ApiException('skills dir permission denied', statusCode: 500);
    }
    return skills;
  }

  @override
  Future<DataListResult> fetchDataObjects({
    String? q,
    String? kind,
    int limit = 200,
  }) async {
    if (failData) {
      throw ApiException('data storage unavailable', statusCode: 503);
    }
    lastDataQuery = q;
    lastDataKind = kind;
    final List<DataObjectInfo> filtered = dataItems.where((DataObjectInfo item) {
      final bool kindOk = kind == null || kind.isEmpty || item.kind == kind;
      final bool qOk = q == null ||
          q.trim().isEmpty ||
          item.title.contains(q.trim()) ||
          item.tags.any((String tag) => tag.contains(q.trim()));
      return kindOk && qOk;
    }).toList();
    return DataListResult(items: filtered, total: filtered.length);
  }

  @override
  Future<DataObjectInfo> uploadDataObject({
    required String filename,
    required Uint8List bytes,
    String? mimeType,
    String? title,
    String kind = 'file',
    String visibility = 'private',
    String? sessionId,
  }) async {
    final DataObjectInfo item = DataObjectInfo(
      id: 'd-${dataItems.length + 1}',
      title: title ?? filename,
      kind: kind,
      visibility: visibility,
      tags: const <String>[],
      sizeBytes: bytes.length,
      mime: mimeType,
    );
    dataItems = <DataObjectInfo>[...dataItems, item];
    return item;
  }

  @override
  Future<DataObjectInfo> patchDataObject(
    String id, {
    String? title,
    List<String>? tags,
    String? visibility,
  }) async {
    lastPatchData = <String, dynamic>{
      'id': id,
      'title': title,
      'tags': tags,
      'visibility': visibility,
    };
    DataObjectInfo? updated;
    dataItems = dataItems.map((DataObjectInfo item) {
      if (item.id != id) {
        return item;
      }
      updated = DataObjectInfo(
        id: item.id,
        title: title ?? item.title,
        kind: item.kind,
        visibility: visibility ?? item.visibility,
        tags: tags ?? item.tags,
        sizeBytes: item.sizeBytes,
        mime: item.mime,
      );
      return updated!;
    }).toList();
    return updated!;
  }

  @override
  Future<void> deleteDataObject(String id) async {
    deleteDataCalls++;
    dataItems = dataItems.where((DataObjectInfo e) => e.id != id).toList();
  }

  @override
  Future<void> unbindSessionFile(String sessionId, String dataId) async {
    unbindCalls.add(<String, String>{
      'session_id': sessionId,
      'data_id': dataId,
    });
    dataItems = dataItems
        .map(
          (DataObjectInfo e) => e.id == dataId
              ? e.copyWith(clearSession: true)
              : e,
        )
        .toList();
  }

  @override
  Future<DataDownload> downloadDataObject(String id) async {
    downloadCalls++;
    if (failDownload) {
      throw ApiException('blob missing', statusCode: 404);
    }
    return DataDownload(
      bytes: Uint8List.fromList(utf8.encode('访谈正文内容 $id')),
      filename: '访谈纪要.txt',
      contentType: 'text/plain; charset=utf-8',
    );
  }
}

Future<void> _pumpPage(WidgetTester tester, Widget page) async {
  tester.view.physicalSize = const Size(390, 844);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(MaterialApp(theme: AppTheme.light(), home: page));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 300));
}

Future<void> _tapVisible(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pumpAndSettle();
  await tester.tap(finder);
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('工作台展示五接口数据，点会话返回会话 ID，点设备进入设备页', (
    WidgetTester tester,
  ) async {
    final _FakeClient client = _FakeClient();
    String? selected;
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.light(),
        home: Builder(
          builder: (BuildContext context) => Scaffold(
            body: Center(
              child: TextButton(
                key: const ValueKey<String>('open-workbench'),
                onPressed: () async {
                  selected = await Navigator.of(context).push<String>(
                    MaterialPageRoute<String>(
                      builder: (_) => WorkbenchPage(client: client),
                    ),
                  );
                },
                child: const Text('打开工作台'),
              ),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.byKey(const ValueKey<String>('open-workbench')));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey<String>('feature-workbench')), findsOneWidget);
    expect(
      find.descendant(
        of: find.byKey(const ValueKey<String>('wb-stat-devices')),
        matching: find.text('1 / 2'),
      ),
      findsOneWidget,
    );
    expect(
      find.descendant(
        of: find.byKey(const ValueKey<String>('wb-stat-tasks')),
        matching: find.text('2 条'),
      ),
      findsOneWidget,
    );
    expect(
      find.descendant(
        of: find.byKey(const ValueKey<String>('wb-stat-quota')),
        matching: find.textContaining('40 / 100 credits'),
      ),
      findsOneWidget,
    );
    expect(find.text('上次设备离线'), findsNothing);

    await _tapVisible(
      tester,
      find.byKey(const ValueKey<String>('wb-device-dev-pc')),
    );
    expect(find.byType(DevicesPage), findsOneWidget);
    await tester.pageBack();
    await tester.pumpAndSettle();

    await tester.drag(find.byType(ListView).first, const Offset(0, -520));
    await tester.pumpAndSettle();
    expect(find.text('DeepSeek Chat'), findsOneWidget);

    await _tapVisible(
      tester,
      find.byKey(const ValueKey<String>('wb-session-s-2')),
    );
    expect(selected, 's-2');
    expect(find.byKey(const ValueKey<String>('open-workbench')), findsOneWidget);
  });

  testWidgets('定时任务列表展示状态字段，支持新建/编辑/启停/立即执行/删除', (
    WidgetTester tester,
  ) async {
    final _FakeClient client = _FakeClient();
    await _pumpPage(tester, SchedulesPage(client: client));

    expect(find.text('每日晨报'), findsOneWidget);
    expect(find.textContaining('上次执行：'), findsOneWidget);
    expect(find.textContaining('下次执行：'), findsOneWidget);
    expect(find.textContaining('最近任务：task-old'), findsOneWidget);
    expect(find.textContaining('最近错误：上次设备离线'), findsOneWidget);

    await _tapVisible(tester, find.byKey(const ValueKey<String>('schedule-new')));
    await tester.enterText(find.byKey(const ValueKey<String>('schedule-title')), '周报定时');
    await tester.enterText(find.byKey(const ValueKey<String>('schedule-cron')), '0 9 * * 1-5');
    await tester.enterText(find.byKey(const ValueKey<String>('schedule-prompt')), '生成本周周报');
    await _tapVisible(tester, find.byKey(const ValueKey<String>('schedule-save')));
    await tester.pump(const Duration(milliseconds: 300));

    expect(client.createdScheduleTitle, '周报定时');
    expect(client.createdScheduleCron, '0 9 * * 1-5');
    expect(client.createdSchedulePrompt, '生成本周周报');
    expect(find.text('周报定时'), findsOneWidget);

    await _tapVisible(tester, find.byKey(const ValueKey<String>('schedule-toggle-sch-1')));
    await tester.pump(const Duration(milliseconds: 300));
    expect(client.lastSchedulePatch?['enabled'], false);
    expect(find.text('已停用定时任务'), findsOneWidget);

    await _tapVisible(tester, find.byKey(const ValueKey<String>('schedule-run-sch-1')));
    await tester.pump(const Duration(milliseconds: 300));
    expect(client.runCalls, 1);
    expect(find.textContaining('task-run-sch-1'), findsOneWidget);

    await _tapVisible(tester, find.byKey(const ValueKey<String>('schedule-edit-sch-1')));
    await tester.enterText(find.byKey(const ValueKey<String>('schedule-title')), '每日晨报改');
    await _tapVisible(tester, find.byKey(const ValueKey<String>('schedule-save')));
    await tester.pump(const Duration(milliseconds: 300));
    expect(client.lastSchedulePatch?['title'], '每日晨报改');
    expect(find.text('每日晨报改'), findsOneWidget);

    await _tapVisible(tester, find.byKey(const ValueKey<String>('schedule-delete-sch-1')));
    await _tapVisible(tester, find.byKey(const ValueKey<String>('schedule-delete-sch-1')));
    await tester.pump(const Duration(milliseconds: 300));
    expect(client.deleteScheduleCalls, 1);
    expect(find.byKey(const ValueKey<String>('schedule-row-sch-1')), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('定时任务接口失败显示真实错误与重试，重试成功后恢复列表', (
    WidgetTester tester,
  ) async {
    final _FakeClient client = _FakeClient()..failSchedules = true;
    await _pumpPage(tester, SchedulesPage(client: client));

    expect(find.textContaining('HTTP 500 · schedules db down'), findsOneWidget);
    expect(find.byKey(const ValueKey<String>('schedule-retry')), findsOneWidget);
    expect(find.text('每日晨报'), findsNothing);

    client.failSchedules = false;
    await _tapVisible(tester, find.byKey(const ValueKey<String>('schedule-retry')));
    expect(find.text('每日晨报'), findsOneWidget);
    expect(find.textContaining('schedules db down'), findsNothing);
  });

  testWidgets('插件页展示真实连接器与技能，详情/启停可用；空技能展示服务端原因', (
    WidgetTester tester,
  ) async {
    final _FakeClient client = _FakeClient();
    await _pumpPage(tester, PluginsPage(client: client));

    expect(find.text('GitHub'), findsOneWidget);
    expect(find.text('周报生成'), findsOneWidget);
    expect(find.text('连接器 1 个 · 技能 1 个'), findsOneWidget);

    await _tapVisible(tester, find.byKey(const ValueKey<String>('plugin-detail-c-github')));
    expect(
      find.byKey(const ValueKey<String>('plugin-detail-panel-c-github')),
      findsOneWidget,
    );
    expect(find.textContaining('"secrets": "hidden"'), findsOneWidget);

    await _tapVisible(tester, find.byKey(const ValueKey<String>('plugin-toggle-c-github')));
    await tester.pump(const Duration(milliseconds: 300));
    expect(client.toggledConnectorId, 'c-github');
    expect(client.toggledConnectorStatus, 'disabled');
    expect(find.text('连接器已停用'), findsOneWidget);

    await _tapVisible(tester, find.byKey(const ValueKey<String>('skill-detail-skill-weekly')));
    expect(
      find.byKey(const ValueKey<String>('skill-detail-panel-skill-weekly')),
      findsOneWidget,
    );

    // 空技能：只显示服务端 reason，不伪造任何技能条目。
    client.skills = const SkillsCatalog(
      skills: <SkillInfo>[],
      reason: '未找到技能目录：/opt/repace/skills',
      sourcesChecked: <Map<String, dynamic>>[
        <String, dynamic>{'path': '/opt/repace/skills', 'exists': false},
      ],
    );
    await _tapVisible(tester, find.byKey(const ValueKey<String>('plugins-refresh')));
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.byKey(const ValueKey<String>('skills-empty')), findsOneWidget);
    expect(find.text('未找到技能目录：/opt/repace/skills'), findsOneWidget);
    expect(find.byKey(const ValueKey<String>('skill-row-skill-weekly')), findsNothing);
    expect(find.textContaining('/opt/repace/skills'), findsWidgets);
  });

  testWidgets('插件接口失败显示真实错误并可重试', (WidgetTester tester) async {
    final _FakeClient client = _FakeClient()
      ..failConnectors = true
      ..failSkills = true;
    await _pumpPage(tester, PluginsPage(client: client));

    expect(find.textContaining('HTTP 504 · connector upstream timeout'), findsOneWidget);
    expect(find.textContaining('HTTP 500 · skills dir permission denied'), findsOneWidget);

    client.failConnectors = false;
    client.failSkills = false;
    await _tapVisible(tester, find.byKey(const ValueKey<String>('connectors-retry')));
    await _tapVisible(tester, find.byKey(const ValueKey<String>('skills-retry')));
    expect(find.text('GitHub'), findsOneWidget);
    expect(find.text('周报生成'), findsOneWidget);
  });

  testWidgets('资料库搜索、上传、预览、下载、编辑标签范围与删除均走真实方法', (
    WidgetTester tester,
  ) async {
    final _FakeClient client = _FakeClient();
    String? savedPath;
    await _pumpPage(
      tester,
      DataLibraryPage(
        client: client,
        onPickFile: () async => PickedUploadFile(
          name: 'notes.txt',
          bytes: Uint8List.fromList(utf8.encode('hello upload')),
          mimeType: 'text/plain',
        ),
        onSaveFile: (String name, Uint8List bytes, String? mime) async {
          savedPath = 'Download/RepaceClaw/$name';
          return savedPath;
        },
      ),
    );

    expect(find.text('访谈纪要'), findsOneWidget);
    expect(find.text('共享知识'), findsOneWidget);

    await tester.enterText(find.byKey(const ValueKey<String>('data-search')), '访谈');
    await tester.pump(const Duration(milliseconds: 350));
    await tester.pump();
    expect(client.lastDataQuery, '访谈');
    expect(find.text('访谈纪要'), findsOneWidget);
    expect(find.text('共享知识'), findsNothing);
    await tester.enterText(find.byKey(const ValueKey<String>('data-search')), '');
    await tester.pump(const Duration(milliseconds: 350));
    await tester.pump();

    // 上传
    await _tapVisible(tester, find.byKey(const ValueKey<String>('data-upload-pick')));
    await tester.pump(const Duration(milliseconds: 300));
    expect(client.dataItems.any((DataObjectInfo e) => e.title == 'notes.txt'), isTrue);
    expect(find.text('notes.txt'), findsOneWidget);

    // 预览（真实下载字节渲染文本）
    await _tapVisible(tester, find.byKey(const ValueKey<String>('data-preview-d-1')));
    await tester.pumpAndSettle();
    expect(find.textContaining('访谈正文内容 d-1'), findsOneWidget);
    await tester.tap(find.text('关闭'));
    await tester.pumpAndSettle();

    // 下载（保存到注入通道）
    await _tapVisible(tester, find.byKey(const ValueKey<String>('data-download-d-1')));
    await tester.pump(const Duration(milliseconds: 300));
    expect(savedPath, 'Download/RepaceClaw/访谈纪要.txt');
    expect(find.textContaining('已保存 访谈纪要.txt 到 Download/RepaceClaw/访谈纪要.txt'), findsOneWidget);

    // 编辑标题、标签、可见范围
    await _tapVisible(tester, find.byKey(const ValueKey<String>('data-edit-d-1')));
    await tester.enterText(find.byKey(const ValueKey<String>('data-edit-title-d-1')), '访谈纪要新版');
    await tester.enterText(find.byKey(const ValueKey<String>('data-edit-tags-d-1')), '访谈, 重要');
    await _tapVisible(tester, find.byKey(const ValueKey<String>('data-edit-vis-d-1')));
    await tester.tap(find.text('本部门').last);
    await tester.pumpAndSettle();
    await _tapVisible(tester, find.byKey(const ValueKey<String>('data-edit-save-d-1')));
    await tester.pump(const Duration(milliseconds: 300));
    expect(client.lastPatchData?['title'], '访谈纪要新版');
    expect(client.lastPatchData?['tags'], <String>['访谈', '重要']);
    expect(client.lastPatchData?['visibility'], 'dept');
    expect(find.text('访谈纪要新版'), findsOneWidget);

    // 删除二次确认
    await _tapVisible(tester, find.byKey(const ValueKey<String>('data-delete-d-2')));
    await _tapVisible(tester, find.byKey(const ValueKey<String>('data-delete-d-2')));
    await tester.pump(const Duration(milliseconds: 300));
    expect(client.deleteDataCalls, 1);
    expect(find.text('共享知识'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('资料库按会话分组：显示所属会话、按会话筛选并支持解绑', (
    WidgetTester tester,
  ) async {
    final _FakeClient client = _FakeClient();
    client.dataItems = <DataObjectInfo>[
      const DataObjectInfo(
        id: 'd-sa-1',
        title: '会话A资料一',
        kind: 'file',
        visibility: 'dept',
        tags: <String>[],
        sizeBytes: 128,
        mime: 'text/plain',
        sessionId: 's-a',
        sessionTitle: '会话A',
      ),
      const DataObjectInfo(
        id: 'd-sa-2',
        title: '会话A资料二',
        kind: 'file',
        visibility: 'dept',
        tags: <String>[],
        sizeBytes: 256,
        mime: 'text/plain',
        sessionId: 's-a',
        sessionTitle: '会话A',
      ),
      const DataObjectInfo(
        id: 'd-sb-1',
        title: '会话B资料',
        kind: 'file',
        visibility: 'dept',
        tags: <String>[],
        sizeBytes: 64,
        mime: 'text/plain',
        sessionId: 's-b',
        sessionTitle: '会话B',
      ),
      const DataObjectInfo(
        id: 'd-unbound-1',
        title: '未绑定资料',
        kind: 'file',
        visibility: 'dept',
        tags: <String>[],
        sizeBytes: 32,
        mime: 'text/plain',
      ),
    ];
    await _pumpPage(tester, DataLibraryPage(client: client));

    expect(find.text('会话：会话A (2)'), findsOneWidget);
    expect(find.text('会话：会话B (1)'), findsOneWidget);
    expect(find.text('未绑定 (1)'), findsWidgets);
    expect(
      find.byKey(const ValueKey<String>('data-session-label-d-sa-1')),
      findsOneWidget,
    );
    expect(find.text('所属会话：会话A'), findsWidgets);
    expect(find.text('所属会话：未绑定'), findsOneWidget);

    await _tapVisible(
      tester,
      find.byKey(const ValueKey<String>('data-session-filter-session-s-a')),
    );
    await tester.pumpAndSettle();
    expect(find.text('会话A资料一'), findsOneWidget);
    expect(find.text('会话A资料二'), findsOneWidget);
    expect(find.text('会话B资料'), findsNothing);
    expect(find.text('未绑定资料'), findsNothing);

    await _tapVisible(
      tester,
      find.byKey(const ValueKey<String>('data-unbind-d-sa-1')),
    );
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pump(const Duration(milliseconds: 300));
    expect(client.unbindCalls, hasLength(1));
    expect(client.unbindCalls.single['session_id'], 's-a');
    expect(client.unbindCalls.single['data_id'], 'd-sa-1');
    expect(find.textContaining('已从会话「会话A」移除'), findsOneWidget);
    expect(find.text('会话：会话A (1)'), findsOneWidget);

    await _tapVisible(
      tester,
      find.byKey(const ValueKey<String>('data-session-filter-unbound')),
    );
    await tester.pumpAndSettle();
    expect(find.text('会话A资料一'), findsOneWidget);
    expect(find.text('未绑定资料'), findsOneWidget);
    expect(find.text('会话A资料二'), findsNothing);
  });

  testWidgets('资料库接口失败显示真实错误并可重试，下载失败不伪造成功', (
    WidgetTester tester,
  ) async {
    final _FakeClient client = _FakeClient()
      ..failData = true
      ..failDownload = true;
    await _pumpPage(tester, DataLibraryPage(client: client, onSaveFile: (_, _, _) async => ''));
    expect(find.textContaining('HTTP 503 · data storage unavailable'), findsOneWidget);
    client.failData = false;
    await _tapVisible(tester, find.byKey(const ValueKey<String>('data-retry')));
    expect(find.text('访谈纪要'), findsOneWidget);

    await _tapVisible(tester, find.byKey(const ValueKey<String>('data-download-d-1')));
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.textContaining('下载失败：HTTP 404 · blob missing'), findsOneWidget);
  });

  testWidgets('会话页抽屉四个入口均打开真实页面，返回后仍保留当前会话', (
    WidgetTester tester,
  ) async {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    final _FakeClient client = _FakeClient();
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.light(),
        home: ConversationPage(
          client: client,
          onLogout: () async {},
          sessionClock: DateTime(2026, 12, 16, 9, 30),
        ),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));

    // 先打开 s-1，确认功能页返回后当前标题仍是它
    await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 350));
    await tester.pump(const Duration(milliseconds: 350));
    await tester.tap(find.byKey(const ValueKey<String>('session-s-1')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.text('周报整理'), findsWidgets);

    final List<(String, String)> entries = <(String, String)>[
      ('工作台', 'feature-workbench'),
      ('定时任务', 'feature-schedules'),
      ('插件 · 技能', 'feature-plugins'),
      ('文件管理', 'feature-data'),
    ];
    for (final (String label, String pageKey) in entries) {
      await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 350));
      await tester.pump(const Duration(milliseconds: 350));
      await tester.tap(find.text(label));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
      await tester.pump(const Duration(milliseconds: 300));
      expect(find.byKey(ValueKey<String>(pageKey)), findsOneWidget);
      expect(find.textContaining('页面待接入'), findsNothing);

      await tester.tap(find.byKey(const ValueKey<String>('feature-back')));
      await tester.pumpAndSettle();
      expect(find.text('周报整理'), findsWidgets);
      expect(find.byKey(ValueKey<String>(pageKey)), findsNothing);
    }
  });
}
