import 'dart:convert';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/services.dart' show MethodCall, SystemChannels;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/composer_attachments.dart';
import 'package:mobile_app/core/feature_models.dart';
import 'package:mobile_app/core/file_transfer.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/pages/plugins_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/fake_account_defaults.dart';

const DeviceInfo _onlinePc = DeviceInfo(
  deviceId: 'dev-pc',
  displayName: 'DESKTOP-I64L1VM',
  kind: 'local',
  os: 'windows',
  capabilities: <String>['shell'],
  status: 'online',
);

final Uint8List _onePixelPng = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
);

class _ComposerClient extends ApiClient with FakeAccountDefaults {
  _ComposerClient()
    : super(baseUrl: 'https://example.test', token: 'test-token');

  List<SkillInfo> skills = const <SkillInfo>[
    SkillInfo(
      id: 'skill-weekly',
      name: '周报生成',
      description: '按团队模板整理本周进展',
      enabled: true,
    ),
    SkillInfo(
      id: 'skill-table',
      name: '表格助手',
      description: '把数据整理成表格',
      enabled: true,
    ),
  ];
  String? skillsReason;
  bool failSkills = false;
  int fetchSkillsCalls = 0;

  List<ConnectorInfo> connectors = const <ConnectorInfo>[
    ConnectorInfo(
      id: 'c-github',
      name: 'GitHub',
      kind: 'oauth',
      desc: '仓库与 Issue',
      status: 'enabled',
    ),
    ConnectorInfo(
      id: 'c-notion',
      name: 'Notion',
      kind: 'mcp',
      desc: '知识库同步',
      status: 'disabled',
    ),
  ];
  bool failConnectors = false;
  bool failEnableConnector = false;
  final List<Map<String, String>> connectorPatches = <Map<String, String>>[];

  List<DataObjectInfo> files = const <DataObjectInfo>[
    DataObjectInfo(
      id: 'd-old',
      title: '访谈纪要.txt',
      kind: 'file',
      visibility: 'dept',
      tags: <String>[],
      sizeBytes: 2048,
      mime: 'text/plain',
      updatedAt: '2026-12-16T09:00:00+0800',
    ),
    DataObjectInfo(
      id: 'd-new',
      title: '项目截图.png',
      kind: 'file',
      visibility: 'dept',
      tags: <String>[],
      sizeBytes: 1024,
      mime: 'image/png',
      updatedAt: '2026-12-17T09:00:00+0800',
    ),
  ];
  bool failFiles = false;
  bool failUpload = false;
  bool conflictOnBind = false;
  List<SessionNode> sessions = const <SessionNode>[];
  final List<Map<String, dynamic>> uploadCalls = <Map<String, dynamic>>[];
  final Map<String, List<DataObjectInfo>> sessionFilesBySession =
      <String, List<DataObjectInfo>>{};
  final List<Map<String, dynamic>> bindCalls = <Map<String, dynamic>>[];
  final List<Map<String, String>> unbindCalls = <Map<String, String>>[];
  final List<Map<String, dynamic>> patchCalls = <Map<String, dynamic>>[];
  final List<String> deleteCalls = <String>[];
  final List<String> sessionFetchCalls = <String>[];

  final List<Map<String, dynamic>> streamCalls = <Map<String, dynamic>>[];
  final List<Map<String, dynamic>> createTaskCalls = <Map<String, dynamic>>[];
  final List<Map<String, dynamic>> createSessionCalls =
      <Map<String, dynamic>>[];

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[
    _onlinePc,
  ];

  @override
  Future<List<ModelOption>> fetchModels() async => kBuiltinModels;

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async => sessions;

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async =>
      const <TaskRecord>[];

  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => const <ChatMessage>[];

  @override
  Future<SessionNode> createSession({
    required String title,
    String? parentId,
    String? workspaceId,
    String? deviceId,
  }) async {
    createSessionCalls.add(<String, dynamic>{
      'title': title,
      'device_id': deviceId,
    });
    return SessionNode(
      sessionId: 'srv-session-1',
      title: title,
      status: 'active',
      updatedAt: '2026-12-17T20:00:00+0800',
    );
  }

  @override
  Future<SessionNode> updateSession(
    String id, {
    String? title,
    String? parentId,
    bool clearParent = false,
    String? status,
  }) async {
    return SessionNode(
      sessionId: id,
      title: title ?? '新会话',
      status: status ?? 'done',
      updatedAt: '2026-12-17T20:00:01+0800',
    );
  }

  @override
  Future<TaskRecord> createTask({
    required String instruction,
    String sessionId = 'default',
    String? deviceId,
    String? model,
    String? reasoningEffort,
    List<String>? fileIds,
  }) async {
    createTaskCalls.add(<String, dynamic>{
      'instruction': instruction,
      'session_id': sessionId,
      'device_id': deviceId,
      'model': model,
      'reasoning_effort': reasoningEffort,
      'file_ids': fileIds,
    });
    return TaskRecord(
      taskId: 'task-1',
      sessionId: sessionId,
      status: 'submitted',
      instruction: instruction,
      deviceId: deviceId,
    );
  }

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) => const Stream<TaskEvent>.empty();

  @override
  Future<List<DataObjectInfo>> fetchSessionFiles(String sessionId) async {
    sessionFetchCalls.add(sessionId);
    return List<DataObjectInfo>.from(
      sessionFilesBySession[sessionId] ?? const <DataObjectInfo>[],
    );
  }

  @override
  Future<List<DataObjectInfo>> bindSessionFiles(
    String sessionId,
    List<String> dataIds,
  ) async {
    bindCalls.add(<String, dynamic>{
      'session_id': sessionId,
      'data_ids': List<String>.from(dataIds),
    });
    if (conflictOnBind) {
      throw ApiException(
        '文件「项目截图.png」已在其他会话中，不能跨会话使用；如需使用请在原会话解绑或重新上传副本',
        statusCode: 409,
      );
    }
    final List<DataObjectInfo> bound = <DataObjectInfo>[
      ...sessionFilesBySession[sessionId] ?? const <DataObjectInfo>[],
    ];
    files = files.map((DataObjectInfo item) {
      if (!dataIds.contains(item.id)) {
        return item;
      }
      final DataObjectInfo updated = item.copyWith(
        sessionId: sessionId,
        sessionTitle: '新会话',
      );
      final int idx = bound.indexWhere((DataObjectInfo e) => e.id == item.id);
      if (idx >= 0) {
        bound[idx] = updated;
      } else {
        bound.add(updated);
      }
      return updated;
    }).toList();
    sessionFilesBySession[sessionId] = bound;
    return List<DataObjectInfo>.from(bound);
  }

  @override
  Future<void> unbindSessionFile(String sessionId, String dataId) async {
    unbindCalls.add(<String, String>{
      'session_id': sessionId,
      'data_id': dataId,
    });
    sessionFilesBySession[sessionId] =
        (sessionFilesBySession[sessionId] ?? const <DataObjectInfo>[])
            .where((DataObjectInfo e) => e.id != dataId)
            .toList();
    files = files
        .map(
          (DataObjectInfo e) => e.id == dataId
              ? e.copyWith(clearSession: true)
              : e,
        )
        .toList();
  }

  @override
  Future<DataObjectInfo> patchDataObject(
    String id, {
    String? title,
    List<String>? tags,
    String? visibility,
  }) async {
    patchCalls.add(<String, dynamic>{
      'id': id,
      'title': title,
      'tags': tags,
      'visibility': visibility,
    });
    DataObjectInfo update(DataObjectInfo e) =>
        e.id == id ? e.copyWith(title: title ?? e.title) : e;
    files = files.map(update).toList();
    sessionFilesBySession.updateAll(
      (String _, List<DataObjectInfo> list) => list.map(update).toList(),
    );
    return files.firstWhere((DataObjectInfo e) => e.id == id);
  }

  @override
  Future<void> deleteDataObject(String id) async {
    deleteCalls.add(id);
    files = files.where((DataObjectInfo e) => e.id != id).toList();
    sessionFilesBySession.updateAll(
      (String _, List<DataObjectInfo> list) =>
          list.where((DataObjectInfo e) => e.id != id).toList(),
    );
  }

  @override
  Future<void> streamChat({
    required String sessionId,
    required String content,
    String? model,
    String? deviceId,
    String? reasoningEffort,
    String? agentId,
    List<String>? fileIds,
    required void Function(String delta) onDelta,
    void Function(ChatStreamMeta meta)? onMeta,
    void Function(ChatStreamDone done)? onDone,
    CancelToken? cancelToken,
  }) async {
    streamCalls.add(<String, dynamic>{
      'session_id': sessionId,
      'content': content,
      'model': model,
      'device_id': deviceId,
      'reasoning_effort': reasoningEffort,
      'file_ids': fileIds,
    });
    onMeta?.call(ChatStreamMeta(sessionId: sessionId, model: model));
    onDelta('已收到');
    await Future<void>.delayed(Duration.zero);
    onDone?.call(const ChatStreamDone());
  }

  @override
  Future<SkillsCatalog> fetchSkills() async {
    fetchSkillsCalls += 1;
    if (failSkills) {
      throw ApiException('技能服务不可用', statusCode: 500);
    }
    return SkillsCatalog(skills: skills, reason: skillsReason);
  }

  @override
  Future<List<ConnectorInfo>> fetchConnectors() async {
    if (failConnectors) {
      throw ApiException('插件服务不可用', statusCode: 500);
    }
    return connectors;
  }

  @override
  Future<void> updateConnectorStatus(String id, String status) async {
    connectorPatches.add(<String, String>{'id': id, 'status': status});
    if (failEnableConnector) {
      throw ApiException('连接器启用失败：权限不足', statusCode: 403);
    }
    connectors = connectors
        .map(
          (ConnectorInfo c) => c.id == id
              ? ConnectorInfo(
                  id: c.id,
                  name: c.name,
                  status: status,
                  version: c.version,
                  kind: c.kind,
                  desc: c.desc,
                  raw: <String, dynamic>{...c.raw, 'status': status},
                )
              : c,
        )
        .toList(growable: false);
  }

  @override
  Future<DataListResult> fetchDataObjects({
    String? q,
    String? kind,
    int limit = 200,
  }) async {
    if (failFiles) {
      throw ApiException('资料库不可用', statusCode: 500);
    }
    final List<DataObjectInfo> list = kind == null || kind.isEmpty
        ? files
        : files.where((DataObjectInfo e) => e.kind == kind).toList();
    return DataListResult(items: list.take(limit).toList(), total: list.length);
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
    uploadCalls.add(<String, dynamic>{
      'filename': filename,
      'size': bytes.length,
      'mimeType': mimeType,
      'title': title,
      'kind': kind,
      'visibility': visibility,
      'session_id': sessionId,
    });
    if (failUpload) {
      throw ApiException('文件上传失败：空间不足', statusCode: 507);
    }
    DataObjectInfo uploaded = DataObjectInfo(
      id: 'd-upload',
      title: title == null || title.trim().isEmpty ? filename : title.trim(),
      kind: kind,
      visibility: visibility,
      tags: const <String>[],
      sizeBytes: bytes.length,
      mime: mimeType,
      updatedAt: '2026-12-17T20:30:00+0800',
      sessionId: sessionId,
      sessionTitle: sessionId == null ? null : '新会话',
    );
    if (sessionId != null && sessionId.isNotEmpty) {
      uploaded = uploaded.copyWith(
        sessionId: sessionId,
        sessionTitle: '新会话',
      );
      sessionFilesBySession[sessionId] = <DataObjectInfo>[
        uploaded,
        ...(sessionFilesBySession[sessionId] ?? const <DataObjectInfo>[])
            .where((DataObjectInfo e) => e.id != uploaded.id),
      ];
    }
    files = <DataObjectInfo>[
      uploaded,
      ...files.where((DataObjectInfo e) => e.id != uploaded.id),
    ];
    return uploaded;
  }

  @override
  Future<DataDownload> downloadDataObject(String id) async {
    if (id == 'd-a-1') {
      return DataDownload(
        bytes: Uint8List.fromList(utf8.encode('唯一文本口令 COPY-TEXT-OK')),
        filename: 'A文件 1.txt',
        contentType: 'text/plain',
      );
    }
    return DataDownload(
      bytes: _onePixelPng,
      filename: '项目截图.png',
      contentType: 'image/png',
    );
  }
}

Future<void> _pump(
  WidgetTester tester,
  _ComposerClient client, {
  Future<PickedUploadFile?> Function()? onPickFile,
  Future<String?> Function(String, Uint8List, String?)? onSaveFile,
  Map<String, Object> prefs = const <String, Object>{},
}) async {
  SharedPreferences.setMockInitialValues(prefs);
  tester.view.physicalSize = const Size(390, 844);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.light(),
      home: RepaintBoundary(
        key: const ValueKey<String>('composer-page-boundary'),
        child: ConversationPage(
          client: client,
          onLogout: () async {},
          onPickFile: onPickFile,
          onSaveFile: onSaveFile,
        ),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 320));
}

Future<void> _pumpAsync(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 60));
  await tester.pump(const Duration(milliseconds: 60));
}

const Map<String, String> _overflowIds = <String, String>{
  'composer-skill-entry': 'skills',
  'composer-plugin-entry': 'plugins',
  'composer-file-entry': 'files',
  'reasoning-entry': 'reasoning',
  'model-entry': 'model',
  'device-entry': 'device',
};

Future<void> _openEntry(WidgetTester tester, String key) async {
  final Finder direct = find.byKey(ValueKey<String>(key));
  if (direct.evaluate().isNotEmpty) {
    await tester.ensureVisible(direct);
    await tester.pump();
    await tester.tap(direct);
    await _pumpAsync(tester);
    return;
  }
  await tester.tap(find.byKey(const ValueKey<String>('composer-more-entry')));
  await _pumpAsync(tester);
  final String id = _overflowIds[key] ?? key;
  await tester.tap(
    find.byKey(ValueKey<String>('composer-more-option-$id')),
  );
  await _pumpAsync(tester);
}

Future<void> _closeSheet(WidgetTester tester) async {
  await tester.tap(find.byKey(const ValueKey<String>('composer-sheet-close')));
  await _pumpAsync(tester);
}

Future<void> _openSession(WidgetTester tester, String id) async {
  await tester.dragFrom(const Offset(10, 420), const Offset(120, 0));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 350));
  await tester.pump(const Duration(milliseconds: 350));
  await tester.tap(find.byKey(ValueKey<String>('session-$id-title')));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 400));
}

Future<void> _scrollToInPage(WidgetTester tester, Finder target) async {
  final Finder scrollable = find
      .descendant(
        of: find.byKey(const ValueKey<String>('session-files-page')),
        matching: find.byType(Scrollable),
      )
      .first;
  await tester.dragUntilVisible(target, scrollable, const Offset(0, -260));
  await tester.pump();
}

void main() {
  group('ComposerAttachments', () {
    test('按 技能 → 插件 → 原文 顺序拼接，不再把文件拼成文本', () {
      const ComposerAttachments attachments = ComposerAttachments(
        skills: <String>['周报生成', '表格助手'],
        connectors: <String>['GitHub'],
      );
      expect(
        attachments.applyTo('帮我整理'),
        '[使用技能：周报生成、表格助手]\n'
        '[使用插件：GitHub]\n'
        '帮我整理',
      );
    });

    test('无选中时保持原文，空名称与重复名称被忽略', () {
      expect(const ComposerAttachments().applyTo('你好'), '你好');
      expect(
        const ComposerAttachments(
          skills: <String>['  ', '周报生成', '周报生成'],
        ).applyTo('帮我写周报'),
        '[使用技能：周报生成]\n帮我写周报',
      );
    });
  });

  testWidgets('技能入口：真实列表、搜索、多选标签、清空与空原因', (WidgetTester tester) async {
    final _ComposerClient client = _ComposerClient();
    await _pump(tester, client);

    await _openEntry(tester, 'composer-skill-entry');
    expect(client.fetchSkillsCalls, 1);
    expect(
      find.byKey(const ValueKey<String>('composer-sheet-skills')),
      findsOneWidget,
    );
    expect(find.text('全部技能 (2)'), findsOneWidget);
    expect(find.text('常用 (1)'), findsNothing);
    expect(find.text('周报生成'), findsOneWidget);
    expect(
      tester.getSize(
        find.byKey(
          const ValueKey<String>('composer-skill-row-icon-skill-weekly'),
        ),
      ),
      const Size(40, 40),
    );
    expect(find.text('按团队模板整理本周进展'), findsOneWidget);

    await tester.enterText(
      find.byKey(const ValueKey<String>('composer-sheet-search')),
      '表格',
    );
    await _pumpAsync(tester);
    expect(
      find.byKey(const ValueKey<String>('composer-skill-row-skill-table')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('composer-skill-row-skill-weekly')),
      findsNothing,
    );

    await tester.enterText(
      find.byKey(const ValueKey<String>('composer-sheet-search')),
      '',
    );
    await _pumpAsync(tester);
    await tester.tap(
      find.byKey(const ValueKey<String>('composer-skill-row-skill-weekly')),
    );
    await _pumpAsync(tester);
    expect(find.text('技能 · 周报生成'), findsOneWidget);

    await tester.tap(
      find.byKey(const ValueKey<String>('composer-skill-row-skill-table')),
    );
    await _pumpAsync(tester);
    expect(find.text('已选 2 项'), findsOneWidget);

    await tester.tap(
      find.byKey(const ValueKey<String>('composer-skills-clear')),
    );
    await _pumpAsync(tester);
    expect(find.text('技能 · 周报生成'), findsNothing);
    expect(find.text('技能 · 表格助手'), findsNothing);
    expect(find.text('已选 0 项'), findsOneWidget);
    await _closeSheet(tester);

    client
      ..skills = const <SkillInfo>[]
      ..skillsReason = '尚未安装任何技能：请在「插件·技能」页上传安装包';
    await _openEntry(tester, 'composer-skill-entry');
    expect(find.text('尚未安装任何技能：请在「插件·技能」页上传安装包'), findsOneWidget);
    await _closeSheet(tester);

    client.failSkills = true;
    await _openEntry(tester, 'composer-skill-entry');
    expect(find.textContaining('技能读取失败：'), findsOneWidget);
    client.failSkills = false;
    await tester.tap(
      find.byKey(const ValueKey<String>('composer-skills-retry')),
    );
    await _pumpAsync(tester);
    expect(find.text('尚未安装任何技能：请在「插件·技能」页上传安装包'), findsOneWidget);
  });

  testWidgets('插件入口：MCP 标记、真实启用、失败不加入选中、标签可移除', (WidgetTester tester) async {
    final _ComposerClient client = _ComposerClient();
    await _pump(tester, client);

    await _openEntry(tester, 'composer-plugin-entry');
    expect(
      tester.getSize(
        find.byKey(const ValueKey<String>('composer-plugin-row-icon-c-github')),
      ),
      const Size(40, 40),
    );
    expect(
      tester.getSize(
        find.byKey(const ValueKey<String>('composer-connector-row-c-github')),
      ).height,
      inInclusiveRange(44, 46),
    );
    expect(find.text('GitHub'), findsOneWidget);
    expect(find.text('Notion'), findsOneWidget);
    expect(find.text('MCP'), findsOneWidget);
    expect(find.text('已启用'), findsOneWidget);
    expect(find.text('未启用'), findsOneWidget);
    expect(
      find.byKey(const ValueKey<String>('composer-plugin-add')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('composer-plugin-manage')),
      findsOneWidget,
    );

    await tester.tap(
      find.byKey(const ValueKey<String>('composer-connector-row-c-github')),
    );
    await _pumpAsync(tester);
    expect(find.text('插件 · GitHub'), findsOneWidget);

    await tester.tap(
      find.byKey(const ValueKey<String>('composer-connector-row-c-notion')),
    );
    await _pumpAsync(tester);
    expect(client.connectorPatches, hasLength(1));
    expect(client.connectorPatches.single['id'], 'c-notion');
    expect(client.connectorPatches.single['status'], 'enabled');
    expect(
      find.byKey(const ValueKey<String>('composer-connector-status-c-notion')),
      findsOneWidget,
    );
    expect(find.text('插件 · Notion'), findsOneWidget);
    await _closeSheet(tester);

    await tester.tap(
      find.byKey(const ValueKey<String>('composer-tag-remove-plugin-c-github')),
    );
    await _pumpAsync(tester);
    expect(find.text('插件 · GitHub'), findsNothing);

    await tester.tap(
      find.byKey(const ValueKey<String>('composer-tag-remove-plugin-c-notion')),
    );
    await _pumpAsync(tester);
    expect(find.text('插件 · Notion'), findsNothing);

    client.failEnableConnector = true;
    client.connectors = const <ConnectorInfo>[
      ConnectorInfo(
        id: 'c-fail',
        name: '失败插件',
        kind: 'mcp',
        desc: '用于验证启用失败',
        status: 'disabled',
      ),
    ];
    await _openEntry(tester, 'composer-plugin-entry');
    await tester.tap(
      find.byKey(const ValueKey<String>('composer-connector-row-c-fail')),
    );
    await _pumpAsync(tester);
    expect(find.textContaining('启用插件失败：'), findsOneWidget);
    expect(find.text('插件 · 失败插件'), findsNothing);
  });

  testWidgets('插件管理入口进入真实插件 · 技能页', (WidgetTester tester) async {
    final _ComposerClient client = _ComposerClient();
    await _pump(tester, client);
    await _openEntry(tester, 'composer-plugin-entry');
    await tester.tap(
      find.byKey(const ValueKey<String>('composer-plugin-manage')),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.byType(PluginsPage), findsOneWidget);
    expect(
      find.byKey(const ValueKey<String>('feature-plugins')),
      findsOneWidget,
    );
  });

  testWidgets('文件入口：仅本会话文件、未创建会话上传自动建会话并绑定、只引用不管理', (
    WidgetTester tester,
  ) async {
    final _ComposerClient client = _ComposerClient();
    await _pump(
      tester,
      client,
      onPickFile: () async => PickedUploadFile(
        name: '新文件.txt',
        bytes: Uint8List.fromList(utf8.encode('hello')),
        mimeType: 'text/plain',
      ),
    );

    await _openEntry(tester, 'composer-file-entry');
    expect(
      find.byKey(const ValueKey<String>('composer-sheet-files')),
      findsOneWidget,
    );
    expect(find.text('本会话文件 (0)'), findsOneWidget);
    // 新口径：输入框文件弹层绝不展示未绑定/全局文件。
    expect(find.textContaining('添加未绑定文件'), findsNothing);
    expect(find.text('访谈纪要.txt'), findsNothing);
    expect(find.text('项目截图.png'), findsNothing);
    expect(
      find.byKey(const ValueKey<String>('composer-file-upload')),
      findsOneWidget,
    );

    await tester.tap(
      find.byKey(const ValueKey<String>('composer-file-upload')),
    );
    await _pumpAsync(tester);
    await _pumpAsync(tester);
    expect(client.createSessionCalls, hasLength(1));
    expect(client.uploadCalls, hasLength(1));
    expect(client.uploadCalls.single['filename'], '新文件.txt');
    expect(client.uploadCalls.single['kind'], 'file');
    expect(client.uploadCalls.single['visibility'], 'dept');
    expect(client.uploadCalls.single['session_id'], 'srv-session-1');
    expect(find.textContaining('已上传并绑定 新文件.txt 到本会话'), findsOneWidget);
    expect(
      find.byKey(
        const ValueKey<String>('composer-session-file-row-d-upload'),
      ),
      findsOneWidget,
    );
    expect(find.text('本会话文件 (1)'), findsOneWidget);

    await tester.tap(
      find.byKey(
        const ValueKey<String>('composer-session-file-row-d-upload'),
      ),
    );
    await _pumpAsync(tester);
    expect(find.text('文件 · 新文件.txt'), findsOneWidget);
    // 弹层内不提供管理按钮。
    expect(
      find.byKey(const ValueKey<String>('session-file-delete-d-upload')),
      findsNothing,
    );
    expect(
      find.byKey(const ValueKey<String>('session-file-rename-d-upload')),
      findsNothing,
    );

    await tester.tap(
      find.byKey(
        const ValueKey<String>('composer-session-file-row-d-upload'),
      ),
    );
    await _pumpAsync(tester);
    expect(find.text('文件 · 新文件.txt'), findsNothing);
  });

  testWidgets('发送普通聊天时携带 file_ids、清空临时标签、已选会话文件仍保留', (
    WidgetTester tester,
  ) async {
    final _ComposerClient client = _ComposerClient();
    client.sessions = const <SessionNode>[
      SessionNode(
        sessionId: 'srv-session-1',
        title: '主会话',
        status: 'done',
        updatedAt: '2026-12-17T20:10:00+0800',
      ),
    ];
    client.sessionFilesBySession['srv-session-1'] = const <DataObjectInfo>[
      DataObjectInfo(
        id: 'd-old',
        title: '访谈纪要.txt',
        kind: 'file',
        visibility: 'dept',
        tags: <String>[],
        sizeBytes: 2048,
        mime: 'text/plain',
        updatedAt: '2026-12-16T09:00:00+0800',
        sessionId: 'srv-session-1',
        sessionTitle: '主会话',
      ),
    ];
    await _pump(tester, client);
    await _openSession(tester, 'srv-session-1');

    await _openEntry(tester, 'composer-skill-entry');
    await tester.tap(
      find.byKey(const ValueKey<String>('composer-skill-row-skill-weekly')),
    );
    await _pumpAsync(tester);
    await _closeSheet(tester);

    await _openEntry(tester, 'composer-plugin-entry');
    await tester.tap(
      find.byKey(const ValueKey<String>('composer-connector-row-c-github')),
    );
    await _pumpAsync(tester);
    await _closeSheet(tester);

    await _openEntry(tester, 'composer-file-entry');
    await tester.tap(
      find.byKey(
        const ValueKey<String>('composer-session-file-row-d-old'),
      ),
    );
    await _pumpAsync(tester);
    await _closeSheet(tester);

    expect(find.text('技能 · 周报生成'), findsOneWidget);
    expect(find.text('插件 · GitHub'), findsOneWidget);
    expect(find.text('文件 · 访谈纪要.txt'), findsOneWidget);

    await tester.enterText(
      find.byKey(const ValueKey<String>('composer-input')),
      '帮我整理本周工作',
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('composer-send')));
    await _pumpAsync(tester);
    await _pumpAsync(tester);

    expect(client.streamCalls, hasLength(1));
    expect(
      client.streamCalls.single['content'],
      '[使用技能：周报生成]\n'
      '[使用插件：GitHub]\n'
      '帮我整理本周工作',
    );
    expect(client.streamCalls.single['file_ids'], <String>['d-old']);
    expect(find.text('技能 · 周报生成'), findsNothing);
    expect(find.text('插件 · GitHub'), findsNothing);
    expect(
      find.byKey(const ValueKey<String>('composer-tag-file-d-old')),
      findsNothing,
    );
    expect(find.textContaining('已收到'), findsWidgets);
    final SharedPreferences prefs = await SharedPreferences.getInstance();
    expect(
      prefs.getStringList('repace_recent_skills_v1'),
      contains('skill-weekly'),
    );

    await _openEntry(tester, 'composer-skill-entry');
    expect(find.text('常用 (1)'), findsOneWidget);
    expect(
      find.byKey(const ValueKey<String>('composer-skill-recent-skill-weekly')),
      findsOneWidget,
    );
    await _closeSheet(tester);

    await _openEntry(tester, 'composer-file-entry');
    expect(
      find.byKey(
        const ValueKey<String>('composer-session-file-row-d-old'),
      ),
      findsOneWidget,
    );
  });

  testWidgets('发送 /run 电脑任务时同样携带 file_ids', (WidgetTester tester) async {
    final _ComposerClient client = _ComposerClient();
    client.sessions = const <SessionNode>[
      SessionNode(
        sessionId: 'srv-session-1',
        title: '主会话',
        status: 'done',
        updatedAt: '2026-12-17T20:10:00+0800',
      ),
    ];
    client.sessionFilesBySession['srv-session-1'] = const <DataObjectInfo>[
      DataObjectInfo(
        id: 'd-new',
        title: '项目截图.png',
        kind: 'file',
        visibility: 'dept',
        tags: <String>[],
        sizeBytes: 1024,
        mime: 'image/png',
        updatedAt: '2026-12-17T09:00:00+0800',
        sessionId: 'srv-session-1',
        sessionTitle: '主会话',
      ),
    ];
    await _pump(tester, client);
    await _openSession(tester, 'srv-session-1');

    await _openEntry(tester, 'composer-skill-entry');
    await tester.tap(
      find.byKey(const ValueKey<String>('composer-skill-row-skill-table')),
    );
    await _pumpAsync(tester);
    await _closeSheet(tester);

    await _openEntry(tester, 'composer-plugin-entry');
    await tester.tap(
      find.byKey(const ValueKey<String>('composer-connector-row-c-github')),
    );
    await _pumpAsync(tester);
    await _closeSheet(tester);

    await _openEntry(tester, 'composer-file-entry');
    await tester.tap(
      find.byKey(
        const ValueKey<String>('composer-session-file-row-d-new'),
      ),
    );
    await _pumpAsync(tester);
    await _closeSheet(tester);

    await tester.enterText(
      find.byKey(const ValueKey<String>('composer-input')),
      '/run echo hi',
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey<String>('composer-send')));
    await _pumpAsync(tester);
    await _pumpAsync(tester);

    expect(client.createTaskCalls, hasLength(1));
    expect(
      client.createTaskCalls.single['instruction'],
      '[使用技能：表格助手]\n'
      '[使用插件：GitHub]\n'
      'echo hi',
    );
    expect(client.createTaskCalls.single['file_ids'], <String>['d-new']);
    expect(client.createTaskCalls.single['session_id'], 'srv-session-1');
    expect(find.text('技能 · 表格助手'), findsNothing);
    expect(find.text('插件 · GitHub'), findsNothing);
    expect(
      find.byKey(const ValueKey<String>('composer-tag-file-d-new')),
      findsNothing,
    );
  });

  testWidgets('会话文件：输入弹层仅最近 10 条无管理；查看文件页全量管理且切换会话隔离', (
    WidgetTester tester,
  ) async {
    final _ComposerClient client = _ComposerClient();
    client.sessions = const <SessionNode>[
      SessionNode(
        sessionId: 's-a',
        title: '会话A',
        status: 'done',
        updatedAt: '2026-12-17T20:10:00+0800',
      ),
      SessionNode(
        sessionId: 's-b',
        title: '会话B',
        status: 'done',
        updatedAt: '2026-12-17T20:09:00+0800',
      ),
    ];
    final List<DataObjectInfo> aFiles = <DataObjectInfo>[
      for (int i = 1; i <= 10; i++)
        DataObjectInfo(
          id: 'd-a-$i',
          title: 'A文件 $i.txt',
          kind: 'file',
          visibility: 'dept',
          tags: const <String>[],
          sizeBytes: 1000 + i,
          mime: 'text/plain',
          updatedAt: '2026-12-17T20:0${i % 10}:00+0800',
          sessionId: 's-a',
          sessionTitle: '会话A',
        ),
    ];
    client.sessionFilesBySession['s-a'] = List<DataObjectInfo>.from(aFiles);
    client.files = List<DataObjectInfo>.from(aFiles);
    String? savedPath;
    String? clipboardText;
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      SystemChannels.platform,
      (MethodCall call) async {
        if (call.method == 'Clipboard.setData') {
          clipboardText =
              (call.arguments as Map<Object?, Object?>)['text'] as String?;
        }
        return null;
      },
    );
    addTearDown(
      () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        null,
      ),
    );
    await _pump(
      tester,
      client,
      onSaveFile: (String name, Uint8List bytes, String? mime) async {
        savedPath = 'Download/$name';
        return savedPath;
      },
    );

    await _openSession(tester, 's-a');
    expect(client.sessionFetchCalls, contains('s-a'));

    // 输入框「文件」弹层：只列最近 10 条本会话文件，无管理功能。
    await _openEntry(tester, 'composer-file-entry');
    expect(find.text('本会话文件 (10)'), findsOneWidget);
    final Finder recentRows = find.byWidgetPredicate(
      (Widget w) =>
          w.key is ValueKey<String> &&
          (w.key! as ValueKey<String>).value.startsWith(
            'composer-session-file-row-',
          ),
    );
    expect(recentRows, findsWidgets);
    expect(
      find.byKey(const ValueKey<String>('session-file-rename-d-a-1')),
      findsNothing,
    );
    expect(
      find.byKey(const ValueKey<String>('session-file-delete-d-a-1')),
      findsNothing,
    );
    await _closeSheet(tester);

    // 顶部「查看文件」：本会话全部文件 + 完整管理。
    await tester.tap(find.byKey(const ValueKey<String>('session-view-files')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.byKey(const ValueKey<String>('session-files-page')), findsOneWidget);
    expect(find.text('本会话文件 (10)'), findsOneWidget);
    for (int i = 1; i <= 10; i++) {
      expect(
        find.byKey(ValueKey<String>('session-file-row-d-a-$i')),
        findsOneWidget,
      );
    }

    // 重命名（真实 PATCH）
    await _scrollToInPage(
      tester,
      find.byKey(const ValueKey<String>('session-file-rename-d-a-1')),
    );
    await tester.tap(
      find.byKey(const ValueKey<String>('session-file-rename-d-a-1')),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    await tester.enterText(
      find.byKey(const ValueKey<String>('session-file-rename-input')),
      'A文件 1 已改名',
    );
    await tester.tap(
      find.byKey(const ValueKey<String>('session-file-rename-save')),
    );
    await _pumpAsync(tester);
    await _pumpAsync(tester);
    expect(
      client.patchCalls.any(
        (Map<String, dynamic> e) =>
            e['id'] == 'd-a-1' && e['title'] == 'A文件 1 已改名',
      ),
      isTrue,
    );
    expect(find.text('A文件 1 已改名'), findsWidgets);

    // 复制文本内容（成功提示）
    await _scrollToInPage(
      tester,
      find.byKey(const ValueKey<String>('session-file-copy-d-a-1')),
    );
    await tester.tap(
      find.byKey(const ValueKey<String>('session-file-copy-d-a-1')),
    );
    await _pumpAsync(tester);
    await _pumpAsync(tester);
    expect(find.textContaining('已复制「A文件 1 已改名」的文本内容'), findsOneWidget);
    expect(clipboardText, contains('COPY-TEXT-OK'));

    // 下载保存
    await _scrollToInPage(
      tester,
      find.byKey(const ValueKey<String>('session-file-download-d-a-1')),
    );
    await tester.tap(
      find.byKey(const ValueKey<String>('session-file-download-d-a-1')),
    );
    await _pumpAsync(tester);
    await _pumpAsync(tester);
    expect(savedPath, 'Download/A文件 1.txt');
    expect(find.textContaining('已保存 A文件 1.txt'), findsOneWidget);

    // 从会话移除（真实 DELETE 解绑）
    await _scrollToInPage(
      tester,
      find.byKey(const ValueKey<String>('session-file-unbind-d-a-2')),
    );
    await tester.tap(
      find.byKey(const ValueKey<String>('session-file-unbind-d-a-2')),
    );
    await _pumpAsync(tester);
    await _pumpAsync(tester);
    expect(client.unbindCalls, hasLength(1));
    expect(client.unbindCalls.single['session_id'], 's-a');
    expect(client.unbindCalls.single['data_id'], 'd-a-2');
    expect(find.text('本会话文件 (9)'), findsOneWidget);
    expect(
      find.byKey(const ValueKey<String>('session-file-row-d-a-2')),
      findsNothing,
    );

    // 删除文件（二次确认 + 真实 DELETE /api/v1/data/{id}）
    await _scrollToInPage(
      tester,
      find.byKey(const ValueKey<String>('session-file-delete-d-a-3')),
    );
    await tester.tap(
      find.byKey(const ValueKey<String>('session-file-delete-d-a-3')),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(client.deleteCalls, isEmpty);
    await tester.tap(
      find.byKey(const ValueKey<String>('session-file-delete-confirm-d-a-3')),
    );
    await _pumpAsync(tester);
    await _pumpAsync(tester);
    expect(client.deleteCalls, contains('d-a-3'));
    expect(find.text('本会话文件 (8)'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey<String>('feature-back')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));

    // 切换会话 B：重新拉取 B 的文件，A 的文件绝不出现。
    await _openSession(tester, 's-b');
    expect(client.sessionFetchCalls, contains('s-b'));
    await _openEntry(tester, 'composer-file-entry');
    expect(find.text('本会话文件 (0)'), findsOneWidget);
    expect(
      find.byKey(
        const ValueKey<String>('composer-session-file-row-d-a-1'),
      ),
      findsNothing,
    );
    expect(find.text('A文件 1 已改名'), findsNothing);
    expect(find.textContaining('已在其他会话'), findsNothing);
  });
}
