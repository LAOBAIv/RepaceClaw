import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:dio/dio.dart';

import 'api_config.dart';
import 'avatar_utils.dart';
import 'feature_models.dart';
import 'models.dart';
import 'session_tree.dart';
import 'settings_models.dart';
import 'sse_parser.dart';

/// 业务/网络异常，界面上直接展示 [message]。
class ApiException implements Exception {
  ApiException(this.message, {this.statusCode});

  final String message;
  final int? statusCode;

  bool get isUnauthorized => statusCode == 401;

  @override
  String toString() => message;
}

/// 只走 REST + SSE 的接口客户端（不直连设备 WebSocket）。
class ApiClient {
  ApiClient({required String baseUrl, this.token})
    : _baseUrl = normalizeBaseUrl(baseUrl) {
    _dio = Dio(
      BaseOptions(
        baseUrl: _baseUrl,
        connectTimeout: ApiConfig.connectTimeout,
        receiveTimeout: ApiConfig.receiveTimeout,
        sendTimeout: ApiConfig.sendTimeout,
        contentType: Headers.jsonContentType,
        responseType: ResponseType.json,
        // 4xx/5xx 自己解析错误体，不抛默认异常
        validateStatus: (code) => code != null && code < 500,
      ),
    );
  }

  final String _baseUrl;

  /// 登录后写入的 Bearer token。
  String? token;

  late final Dio _dio;

  String get baseUrl => _baseUrl;

  /// 把服务端返回的同源相对路径（如头像 `/api/v1/auth/avatars/...`）
  /// 补全成当前控制面基址。
  String resolveUrl(String pathOrUrl) => resolveAvatarUrl(_baseUrl, pathOrUrl);

  static String normalizeBaseUrl(String input) {
    var url = input.trim();
    if (url.isEmpty) {
      url = ApiConfig.defaultBaseUrl;
    }
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      url = 'https://$url';
    }
    while (url.endsWith('/')) {
      url = url.substring(0, url.length - 1);
    }
    return url;
  }

  Map<String, String> _authHeaders([Map<String, String>? extra]) {
    return <String, String>{
      if (token != null && token!.isNotEmpty)
        'Authorization': 'Bearer $token',
      ...?extra,
    };
  }

  // ---------------------------------------------------------------- 认证

  /// `POST /api/v1/auth/login`
  Future<LoginResult> login({
    required String username,
    required String password,
  }) async {
    try {
      final res = await _dio.post<dynamic>(
        '/api/v1/auth/login',
        data: <String, dynamic>{'username': username, 'password': password},
      );
      _ensureOk(res);
      final body = _asMap(res.data);
      final value = body['token']?.toString();
      if (value == null || value.isEmpty) {
        throw ApiException('登录响应里没有 token');
      }
      token = value;
      return LoginResult(
        token: value,
        userId: (body['user_id'] ?? username).toString(),
      );
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  // ---------------------------------------------------------------- 设备

  /// `GET /api/v1/devices`
  Future<List<DeviceInfo>> fetchDevices() async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/devices',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      final body = _asMap(res.data);
      final list = body['devices'];
      if (list is! List) {
        return const <DeviceInfo>[];
      }
      return list
          .whereType<Map>()
          .map((e) => DeviceInfo.fromJson(Map<String, dynamic>.from(e)))
          .toList(growable: false);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  // ---------------------------------------------------------------- 模型

  /// `GET /api/v1/models`，模型清单。
  ///
  /// 服务端没上线这个接口（实测 404）或超时都会抛 [ApiException]，
  /// 由调用方回落到 [kBuiltinModels]。
  Future<List<ModelOption>> fetchModels() async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/models',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return parseModelList(res.data);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  // ---------------------------------------------------------------- 对话消息

  /// `GET /api/v1/chat/messages?session_id=<id>&since=<最后一条 message_id>`。
  ///
  /// 带 `since` 即增量。接口未就绪（404）时抛 [ApiException]，由页面跳过本轮
  /// 轮询，不影响任务链路；其它错误由页面低频记录，不再完全静默。
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/chat/messages',
        queryParameters: <String, dynamic>{
          'session_id': sessionId,
          if (since != null && since.isNotEmpty) 'since': since,
        },
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return parseChatMessages(res.data);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  // ---------------------------------------------------------------- 任务

  /// `POST /api/v1/tasks`
  Future<TaskRecord> createTask({
    required String instruction,
    String sessionId = 'default',
    String? deviceId,
    String? model,
    String? reasoningEffort,
    List<String>? fileIds,
  }) async {
    try {
      final List<String> cleanFileIds = _cleanFileIds(fileIds);
      final res = await _dio.post<dynamic>(
        '/api/v1/tasks',
        data: <String, dynamic>{
          'instruction': instruction,
          'session_id': sessionId,
          if (deviceId != null && deviceId.isNotEmpty) 'device_id': deviceId,
          if (model != null && model.isNotEmpty) 'model': model,
          if (reasoningEffort != null && reasoningEffort.isNotEmpty)
            'reasoning_effort': reasoningEffort,
          if (cleanFileIds.isNotEmpty) 'file_ids': cleanFileIds,
        },
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      final body = _asMap(res.data);
      final taskId = body['task_id']?.toString();
      if (taskId == null || taskId.isEmpty) {
        throw ApiException('下发任务响应里没有 task_id');
      }
      return TaskRecord.fromJson(body);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `GET /api/v1/tasks?session_id=default`，任务历史列表。
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/tasks',
        queryParameters: <String, dynamic>{'session_id': sessionId},
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      final body = _asMap(res.data);
      final list = body['tasks'];
      if (list is! List) {
        return const <TaskRecord>[];
      }
      return list
          .whereType<Map>()
          .map((e) => TaskRecord.fromJson(Map<String, dynamic>.from(e)))
          .toList(growable: false);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `GET /api/v1/tasks/{task_id}`
  Future<TaskRecord> fetchTask(String taskId) async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/tasks/$taskId',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return TaskRecord.fromJson(_asMap(res.data));
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `POST /api/v1/tasks/{task_id}/cancel`，返回最新状态（通常是 `canceled`）。
  Future<String> cancelTask(String taskId) async {
    try {
      final res = await _dio.post<dynamic>(
        '/api/v1/tasks/$taskId/cancel',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      final body = _asMap(res.data);
      return (body['status'] ?? 'canceled').toString();
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  // ---------------------------------------------------------------- 会话

  /// `GET /api/v1/sessions?include_archived=true&status=...`
  ///
  /// 侧栏需要展示「置顶 / 进行中 / 已归档」三分类，必须带回 archived=true 的会话；
  /// 返回行里的 pinned / archived 布尔值由 [parseSessionList] 保留。
  Future<List<SessionNode>> fetchSessions({String? status}) async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/sessions',
        queryParameters: <String, dynamic>{
          'include_archived': 'true',
          if (status != null && status.isNotEmpty) 'status': status,
        },
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return parseSessionList(res.data);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `GET /api/v1/data?q=&limit=`：资料库检索（只新增方法，已有签名不动）。
  ///
  /// 服务端没上线该接口时抛 [ApiException]，由搜索页文案兜底。
  /// 返回原始 JSON 行；标题字段兼容 `title` / `name`。
  Future<List<Map<String, dynamic>>> listData({
    String? q,
    int limit = 20,
  }) async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/data',
        queryParameters: <String, dynamic>{
          if (q != null && q.trim().isNotEmpty) 'q': q.trim(),
          'limit': limit,
        },
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      final Object? body = res.data;
      final Object? list = body is Map
          ? (body['items'] ?? body['data'] ?? body['results'])
          : body;
      if (list is! List) {
        return const <Map<String, dynamic>>[];
      }
      return list
          .whereType<Map>()
          .map((Map<dynamic, dynamic> e) => Map<String, dynamic>.from(e))
          .toList(growable: false);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `POST /api/v1/sessions`：parent_id 为空即主会话，非空即挂到主会话下。
  Future<SessionNode> createSession({
    required String title,
    String? parentId,
    String? workspaceId,
    String? deviceId,
  }) async {
    try {
      final res = await _dio.post<dynamic>(
        '/api/v1/sessions',
        data: <String, dynamic>{
          'title': title,
          if (parentId != null && parentId.isNotEmpty) 'parent_id': parentId,
          if (workspaceId != null && workspaceId.isNotEmpty)
            'workspace_id': workspaceId,
          if (deviceId != null && deviceId.isNotEmpty) 'device_id': deviceId,
        },
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      final Map<String, dynamic> body = _asMap(res.data);
      if ('${body['id'] ?? body['session_id']}'.isEmpty) {
        throw ApiException('新建会话响应里没有 id');
      }
      return SessionNode.fromJson(body);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `PATCH /api/v1/sessions/{id}`：改标题、改父级（[clearParent] 置空即提升）、
  /// 改状态。只传需要改的字段。
  Future<SessionNode> updateSession(
    String id, {
    String? title,
    String? parentId,
    bool clearParent = false,
    String? status,
  }) async {
    try {
      final res = await _dio.patch<dynamic>(
        '/api/v1/sessions/$id',
        data: <String, dynamic>{
          'title': ?title,
          if (clearParent)
            'parent_id': null
          else
            'parent_id': ?parentId,
          'status': ?status,
        },
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return SessionNode.fromJson(_asMap(res.data));
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `PATCH /api/v1/sessions/{id}`：真实切换置顶 / 归档标记。
  ///
  /// body 只传需要改的字段：`{"pinned":true/false}` 或 `{"archived":true/false}`，
  /// 返回服务端最新会话行（含 pinned / archived / status）。
  Future<SessionNode> patchSessionFlags(
    String id, {
    bool? pinned,
    bool? archived,
  }) async {
    try {
      final res = await _dio.patch<dynamic>(
        '/api/v1/sessions/$id',
        data: <String, dynamic>{
          'pinned': ?pinned,
          'archived': ?archived,
        },
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return SessionNode.fromJson(_asMap(res.data));
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `DELETE /api/v1/sessions/{id}`：归档并级联子会话（历史接口，继续用于删除入口）。
  Future<void> archiveSession(String id) async {
    try {
      final res = await _dio.delete<dynamic>(
        '/api/v1/sessions/$id',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  // ------------------------------------------------------------ 侧栏功能页

  /// `GET /api/v1/tasks`：工作台任务统计（不带 session_id 过滤）。
  Future<List<TaskRecord>> fetchAllTasks({int limit = 100}) async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/tasks',
        queryParameters: <String, dynamic>{'limit': limit},
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      final Object? body = res.data;
      final Object? list = body is Map
          ? (body['tasks'] ?? body['items'] ?? body['data'])
          : body;
      if (list is! List) {
        return const <TaskRecord>[];
      }
      return list
          .whereType<Map>()
          .map((Map<dynamic, dynamic> e) =>
              TaskRecord.fromJson(Map<String, dynamic>.from(e)))
          .where((TaskRecord task) => task.taskId.isNotEmpty)
          .toList(growable: false);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `GET /api/v1/models`：工作台需要 context / price / enabled 等详情字段。
  Future<ModelCatalog> fetchModelDetails() async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/models',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return ModelCatalog.fromJson(res.data);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `GET /api/v1/models/quota`
  Future<ModelQuota> fetchModelQuota() async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/models/quota',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return ModelQuota.fromJson(res.data);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `GET /api/v1/schedules`
  Future<List<ScheduleInfo>> fetchSchedules() async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/schedules',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return parseScheduleList(res.data);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `POST /api/v1/schedules`：后端字段名为 `cron_expr`。
  Future<ScheduleInfo> createSchedule({
    required String title,
    required String cron,
    required String prompt,
    String? deviceId,
    bool enabled = true,
  }) async {
    try {
      final res = await _dio.post<dynamic>(
        '/api/v1/schedules',
        data: <String, dynamic>{
          'title': title,
          'cron_expr': cron,
          'prompt': prompt,
          'device_id':
              deviceId == null || deviceId.trim().isEmpty ? null : deviceId,
          'enabled': enabled,
        },
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return ScheduleInfo.fromJson(_asMap(res.data));
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `PATCH /api/v1/schedules/{id}`：只发送本次要修改的字段。
  Future<ScheduleInfo> patchSchedule(
    String id, {
    String? title,
    String? cron,
    String? prompt,
    String? deviceId,
    bool clearDevice = false,
    bool? enabled,
  }) async {
    try {
      final res = await _dio.patch<dynamic>(
        '/api/v1/schedules/${Uri.encodeComponent(id)}',
        data: <String, dynamic>{
          'title': ?title,
          'cron_expr': ?cron,
          'prompt': ?prompt,
          if (clearDevice)
            'device_id': null
          else
            'device_id': ?deviceId,
          'enabled': ?enabled,
        },
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return ScheduleInfo.fromJson(_asMap(res.data));
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `DELETE /api/v1/schedules/{id}`
  Future<void> deleteSchedule(String id) async {
    try {
      final res = await _dio.delete<dynamic>(
        '/api/v1/schedules/${Uri.encodeComponent(id)}',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `POST /api/v1/schedules/{id}/run`：立即真实触发一次并返回 task_id 等。
  Future<Map<String, dynamic>> runSchedule(String id) async {
    try {
      final res = await _dio.post<dynamic>(
        '/api/v1/schedules/${Uri.encodeComponent(id)}/run',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return _asMap(res.data);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `GET /api/v1/connectors`
  Future<List<ConnectorInfo>> fetchConnectors() async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/connectors',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return parseConnectorList(res.data);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `PATCH /api/v1/connectors/{id}`：body `{status: enabled|disabled}`。
  Future<void> updateConnectorStatus(String id, String status) async {
    try {
      final res = await _dio.patch<dynamic>(
        '/api/v1/connectors/${Uri.encodeComponent(id)}',
        data: <String, dynamic>{'status': status},
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `GET /api/v1/skills`：保留服务端空列表 reason 与已检查目录。
  Future<SkillsCatalog> fetchSkills() async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/skills',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return SkillsCatalog.fromJson(res.data);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  // ------------------------------------------------------------ 资料库

  /// `GET /api/v1/data?limit=&kind=&q=`
  Future<DataListResult> fetchDataObjects({
    String? q,
    String? kind,
    int limit = 200,
  }) async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/data',
        queryParameters: <String, dynamic>{
          'limit': limit,
          if (kind != null && kind.isNotEmpty) 'kind': kind,
          if (q != null && q.trim().isNotEmpty) 'q': q.trim(),
        },
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return parseDataList(res.data);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `POST /api/v1/data`：multipart 上传（file/title/kind/visibility/session_id）。
  Future<DataObjectInfo> uploadDataObject({
    required String filename,
    required Uint8List bytes,
    String? mimeType,
    String? title,
    String kind = 'file',
    String visibility = 'private',
    String? sessionId,
  }) async {
    try {
      final MultipartFile file = MultipartFile.fromBytes(
        bytes,
        filename: filename,
        contentType: mimeType == null || mimeType.isEmpty
            ? null
            : DioMediaType.parse(mimeType),
      );
      final FormData form = FormData.fromMap(<String, dynamic>{
        'file': file,
        'title': title == null || title.trim().isEmpty
            ? filename
            : title.trim(),
        'kind': kind,
        'visibility': visibility,
        if (sessionId != null && sessionId.isNotEmpty)
          'session_id': sessionId,
      });
      final res = await _dio.post<dynamic>(
        '/api/v1/data',
        data: form,
        options: Options(headers: _authHeaders({'Accept': 'application/json'})),
      );
      _ensureOk(res);
      return DataObjectInfo.fromJson(_asMap(res.data));
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `GET /api/v1/sessions/{id}/files`：当前会话绑定的文件（唯一真实来源）。
  Future<List<DataObjectInfo>> fetchSessionFiles(String sessionId) async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/sessions/${Uri.encodeComponent(sessionId)}/files',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return _parseSessionFileList(res.data, sessionId);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `POST /api/v1/sessions/{id}/files`：body `{"data_ids":[...]}`。
  ///
  /// 单会话限制由服务端强制；文件已属于其他会话时返回 409（中文原因），
  /// 这里原样透传为 [ApiException]（含 statusCode 与后端 message）。
  Future<List<DataObjectInfo>> bindSessionFiles(
    String sessionId,
    List<String> dataIds,
  ) async {
    try {
      final res = await _dio.post<dynamic>(
        '/api/v1/sessions/${Uri.encodeComponent(sessionId)}/files',
        data: <String, dynamic>{
          'data_ids': dataIds
              .map((String e) => e.trim())
              .where((String e) => e.isNotEmpty)
              .toList(),
        },
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      final body = _asMap(res.data);
      final Object? files = body['files'] ?? body['items'] ?? body['data'];
      if (files is List) {
        return _parseSessionFileList(
          <String, dynamic>{'session_id': sessionId, 'files': files},
          sessionId,
        );
      }
      // 后端只返回成功标记时重新拉取真实列表，绝不本地拼假数据。
      return await fetchSessionFiles(sessionId);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `DELETE /api/v1/sessions/{id}/files/{data_id}`：从会话移除文件（解绑）。
  Future<void> unbindSessionFile(String sessionId, String dataId) async {
    try {
      final res = await _dio.delete<dynamic>(
        '/api/v1/sessions/${Uri.encodeComponent(sessionId)}/files/'
        '${Uri.encodeComponent(dataId)}',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  List<DataObjectInfo> _parseSessionFileList(Object? raw, String sessionId) {
    final Map<String, dynamic> body = _asMap(raw);
    final String returnedSession = (body['session_id'] ?? '').toString().trim();
    if (returnedSession.isNotEmpty && returnedSession != sessionId) {
      throw ApiException(
        '服务端返回的会话文件归属（$returnedSession）与当前会话不一致',
        statusCode: 409,
      );
    }
    final Object? list = body['files'] ?? body['items'] ?? body['data'];
    final DataListResult parsed = parseDataList(<String, dynamic>{
      'items': list is List ? list : const <Object?>[],
    });
    // 行内带了归属字段时必须与当前会话一致，防止串用其它会话文件。
    for (final DataObjectInfo item in parsed.items) {
      final String? owner = item.sessionId;
      if (owner != null && owner.isNotEmpty && owner != sessionId) {
        throw ApiException(
          '文件「${item.title}」属于其他会话，已拒绝在当前会话展示',
          statusCode: 409,
        );
      }
    }
    return parsed.items;
  }

  /// `PATCH /api/v1/data/{id}`：标题 / 标签 / 可见范围。
  Future<DataObjectInfo> patchDataObject(
    String id, {
    String? title,
    List<String>? tags,
    String? visibility,
  }) async {
    try {
      final res = await _dio.patch<dynamic>(
        '/api/v1/data/${Uri.encodeComponent(id)}',
        data: <String, dynamic>{
          'title': ?title,
          'tags': ?tags,
          'visibility': ?visibility,
        },
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return DataObjectInfo.fromJson(_asMap(res.data));
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `DELETE /api/v1/data/{id}`
  Future<void> deleteDataObject(String id) async {
    try {
      final res = await _dio.delete<dynamic>(
        '/api/v1/data/${Uri.encodeComponent(id)}',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `GET /api/v1/data/{id}/download`：带 Bearer 下载并解析文件名。
  Future<DataDownload> downloadDataObject(String id) async {
    try {
      final res = await _dio.get<List<int>>(
        '/api/v1/data/${Uri.encodeComponent(id)}/download',
        options: Options(
          responseType: ResponseType.bytes,
          headers: _authHeaders(<String, String>{'Accept': '*/*'}),
        ),
      );
      final int code = res.statusCode ?? 0;
      if (code < 200 || code >= 300) {
        String message = '';
        final List<int>? raw = res.data;
        if (raw != null && raw.isNotEmpty) {
          try {
            final Object? decoded =
                json.decode(utf8.decode(raw, allowMalformed: true));
            if (decoded is Map) {
              final Map<String, dynamic> map = Map<String, dynamic>.from(decoded);
              message =
                  (map['error'] ?? map['detail'] ?? map['message'] ?? '')
                      .toString();
            }
          } catch (_) {
            message = utf8.decode(raw, allowMalformed: true);
          }
        }
        throw ApiException(
          message.isEmpty ? '下载失败（HTTP $code）' : message,
          statusCode: code,
        );
      }
      final List<int> data = res.data ?? const <int>[];
      final String disposition =
          res.headers.value('content-disposition') ?? '';
      String filename = _parseDownloadFilename(disposition);
      if (filename.isEmpty) {
        filename = 'data-$id';
      }
      final String type = res.headers.value('content-type') ?? '';
      return DataDownload(
        bytes: Uint8List.fromList(data),
        filename: filename,
        contentType: type,
      );
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  static String _parseDownloadFilename(String header) {
    if (header.isEmpty) {
      return '';
    }
    final RegExp star = RegExp(
      r'filename\*\s*=\s*(?:UTF-8\x27\x27)?([^;]+)',
      caseSensitive: false,
    );
    final RegExpMatch? starMatch = star.firstMatch(header);
    if (starMatch != null) {
      String value = starMatch.group(1)!.trim();
      if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
        value = value.substring(1, value.length - 1);
      }
      try {
        return Uri.decodeComponent(value);
      } catch (_) {
        return value;
      }
    }
    final RegExp plain = RegExp(
      r'filename\s*=\s*"?([^";]+)"?',
      caseSensitive: false,
    );
    final RegExpMatch? plainMatch = plain.firstMatch(header);
    return plainMatch == null ? '' : plainMatch.group(1)!.trim();
  }

  // ------------------------------------------------------------ 账号与设置

  /// `GET /api/v1/auth/me`：当前登录账号资料（含可能的头像字段）。
  Future<AccountProfile> fetchMe() async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/auth/me',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return AccountProfile.fromJson(res.data);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `PATCH /api/v1/auth/me`：修改显示名称等资料。
  Future<AccountProfile> updateMe({String? displayName}) async {
    try {
      final res = await _dio.patch<dynamic>(
        '/api/v1/auth/me',
        data: <String, dynamic>{
          'display_name': ?displayName,
        },
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return AccountProfile.fromJson(res.data);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `POST /api/v1/auth/me/avatar`：multipart 字段 `file`，成功返回最新头像地址。
  Future<String> uploadMyAvatar({
    required Uint8List bytes,
    required String filename,
    String? mimeType,
  }) async {
    try {
      final MultipartFile file = MultipartFile.fromBytes(
        bytes,
        filename: filename,
        contentType: DioMediaType.parse(
          avatarMimeTypeFor(filename, mimeType),
        ),
      );
      final FormData form = FormData.fromMap(<String, dynamic>{'file': file});
      final res = await _dio.post<dynamic>(
        '/api/v1/auth/me/avatar',
        data: form,
        options: Options(headers: _authHeaders({'Accept': 'application/json'})),
      );
      _ensureOk(res);
      final Map<String, dynamic> body = _asMap(res.data);
      final Map<String, dynamic> data = body['data'] is Map
          ? Map<String, dynamic>.from(body['data'] as Map)
          : body;
      final String avatarUrl = (data['avatar_url'] ?? '').toString().trim();
      if (avatarUrl.isEmpty) {
        throw ApiException('头像上传成功但服务端未返回头像地址');
      }
      return avatarUrl;
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `DELETE /api/v1/auth/me/avatar`：删除头像并恢复默认，成功返回 `avatar_url: ""`。
  Future<String> deleteMyAvatar() async {
    try {
      final res = await _dio.delete<dynamic>(
        '/api/v1/auth/me/avatar',
        options: Options(headers: _authHeaders({'Accept': 'application/json'})),
      );
      _ensureOk(res);
      final Map<String, dynamic> body = _asMap(res.data);
      final Map<String, dynamic> data = body['data'] is Map
          ? Map<String, dynamic>.from(body['data'] as Map)
          : body;
      return (data['avatar_url'] ?? '').toString().trim();
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `POST /api/v1/auth/password`：修改当前账号密码。
  Future<void> changePassword({
    required String oldPassword,
    required String newPassword,
  }) async {
    try {
      final res = await _dio.post<dynamic>(
        '/api/v1/auth/password',
        data: <String, dynamic>{
          'old_password': oldPassword,
          'new_password': newPassword,
        },
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `GET /api/v1/subscription`：当前账号真实套餐/订阅状态。
  Future<SubscriptionInfo> fetchSubscription() async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/subscription',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return SubscriptionInfo.fromJson(res.data);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `GET /api/v1/plans`：套餐名称/价格/权益清单。
  Future<PlanCatalog> fetchPlans() async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/plans',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return PlanCatalog.fromJson(res.data);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `GET /api/v1/prefs`：账号偏好（字号、记忆、通知等）。
  Future<UserPrefs> fetchPrefs() async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/prefs',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return UserPrefs.fromJson(res.data);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `PUT /api/v1/prefs`：整份偏好写回服务端。
  Future<UserPrefs> putPrefs(Map<String, dynamic> prefs) async {
    try {
      final res = await _dio.put<dynamic>(
        '/api/v1/prefs',
        data: prefs,
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      final Object? body = res.data;
      if (body is Map && body['prefs'] is Map) {
        return UserPrefs.fromJson(body);
      }
      if (body is Map && body.isNotEmpty && body['ok'] == null) {
        // 服务端若直接返回偏好字段则采用，否则以提交值回显。
        final Map<String, dynamic> echoed = Map<String, dynamic>.from(body);
        if (echoed['font_size'] != null ||
            echoed['memory_enabled'] != null ||
            echoed['theme'] != null) {
          return UserPrefs(echoed);
        }
      }
      return UserPrefs(Map<String, dynamic>.from(prefs));
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `GET /api/v1/auth/sessions`：账号当前安全会话列表。
  Future<List<AuthSessionInfo>> fetchAuthSessions() async {
    try {
      final res = await _dio.get<dynamic>(
        '/api/v1/auth/sessions',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      return parseAuthSessions(res.data);
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  /// `DELETE /api/v1/auth/sessions`：退出其他登录设备。
  Future<int> revokeOtherAuthSessions() async {
    try {
      final res = await _dio.delete<dynamic>(
        '/api/v1/auth/sessions',
        options: Options(headers: _authHeaders()),
      );
      _ensureOk(res);
      final Map<String, dynamic> body = _asMap(res.data);
      final Object? count = body['revoked'] ?? body['count'] ?? body['deleted'];
      if (count is num) return count.round();
      if (count != null) return int.tryParse(count.toString()) ?? 0;
      return 0;
    } on DioException catch (e) {
      throw _errorFrom(e);
    }
  }

  // ---------------------------------------------------------------- SSE

  /// `GET /api/v1/tasks/{task_id}/events`
  ///
  /// Flutter 的 `http` 包不支持流式读取，这里用 dio 的 `ResponseType.stream`
  /// 拿到原始字节流，再用 `utf8.decoder` 做跨分片的增量解码（中文不会乱码），
  /// 交给 [SseParser] 按 `id/event/data` 解析。收到 `done` 即结束。
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) async* {
    final Response<ResponseBody> res;
    try {
      res = await _dio.get<ResponseBody>(
        '/api/v1/tasks/$taskId/events',
        options: Options(
          responseType: ResponseType.stream,
          receiveTimeout: ApiConfig.streamReceiveTimeout,
          headers: _authHeaders({
            'Accept': 'text/event-stream',
            'Cache-Control': 'no-cache',
            if (lastEventId != null && lastEventId.isNotEmpty)
              'Last-Event-ID': lastEventId,
          }),
        ),
        cancelToken: cancelToken,
      );
    } on DioException catch (e) {
      throw _errorFrom(e);
    }

    if (res.statusCode != null && res.statusCode! >= 400) {
      throw ApiException('订阅事件流失败（HTTP ${res.statusCode}）',
          statusCode: res.statusCode);
    }

    final body = res.data;
    if (body == null) {
      return;
    }

    final parser = SseParser();
    final stream = body.stream
        .cast<List<int>>()
        .transform(utf8.decoder); // 跨分片的 UTF-8 增量解码

    await for (final text in stream) {
      for (final frame in parser.addChunk(text)) {
        final event = TaskEvent.fromFrame(frame);
        yield event;
        if (event.isTerminal) {
          return; // done 到达，停止读取
        }
      }
    }
    for (final frame in parser.flush()) {
      final event = TaskEvent.fromFrame(frame);
      yield event;
      if (event.isTerminal) {
        return;
      }
    }
  }

  /// `POST /api/v1/chat`：真实流式对话（SSE：meta / delta / done / error）。
  ///
  /// 帧格式对齐 Web `shared/chat.ts` 与 PC `chatStream`：
  /// - `delta` 帧把增量文本回调给 [onDelta]（兼容 `delta` / `text` / `content`）；
  /// - `done` 或 `data: [DONE]` 结束本轮并回调 [onDone]；
  /// - `error` 帧抛出中文友好的 [ApiException]；
  /// - 连接中断 / 未收到 done 也抛出 [ApiException]，由调用方 finally 恢复发送状态。
  ///
  /// [deviceId] 只在真实设备时传；空值或直连哨兵 `__direct_chat__` 一律省略，
  /// 让服务端走纯对话，不进入电脑设备模式。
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
    final bool realDevice =
        deviceId != null &&
        deviceId.isNotEmpty &&
        deviceId != kDirectChatDeviceId;

    final Response<ResponseBody> res;
    try {
      res = await _dio.post<ResponseBody>(
        '/api/v1/chat',
        data: <String, dynamic>{
          'session_id': sessionId,
          'content': content,
          if (model != null && model.isNotEmpty) 'model': model,
          if (realDevice) 'device_id': deviceId,
          if (reasoningEffort != null && reasoningEffort.isNotEmpty)
            'reasoning_effort': reasoningEffort,
          if (agentId != null && agentId.isNotEmpty) 'agent_id': agentId,
          if (_cleanFileIds(fileIds).isNotEmpty)
            'file_ids': _cleanFileIds(fileIds),
        },
        options: Options(
          responseType: ResponseType.stream,
          receiveTimeout: ApiConfig.streamReceiveTimeout,
          headers: _authHeaders({
            'Accept': 'text/event-stream',
            'Cache-Control': 'no-cache',
          }),
        ),
        cancelToken: cancelToken,
      );
    } on DioException catch (e) {
      throw _errorFrom(e);
    }

    final int code = res.statusCode ?? 0;
    if (code < 200 || code >= 300) {
      final String raw = await _readStreamText(res.data);
      final Map<String, dynamic> body = _asMap(raw);
      final String detail = _errorMessageText(
        body['error'] ?? body['detail'] ?? body['message'],
      );
      throw ApiException(
        detail.isEmpty ? '对话请求失败（HTTP $code）' : _friendlyChatError(detail),
        statusCode: code,
      );
    }

    final body = res.data;
    if (body == null) {
      throw ApiException('AI 回复连接中断，请重试');
    }

    bool finished = false;
    void handleFrame(SseFrame frame) {
      final String data = frame.data.trim();
      if (data == '[DONE]') {
        finished = true;
        onDone?.call(const ChatStreamDone());
        return;
      }
      if (data.isEmpty) {
        return;
      }
      Object? decoded;
      try {
        decoded = jsonDecode(data);
      } on FormatException {
        // 兼容服务端把增量文本直接放在 data 里的情况。
        if (frame.event == 'delta' || frame.event == 'message') {
          onDelta(data);
        }
        return;
      }
      if (decoded is! Map) {
        if (frame.event == 'delta' || frame.event == 'message') {
          onDelta(decoded.toString());
        }
        return;
      }
      final Map<String, dynamic> payload = Map<String, dynamic>.from(decoded);
      final String type = (payload['type'] ?? frame.event).toString();
      switch (type) {
        case 'meta':
          onMeta?.call(ChatStreamMeta.fromJson(payload));
          break;
        case 'delta':
          final String piece = _chatDeltaText(payload);
          if (piece.isNotEmpty) {
            onDelta(piece);
          }
          break;
        case 'done':
          finished = true;
          onDone?.call(ChatStreamDone.fromJson(payload));
          break;
        case 'error':
          final Object? err =
              payload['message'] ?? payload['error'] ?? payload['detail'] ??
                  payload['code'];
          throw ApiException(_friendlyChatError(err));
        default:
          // 兼容 OpenAI 风格帧：没有 type 时从 choices 里取增量。
          final String piece = _chatDeltaText(payload);
          if (piece.isNotEmpty) {
            onDelta(piece);
          }
          break;
      }
    }

    final parser = SseParser();
    final stream = body.stream.cast<List<int>>().transform(utf8.decoder);
    try {
      await for (final text in stream) {
        for (final SseFrame frame in parser.addChunk(text)) {
          handleFrame(frame);
          if (finished) {
            return;
          }
        }
      }
      for (final SseFrame frame in parser.flush()) {
        handleFrame(frame);
        if (finished) {
          return;
        }
      }
    } on ApiException {
      rethrow;
    } on DioException catch (e) {
      throw _errorFrom(e);
    } catch (_) {
      throw ApiException('AI 回复连接中断，请重试');
    }
    if (!finished) {
      throw ApiException('AI 回复连接中断，请重试');
    }
  }

  String _chatDeltaText(Map<String, dynamic> payload) {
    for (final String key in <String>['delta', 'text', 'content']) {
      final Object? value = payload[key];
      if (value is String && value.isNotEmpty) {
        return value;
      }
    }
    final Object? choices = payload['choices'];
    if (choices is List && choices.isNotEmpty) {
      final Object? first = choices.first;
      if (first is Map) {
        final Object? delta = first['delta'];
        if (delta is Map && delta['content'] is String) {
          return delta['content'] as String;
        }
        final Object? message = first['message'];
        if (message is Map && message['content'] is String) {
          return message['content'] as String;
        }
      }
    }
    return '';
  }

  Future<String> _readStreamText(ResponseBody? body) async {
    if (body == null) {
      return '';
    }
    final BytesBuilder bytes = BytesBuilder(copy: false);
    try {
      await for (final List<int> chunk in body.stream.cast<List<int>>()) {
        bytes.add(chunk);
      }
      return utf8.decode(bytes.takeBytes(), allowMalformed: true);
    } catch (_) {
      return '';
    }
  }

  String _errorMessageText(Object? raw) {
    if (raw == null) {
      return '';
    }
    if (raw is Map) {
      final Map<String, dynamic> map = Map<String, dynamic>.from(raw);
      return _errorMessageText(
        map['message'] ?? map['error'] ?? map['detail'] ?? map['code'],
      );
    }
    final String text = raw.toString().trim();
    if (text.startsWith('{')) {
      try {
        final Object? decoded = jsonDecode(text);
        if (decoded is Map) {
          final String nested = _errorMessageText(decoded);
          if (nested.isNotEmpty) {
            return nested;
          }
        }
      } on FormatException {
        // 不是 JSON，按普通文本处理。
      }
    }
    return text;
  }

  String _friendlyChatError(Object? raw) {
    final String text = _errorMessageText(raw);
    if (text.isEmpty) {
      return 'AI 回复失败，请稍后重试';
    }
    final String lower = text.toLowerCase();
    if (text.contains('登录') ||
        lower.contains('unauthorized') ||
        lower.contains('401')) {
      return '登录已失效，请重新登录后再试';
    }
    if (lower.contains('rate limit') ||
        lower.contains('too many') ||
        text.contains('频繁')) {
      return '请求过于频繁，请稍后重试';
    }
    if (lower.contains('timeout') || text.contains('超时')) {
      return 'AI 响应超时，请稍后重试';
    }
    if (!RegExp(r'[\u4e00-\u9fff]').hasMatch(text)) {
      return '对话失败：$text';
    }
    return text;
  }

  // ---------------------------------------------------------------- 内部

  void _ensureOk(Response<dynamic> res) {
    final code = res.statusCode ?? 0;
    if (code >= 200 && code < 300) {
      return;
    }
    final Object? rawBody = res.data;
    final body = _asMap(rawBody);
    String message = _errorMessageText(
      body['error'] ?? body['detail'] ?? body['message'],
    );
    if (message.isEmpty && rawBody is String) {
      message = _errorMessageText(rawBody);
    }
    throw ApiException(
      message.isEmpty ? '请求失败（HTTP $code）' : message,
      statusCode: code,
    );
  }

  static List<String> _cleanFileIds(List<String>? input) {
    if (input == null) {
      return const <String>[];
    }
    final List<String> out = <String>[];
    for (final String raw in input) {
      final String value = raw.trim();
      if (value.isNotEmpty && !out.contains(value)) {
        out.add(value);
      }
    }
    return out;
  }

  Map<String, dynamic> _asMap(dynamic data) {
    if (data is Map<String, dynamic>) {
      return data;
    }
    if (data is Map) {
      return Map<String, dynamic>.from(data);
    }
    if (data is String && data.isNotEmpty) {
      try {
        final decoded = json.decode(data);
        if (decoded is Map) {
          return Map<String, dynamic>.from(decoded);
        }
      } on FormatException {
        // 不是 JSON，忽略
      }
    }
    return <String, dynamic>{};
  }

  ApiException _errorFrom(DioException e) {
    final res = e.response;
    if (res != null) {
      final Object? rawBody = res.data;
      final body = _asMap(rawBody);
      String message = _errorMessageText(
        body['error'] ?? body['detail'] ?? body['message'],
      );
      if (message.isEmpty && rawBody is String) {
        message = _errorMessageText(rawBody);
      }
      if (message.isNotEmpty) {
        return ApiException(message, statusCode: res.statusCode);
      }
      return ApiException('请求失败（HTTP ${res.statusCode}）',
          statusCode: res.statusCode);
    }
    switch (e.type) {
      case DioExceptionType.connectionTimeout:
      case DioExceptionType.sendTimeout:
        return ApiException('连接超时，检查服务器地址和网络');
      case DioExceptionType.receiveTimeout:
        return ApiException('服务端响应超时');
      case DioExceptionType.cancel:
        return ApiException('请求已取消');
      case DioExceptionType.badCertificate:
        return ApiException('证书校验失败，检查服务器证书');
      case DioExceptionType.connectionError:
        return ApiException('连不上服务器（${e.message ?? '网络不可达'}）');
      case DioExceptionType.badResponse:
      case DioExceptionType.unknown:
        return ApiException(e.message ?? '网络请求失败');
      default:
        return ApiException(e.message ?? '网络请求失败');
    }
  }
}
