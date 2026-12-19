import 'dart:convert';

import 'sse_parser.dart';

/// `POST /api/v1/auth/login` 的响应。
class LoginResult {
  const LoginResult({required this.token, required this.userId});

  final String token;
  final String userId;
}

/// `GET /api/v1/devices` 里的一台设备。
class DeviceInfo {
  const DeviceInfo({
    required this.deviceId,
    required this.displayName,
    required this.kind,
    required this.os,
    required this.capabilities,
    required this.status,
    this.lastSeenAt,
  });

  factory DeviceInfo.fromJson(Map<String, dynamic> json) {
    final rawCaps = json['capabilities'];
    final caps = rawCaps is List
        ? rawCaps.map((e) => e.toString()).toList(growable: false)
        : const <String>[];
    return DeviceInfo(
      deviceId: (json['device_id'] ?? '').toString(),
      displayName: (json['display_name'] ?? json['device_id'] ?? '未命名设备')
          .toString(),
      kind: (json['kind'] ?? '').toString(),
      os: (json['os'] ?? '').toString(),
      capabilities: caps,
      status: (json['status'] ?? 'offline').toString(),
      lastSeenAt: json['last_seen_at']?.toString(),
    );
  }

  final String deviceId;
  final String displayName;
  final String kind;
  final String os;
  final List<String> capabilities;
  final String status;
  final String? lastSeenAt;

  bool get isOnline => status == 'online';
}

/// 设备选择里的「对话」直连哨兵：与 AI 直接对话，不把请求路由到任何电脑设备。
/// 与 Web/PC 保持一致，绝不作为 device_id 发给服务端。
const String kDirectChatDeviceId = '__direct_chat__';

/// 一条对话消息（`GET /api/v1/chat/messages`）：多端同步按 `message_id` 去重。
class ChatMessage {
  const ChatMessage({
    required this.messageId,
    required this.sessionId,
    required this.role,
    required this.text,
    this.createdAt,
    this.deviceId,
  });

  factory ChatMessage.fromJson(Map<String, dynamic> json) {
    final Object? id = json['message_id'] ?? json['id'];
    return ChatMessage(
      messageId: id == null ? '' : '$id',
      sessionId: (json['session_id'] ?? '').toString(),
      role: (json['role'] ?? 'assistant').toString(),
      text: (json['text'] ?? json['content'] ?? '').toString(),
      createdAt: json['created_at']?.toString(),
      deviceId: json['device_id']?.toString(),
    );
  }

  final String messageId;
  final String sessionId;
  final String role;
  final String text;
  final String? createdAt;
  final String? deviceId;

  bool get isUser => role == 'user';

  /// 另一台设备发出的 user 消息（本端 deviceId 不同即算远端）。
  bool isRemoteUser(String? selfDeviceId) =>
      isUser && deviceId != null && deviceId != selfDeviceId;
}

/// `POST /api/v1/chat` SSE `meta` 帧：本轮对话的元信息。
///
/// 注意服务端实测 `message_id` 是本轮 user 消息的 id，不是 assistant 落库行 id；
/// 不能拿它给 assistant 占位消息当 id，否则会和历史回流冲突。
class ChatStreamMeta {
  const ChatStreamMeta({
    this.sessionId,
    this.messageId,
    this.agentId,
    this.model,
  });

  factory ChatStreamMeta.fromJson(Map<String, dynamic> json) {
    return ChatStreamMeta(
      sessionId: json['session_id']?.toString(),
      messageId: json['message_id']?.toString(),
      agentId: json['agent_id']?.toString(),
      model: json['model']?.toString(),
    );
  }

  final String? sessionId;
  final String? messageId;
  final String? agentId;
  final String? model;
}

/// `POST /api/v1/chat` SSE `done` 帧。
class ChatStreamDone {
  const ChatStreamDone({this.finishReason, this.messageId});

  factory ChatStreamDone.fromJson(Map<String, dynamic> json) {
    return ChatStreamDone(
      finishReason: json['finish_reason']?.toString(),
      messageId: json['message_id']?.toString(),
    );
  }

  final String? finishReason;
  final String? messageId;
}

/// 解析 `GET /api/v1/chat/messages`：`{messages: [...]}` 或裸数组。
List<ChatMessage> parseChatMessages(Object? raw) {
  Object? list = raw;
  if (raw is Map) {
    list = raw['messages'];
  }
  if (list is! List) {
    return const <ChatMessage>[];
  }
  final List<ChatMessage> out = <ChatMessage>[];
  for (final Object? item in list) {
    if (item is! Map) {
      continue;
    }
    final ChatMessage m = ChatMessage.fromJson(
      Map<String, dynamic>.from(item),
    );
    if (m.messageId.isNotEmpty) {
      out.add(m);
    }
  }
  return out;
}

/// `POST /api/v1/tasks` 的响应。
class TaskRecord {
  const TaskRecord({
    required this.taskId,
    required this.sessionId,
    required this.status,
    this.deviceId,
    this.instruction,
    this.result,
    this.createdAt,
    this.startedAt,
    this.endedAt,
  });

  factory TaskRecord.fromJson(Map<String, dynamic> json) {
    return TaskRecord(
      taskId: (json['task_id'] ?? '').toString(),
      sessionId: (json['session_id'] ?? 'default').toString(),
      status: (json['status'] ?? 'submitted').toString(),
      deviceId: json['device_id']?.toString(),
      instruction: json['instruction']?.toString(),
      result: json['result']?.toString(),
      createdAt: json['created_at']?.toString(),
      startedAt: json['started_at']?.toString(),
      endedAt: json['ended_at']?.toString(),
    );
  }

  final String taskId;
  final String sessionId;
  final String status;
  final String? deviceId;
  final String? instruction;
  final String? result;
  final String? createdAt;
  final String? startedAt;
  final String? endedAt;
}

/// 时间线上的一条事件：把 SSE 帧的 `data` 解成 JSON 后的结果。
class TaskEvent {
  const TaskEvent({
    required this.event,
    required this.data,
    this.id,
    this.payload = const <String, dynamic>{},
  });

  factory TaskEvent.fromFrame(SseFrame frame) {
    var payload = const <String, dynamic>{};
    final raw = frame.data.trim();
    if (raw.isNotEmpty) {
      try {
        final decoded = json.decode(raw);
        if (decoded is Map<String, dynamic>) {
          payload = decoded;
        } else if (decoded is Map) {
          payload = Map<String, dynamic>.from(decoded);
        } else {
          payload = <String, dynamic>{'raw': decoded};
        }
      } on FormatException {
        payload = <String, dynamic>{'raw': raw};
      }
    }
    return TaskEvent(
      id: frame.id,
      event: frame.event,
      data: frame.data,
      payload: payload,
    );
  }

  final String? id;
  final String event;
  final String data;
  final Map<String, dynamic> payload;

  /// `done` 到达即任务结束，客户端应停止读取 SSE。
  bool get isTerminal => event == 'done';
}

/// 一个可选模型：`id` 是发给服务端的值，`name` 是界面上给人看的短名。
class ModelOption {
  const ModelOption({
    required this.id,
    required this.name,
    this.isDefault = false,
  });

  final String id;
  final String name;
  final bool isDefault;

  Map<String, dynamic> toJson() => <String, dynamic>{
    'id': id,
    'name': name,
    if (isDefault) 'default': true,
  };
}

/// 接口不可用时回落的内置三档（服务端没有 `/api/v1/models` 也照样能选）。
const List<ModelOption> kBuiltinModels = <ModelOption>[
  ModelOption(id: 'deepseek-flash', name: 'DeepSeek Flash', isDefault: true),
  ModelOption(id: 'deepseek-chat', name: 'DeepSeek Chat'),
  ModelOption(id: 'deepseek-reasoner', name: 'DeepSeek Reasoner'),
];

/// 内置档里的默认模型 id。
const String kBuiltinDefaultModelId = 'deepseek-flash';

/// 解析 `GET /api/v1/models`：`{models: [{id, name, default}]}`，也吃裸数组。
///
/// 列表为空表示服务端没给可用模型，调用方应回落到 [kBuiltinModels]。
List<ModelOption> parseModelList(Object? raw) {
  Object? list = raw;
  if (raw is Map) {
    list = raw['models'];
  }
  if (list is! List) {
    return const <ModelOption>[];
  }
  final List<ModelOption> out = <ModelOption>[];
  for (final Object? item in list) {
    if (item is! Map) {
      continue;
    }
    final String id = (item['id'] ?? '').toString().trim();
    if (id.isEmpty) {
      continue;
    }
    final String name = (item['name'] ?? '').toString().trim();
    out.add(
      ModelOption(
        id: id,
        name: name.isEmpty ? id : name,
        isDefault: item['default'] == true,
      ),
    );
  }
  return out;
}
