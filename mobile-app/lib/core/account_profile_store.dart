import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'api_client.dart';
import 'profile_cache.dart';
import 'settings_models.dart';

/// 全局账号资料单源（会话页顶栏、账号面板、设置页、账号管理页共用）。
///
/// 同步策略（四端头像同步规范 v1）：
/// - 启动/恢复登录：先读本地缓存秒显，再强制请求 `GET /api/v1/auth/me` 覆盖；
/// - 进入设置/账号管理：调用方触发 [refresh] 强制刷新（single-flight）；
/// - App resumed：刷新，2 秒内重复 resumed 合并为一次请求；
/// - 前台可见时每 30 秒静默单飞轮询，后台/不可见暂停；
/// - 外部端修改 `avatar_url` 后立即更新全局 profile、通知所有展示位置并回写缓存；
/// - 本端上传/删除通过 [applyLocalProfile] 立即更新并写缓存，且用写入 epoch
///   防止更早发出的 `/auth/me` 响应迟到覆盖本地最新头像。
class AccountProfileStore extends ChangeNotifier with WidgetsBindingObserver {
  AccountProfileStore({
    required this.client,
    AccountProfileCache? cache,
    this.pollInterval = const Duration(seconds: 30),
    this.resumeCoalesce = const Duration(seconds: 2),
    DateTime Function()? now,
  }) : _cache = cache ?? AccountProfileCache(),
       _now = now ?? DateTime.now;

  final ApiClient client;
  final AccountProfileCache _cache;
  final Duration pollInterval;
  final Duration resumeCoalesce;
  final DateTime Function() _now;

  AccountProfile? _profile;
  String? _error;
  bool _disposed = false;
  bool _observerAdded = false;
  bool _foreground = true;
  Timer? _pollTimer;
  Future<AccountProfile?>? _startFuture;
  Future<void>? _cacheLoadFuture;
  Future<AccountProfile?>? _inflight;
  DateTime? _lastRequestStartedAt;
  int _writeEpoch = 0;

  /// 当前最新账号资料（缓存首屏值或服务端值；失败时保留上次成功值）。
  AccountProfile? get profile => _profile;

  /// 最近一次刷新失败的可读错误；成功刷新或本地更新后清空。
  String? get error => _error;

  bool get isPolling => _pollTimer != null;

  bool get foreground => _foreground;

  /// 启动 store：注册生命周期观察、加载本地缓存、启动 30 秒前台轮询，
  /// 并立即强制拉取一次 `/auth/me`。重复调用复用同一启动 Future。
  Future<AccountProfile?> start() => _startFuture ??= _start();

  Future<AccountProfile?> _start() async {
    _registerObserver();
    await preloadCache();
    _syncPolling();
    return refresh(force: true);
  }

  /// 仅首屏缓存加载（可与 [start] 并发调用，复用同一个加载 Future）。
  Future<void> preloadCache() => _cacheLoadFuture ??= _loadCache();

  Future<void> _loadCache() async {
    final String? token = client.token;
    if (token == null || token.trim().isEmpty) return;
    final AccountProfile? cached = await _cache.load(token);
    if (_disposed || cached == null || _profile != null) return;
    _profile = cached;
    notifyListeners();
  }

  void _registerObserver() {
    if (_observerAdded || _disposed) return;
    _observerAdded = true;
    WidgetsBinding.instance.addObserver(this);
    final AppLifecycleState? state = WidgetsBinding.instance.lifecycleState;
    _foreground =
        state == null ||
        (state != AppLifecycleState.inactive &&
            state != AppLifecycleState.paused &&
            state != AppLifecycleState.hidden &&
            state != AppLifecycleState.detached);
  }

  void _unregisterObserver() {
    if (!_observerAdded) return;
    _observerAdded = false;
    WidgetsBinding.instance.removeObserver(this);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (_disposed) return;
    if (state == AppLifecycleState.resumed) {
      _foreground = true;
      _syncPolling();
      unawaited(refresh(coalesceWithin: resumeCoalesce));
      return;
    }
    _foreground = false;
    _stopPolling();
  }

  void _syncPolling() {
    if (_disposed) return;
    final bool hasToken =
        client.token != null && client.token!.trim().isNotEmpty;
    final bool shouldPoll = _foreground && hasToken;
    if (!shouldPoll) {
      _stopPolling();
      return;
    }
    _pollTimer ??= Timer.periodic(pollInterval, (_) {
      if (!_disposed && _foreground) {
        unawaited(refresh());
      }
    });
  }

  void _stopPolling() {
    _pollTimer?.cancel();
    _pollTimer = null;
  }

  /// 拉取 `/api/v1/auth/me`。
  ///
  /// - 任意时刻只允许一个请求（single-flight），并发调用复用同一 Future；
  /// - [coalesceWithin] 用于 resumed 等短时间重复触发合并；进入设置/账号管理
  ///   传 `Duration.zero` 以强制发起一次新请求；
  /// - 失败不抛出、不伪造成功；保留上次成功的 profile，写入 [error]。
  Future<AccountProfile?> refresh({
    bool force = false,
    Duration coalesceWithin = Duration.zero,
  }) {
    final String? token = client.token;
    if (token == null || token.trim().isEmpty) {
      return Future<AccountProfile?>.value(_profile);
    }
    final Future<AccountProfile?>? running = _inflight;
    if (running != null) {
      return running;
    }
    final DateTime now = _now();
    final DateTime? last = _lastRequestStartedAt;
    if (coalesceWithin > Duration.zero &&
        last != null &&
        now.difference(last) < coalesceWithin) {
      return Future<AccountProfile?>.value(_profile);
    }
    _lastRequestStartedAt = now;
    final Future<AccountProfile?> future = _refreshOnce(token);
    _inflight = future;
    future.whenComplete(() {
      if (identical(_inflight, future)) {
        _inflight = null;
      }
    });
    return future;
  }

  Future<AccountProfile?> _refreshOnce(String token) async {
    final int epochAtStart = _writeEpoch;
    final bool hadError = _error != null;
    try {
      final AccountProfile me = await client.fetchMe();
      if (_disposed) return _profile;
      if (epochAtStart == _writeEpoch) {
        final bool changed = !_sameProfile(_profile, me);
        _profile = me;
        _error = null;
        await _cache.save(token, me);
        if (_disposed) return _profile;
        if (changed || hadError) {
          notifyListeners();
        }
      }
      return _profile;
    } catch (e) {
      if (_disposed) return _profile;
      final String message = e is ApiException ? e.message : e.toString();
      final bool changed = _error != message;
      _error = message;
      if (changed) {
        notifyListeners();
      }
      return _profile;
    }
  }

  /// 本端上传/删除/改名成功后立即更新全局状态与本地缓存。
  ///
  /// 自增写入 epoch：若此前发出的 `/auth/me` 轮询迟到返回，不会覆盖本次
  /// 本地最新结果（避免旧头像回弹）。
  Future<void> applyLocalProfile(AccountProfile updated) async {
    if (_disposed) return;
    _writeEpoch += 1;
    _profile = updated;
    _error = null;
    notifyListeners();
    final String? token = client.token;
    if (token != null && token.trim().isNotEmpty) {
      await _cache.save(token, updated);
    }
  }

  static bool _sameProfile(AccountProfile? a, AccountProfile b) {
    if (a == null) return false;
    return a.userId == b.userId &&
        a.displayName == b.displayName &&
        a.avatarUrl == b.avatarUrl &&
        a.role == b.role &&
        a.deptId == b.deptId &&
        a.deptName == b.deptName;
  }

  @override
  void dispose() {
    _disposed = true;
    _stopPolling();
    _unregisterObserver();
    super.dispose();
  }
}
