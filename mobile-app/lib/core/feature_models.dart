import 'dart:typed_data';

String _str(Object? value) {
  if (value == null) {
    return '';
  }
  return value.toString();
}

int? _intOrNull(Object? value) {
  if (value == null) {
    return null;
  }
  if (value is int) {
    return value;
  }
  if (value is num) {
    return value.round();
  }
  return int.tryParse(value.toString());
}

num? _numOrNull(Object? value) {
  if (value == null) {
    return null;
  }
  if (value is num) {
    return value;
  }
  return num.tryParse(value.toString());
}

Map<String, dynamic> _mapOf(Object? value) {
  if (value is Map<String, dynamic>) {
    return value;
  }
  if (value is Map) {
    return Map<String, dynamic>.from(value);
  }
  return <String, dynamic>{};
}

List<Object?> _listOf(Object? value) {
  if (value is List) {
    return value;
  }
  return const <Object?>[];
}

/// 解析 `+0800` / `+08:00` / `Z` 三种时间写法。
DateTime? parseFeatureTime(String? raw) {
  if (raw == null || raw.isEmpty) {
    return null;
  }
  DateTime? parsed = DateTime.tryParse(raw);
  if (parsed == null) {
    final RegExp offset = RegExp(r'([+-]\d{2})(\d{2})$');
    if (offset.hasMatch(raw)) {
      parsed = DateTime.tryParse(
        raw.replaceFirstMapped(offset, (Match m) => '${m[1]}:${m[2]}'),
      );
    }
  }
  return parsed?.toLocal();
}

ModelInfoDetail? _modelFromJson(Map<String, dynamic> json) {
  final String id = _str(json['id']).trim();
  if (id.isEmpty) {
    return null;
  }
  final String name = _str(json['name']).trim();
  return ModelInfoDetail(
    id: id,
    name: name.isEmpty ? id : name,
    isDefault: json['default'] == true,
    enabled: json['enabled'] != false,
    context: json['context']?.toString(),
    priceIn: _numOrNull(json['price_in']),
    priceOut: _numOrNull(json['price_out']),
    raw: Map<String, dynamic>.from(json),
  );
}

/// `GET /api/v1/models` 的工作台视图：保留 context / 价格 / 启停等详情字段。
class ModelInfoDetail {
  const ModelInfoDetail({
    required this.id,
    required this.name,
    required this.isDefault,
    required this.enabled,
    this.context,
    this.priceIn,
    this.priceOut,
    this.raw = const <String, dynamic>{},
  });

  final String id;
  final String name;
  final bool isDefault;
  final bool enabled;
  final String? context;
  final num? priceIn;
  final num? priceOut;
  final Map<String, dynamic> raw;
}

class ModelCatalog {
  const ModelCatalog({
    required this.models,
    this.defaultId,
  });

  factory ModelCatalog.fromJson(Object? raw) {
    Object? list = raw;
    String? defaultId;
    if (raw is Map) {
      final Map<String, dynamic> map = Map<String, dynamic>.from(raw);
      list = map['models'] ?? map['items'] ?? map['data'];
      final Object? d = map['default_id'] ?? map['default'];
      if (d is String && d.trim().isNotEmpty) {
        defaultId = d.trim();
      }
    }
    final List<ModelInfoDetail> models = <ModelInfoDetail>[];
    for (final Object? item in _listOf(list)) {
      if (item is Map) {
        final ModelInfoDetail? model = _modelFromJson(
          Map<String, dynamic>.from(item),
        );
        if (model != null) {
          models.add(model);
        }
      }
    }
    if (defaultId == null) {
      for (final ModelInfoDetail model in models) {
        if (model.isDefault) {
          defaultId = model.id;
          break;
        }
      }
    }
    return ModelCatalog(models: models, defaultId: defaultId);
  }

  final List<ModelInfoDetail> models;
  final String? defaultId;
}

class ModelQuotaRow {
  const ModelQuotaRow({required this.id, this.used});

  factory ModelQuotaRow.fromJson(Map<String, dynamic> json) {
    return ModelQuotaRow(
      id: _str(json['id'] ?? json['model'] ?? json['model_id']),
      used: _numOrNull(json['used']),
    );
  }

  final String id;
  final num? used;
}

/// `GET /api/v1/models/quota` 的真实用量与配额。
class ModelQuota {
  const ModelQuota({
    this.used,
    this.limit,
    this.unit = '',
    this.byModel = const <ModelQuotaRow>[],
  });

  factory ModelQuota.fromJson(Object? raw) {
    Map<String, dynamic> map = _mapOf(raw);
    if (map['quota'] is Map) {
      map = Map<String, dynamic>.from(map['quota'] as Map);
    }
    return ModelQuota(
      used: _numOrNull(map['used']),
      limit: _numOrNull(map['limit']),
      unit: _str(map['unit']),
      byModel: _listOf(map['by_model'])
          .whereType<Map>()
          .map(
            (Map<dynamic, dynamic> e) =>
                ModelQuotaRow.fromJson(Map<String, dynamic>.from(e)),
          )
          .where((ModelQuotaRow row) => row.id.isNotEmpty)
          .toList(growable: false),
    );
  }

  final num? used;
  final num? limit;
  final String unit;
  final List<ModelQuotaRow> byModel;
}

/// `GET/POST/PATCH /api/v1/schedules` 的一条定时任务。
class ScheduleInfo {
  const ScheduleInfo({
    required this.id,
    required this.title,
    required this.cron,
    required this.prompt,
    required this.enabled,
    this.deviceId,
    this.lastRunAt,
    this.nextRunAt,
    this.lastTaskId,
    this.lastError,
    this.status,
    this.raw = const <String, dynamic>{},
  });

  factory ScheduleInfo.fromJson(Map<String, dynamic> input) {
    Map<String, dynamic> json = Map<String, dynamic>.from(input);
    if (json['schedule'] is Map) {
      final Map<String, dynamic> nested = _mapOf(json['schedule']);
      json = <String, dynamic>{...nested, ...json};
    }
    final String id = _str(json['id'] ?? json['schedule_id']).trim();
    final String status = _str(json['status']);
    final Object? enabledRaw = json['enabled'];
    final bool enabled = enabledRaw is bool
        ? enabledRaw
        : enabledRaw == null
        ? status != 'disabled' && status != 'paused'
        : enabledRaw.toString() == 'true' || enabledRaw.toString() == '1';
    return ScheduleInfo(
      id: id,
      title: _str(json['title'] ?? json['name']),
      cron: _str(json['cron_expr'] ?? json['cron'] ?? json['schedule']),
      prompt: _str(json['prompt'] ?? json['instruction']),
      deviceId: json['device_id'] == null || _str(json['device_id']).isEmpty
          ? null
          : _str(json['device_id']),
      enabled: enabled,
      lastRunAt: json['last_run_at'] == null && json['last_run'] == null
          ? null
          : _str(json['last_run_at'] ?? json['last_run']),
      nextRunAt: json['next_run_at'] == null && json['next_run'] == null
          ? null
          : _str(json['next_run_at'] ?? json['next_run']),
      lastTaskId: json['last_task_id'] == null ||
              _str(json['last_task_id']).isEmpty
          ? null
          : _str(json['last_task_id']),
      lastError: json['last_error'] == null ||
              _str(json['last_error']).isEmpty
          ? null
          : _str(json['last_error']),
      status: status.isEmpty ? null : status,
      raw: Map<String, dynamic>.from(json),
    );
  }

  final String id;
  final String title;
  final String cron;
  final String prompt;
  final String? deviceId;
  final bool enabled;
  final String? lastRunAt;
  final String? nextRunAt;
  final String? lastTaskId;
  final String? lastError;
  final String? status;
  final Map<String, dynamic> raw;

  String get displayTitle => title.isEmpty ? '未命名任务' : title;
}

List<ScheduleInfo> parseScheduleList(Object? raw) {
  Object? list = raw;
  if (raw is Map) {
    final Map<String, dynamic> map = Map<String, dynamic>.from(raw);
    list = map['schedules'] ?? map['items'] ?? map['data'];
  }
  final List<ScheduleInfo> out = <ScheduleInfo>[];
  for (final Object? item in _listOf(list)) {
    if (item is Map) {
      final ScheduleInfo schedule = ScheduleInfo.fromJson(
        Map<String, dynamic>.from(item),
      );
      if (schedule.id.isNotEmpty) {
        out.add(schedule);
      }
    }
  }
  return out;
}

/// 插件 / 连接器条目。
class ConnectorInfo {
  const ConnectorInfo({
    required this.id,
    required this.name,
    required this.status,
    this.version,
    this.kind,
    this.desc,
    this.raw = const <String, dynamic>{},
  });

  factory ConnectorInfo.fromJson(Map<String, dynamic> json) {
    final String id = _str(json['id'] ?? json['connector_id']).trim();
    final String name = _str(json['name'] ?? json['title']).trim();
    return ConnectorInfo(
      id: id,
      name: name.isEmpty ? id : name,
      version: json['version'] == null ? null : _str(json['version']),
      kind: json['kind'] == null ? null : _str(json['kind']),
      desc: json['desc'] == null && json['description'] == null
          ? null
          : _str(json['desc'] ?? json['description']),
      status: _str(json['status'] ?? 'disabled'),
      raw: Map<String, dynamic>.from(json),
    );
  }

  final String id;
  final String name;
  final String? version;
  final String? kind;
  final String? desc;
  final String status;
  final Map<String, dynamic> raw;

  bool get enabled => status == 'enabled';
}

List<ConnectorInfo> parseConnectorList(Object? raw) {
  Object? list = raw;
  if (raw is Map) {
    final Map<String, dynamic> map = Map<String, dynamic>.from(raw);
    list = map['connectors'] ?? map['items'] ?? map['data'];
  }
  final List<ConnectorInfo> out = <ConnectorInfo>[];
  for (final Object? item in _listOf(list)) {
    if (item is Map) {
      final ConnectorInfo connector = ConnectorInfo.fromJson(
        Map<String, dynamic>.from(item),
      );
      if (connector.id.isNotEmpty) {
        out.add(connector);
      }
    }
  }
  return out;
}

/// 一个真实技能条目（接口为空时绝不构造假条目）。
class SkillInfo {
  const SkillInfo({
    required this.id,
    required this.name,
    this.description,
    this.version,
    this.status,
    this.enabled,
    this.raw = const <String, dynamic>{},
  });

  factory SkillInfo.fromJson(Map<String, dynamic> json) {
    final String name = _str(
      json['name'] ?? json['title'] ?? json['skill_name'] ?? json['id'],
    ).trim();
    final String id = _str(json['id'] ?? json['skill_id'] ?? name).trim();
    final Object? enabledRaw = json['enabled'];
    return SkillInfo(
      id: id,
      name: name.isEmpty ? id : name,
      description: json['description'] == null && json['desc'] == null
          ? null
          : _str(json['description'] ?? json['desc']),
      version: json['version'] == null ? null : _str(json['version']),
      status: json['status'] == null ? null : _str(json['status']),
      enabled: enabledRaw is bool
          ? enabledRaw
          : enabledRaw == null
          ? null
          : enabledRaw.toString() == 'true' || enabledRaw.toString() == '1',
      raw: Map<String, dynamic>.from(json),
    );
  }

  final String id;
  final String name;
  final String? description;
  final String? version;
  final String? status;
  final bool? enabled;
  final Map<String, dynamic> raw;

  String get statusLabel {
    if (enabled != null) {
      return enabled! ? '已启用' : '已停用';
    }
    if (status != null && status!.isNotEmpty) {
      if (status == 'enabled' || status == 'active') {
        return '已启用';
      }
      if (status == 'disabled') {
        return '已停用';
      }
      return status!;
    }
    return '状态未提供';
  }

  bool get isEnabled {
    if (enabled != null) {
      return enabled!;
    }
    return status == 'enabled' || status == 'active';
  }
}

/// `GET /api/v1/skills`：真实技能列表 + 空列表原因 + 已检查目录。
class SkillsCatalog {
  const SkillsCatalog({
    required this.skills,
    this.reason,
    this.sourcesChecked = const <Map<String, dynamic>>[],
  });

  factory SkillsCatalog.fromJson(Object? raw) {
    Object? list = raw;
    String? reason;
    List<Map<String, dynamic>> sources = const <Map<String, dynamic>>[];
    if (raw is Map) {
      final Map<String, dynamic> map = Map<String, dynamic>.from(raw);
      list = map['skills'] ?? map['items'] ?? map['data'];
      final String r = _str(map['reason']).trim();
      if (r.isNotEmpty) {
        reason = r;
      }
      if (map['sources_checked'] is List) {
        sources = (map['sources_checked'] as List)
            .whereType<Map>()
            .map((Map<dynamic, dynamic> e) => Map<String, dynamic>.from(e))
            .toList(growable: false);
      }
    }
    final List<SkillInfo> skills = <SkillInfo>[];
    for (final Object? item in _listOf(list)) {
      if (item is Map) {
        final SkillInfo skill = SkillInfo.fromJson(
          Map<String, dynamic>.from(item),
        );
        if (skill.id.isNotEmpty && skill.name.isNotEmpty) {
          skills.add(skill);
        }
      }
    }
    return SkillsCatalog(
      skills: skills,
      reason: reason,
      sourcesChecked: sources,
    );
  }

  final List<SkillInfo> skills;
  final String? reason;
  final List<Map<String, dynamic>> sourcesChecked;
}

/// 资料库一条对象。
class DataObjectInfo {
  const DataObjectInfo({
    required this.id,
    required this.title,
    required this.kind,
    required this.visibility,
    required this.tags,
    this.sizeBytes,
    this.mime,
    this.createdAt,
    this.updatedAt,
    this.sessionId,
    this.sessionTitle,
    this.boundAt,
    this.filename,
    this.raw = const <String, dynamic>{},
  });

  factory DataObjectInfo.fromJson(Map<String, dynamic> json) {
    final Object? rawTags = json['tags'];
    final List<String> tags = <String>[];
    if (rawTags is List) {
      for (final Object? tag in rawTags) {
        final String value = _str(tag).trim();
        if (value.isNotEmpty) {
          tags.add(value);
        }
      }
    } else if (rawTags is String && rawTags.trim().isNotEmpty) {
      for (final String part in rawTags.split(RegExp(r'[,，\s]+'))) {
        if (part.trim().isNotEmpty) {
          tags.add(part.trim());
        }
      }
    }
    final String id = _str(json['id'] ?? json['data_id']).trim();
    final String title = _str(json['title'] ?? json['name']).trim();
    String sessionId = _str(json['session_id']).trim();
    String sessionTitle = _str(json['session_title']).trim();
    // 兼容服务端把所属会话放在 sessions 数组里的形态。
    final Object? sessions = json['sessions'];
    if (sessionId.isEmpty && sessions is List && sessions.isNotEmpty) {
      final Object? first = sessions.first;
      if (first is Map) {
        sessionId = _str(first['id'] ?? first['session_id']).trim();
      }
    }
    if (sessionId.isEmpty) {
      sessionId = _str(json['bound_session_id']).trim();
    }
    return DataObjectInfo(
      id: id,
      title: title.isEmpty ? id : title,
      kind: _str(json['kind'] ?? 'file'),
      visibility: _str(json['visibility'] ?? 'private'),
      tags: tags,
      sizeBytes: _intOrNull(json['size_bytes'] ?? json['size']),
      mime: json['mime'] == null && json['mime_type'] == null
          ? null
          : _str(json['mime'] ?? json['mime_type']),
      createdAt: json['created_at'] == null ? null : _str(json['created_at']),
      updatedAt: json['updated_at'] == null ? null : _str(json['updated_at']),
      sessionId: sessionId.isEmpty ? null : sessionId,
      sessionTitle: sessionTitle.isEmpty ? null : sessionTitle,
      boundAt: json['bound_at'] == null ? null : _str(json['bound_at']),
      filename: json['filename'] == null ? null : _str(json['filename']),
      raw: Map<String, dynamic>.from(json),
    );
  }

  final String id;
  final String title;
  final String kind;
  final String visibility;
  final List<String> tags;
  final int? sizeBytes;
  final String? mime;
  final String? createdAt;
  final String? updatedAt;

  /// 所属会话（单会话归属，由服务端真实返回；未绑定为 null）。
  final String? sessionId;
  final String? sessionTitle;
  final String? boundAt;
  final String? filename;

  final Map<String, dynamic> raw;

  DataObjectInfo copyWith({
    String? title,
    String? sessionId,
    bool clearSession = false,
    String? sessionTitle,
  }) {
    return DataObjectInfo(
      id: id,
      title: title ?? this.title,
      kind: kind,
      visibility: visibility,
      tags: tags,
      sizeBytes: sizeBytes,
      mime: mime,
      createdAt: createdAt,
      updatedAt: updatedAt,
      sessionId: clearSession ? null : (sessionId ?? this.sessionId),
      sessionTitle: clearSession
          ? null
          : (sessionTitle ?? this.sessionTitle),
      boundAt: boundAt,
      filename: filename,
      raw: raw,
    );
  }
}

class DataListResult {
  const DataListResult({required this.items, required this.total});

  final List<DataObjectInfo> items;
  final int total;
}

DataListResult parseDataList(Object? raw) {
  Object? list = raw;
  int? total;
  if (raw is Map) {
    final Map<String, dynamic> map = Map<String, dynamic>.from(raw);
    list = map['items'] ?? map['data'] ?? map['objects'] ?? map['results'];
    total = _intOrNull(map['total']);
  }
  final List<DataObjectInfo> items = <DataObjectInfo>[];
  for (final Object? item in _listOf(list)) {
    if (item is Map) {
      final DataObjectInfo object = DataObjectInfo.fromJson(
        Map<String, dynamic>.from(item),
      );
      if (object.id.isNotEmpty) {
        items.add(object);
      }
    }
  }
  return DataListResult(items: items, total: total ?? items.length);
}

class DataDownload {
  const DataDownload({
    required this.bytes,
    required this.filename,
    required this.contentType,
  });

  final Uint8List bytes;
  final String filename;
  final String contentType;
}

String formatQuotaNumber(num? value) {
  if (value == null) {
    return '—';
  }
  if (value is int || value == value.roundToDouble()) {
    return value.toInt().toString();
  }
  return value.toString();
}