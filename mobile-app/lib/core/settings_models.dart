// 账号、订阅、偏好与会话安全模型：字段兼容服务端返回的常见包裹层。

String _s(Object? value) => value == null ? '' : value.toString();

Map<String, dynamic> _m(Object? value) {
  if (value is Map<String, dynamic>) return value;
  if (value is Map) return Map<String, dynamic>.from(value);
  return <String, dynamic>{};
}

List<Object?> _l(Object? value) => value is List ? value : const <Object?>[];

num? _n(Object? value) {
  if (value is num) return value;
  if (value == null) return null;
  return num.tryParse(value.toString());
}

int? _i(Object? value) => _n(value)?.round();

/// `GET/PATCH /api/v1/auth/me` 的真实账号。
class AccountProfile {
  const AccountProfile({
    required this.userId,
    required this.displayName,
    this.role = '',
    this.deptId = '',
    this.deptName = '',
    this.avatarUrl = '',
    this.raw = const <String, dynamic>{},
  });

  factory AccountProfile.fromJson(Object? raw) {
    Map<String, dynamic> map = _m(raw);
    if (map['user'] is Map) {
      map = _m(map['user']);
    } else if (map['data'] is Map) {
      map = _m(map['data']);
    }
    final String userId = _s(
      map['user_id'] ?? map['id'] ?? map['username'],
    ).trim();
    final String displayName = _s(
      map['display_name'] ?? map['name'] ?? map['nickname'] ?? userId,
    ).trim();
    final String avatar = _s(
      map['avatar_url'] ??
          map['avatarUrl'] ??
          map['avatar'] ??
          map['picture'] ??
          map['headimgurl'],
    ).trim();
    return AccountProfile(
      userId: userId,
      displayName: displayName.isEmpty ? userId : displayName,
      role: _s(map['role'] ?? (map['is_admin'] == true ? 'admin' : '')).trim(),
      deptId: _s(map['dept_id']).trim(),
      deptName: _s(map['dept_name'] ?? map['department']).trim(),
      avatarUrl: avatar,
      raw: Map<String, dynamic>.from(map),
    );
  }

  final String userId;
  final String displayName;
  final String role;
  final String deptId;
  final String deptName;
  final String avatarUrl;
  final Map<String, dynamic> raw;

  String get displayOrId => displayName.isNotEmpty ? displayName : userId;

  AccountProfile copyWith({
    String? displayName,
    String? avatarUrl,
    Map<String, dynamic>? raw,
  }) {
    return AccountProfile(
      userId: userId,
      displayName: displayName ?? this.displayName,
      role: role,
      deptId: deptId,
      deptName: deptName,
      avatarUrl: avatarUrl ?? this.avatarUrl,
      raw: raw ?? this.raw,
    );
  }
}

class PlanInfo {
  const PlanInfo({
    required this.id,
    required this.name,
    this.price,
    this.period = '',
    this.description = '',
    this.features = const <String>[],
  });

  factory PlanInfo.fromJson(Map<String, dynamic> json) {
    final String id = _s(json['id'] ?? json['plan_id'] ?? json['code']).trim();
    final String name = _s(json['name'] ?? json['title'] ?? id).trim();
    final List<String> features = <String>[
      for (final Object? f in _l(json['features']))
        if (f is String)
          f
        else if (f is Map)
          _s(f['name'] ?? f['title'] ?? f['label']).trim(),
    ].where((String e) => e.isNotEmpty).toList(growable: false);
    return PlanInfo(
      id: id,
      name: name.isEmpty ? id : name,
      price: _n(json['price'] ?? json['monthly_price'] ?? json['amount']),
      period: _s(json['period'] ?? json['cycle'] ?? json['billing_cycle']),
      description: _s(json['description'] ?? json['desc']),
      features: features,
    );
  }

  final String id;
  final String name;
  final num? price;
  final String period;
  final String description;
  final List<String> features;
}

class PlanCatalog {
  const PlanCatalog({required this.plans, this.currentPlanId = ''});

  factory PlanCatalog.fromJson(Object? raw) {
    Object? list;
    String current = '';
    if (raw is List) {
      list = raw;
    } else {
      final Map<String, dynamic> map = _m(raw);
      list = map['plans'] ?? map['items'] ?? map['data'];
      current = _s(map['current_plan_id'] ?? map['plan_id']).trim();
    }
    final List<PlanInfo> plans = <PlanInfo>[];
    for (final Object? item in _l(list)) {
      if (item is Map) {
        final PlanInfo plan = PlanInfo.fromJson(Map<String, dynamic>.from(item));
        if (plan.id.isNotEmpty || plan.name.isNotEmpty) {
          plans.add(plan);
        }
      }
    }
    return PlanCatalog(plans: plans, currentPlanId: current);
  }

  final List<PlanInfo> plans;
  final String currentPlanId;

  PlanInfo? findById(String id) {
    for (final PlanInfo plan in plans) {
      if (plan.id == id) return plan;
    }
    return null;
  }
}

/// `GET /api/v1/subscription` 的真实订阅/套餐状态。
class SubscriptionInfo {
  const SubscriptionInfo({
    required this.planId,
    this.planName = '',
    this.status = '',
    this.renewAt = '',
    this.expiresAt = '',
    this.seats,
    this.usedSeats,
    this.quotaUsed,
    this.quotaLimit,
    this.quotaUnit = '',
    this.raw = const <String, dynamic>{},
  });

  factory SubscriptionInfo.fromJson(Object? raw) {
    Map<String, dynamic> map = _m(raw);
    if (map['subscription'] is Map) {
      map = _m(map['subscription']);
    } else if (map['data'] is Map) {
      map = _m(map['data']);
    }
    final Map<String, dynamic> plan = _m(map['plan']);
    final Map<String, dynamic> quota = _m(map['quota']);
    final Map<String, dynamic> usage = _m(map['usage']);
    return SubscriptionInfo(
      planId: _s(
        map['plan_id'] ?? map['plan_code'] ?? plan['id'] ?? map['plan'],
      ).trim(),
      planName: _s(
        map['plan_name'] ?? plan['name'] ?? map['name'],
      ).trim(),
      status: _s(map['status'] ?? map['state']).trim(),
      renewAt: _s(
        map['renew_at'] ?? map['renewal_at'] ?? map['expires_at'],
      ).trim(),
      expiresAt: _s(map['expires_at']).trim(),
      seats: _i(map['seats'] ?? map['seat_limit'] ?? map['max_seats']),
      usedSeats: _i(map['used_seats'] ?? map['active_seats']),
      quotaUsed: _n(
        map['quota_used'] ??
            map['used'] ??
            quota['used'] ??
            usage['used'] ??
            usage['quota_used'],
      ),
      quotaLimit: _n(
        map['quota_limit'] ??
            map['limit'] ??
            quota['limit'] ??
            usage['limit'] ??
            usage['quota_limit'],
      ),
      quotaUnit: _s(
        map['quota_unit'] ?? quota['unit'] ?? usage['unit'],
      ).trim(),
      raw: Map<String, dynamic>.from(map),
    );
  }

  final String planId;
  final String planName;
  final String status;
  final String renewAt;
  final String expiresAt;
  final int? seats;
  final int? usedSeats;
  final num? quotaUsed;
  final num? quotaLimit;
  final String quotaUnit;
  final Map<String, dynamic> raw;

  String get displayPlan {
    if (planName.isNotEmpty) return planName;
    if (planId.isNotEmpty) return planId;
    return '—';
  }

  String get displayStatus {
    switch (status) {
      case 'active':
        return '生效中';
      case 'trialing':
        return '试用中';
      case 'expired':
        return '已过期';
      case 'canceled':
        return '已取消';
      case 'past_due':
        return '待续费';
      default:
        return status.isEmpty ? '—' : status;
    }
  }
}

/// `GET /api/v1/auth/sessions` 的一条登录会话。
class AuthSessionInfo {
  const AuthSessionInfo({
    required this.id,
    this.device = '',
    this.ip = '',
    this.lastSeen = '',
    this.createdAt = '',
    this.current = false,
    this.userAgent = '',
  });

  factory AuthSessionInfo.fromJson(Map<String, dynamic> json) {
    return AuthSessionInfo(
      id: _s(json['id'] ?? json['session_id'] ?? json['jti']).trim(),
      device: _s(
        json['device_name'] ?? json['device'] ?? json['client'] ?? json['ua'],
      ).trim(),
      ip: _s(json['ip'] ?? json['ip_address']).trim(),
      lastSeen: _s(json['last_seen'] ?? json['last_seen_at']).trim(),
      createdAt: _s(json['created_at'] ?? json['issued_at']).trim(),
      current: json['current'] == true || json['is_current'] == true,
      userAgent: _s(json['user_agent']).trim(),
    );
  }

  final String id;
  final String device;
  final String ip;
  final String lastSeen;
  final String createdAt;
  final bool current;
  final String userAgent;
}

List<AuthSessionInfo> parseAuthSessions(Object? raw) {
  Object? list;
  if (raw is List) {
    list = raw;
  } else {
    final Map<String, dynamic> map = _m(raw);
    list = map['sessions'] ?? map['items'] ?? map['data'];
  }
  final List<AuthSessionInfo> out = <AuthSessionInfo>[];
  for (final Object? item in _l(list)) {
    if (item is Map) {
      final AuthSessionInfo s = AuthSessionInfo.fromJson(
        Map<String, dynamic>.from(item),
      );
      if (s.id.isNotEmpty) out.add(s);
    }
  }
  return out;
}

/// `GET/PUT /api/v1/prefs` 的偏好设置；保留原始 map 以便 PUT 时不丢其他字段。
class UserPrefs {
  const UserPrefs(this.raw);

  factory UserPrefs.fromJson(Object? raw) {
    Map<String, dynamic> map = _m(raw);
    if (map['prefs'] is Map) {
      map = _m(map['prefs']);
    }
    return UserPrefs(Map<String, dynamic>.from(map));
  }

  final Map<String, dynamic> raw;

  String get fontSize {
    final String value = _s(raw['font_size']);
    return value == 'small' || value == 'large' ? value : 'medium';
  }

  bool get memoryEnabled => raw['memory_enabled'] == true;

  bool flag(String key, {bool fallback = true}) {
    final Object? value = raw[key];
    return value is bool ? value : fallback;
  }

  UserPrefs copyWith(Map<String, dynamic> patch) {
    return UserPrefs(<String, dynamic>{...raw, ...patch});
  }
}