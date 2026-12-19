import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

/// 会话标题唯一归一规则：去首尾空白，空串回落「新会话」。
/// 列表节点、顶部标题、服务端返回值与本地缓存都走这一条规则，避免同名不同值。
String normalizeSessionTitle(Object? raw) {
  final String text = (raw ?? '').toString().trim();
  return text.isEmpty ? '新会话' : text;
}

/// 会话节点：父子会话只做两级（主会话 + 子会话）。
///
/// 字段口径按 `product-requirements-v1.md` 4.2 节，三个新字段名固定为
/// [parentId] / [workspaceId] / [status]，落盘 JSON 用 `parent_id` /
/// `workspace_id` / `status`，不改名。
///
/// 现状映射：一条会话对应一个任务视图，服务端任务的主键就是会话键，
/// 所以 `session_id` 直接取任务 id；本地新建、还没下发任务的会话用本地 id。
class SessionNode {
  const SessionNode({
    required this.sessionId,
    required this.title,
    required this.status,
    this.parentId,
    this.workspaceId,
    this.updatedAt,
    this.agentId = 'default',
    this.agentName = '默认助手',
    this.generationOwner,
    this.pinned = false,
    this.archived = false,
  });

  /// 正在生成这一轮的端标识：非本端（`app`）即别的设备在跑。
  final String? generationOwner;

  final String sessionId;

  /// 执行这条会话的 Agent：`agent_id` 缺失回落 `default`。
  final String agentId;

  /// Agent 名：缺失回落「默认助手」，列表第二行不空着。
  final String agentName;

  /// 空即主会话；非空指向主会话 id，最多两级。
  final String? parentId;

  /// 主会话绑定的共享目录 id；子会话为 null，读取时继承父会话。
  final String? workspaceId;

  final String title;

  /// 只有两种归一值：running / done。
  /// 服务端 `active` 是「未归档的普通会话」而不是正在生成，不能当运行中；
  /// 真正的生成中状态（running/submitted/queued/pending/in_progress）才保留 running。
  final String status;

  final String? updatedAt;

  /// 置顶：服务端 `pinned` 布尔字段（兼容历史 1/0）。
  final bool pinned;

  /// 归档：服务端 `archived` 布尔字段或 `status=archived`。
  final bool archived;

  bool get isChild => parentId != null && parentId!.isNotEmpty;

  SessionNode copyWith({
    String? parentId,
    String? workspaceId,
    String? title,
    String? status,
    String? updatedAt,
    String? agentId,
    String? agentName,
    bool? pinned,
    bool? archived,
    bool clearParent = false,
  }) {
    return SessionNode(
      sessionId: sessionId,
      parentId: clearParent ? null : (parentId ?? this.parentId),
      workspaceId: workspaceId ?? this.workspaceId,
      title: title ?? this.title,
      status: status ?? this.status,
      updatedAt: updatedAt ?? this.updatedAt,
      agentId: agentId ?? this.agentId,
      agentName: agentName ?? this.agentName,
      generationOwner: generationOwner,
      pinned: pinned ?? this.pinned,
      archived: archived ?? this.archived,
    );
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
    'session_id': sessionId,
    'parent_id': parentId,
    'workspace_id': workspaceId,
    'title': title,
    'status': status,
    'updated_at': updatedAt,
    'agent_id': agentId,
    'agent_name': agentName,
    'generation_owner': generationOwner,
    'pinned': pinned,
    'archived': archived,
  };

  static bool _flag(Object? value) =>
      value == true || value == 1 || value == '1' || value == 'true';

  static String _status(Object? value) {
    final String raw = (value ?? '').toString().trim().toLowerCase();
    switch (raw) {
      case 'running':
      case 'submitted':
      case 'queued':
      case 'pending':
      case 'in_progress':
        return 'running';
      case '':
        // 旧版本地缓存缺 status 时沿用原先的 running 兜底。
        return 'running';
      default:
        // done / completed / failed / canceled / active / archived 均不算运行中。
        return 'done';
    }
  }

  static SessionNode fromJson(Map<String, dynamic> json) {
    final Object? parent = json['parent_id'];
    final Object? workspace = json['workspace_id'];
    final Object? status = json['status'];
    final Object? id = json['session_id'] ?? json['id'];
    final Object? updated = json['updated_at'] ?? json['created_at'];
    final Object? agent = json['agent_id'];
    final Object? agentName = json['agent_name'];
    final bool archived =
        _flag(json['archived']) ||
        (status ?? '').toString().trim().toLowerCase() == 'archived';
    return SessionNode(
      sessionId: '$id',
      parentId: parent == null || '$parent'.isEmpty ? null : '$parent',
      workspaceId: workspace == null || '$workspace'.isEmpty
          ? null
          : '$workspace',
      title: normalizeSessionTitle(json['title']),
      status: _status(status),
      updatedAt: updated as String?,
      agentId: agent == null || '$agent'.trim().isEmpty
          ? 'default'
          : '$agent'.trim(),
      agentName: agentName == null || '$agentName'.trim().isEmpty
          ? '默认助手'
          : '$agentName'.trim(),
      generationOwner: json['generation_owner'] == null
          ? null
          : '${json['generation_owner']}',
      pinned: _flag(json['pinned']),
      archived: archived,
    );
  }
}

/// 会话 ID 取后 6 位显示（`#xxxxxx`）；ID 缺失时给固定占位，不显示空白。
String shortSessionId(String id) {
  final String raw = id.trim();
  if (raw.isEmpty) {
    return '#xxxxxx';
  }
  return raw.length <= 6 ? '#$raw' : '#${raw.substring(raw.length - 6)}';
}

/// 列表第二行的唯一格式：`#<会话 ID 后 6 位> · <Agent 名>`。
String sessionMetaLine(SessionNode node) {
  final String name = node.agentName.trim().isEmpty
      ? '默认助手'
      : node.agentName.trim();
  return '${shortSessionId(node.sessionId)} · $name';
}

/// 服务端会话行 → 节点；归档行也保留（带 archived=true，在「已归档」分组展示）。
SessionNode? sessionNodeFromApi(Map<String, dynamic> json) =>
    SessionNode.fromJson(json);

/// 解析 `GET /api/v1/sessions?include_archived=true` 的响应体：
/// `{sessions: [...]}` / `{items: [...]}` 或直接数组，字段用 `id` / `session_id`
/// 都认；保留归档行及 pinned/archived 标记。
List<SessionNode> parseSessionList(Object? data) {
  final Object? raw = data is Map
      ? (data['sessions'] ?? data['items'])
      : data;
  if (raw is! List) {
    return const <SessionNode>[];
  }
  return raw
      .whereType<Map>()
      .map((e) => sessionNodeFromApi(Map<String, dynamic>.from(e)))
      .whereType<SessionNode>()
      .toList(growable: false);
}

/// 侧栏三分类：置顶 / 进行中 / 已归档。
enum SessionGroupKind { pinned, active, archived }

/// 归档优先于置顶/进行中；非归档下 pinned=true 进置顶，否则进进行中。
SessionGroupKind sessionGroupOf(SessionNode node) {
  if (node.archived) {
    return SessionGroupKind.archived;
  }
  if (node.pinned) {
    return SessionGroupKind.pinned;
  }
  return SessionGroupKind.active;
}

/// 三个分组各自的会话树（每组内主会话+子会话两级，按 updated_at 倒序）。
class SessionGroups {
  const SessionGroups({
    required this.pinned,
    required this.active,
    required this.archived,
  });

  final List<SessionNode> pinned;
  final List<SessionNode> active;
  final List<SessionNode> archived;

  bool get isEmpty => pinned.isEmpty && active.isEmpty && archived.isEmpty;
}

/// 按 `parent_id` 找最顶层父会话（与 PC `rootOf(s)` 同口径）：
/// - 子会话必须跟随最顶层父会话归组（置顶父会话下的未单独置顶子会话仍归置顶）；
/// - 父级缺失或出现环时在最后一个有效祖先处停止，不丢会话。
SessionNode sessionRootOf(
  SessionNode node,
  Map<String, SessionNode> byId,
) {
  SessionNode current = node;
  final Set<String> seen = <String>{};
  while (true) {
    if (!seen.add(current.sessionId)) {
      break;
    }
    final String? parentId = current.parentId;
    if (parentId == null || parentId.isEmpty) {
      break;
    }
    final SessionNode? parent = byId[parentId];
    if (parent == null) {
      break;
    }
    current = parent;
  }
  return current;
}

/// 先按「最顶层父会话」的 pinned/archived 字段分桶，再在每个桶内调用
/// [assembleSessionTree]：
/// - 子会话始终跟随最顶层父会话归组（置顶/进行中/已归档口径与 PC 对齐）；
/// - 同组父子保持 12dp 缩进层级；
/// - 父级缺失/成环时在最高有效祖先处停住并保留该会话；
/// - 每个会话只出现一次，各组按 updated_at 倒序。
SessionGroups buildSessionGroups(List<SessionNode> nodes) {
  final Map<String, SessionNode> byId = <String, SessionNode>{
    for (final SessionNode n in nodes) n.sessionId: n,
  };
  SessionGroupKind groupOf(SessionNode n) =>
      sessionGroupOf(sessionRootOf(n, byId));
  List<SessionNode> pick(SessionGroupKind kind) => assembleSessionTree(
    nodes.where((SessionNode n) => groupOf(n) == kind).toList(growable: false),
  );
  return SessionGroups(
    pinned: pick(SessionGroupKind.pinned),
    active: pick(SessionGroupKind.active),
    archived: pick(SessionGroupKind.archived),
  );
}

/// 按 parent_id 组装两级树：主会话在前，子会话紧跟其父；超过两级或父级
/// 缺失的节点提升为主会话，保证不会出现看不见的会话。
List<SessionNode> assembleSessionTree(List<SessionNode> nodes) {
  final Map<String, SessionNode> byId = <String, SessionNode>{
    for (final SessionNode n in nodes) n.sessionId: n,
  };
  final List<SessionNode> mains = <SessionNode>[];
  final Map<String, List<SessionNode>> children = <String, List<SessionNode>>{};
  for (final SessionNode n in nodes) {
    final String? parent = n.parentId;
    final SessionNode? owner = parent == null ? null : byId[parent];
    final bool valid = parent != null && owner != null && !owner.isChild;
    if (!valid) {
      mains.add(n.parentId == null ? n : n.copyWith(clearParent: true));
      continue;
    }
    children.putIfAbsent(parent, () => <SessionNode>[]).add(n);
  }
  int newer(SessionNode a, SessionNode b) =>
      (b.updatedAt ?? '').compareTo(a.updatedAt ?? '');
  mains.sort(newer);
  final List<SessionNode> out = <SessionNode>[];
  for (final SessionNode main in mains) {
    out.add(main);
    final List<SessionNode> kids = List<SessionNode>.of(
      children[main.sessionId] ?? const <SessionNode>[],
    )..sort(newer);
    out.addAll(kids);
  }
  return out;
}

/// 会话树的本地存储：会话节点 + 折叠状态，都写在 SharedPreferences 里，
/// 服务端父子会话接口就绪后可直接换数据源，不影响界面。
class SessionTreeStore {
  SessionTreeStore({SharedPreferences? prefs}) : _injected = prefs;

  static const String treeKey = 'session_tree_v1';
  static const String collapsedKey = 'session_collapsed_v1';

  final SharedPreferences? _injected;

  Future<SharedPreferences> _prefs() async =>
      _injected ?? await SharedPreferences.getInstance();

  Future<List<SessionNode>> load() async {
    final SharedPreferences prefs = await _prefs();
    final String? raw = prefs.getString(treeKey);
    if (raw == null || raw.trim().isEmpty) {
      return const <SessionNode>[];
    }
    try {
      final Object? decoded = json.decode(raw);
      if (decoded is! List) {
        return const <SessionNode>[];
      }
      return decoded
          .whereType<Map<String, dynamic>>()
          .map(SessionNode.fromJson)
          .toList();
    } catch (_) {
      return const <SessionNode>[];
    }
  }

  Future<void> save(List<SessionNode> nodes) async {
    final SharedPreferences prefs = await _prefs();
    await prefs.setString(
      treeKey,
      json.encode(nodes.map((SessionNode n) => n.toJson()).toList()),
    );
  }

  Future<Set<String>> loadCollapsed() async {
    final SharedPreferences prefs = await _prefs();
    return (prefs.getStringList(collapsedKey) ?? const <String>[]).toSet();
  }

  Future<void> saveCollapsed(Set<String> ids) async {
    final SharedPreferences prefs = await _prefs();
    await prefs.setStringList(collapsedKey, ids.toList());
  }
}

/// 子会话继承父会话的 workspaceId；主会话用自己的。
String? effectiveWorkspaceId(SessionNode node, List<SessionNode> all) {
  if (!node.isChild) {
    return node.workspaceId;
  }
  for (final SessionNode candidate in all) {
    if (candidate.sessionId == node.parentId) {
      return candidate.workspaceId;
    }
  }
  return null;
}
