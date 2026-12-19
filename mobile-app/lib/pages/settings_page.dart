import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../core/account_profile_store.dart';
import '../core/api_client.dart';
import '../core/app_prefs.dart';
import '../core/avatar_utils.dart';
import '../core/settings_models.dart';
import '../theme/app_theme.dart';
import '../widgets/account_panel.dart' show AccountEntry, AccountAvatar;
import '../widgets/feature_ui.dart';
import 'deploy_reference_page.dart';
import 'settings_detail_pages.dart';

/// 全屏设置页（点首页头像进入）：保留原有头像卡与分组卡样式，
/// 账号/套餐/设备/偏好全部读真实接口，所有条目进入真实页面或真实开关。
class SettingsPage extends StatefulWidget {
  const SettingsPage({
    super.key,
    required this.client,
    required this.account,
    this.profile,
    this.profileStore,
    this.deviceCount = 0,
    this.onLogout,
    this.onAccountUpdated,
    this.onDeviceSelected,
    this.pickAvatar,
  });

  final ApiClient client;
  final AccountEntry account;
  final AccountProfile? profile;
  final AccountProfileStore? profileStore;
  final int deviceCount;
  final Future<void> Function()? onLogout;
  final ValueChanged<AccountProfile>? onAccountUpdated;
  final Future<void> Function(String deviceId)? onDeviceSelected;
  final AvatarPickCallback? pickAvatar;

  @override
  State<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends State<SettingsPage> {
  AccountProfile? _profile;
  String _name = '未登录';
  String _userId = '';
  String _planName = '—';
  late int _deviceCount = widget.deviceCount;
  String _fontSize = 'medium';
  UserPrefs? _prefs;

  bool _planLoading = false;
  bool _deviceLoading = false;
  bool _prefsLoading = false;
  bool _memoryBusy = false;
  String? _overviewError;

  bool get _hasToken =>
      widget.client.token != null && widget.client.token!.isNotEmpty;

  @override
  void initState() {
    super.initState();
    final AccountProfile? initial = widget.profile;
    if (initial != null &&
        (initial.userId.isNotEmpty || initial.displayName.isNotEmpty)) {
      _profile = initial;
      _name = initial.displayOrId;
      _userId = initial.userId;
    } else {
      _name = widget.account.name.isEmpty ? '未登录' : widget.account.name;
      _userId = widget.account.id;
    }
    if (widget.profileStore != null) {
      widget.profileStore!.addListener(_onProfileStoreChanged);
    }
    if (_hasToken) {
      // 每次进入设置页强制刷新一次 /auth/me（与打开页面时的刷新共享 single-flight）。
      _loadAll();
    }
  }

  @override
  void dispose() {
    widget.profileStore?.removeListener(_onProfileStoreChanged);
    super.dispose();
  }

  void _onProfileStoreChanged() {
    if (!mounted) return;
    final AccountProfile? updated = widget.profileStore?.profile;
    if (updated == null) return;
    final AccountProfile? prev = _profile;
    if (prev != null &&
        prev.userId == updated.userId &&
        prev.displayName == updated.displayName &&
        prev.avatarUrl == updated.avatarUrl &&
        prev.deptId == updated.deptId &&
        prev.deptName == updated.deptName) {
      return;
    }
    setState(() {
      _profile = updated;
      if (updated.userId.isNotEmpty) _userId = updated.userId;
      if (updated.displayName.isNotEmpty || updated.userId.isNotEmpty) {
        _name = updated.displayOrId;
      }
    });
  }

  Future<void> _loadAll() async {
    await Future.wait<void>([
      _loadMe(),
      _loadPlan(),
      _loadDevices(),
      _loadPrefs(),
    ]);
  }

  Future<void> _loadMe() async {
    if (!_hasToken) return;
    final AccountProfileStore? store = widget.profileStore;
    if (store != null) {
      await store.refresh(force: true);
      if (!mounted) return;
      final AccountProfile? me = store.profile;
      if (me != null) {
        setState(() {
          _profile = me;
          if (me.userId.isNotEmpty || me.displayName.isNotEmpty) {
            _name = me.displayOrId;
            _userId = me.userId;
          }
          _overviewError = null;
        });
      }
      if (store.error != null) {
        setState(() => _overviewError = store.error);
      }
      return;
    }
    try {
      final AccountProfile me = await widget.client.fetchMe();
      if (!mounted) return;
      setState(() {
        _profile = me;
        if (me.userId.isNotEmpty || me.displayName.isNotEmpty) {
          _name = me.displayOrId;
          _userId = me.userId;
        }
      });
      widget.onAccountUpdated?.call(me);
    } catch (e) {
      if (!mounted) return;
      setState(() => _overviewError = featureErrorText(e));
    }
  }

  Future<void> _loadPlan() async {
    if (!_hasToken) return;
    setState(() {
      _planLoading = true;
    });
    try {
      final List<Object?> results = await Future.wait<Object?>([
        widget.client.fetchSubscription(),
        widget.client.fetchPlans(),
      ]);
      final SubscriptionInfo sub = results[0] as SubscriptionInfo;
      final PlanCatalog catalog = results[1] as PlanCatalog;
      final PlanInfo? matched = catalog.findById(sub.planId);
      final String label = sub.planName.isNotEmpty
          ? sub.planName
          : (matched != null && matched.name.isNotEmpty
                ? matched.name
                : sub.displayPlan);
      if (!mounted) return;
      setState(() {
        _planName = label;
        _planLoading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _planLoading = false;
        _overviewError = featureErrorText(e);
      });
    }
  }

  Future<void> _loadDevices() async {
    if (!_hasToken) return;
    setState(() {
      _deviceLoading = true;
    });
    try {
      final devices = await widget.client.fetchDevices();
      if (!mounted) return;
      setState(() {
        _deviceCount = devices.length;
        _deviceLoading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _deviceLoading = false;
        _overviewError = featureErrorText(e);
      });
    }
  }

  Future<void> _loadPrefs() async {
    if (!_hasToken) return;
    setState(() {
      _prefsLoading = true;
    });
    try {
      final UserPrefs prefs = await widget.client.fetchPrefs();
      if (!mounted) return;
      setState(() {
        _prefs = prefs;
        _fontSize = prefs.fontSize;
        _prefsLoading = false;
      });
      AppTextScale.apply(prefs.fontSize);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _prefsLoading = false;
        _overviewError = featureErrorText(e);
      });
    }
  }

  Future<void> _retryOverview() async {
    setState(() => _overviewError = null);
    if (_hasToken) {
      await _loadAll();
    }
  }

  AccountEntry get _displayAccount {
    final AccountProfile? p = _profile;
    final String name = _name.isEmpty ? '未登录' : _name;
    final String avatar = p?.avatarUrl ?? widget.account.avatarUrl;
    final String initial = name == '未登录'
        ? '未'
        : String.fromCharCode(name.runes.first);
    return AccountEntry(
      id: _userId,
      name: name,
      initial: initial,
      plan: _planName == '—' ? '' : _planName,
      org: p?.deptName.isNotEmpty == true ? p!.deptName : null,
      avatarUrl: widget.client.resolveUrl(avatar),
      avatarHeaders: widget.account.avatarHeaders,
      c1: widget.account.c1,
      c2: widget.account.c2,
    );
  }

  Future<void> _toggleMemory(bool value) async {
    final UserPrefs? current = _prefs;
    if (current == null || _memoryBusy) return;
    setState(() {
      _memoryBusy = true;
      _overviewError = null;
      _prefs = current.copyWith(<String, dynamic>{'memory_enabled': value});
    });
    try {
      final UserPrefs updated = await widget.client.putPrefs(_prefs!.raw);
      if (!mounted) return;
      setState(() {
        _prefs = updated.copyWith(<String, dynamic>{'memory_enabled': value});
        _memoryBusy = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _prefs = current;
        _memoryBusy = false;
        _overviewError = featureErrorText(e);
      });
    }
  }

  Future<void> _confirmLogout() async {
    final Future<void> Function()? cb = widget.onLogout;
    if (cb == null) return;
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext dialogContext) => AlertDialog(
        title: const Text('退出登录'),
        content: const Text('退出后需要重新输入账号密码，确定退出吗？'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('取消'),
          ),
          TextButton(
            key: const ValueKey<String>('confirm-logout'),
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('退出登录'),
          ),
        ],
      ),
    );
    if (ok == true && mounted) {
      await cb();
    }
  }

  Future<void> _openAccount() async {
    // 每次进入账号管理强制刷新一次 /auth/me（与设置页进入时的刷新 single-flight）。
    final AccountProfileStore? store = widget.profileStore;
    if (store != null) {
      await store.refresh(force: true);
      if (!mounted) return;
      final AccountProfile? latest = store.profile;
      if (latest != null) {
        _profile = latest;
        _userId = latest.userId.isNotEmpty ? latest.userId : _userId;
        _name = latest.displayOrId;
      }
    }
    final AccountProfile current =
        _profile ??
        AccountProfile(
          userId: _userId,
          displayName: _name,
          avatarUrl: widget.account.avatarUrl,
        );
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (BuildContext _) => AccountInfoPage(
          client: widget.client,
          profile: current,
          profileStore: store,
          onLogout: widget.onLogout,
          pickAvatar: widget.pickAvatar,
          onUpdated: (AccountProfile updated) {
            if (!mounted) return;
            setState(() {
              _profile = updated;
              _name = updated.displayOrId;
              _userId = updated.userId;
            });
            widget.onAccountUpdated?.call(updated);
          },
        ),
      ),
    );
  }

  Future<void> _openSubscription() async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (BuildContext _) =>
            SubscriptionSettingsPage(client: widget.client),
      ),
    );
  }

  Future<void> _openAppearance() async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (BuildContext _) =>
            AppearanceSettingsPage(client: widget.client),
      ),
    );
    if (mounted && _hasToken) {
      await _loadPrefs();
    }
  }

  Future<void> _openModels() async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (BuildContext _) => ModelSettingsPage(client: widget.client),
      ),
    );
  }

  Future<void> _openNotifications() async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (BuildContext _) =>
            NotificationSettingsPage(client: widget.client),
      ),
    );
    if (mounted && _hasToken) {
      await _loadPrefs();
    }
  }

  Future<void> _openDevices() async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (BuildContext _) => AvailableDevicesPage(
          client: widget.client,
          selectedDeviceId: null,
          onSelected: widget.onDeviceSelected,
        ),
      ),
    );
  }

  Future<void> _openSecurity() async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (BuildContext _) =>
            SecuritySessionsPage(client: widget.client),
      ),
    );
  }

  /// BU Phase 1 参考界面独立入口：仅 Mock，不传 ApiClient、不连真实执行。
  Future<void> _openDeployReference() async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (BuildContext _) => const DeployReferencePage(),
      ),
    );
  }

  String get _fontLabel {
    switch (_fontSize) {
      case 'small':
        return '小';
      case 'large':
        return '大';
      default:
        return '标准';
    }
  }

  @override
  Widget build(BuildContext context) {
    final AccountEntry account = _displayAccount;
    final String planText = _planLoading
        ? '套餐：读取中…'
        : (_planName == '—' ? '套餐：—' : '套餐：$_planName');
    final String deviceText = _deviceLoading ? '设备：读取中…' : '设备：$_deviceCount 台';
    final String idText = _userId.isEmpty ? '账号：未登录' : '账号：$_userId';
    return Scaffold(
      key: const ValueKey<String>('settings-page'),
      backgroundColor: const Color(0xFFF2F2F5),
      body: SafeArea(
        // 保留顶部安全区（刘海/状态栏）；44px 紧凑返回栏已在安全区下方，
        // Android 无安全区 inset 时布局与原来一致。
        top: true,
        child: Column(
          children: [
            SizedBox(
              height: 44,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 10),
                child: Row(
                  children: [
                    IconButton(
                      key: const ValueKey<String>('settings-back'),
                      onPressed: () => Navigator.of(context).maybePop(),
                      icon: const Icon(Icons.menu, size: 22),
                      color: AppColors.text,
                      tooltip: '返回',
                    ),
                  ],
                ),
              ),
            ),
            Expanded(
              child: ListView(
                padding: const EdgeInsets.fromLTRB(12, 10, 12, 28),
                children: [
                  _Profile(
                    account: account,
                    accountLabel: idText,
                    planLabel: planText,
                    deviceLabel: deviceText,
                    onTap: _openAccount,
                  ),
                  const SizedBox(height: 12),
                  if (_overviewError != null)
                    FeatureErrorBox(
                      text: _overviewError!,
                      onRetry: _retryOverview,
                      retryKey: const ValueKey<String>(
                        'settings-overview-retry',
                      ),
                    ),
                  _Card(
                    rows: <_Row>[
                      _Row(
                        keyValue: 'settings-row-account',
                        icon: Icons.person_outline,
                        iconBg: const Color(0xFF3B7BF6),
                        label: '账号信息',
                        trailing: _userId.isEmpty ? null : _userId,
                        onTap: _openAccount,
                      ),
                      _Row(
                        keyValue: 'settings-row-subscription',
                        icon: Icons.schedule,
                        iconBg: const Color(0xFF3B7BF6),
                        label: '订阅与额度管理',
                        trailing: _planName == '—' ? null : _planName,
                        onTap: _openSubscription,
                      ),
                    ],
                  ),
                  _Card(
                    rows: <_Row>[
                      _Row(
                        keyValue: 'settings-row-appearance',
                        icon: Icons.text_fields,
                        iconBg: const Color(0xFF6B6B73),
                        label: '外观与字号',
                        trailing: _fontLabel,
                        onTap: _openAppearance,
                      ),
                      _Row(
                        keyValue: 'settings-row-model',
                        icon: Icons.auto_awesome_outlined,
                        iconBg: const Color(0xFF3B7BF6),
                        label: '模型',
                        onTap: _openModels,
                      ),
                      _Row(
                        keyValue: 'settings-row-memory',
                        icon: Icons.memory,
                        iconBg: const Color(0xFF3B7BF6),
                        label: '记忆',
                        trailingWidget: _prefsLoading
                            ? const SizedBox(
                                width: 18,
                                height: 18,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : (_prefs == null
                                  ? TextButton(
                                      onPressed: _hasToken ? _loadPrefs : null,
                                      child: Text(_hasToken ? '重试' : '未登录'),
                                    )
                                  : Switch.adaptive(
                                      key: const ValueKey<String>(
                                        'settings-memory-switch',
                                      ),
                                      value: _prefs!.memoryEnabled,
                                      onChanged: _memoryBusy
                                          ? null
                                          : _toggleMemory,
                                    )),
                        onTap: _prefs == null
                            ? (_hasToken ? _loadPrefs : null)
                            : () => _toggleMemory(!_prefs!.memoryEnabled),
                      ),
                      _Row(
                        keyValue: 'settings-row-notification',
                        icon: Icons.notifications_none,
                        iconBg: const Color(0xFF8B5CF6),
                        label: '通知设置',
                        onTap: _openNotifications,
                      ),
                    ],
                  ),
                  _Card(
                    rows: <_Row>[
                      _Row(
                        keyValue: 'settings-row-devices',
                        icon: Icons.devices_outlined,
                        iconBg: const Color(0xFF3B7BF6),
                        label: '可用设备',
                        trailing: '$_deviceCount 台',
                        onTap: _openDevices,
                      ),
                      _Row(
                        keyValue: 'settings-row-security',
                        icon: Icons.shield_outlined,
                        iconBg: const Color(0xFF6B6B73),
                        label: '安全会话',
                        onTap: _openSecurity,
                      ),
                    ],
                  ),
                  _Card(
                    rows: <_Row>[
                      _Row(
                        keyValue: 'settings-row-deploy-reference',
                        icon: Icons.rocket_launch_outlined,
                        iconBg: const Color(0xFFFFB020),
                        label: '执行控制（参考）',
                        trailing: 'MOCK',
                        onTap: _openDeployReference,
                      ),
                    ],
                  ),
                  if (widget.onLogout != null)
                    _Card(
                      rows: <_Row>[
                        _Row(
                          keyValue: 'settings-logout',
                          icon: Icons.logout,
                          iconBg: AppColors.surfaceSunken,
                          iconColor: AppColors.danger,
                          label: '退出登录',
                          labelColor: AppColors.danger,
                          onTap: _confirmLogout,
                        ),
                      ],
                    ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _Profile extends StatelessWidget {
  const _Profile({
    required this.account,
    required this.accountLabel,
    required this.planLabel,
    required this.deviceLabel,
    required this.onTap,
  });

  final AccountEntry account;
  final String accountLabel;
  final String planLabel;
  final String deviceLabel;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Column(
      children: [
        SizedBox(
          height: 104,
          child: Stack(
            alignment: Alignment.center,
            children: [
              Positioned(
                left: 14,
                top: 34,
                child: _Cover(color: const Color(0xFFB9A6D6)),
              ),
              Positioned(
                right: 14,
                top: 34,
                child: _Cover(color: const Color(0xFFE0665C)),
              ),
              Container(
                width: 88,
                height: 88,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  border: Border.all(color: const Color(0xFFF2F2F5), width: 3),
                ),
                child: AccountAvatar(account: account, size: 82),
              ),
            ],
          ),
        ),
        const SizedBox(height: 12),
        InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(10),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  account.name,
                  key: const ValueKey<String>('settings-account-name'),
                  style: const TextStyle(
                    fontSize: 19,
                    height: 1.4,
                    fontWeight: FontWeight.w600,
                    color: AppColors.text,
                  ),
                ),
                const Icon(
                  Icons.chevron_right,
                  size: 16,
                  color: AppColors.text3,
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 6),
        Text(
          accountLabel,
          key: const ValueKey<String>('settings-account-id'),
          style: AppText.t115.copyWith(color: AppColors.text3),
        ),
        const SizedBox(height: 2),
        Wrap(
          alignment: WrapAlignment.center,
          spacing: 10,
          runSpacing: 2,
          children: [
            Text(
              planLabel,
              key: const ValueKey<String>('settings-plan-name'),
              style: AppText.t115.copyWith(color: AppColors.text3),
            ),
            Text(
              deviceLabel,
              key: const ValueKey<String>('settings-device-count'),
              style: AppText.t115.copyWith(color: AppColors.text3),
            ),
          ],
        ),
        const SizedBox(height: 16),
        SizedBox(
          height: 40,
          child: OutlinedButton(
            key: const ValueKey<String>('settings-account-manage'),
            onPressed: onTap,
            style: OutlinedButton.styleFrom(
              backgroundColor: AppColors.surface,
              side: BorderSide.none,
              padding: const EdgeInsets.symmetric(horizontal: 22),
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(12),
              ),
            ),
            child: const Text(
              '账号管理',
              style: TextStyle(
                fontSize: 14,
                fontWeight: FontWeight.w600,
                color: AppColors.text,
              ),
            ),
          ),
        ),
      ],
    );
  }
}

class _Cover extends StatelessWidget {
  const _Cover({required this.color});

  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 58,
      height: 58,
      decoration: BoxDecoration(shape: BoxShape.circle, color: color),
    );
  }
}

class _Row {
  const _Row({
    required this.icon,
    required this.iconBg,
    required this.label,
    this.keyValue,
    this.trailing,
    this.trailingWidget,
    this.iconColor = Colors.white,
    this.labelColor = AppColors.text,
    this.onTap,
  });

  final String? keyValue;
  final IconData icon;
  final Color iconBg;
  final Color iconColor;
  final String label;
  final Color labelColor;
  final String? trailing;
  final Widget? trailingWidget;
  final VoidCallback? onTap;
}

class _Card extends StatelessWidget {
  const _Card({required this.rows});

  final List<_Row> rows;

  @override
  Widget build(BuildContext context) {
    return Container(
      margin: const EdgeInsets.only(bottom: 12),
      decoration: BoxDecoration(
        color: AppColors.surface,
        borderRadius: BorderRadius.circular(16),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        children: [
          for (int i = 0; i < rows.length; i++) ...<Widget>[
            if (i > 0)
              const Divider(
                height: 0.5,
                thickness: 0.5,
                indent: 56,
                endIndent: 14,
                color: Color(0xFFF0F0F4),
              ),
            InkWell(
              key: rows[i].keyValue == null
                  ? null
                  : ValueKey<String>(rows[i].keyValue!),
              onTap: rows[i].onTap,
              child: SizedBox(
                height: 52,
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 14),
                  child: Row(
                    children: [
                      Container(
                        width: 30,
                        height: 30,
                        decoration: BoxDecoration(
                          color: rows[i].iconBg,
                          borderRadius: BorderRadius.circular(9),
                        ),
                        child: Icon(
                          rows[i].icon,
                          size: 17,
                          color: rows[i].iconColor,
                        ),
                      ),
                      const SizedBox(width: 12),
                      Expanded(
                        child: Text(
                          rows[i].label,
                          style: TextStyle(
                            fontSize: 15,
                            height: 1.4,
                            fontWeight: FontWeight.w500,
                            color: rows[i].labelColor,
                          ),
                        ),
                      ),
                      if (rows[i].trailingWidget != null)
                        rows[i].trailingWidget!
                      else ...[
                        if (rows[i].trailing != null)
                          ConstrainedBox(
                            constraints: const BoxConstraints(maxWidth: 110),
                            child: Text(
                              rows[i].trailing!,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: AppText.t13.copyWith(
                                color: AppColors.text3,
                              ),
                            ),
                          ),
                        const SizedBox(width: 4),
                        const Icon(
                          Icons.chevron_right,
                          size: 16,
                          color: Color(0xFFC4C4CC),
                        ),
                      ],
                    ],
                  ),
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }
}
