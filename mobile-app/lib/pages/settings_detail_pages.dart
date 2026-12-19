import 'package:material_ui/material_ui.dart';

import '../core/account_profile_store.dart';
import '../core/api_client.dart';
import '../core/app_prefs.dart';
import '../core/avatar_picker.dart';
import '../core/avatar_utils.dart';
import '../core/device_prefs.dart';
import '../core/feature_models.dart';
import '../core/models.dart';
import '../core/settings_models.dart';
import '../theme/app_theme.dart';
import '../widgets/account_panel.dart' show AccountAvatar, AccountEntry;
import '../widgets/feature_ui.dart';

InputDecoration _inputDecoration(String label, {String? hint}) {
  return InputDecoration(
    labelText: label,
    hintText: hint,
    border: const OutlineInputBorder(),
    isDense: true,
  );
}

String _fmtQuotaNum(num? value) {
  if (value == null) return '—';
  if (value == value.roundToDouble()) return value.round().toString();
  return value.toStringAsFixed(1);
}

// ---------------------------------------------------------------- 账号信息

class AccountInfoPage extends StatefulWidget {
  const AccountInfoPage({
    super.key,
    required this.client,
    required this.profile,
    this.profileStore,
    this.onUpdated,
    this.onLogout,
    this.pickAvatar,
  });

  final ApiClient client;
  final AccountProfile profile;
  final AccountProfileStore? profileStore;
  final ValueChanged<AccountProfile>? onUpdated;
  final Future<void> Function()? onLogout;

  /// 测试可注入的选图回调；默认使用系统相册。
  final AvatarPickCallback? pickAvatar;

  @override
  State<AccountInfoPage> createState() => _AccountInfoPageState();
}

class _AccountInfoPageState extends State<AccountInfoPage> {
  late AccountProfile _profile = widget.profile;
  late final TextEditingController _name = TextEditingController(
    text: widget.profile.displayOrId,
  );
  final TextEditingController _oldPassword = TextEditingController();
  final TextEditingController _newPassword = TextEditingController();
  final TextEditingController _confirmPassword = TextEditingController();

  bool _loadingMe = false;
  bool _savingName = false;
  bool _changingPassword = false;
  String? _meError;
  String? _nameError;
  String? _nameMessage;
  String? _passwordError;
  String? _passwordMessage;

  late final AvatarPickCallback _pickAvatar =
      widget.pickAvatar ?? pickAvatarFromGallery;
  AvatarPickedFile? _pickedAvatar;
  bool _avatarUploading = false;
  bool _avatarDeleting = false;
  String? _avatarError;
  String? _avatarMessage;

  bool get _avatarBusy => _avatarUploading || _avatarDeleting;

  bool get _hasToken =>
      widget.client.token != null && widget.client.token!.isNotEmpty;

  String _avatarErrorText(Object error) {
    if (error is ApiException) {
      return error.message;
    }
    return error.toString();
  }

  @override
  void initState() {
    super.initState();
    widget.profileStore?.addListener(_onProfileStoreChanged);
    if (_hasToken) {
      // 每次进入账号管理都强制刷新一次 /auth/me。
      _loadMe();
    }
  }

  @override
  void dispose() {
    widget.profileStore?.removeListener(_onProfileStoreChanged);
    _name.dispose();
    _oldPassword.dispose();
    _newPassword.dispose();
    _confirmPassword.dispose();
    super.dispose();
  }

  void _onProfileStoreChanged() {
    if (!mounted) return;
    final AccountProfile? updated = widget.profileStore?.profile;
    if (updated == null) return;
    if (updated.userId == _profile.userId &&
        updated.displayName == _profile.displayName &&
        updated.avatarUrl == _profile.avatarUrl &&
        updated.deptId == _profile.deptId &&
        updated.deptName == _profile.deptName) {
      return;
    }
    setState(() => _profile = updated);
  }

  /// 本端上传/删除/改名：有共享 store 时写 store（同步全局+缓存），
  /// 无 store 的独立页面测试继续走 onUpdated 回调。
  Future<void> _applyProfileUpdate(AccountProfile updated) async {
    final AccountProfileStore? store = widget.profileStore;
    if (store != null) {
      await store.applyLocalProfile(updated);
      return;
    }
    widget.onUpdated?.call(updated);
  }

  Future<void> _loadMe() async {
    setState(() {
      _loadingMe = true;
      _meError = null;
    });
    final AccountProfileStore? store = widget.profileStore;
    if (store != null) {
      await store.refresh(force: true);
      if (!mounted) return;
      final AccountProfile? me = store.profile;
      setState(() {
        if (me != null && (me.userId.isNotEmpty || me.displayName.isNotEmpty)) {
          _profile = me;
          _name.text = me.displayOrId;
        }
        _meError = store.error;
        _loadingMe = false;
      });
      return;
    }
    try {
      final AccountProfile me = await widget.client.fetchMe();
      if (!mounted) return;
      setState(() {
        if (me.userId.isNotEmpty || me.displayName.isNotEmpty) {
          _profile = me;
          _name.text = me.displayOrId;
        }
        _loadingMe = false;
      });
      if (me.userId.isNotEmpty || me.displayName.isNotEmpty) {
        widget.onUpdated?.call(me);
      }
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _meError = featureErrorText(e);
        _loadingMe = false;
      });
    }
  }

  Future<void> _saveName() async {
    final String value = _name.text.trim();
    if (value.isEmpty) {
      setState(() {
        _nameError = '显示名称不能为空';
        _nameMessage = null;
      });
      return;
    }
    setState(() {
      _savingName = true;
      _nameError = null;
      _nameMessage = null;
    });
    try {
      final AccountProfile returned = await widget.client.updateMe(
        displayName: value,
      );
      final bool serverEchoedName =
          returned.raw['display_name'] != null &&
          returned.displayName.isNotEmpty;
      final AccountProfile merged = AccountProfile(
        userId: returned.userId.isNotEmpty ? returned.userId : _profile.userId,
        displayName: serverEchoedName ? returned.displayName : value,
        role: returned.role.isNotEmpty ? returned.role : _profile.role,
        deptId: returned.deptId.isNotEmpty ? returned.deptId : _profile.deptId,
        deptName: returned.deptName.isNotEmpty
            ? returned.deptName
            : _profile.deptName,
        avatarUrl: returned.avatarUrl.isNotEmpty
            ? returned.avatarUrl
            : _profile.avatarUrl,
        raw: <String, dynamic>{
          ..._profile.raw,
          ...returned.raw,
          'display_name': serverEchoedName ? returned.displayName : value,
        },
      );
      if (!mounted) return;
      setState(() {
        _profile = merged;
        _name.text = merged.displayOrId;
        _savingName = false;
        _nameMessage = '显示名称已保存';
      });
      await _applyProfileUpdate(merged);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _savingName = false;
        _nameError = featureErrorText(e);
      });
    }
  }

  Future<void> _chooseAvatar() async {
    if (_avatarBusy) return;
    setState(() {
      _avatarError = null;
      _avatarMessage = null;
    });
    try {
      final AvatarPickedFile? picked = await _pickAvatar();
      if (!mounted || picked == null) return;
      final String error = validateAvatarFile(picked);
      if (error.isNotEmpty) {
        setState(() {
          _pickedAvatar = null;
          _avatarError = error;
        });
        return;
      }
      setState(() {
        _pickedAvatar = picked;
        _avatarError = null;
        _avatarMessage = null;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _pickedAvatar = null;
        _avatarError = '无法读取图片，请检查相册权限后重试';
      });
    }
  }

  Future<void> _uploadAvatar() async {
    final AvatarPickedFile? picked = _pickedAvatar;
    if (_avatarBusy || picked == null) return;
    final String error = validateAvatarFile(picked);
    if (error.isNotEmpty) {
      setState(() {
        _pickedAvatar = null;
        _avatarError = error;
      });
      return;
    }
    setState(() {
      _avatarUploading = true;
      _avatarError = null;
      _avatarMessage = null;
    });
    try {
      final String avatarUrl = await widget.client.uploadMyAvatar(
        bytes: picked.bytes,
        filename: picked.filename,
        mimeType: picked.mimeType,
      );
      if (!mounted) return;
      final AccountProfile updated = _profile.copyWith(
        avatarUrl: avatarUrl,
        raw: <String, dynamic>{..._profile.raw, 'avatar_url': avatarUrl},
      );
      setState(() {
        _profile = updated;
        _pickedAvatar = null;
        _avatarUploading = false;
        _avatarMessage = '头像已更新';
      });
      await _applyProfileUpdate(updated);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _avatarUploading = false;
        _avatarError = _avatarErrorText(e);
      });
    }
  }

  Future<void> _deleteAvatar() async {
    if (_avatarBusy) return;
    setState(() {
      _avatarDeleting = true;
      _avatarError = null;
      _avatarMessage = null;
    });
    try {
      final String avatarUrl = await widget.client.deleteMyAvatar();
      if (!mounted) return;
      final AccountProfile updated = _profile.copyWith(
        avatarUrl: avatarUrl,
        raw: <String, dynamic>{..._profile.raw, 'avatar_url': avatarUrl},
      );
      setState(() {
        _profile = updated;
        _pickedAvatar = null;
        _avatarDeleting = false;
        _avatarMessage = '已恢复默认头像';
      });
      await _applyProfileUpdate(updated);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _avatarDeleting = false;
        _avatarError = _avatarErrorText(e);
      });
    }
  }

  void _cancelPickedAvatar() {
    if (_avatarBusy) return;
    setState(() {
      _pickedAvatar = null;
      _avatarError = null;
    });
  }

  AccountEntry get _avatarEntry {
    final String name = _profile.displayOrId.isEmpty
        ? '未登录'
        : _profile.displayOrId;
    final String token = widget.client.token ?? '';
    return AccountEntry(
      id: _profile.userId,
      name: name,
      initial: name == '未登录' ? '未' : String.fromCharCode(name.runes.first),
      avatarUrl: widget.client.resolveUrl(_profile.avatarUrl),
      avatarHeaders: token.isEmpty
          ? null
          : <String, String>{'Authorization': 'Bearer $token'},
    );
  }

  Widget _buildAvatarCard() {
    final AvatarPickedFile? picked = _pickedAvatar;
    final bool hasRemoteAvatar = _profile.avatarUrl.isNotEmpty;
    final String previewDesc = picked != null
        ? '新头像预览'
        : (hasRemoteAvatar ? '当前头像' : '默认头像（首字）');
    final String fileMeta = picked == null
        ? '支持 JPG、PNG、WebP，不超过 2MB'
        : '${picked.filename} · ${featureFmtBytes(picked.size)}';
    return FeatureCard(
      title: '头像',
      child: Column(
        key: const ValueKey<String>('account-avatar-card'),
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              AccountAvatar(
                key: const ValueKey<String>('account-avatar-preview'),
                account: _avatarEntry,
                size: 72,
                localImageBytes: picked?.bytes,
              ),
              const SizedBox(width: 14),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      previewDesc,
                      style: AppText.t13.copyWith(color: AppColors.text2),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      fileMeta,
                      key: const ValueKey<String>('account-avatar-file'),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: AppText.t12.copyWith(color: AppColors.text3),
                    ),
                    const SizedBox(height: 10),
                    Wrap(
                      spacing: 8,
                      runSpacing: 6,
                      children: [
                        OutlinedButton.icon(
                          key: const ValueKey<String>('account-avatar-pick'),
                          onPressed: _avatarBusy ? null : _chooseAvatar,
                          icon: const Icon(
                            Icons.photo_library_outlined,
                            size: 16,
                          ),
                          label: const Text('更换头像'),
                        ),
                        if (picked != null)
                          FilledButton.icon(
                            key: const ValueKey<String>(
                              'account-avatar-upload',
                            ),
                            onPressed: _avatarBusy ? null : _uploadAvatar,
                            icon: _avatarUploading
                                ? const SizedBox(
                                    width: 14,
                                    height: 14,
                                    child: CircularProgressIndicator(
                                      strokeWidth: 2,
                                    ),
                                  )
                                : const Icon(Icons.upload, size: 16),
                            label: Text(_avatarUploading ? '上传中…' : '上传头像'),
                          ),
                        if (picked != null)
                          TextButton(
                            key: const ValueKey<String>(
                              'account-avatar-cancel',
                            ),
                            onPressed: _avatarBusy ? null : _cancelPickedAvatar,
                            child: const Text('取消'),
                          ),
                        if (hasRemoteAvatar)
                          TextButton(
                            key: const ValueKey<String>(
                              'account-avatar-delete',
                            ),
                            onPressed: _avatarBusy ? null : _deleteAvatar,
                            child: Text(_avatarDeleting ? '处理中…' : '恢复默认头像'),
                          ),
                      ],
                    ),
                  ],
                ),
              ),
            ],
          ),
          if (_avatarError != null) ...[
            const SizedBox(height: 10),
            Text(
              _avatarError!,
              key: const ValueKey<String>('account-avatar-error'),
              style: AppText.t13.copyWith(color: AppColors.danger),
            ),
          ],
          if (_avatarMessage != null) ...[
            const SizedBox(height: 10),
            Text(
              _avatarMessage!,
              key: const ValueKey<String>('account-avatar-message'),
              style: AppText.t13.copyWith(color: AppColors.online),
            ),
          ],
        ],
      ),
    );
  }

  Future<void> _changePassword() async {
    final String oldPwd = _oldPassword.text;
    final String newPwd = _newPassword.text;
    final String confirm = _confirmPassword.text;
    if (oldPwd.isEmpty || newPwd.isEmpty) {
      setState(() {
        _passwordError = '请填写原密码和新密码';
        _passwordMessage = null;
      });
      return;
    }
    if (newPwd.length < 6) {
      setState(() {
        _passwordError = '新密码至少 6 位';
        _passwordMessage = null;
      });
      return;
    }
    if (newPwd != confirm) {
      setState(() {
        _passwordError = '两次输入的新密码不一致';
        _passwordMessage = null;
      });
      return;
    }
    setState(() {
      _changingPassword = true;
      _passwordError = null;
      _passwordMessage = null;
    });
    try {
      await widget.client.changePassword(
        oldPassword: oldPwd,
        newPassword: newPwd,
      );
      if (!mounted) return;
      _oldPassword.clear();
      _newPassword.clear();
      _confirmPassword.clear();
      setState(() {
        _changingPassword = false;
        _passwordMessage = '密码已修改';
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _changingPassword = false;
        _passwordError = featureErrorText(e);
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final String roleLabel = _profile.role.isNotEmpty ? _profile.role : '—';
    final String deptLabel = _profile.deptName.isNotEmpty
        ? _profile.deptName
        : (_profile.deptId.isNotEmpty ? _profile.deptId : '—');
    return FeatureScaffold(
      key: const ValueKey<String>('feature-account-info'),
      compact: true,
      title: '账号信息',
      body: ListView(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 28),
        children: [
          if (_meError != null)
            FeatureErrorBox(
              text: _meError!,
              onRetry: _loadingMe ? null : _loadMe,
              retryKey: const ValueKey<String>('account-info-retry'),
            ),
          _buildAvatarCard(),
          FeatureCard(
            title: '基本资料',
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                _KeyValueRow(
                  label: '用户 ID',
                  value: _profile.userId.isEmpty ? '—' : _profile.userId,
                ),
                _KeyValueRow(label: '角色', value: roleLabel),
                _KeyValueRow(label: '部门', value: deptLabel),
                if (_loadingMe)
                  const Padding(
                    padding: EdgeInsets.only(top: 6),
                    child: LinearProgressIndicator(minHeight: 2),
                  ),
                const SizedBox(height: 10),
                TextField(
                  key: const ValueKey<String>('account-display-name'),
                  controller: _name,
                  enabled: !_savingName,
                  decoration: _inputDecoration('显示名称'),
                ),
                if (_nameError != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    _nameError!,
                    key: const ValueKey<String>('account-name-error'),
                    style: AppText.t13.copyWith(color: AppColors.danger),
                  ),
                ],
                if (_nameMessage != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    _nameMessage!,
                    key: const ValueKey<String>('account-name-message'),
                    style: AppText.t13.copyWith(color: AppColors.online),
                  ),
                ],
                const SizedBox(height: 10),
                Align(
                  alignment: Alignment.centerRight,
                  child: FilledButton(
                    key: const ValueKey<String>('account-save'),
                    onPressed: _savingName ? null : _saveName,
                    child: _savingName
                        ? const SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Text('保存名称'),
                  ),
                ),
              ],
            ),
          ),
          FeatureCard(
            title: '修改密码',
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                TextField(
                  key: const ValueKey<String>('account-old-password'),
                  controller: _oldPassword,
                  obscureText: true,
                  enabled: !_changingPassword,
                  decoration: _inputDecoration('原密码'),
                ),
                const SizedBox(height: 10),
                TextField(
                  key: const ValueKey<String>('account-new-password'),
                  controller: _newPassword,
                  obscureText: true,
                  enabled: !_changingPassword,
                  decoration: _inputDecoration('新密码', hint: '至少 6 位'),
                ),
                const SizedBox(height: 10),
                TextField(
                  key: const ValueKey<String>('account-confirm-password'),
                  controller: _confirmPassword,
                  obscureText: true,
                  enabled: !_changingPassword,
                  decoration: _inputDecoration('确认新密码'),
                ),
                if (_passwordError != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    _passwordError!,
                    key: const ValueKey<String>('account-password-error'),
                    style: AppText.t13.copyWith(color: AppColors.danger),
                  ),
                ],
                if (_passwordMessage != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    _passwordMessage!,
                    key: const ValueKey<String>('account-password-message'),
                    style: AppText.t13.copyWith(color: AppColors.online),
                  ),
                ],
                const SizedBox(height: 10),
                Align(
                  alignment: Alignment.centerRight,
                  child: FilledButton(
                    key: const ValueKey<String>('account-password-save'),
                    onPressed: _changingPassword ? null : _changePassword,
                    child: _changingPassword
                        ? const SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Text('修改密码'),
                  ),
                ),
              ],
            ),
          ),
          if (widget.onLogout != null)
            FeatureCard(
              child: Align(
                alignment: Alignment.centerLeft,
                child: TextButton.icon(
                  key: const ValueKey<String>('account-logout'),
                  onPressed: () async {
                    final bool? ok = await showDialog<bool>(
                      context: context,
                      builder: (BuildContext dialogContext) => AlertDialog(
                        title: const Text('退出登录'),
                        content: const Text('退出后需要重新输入账号密码，确定退出吗？'),
                        actions: [
                          TextButton(
                            onPressed: () =>
                                Navigator.of(dialogContext).pop(false),
                            child: const Text('取消'),
                          ),
                          TextButton(
                            key: const ValueKey<String>(
                              'account-logout-confirm',
                            ),
                            onPressed: () =>
                                Navigator.of(dialogContext).pop(true),
                            child: const Text('退出登录'),
                          ),
                        ],
                      ),
                    );
                    if (ok == true && mounted) {
                      await widget.onLogout!();
                    }
                  },
                  icon: const Icon(Icons.logout, size: 18),
                  label: const Text('退出登录'),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _KeyValueRow extends StatelessWidget {
  const _KeyValueRow({required this.label, required this.value});

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 76,
            child: Text(
              label,
              style: AppText.t13.copyWith(color: AppColors.text3),
            ),
          ),
          Expanded(child: Text(value, style: AppText.t13)),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------- 订阅与额度

class SubscriptionSettingsPage extends StatefulWidget {
  const SubscriptionSettingsPage({super.key, required this.client});

  final ApiClient client;

  @override
  State<SubscriptionSettingsPage> createState() =>
      _SubscriptionSettingsPageState();
}

class _SubscriptionSettingsPageState extends State<SubscriptionSettingsPage> {
  bool _loading = true;
  String? _error;
  SubscriptionInfo? _subscription;
  PlanCatalog? _plans;
  ModelQuota? _quota;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final List<Object?> results = await Future.wait<Object?>([
        widget.client.fetchSubscription(),
        widget.client.fetchPlans(),
        widget.client.fetchModelQuota(),
      ]);
      if (!mounted) return;
      setState(() {
        _subscription = results[0] as SubscriptionInfo;
        _plans = results[1] as PlanCatalog;
        _quota = results[2] as ModelQuota;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = featureErrorText(e);
        _loading = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final SubscriptionInfo? sub = _subscription;
    final PlanCatalog? catalog = _plans;
    final PlanInfo? matched = sub == null || catalog == null
        ? null
        : catalog.findById(sub.planId);
    final String planName = sub == null
        ? '—'
        : (sub.planName.isNotEmpty
              ? sub.planName
              : (matched?.name.isNotEmpty == true
                    ? matched!.name
                    : sub.displayPlan));
    final ModelQuota? quota = _quota;
    final double? pct =
        quota != null &&
            quota.limit != null &&
            quota.limit! > 0 &&
            quota.used != null
        ? quota.used! / quota.limit! * 100
        : null;
    return FeatureScaffold(
      key: const ValueKey<String>('feature-subscription'),
      compact: true,
      title: '订阅与额度',
      actions: [
        IconButton(
          key: const ValueKey<String>('subscription-refresh'),
          tooltip: '刷新',
          onPressed: _loading ? null : _load,
          icon: const Icon(Icons.refresh, size: 20),
        ),
      ],
      body: ListView(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 28),
        children: [
          if (_error != null)
            FeatureErrorBox(
              text: _error!,
              onRetry: _loading ? null : _load,
              retryKey: const ValueKey<String>('subscription-retry'),
            ),
          if (_loading)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 24),
              child: Center(child: CircularProgressIndicator()),
            ),
          if (!_loading && sub != null)
            FeatureCard(
              title: '当前订阅',
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  _KeyValueRow(label: '套餐', value: planName),
                  _KeyValueRow(label: '状态', value: sub.displayStatus),
                  _KeyValueRow(
                    label: '到期时间',
                    value: sub.renewAt.isNotEmpty
                        ? featureFmtTime(sub.renewAt)
                        : (sub.expiresAt.isNotEmpty
                              ? featureFmtTime(sub.expiresAt)
                              : '—'),
                  ),
                  _KeyValueRow(
                    label: '席位',
                    value: sub.seats == null
                        ? '—'
                        : '${sub.usedSeats ?? '—'} / ${sub.seats}',
                  ),
                ],
              ),
            ),
          if (!_loading && quota != null)
            FeatureCard(
              title: '模型额度',
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '已用 ${_fmtQuotaNum(quota.used)} / ${_fmtQuotaNum(quota.limit)} ${quota.unit}',
                    key: const ValueKey<String>('subscription-quota'),
                    style: AppText.t15s,
                  ),
                  const SizedBox(height: 6),
                  Text(
                    pct == null ? '百分比：—' : '已用 ${pct.toStringAsFixed(1)}%',
                    key: const ValueKey<String>('subscription-quota-percent'),
                    style: AppText.t13.copyWith(
                      color: pct != null && pct > 100
                          ? AppColors.danger
                          : AppColors.text2,
                    ),
                  ),
                  if (pct != null && pct > 100) ...[
                    const SizedBox(height: 6),
                    Text(
                      '已超出配额 ${_fmtQuotaNum(quota.used! - quota.limit!)} ${quota.unit}',
                      key: const ValueKey<String>('subscription-quota-over'),
                      style: AppText.t13.copyWith(color: AppColors.danger),
                    ),
                  ],
                ],
              ),
            ),
          if (!_loading && catalog != null && catalog.plans.isNotEmpty)
            FeatureCard(
              title: '全部套餐',
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (final PlanInfo plan in catalog.plans)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 6),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            children: [
                              Expanded(
                                child: Text(
                                  plan.name,
                                  key: ValueKey<String>('plan-row-${plan.id}'),
                                  style: AppText.t145m,
                                ),
                              ),
                              if (plan.id == sub?.planId)
                                const FeatureBadge(text: '当前', tone: 'ok'),
                              if (plan.price != null) ...[
                                const SizedBox(width: 8),
                                Text(
                                  '¥${_fmtQuotaNum(plan.price)}${plan.period.isEmpty ? '' : '/${plan.period}'}',
                                  style: AppText.t13.copyWith(
                                    color: AppColors.text2,
                                  ),
                                ),
                              ],
                            ],
                          ),
                          if (plan.description.isNotEmpty) ...[
                            const SizedBox(height: 2),
                            Text(
                              plan.description,
                              style: AppText.t12.copyWith(
                                color: AppColors.text3,
                              ),
                            ),
                          ],
                          if (plan.features.isNotEmpty) ...[
                            const SizedBox(height: 2),
                            Text(
                              plan.features.join(' · '),
                              style: AppText.t12.copyWith(
                                color: AppColors.text2,
                              ),
                            ),
                          ],
                        ],
                      ),
                    ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------- 外观与字号

class AppearanceSettingsPage extends StatefulWidget {
  const AppearanceSettingsPage({super.key, required this.client});

  final ApiClient client;

  @override
  State<AppearanceSettingsPage> createState() => _AppearanceSettingsPageState();
}

class _AppearanceSettingsPageState extends State<AppearanceSettingsPage> {
  bool _loading = true;
  bool _saving = false;
  String? _error;
  String? _message;
  UserPrefs _prefs = const UserPrefs(<String, dynamic>{});
  String _fontSize = 'medium';

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final UserPrefs prefs = await widget.client.fetchPrefs();
      if (!mounted) return;
      setState(() {
        _prefs = prefs;
        _fontSize = prefs.fontSize;
        _loading = false;
      });
      AppTextScale.apply(_fontSize);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = featureErrorText(e);
        _loading = false;
      });
    }
  }

  Future<void> _selectFont(String value) async {
    if (_saving || value == _fontSize) return;
    final String previous = _fontSize;
    setState(() {
      _fontSize = value;
      _saving = true;
      _error = null;
      _message = null;
    });
    try {
      final UserPrefs updated = await widget.client.putPrefs(
        _prefs.copyWith(<String, dynamic>{'font_size': value}).raw,
      );
      if (!mounted) return;
      setState(() {
        _prefs = updated.copyWith(<String, dynamic>{'font_size': value});
        _fontSize = AppTextScale.normalize(value);
        _saving = false;
        _message = '字号已保存';
      });
      AppTextScale.apply(value);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _fontSize = previous;
        _saving = false;
        _error = featureErrorText(e);
      });
      AppTextScale.apply(previous);
    }
  }

  @override
  Widget build(BuildContext context) {
    const List<(String, String)> options = <(String, String)>[
      ('small', '小'),
      ('medium', '标准'),
      ('large', '大'),
    ];
    final double previewScale = AppTextScale.factorFor(_fontSize);
    return FeatureScaffold(
      key: const ValueKey<String>('feature-appearance'),
      compact: true,
      title: '外观与字号',
      body: ListView(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 28),
        children: [
          if (_error != null)
            FeatureErrorBox(
              text: _error!,
              onRetry: _loading ? null : _load,
              retryKey: const ValueKey<String>('appearance-retry'),
            ),
          if (_loading)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 24),
              child: Center(child: CircularProgressIndicator()),
            )
          else
            FeatureCard(
              title: '字号',
              trailing: _saving
                  ? const SizedBox(
                      width: 14,
                      height: 14,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : null,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Wrap(
                    spacing: 8,
                    runSpacing: 8,
                    children: [
                      for (final (String value, String label) in options)
                        ChoiceChip(
                          key: ValueKey<String>('font-$value'),
                          label: Text(label),
                          selected: _fontSize == value,
                          onSelected: _saving
                              ? null
                              : (bool selected) {
                                  if (selected) _selectFont(value);
                                },
                        ),
                    ],
                  ),
                  if (_message != null) ...[
                    const SizedBox(height: 8),
                    Text(
                      _message!,
                      key: const ValueKey<String>('appearance-message'),
                      style: AppText.t13.copyWith(color: AppColors.online),
                    ),
                  ],
                  const SizedBox(height: 14),
                  Container(
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: AppColors.surfaceSunken,
                      borderRadius: BorderRadius.circular(AppRadius.row),
                    ),
                    child: Text(
                      '预览：会话正文将按当前字号显示。',
                      key: const ValueKey<String>('font-preview'),
                      textScaler: TextScaler.linear(previewScale),
                      style: AppText.t145,
                    ),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------- 模型

class ModelSettingsPage extends StatefulWidget {
  const ModelSettingsPage({super.key, required this.client});

  final ApiClient client;

  @override
  State<ModelSettingsPage> createState() => _ModelSettingsPageState();
}

class _ModelSettingsPageState extends State<ModelSettingsPage> {
  bool _loading = true;
  String? _error;
  ModelCatalog? _catalog;
  ModelQuota? _quota;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final List<Object?> results = await Future.wait<Object?>([
        widget.client.fetchModelDetails(),
        widget.client.fetchModelQuota(),
      ]);
      if (!mounted) return;
      setState(() {
        _catalog = results[0] as ModelCatalog;
        _quota = results[1] as ModelQuota;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = featureErrorText(e);
        _loading = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final ModelCatalog? catalog = _catalog;
    final ModelQuota? quota = _quota;
    final double? pct =
        quota != null &&
            quota.limit != null &&
            quota.limit! > 0 &&
            quota.used != null
        ? quota.used! / quota.limit! * 100
        : null;
    return FeatureScaffold(
      key: const ValueKey<String>('feature-model-settings'),
      compact: true,
      title: '模型',
      actions: [
        IconButton(
          key: const ValueKey<String>('model-settings-refresh'),
          tooltip: '刷新',
          onPressed: _loading ? null : _load,
          icon: const Icon(Icons.refresh, size: 20),
        ),
      ],
      body: ListView(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 28),
        children: [
          if (_error != null)
            FeatureErrorBox(
              text: _error!,
              onRetry: _loading ? null : _load,
              retryKey: const ValueKey<String>('model-settings-retry'),
            ),
          if (_loading)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 24),
              child: Center(child: CircularProgressIndicator()),
            ),
          if (!_loading && quota != null)
            FeatureCard(
              title: '模型额度',
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '已用 ${_fmtQuotaNum(quota.used)} / ${_fmtQuotaNum(quota.limit)} ${quota.unit}',
                    key: const ValueKey<String>('model-settings-quota'),
                    style: AppText.t15s,
                  ),
                  const SizedBox(height: 4),
                  Text(
                    pct == null ? '百分比：—' : '已用 ${pct.toStringAsFixed(1)}%',
                    style: AppText.t13.copyWith(
                      color: pct != null && pct > 100
                          ? AppColors.danger
                          : AppColors.text2,
                    ),
                  ),
                  if (quota.byModel.isNotEmpty) ...[
                    const SizedBox(height: 8),
                    for (final ModelQuotaRow row in quota.byModel)
                      Padding(
                        padding: const EdgeInsets.symmetric(vertical: 3),
                        child: Text(
                          '${row.id}：${_fmtQuotaNum(row.used)} ${quota.unit}',
                          style: AppText.t12,
                        ),
                      ),
                  ],
                ],
              ),
            ),
          if (!_loading && catalog != null)
            FeatureCard(
              title: '可用模型（${catalog.models.length}）',
              child: catalog.models.isEmpty
                  ? const Text('服务端未返回可用模型', style: AppText.t13)
                  : Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        for (final ModelInfoDetail model in catalog.models)
                          Padding(
                            padding: const EdgeInsets.symmetric(vertical: 6),
                            child: Row(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Expanded(
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: [
                                      Text(
                                        model.name,
                                        key: ValueKey<String>(
                                          'model-settings-row-${model.id}',
                                        ),
                                        style: AppText.t145m,
                                      ),
                                      const SizedBox(height: 2),
                                      Text(
                                        <String>[
                                          model.id,
                                          if (model.context != null)
                                            '上下文 ${model.context}',
                                          if (model.priceIn != null)
                                            '输入 ¥${_fmtQuotaNum(model.priceIn)}',
                                          if (model.priceOut != null)
                                            '输出 ¥${_fmtQuotaNum(model.priceOut)}',
                                        ].join(' · '),
                                        style: AppText.t12.copyWith(
                                          color: AppColors.text3,
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                                const SizedBox(width: 8),
                                if (model.isDefault ||
                                    model.id == catalog.defaultId)
                                  const FeatureBadge(text: '默认', tone: 'ok'),
                                if (!model.enabled) ...[
                                  const SizedBox(width: 6),
                                  const FeatureBadge(text: '未启用'),
                                ],
                              ],
                            ),
                          ),
                      ],
                    ),
            ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------- 通知

class NotificationSettingsPage extends StatefulWidget {
  const NotificationSettingsPage({super.key, required this.client});

  final ApiClient client;

  @override
  State<NotificationSettingsPage> createState() =>
      _NotificationSettingsPageState();
}

class _NotificationSettingsPageState extends State<NotificationSettingsPage> {
  static const List<(String, String, String)> _items =
      <(String, String, String)>[
        ('notify_task_done', '任务完成提醒', '任务执行完成后记录提醒偏好'),
        ('notify_task_failed', '任务失败提醒', '任务失败或中断时提醒'),
        ('notify_schedule_run', '定时任务提醒', '定时任务触发执行时提醒'),
      ];

  bool _loading = true;
  bool _saving = false;
  String? _error;
  UserPrefs _prefs = const UserPrefs(<String, dynamic>{});

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final UserPrefs prefs = await widget.client.fetchPrefs();
      if (!mounted) return;
      setState(() {
        _prefs = prefs;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = featureErrorText(e);
        _loading = false;
      });
    }
  }

  Future<void> _toggle(String key, bool value) async {
    if (_saving) return;
    final UserPrefs previous = _prefs;
    setState(() {
      _saving = true;
      _error = null;
      _prefs = _prefs.copyWith(<String, dynamic>{key: value});
    });
    try {
      final UserPrefs updated = await widget.client.putPrefs(_prefs.raw);
      if (!mounted) return;
      setState(() {
        _prefs = updated.copyWith(<String, dynamic>{key: value});
        _saving = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _prefs = previous;
        _saving = false;
        _error = featureErrorText(e);
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    return FeatureScaffold(
      key: const ValueKey<String>('feature-notification-settings'),
      compact: true,
      title: '通知设置',
      body: ListView(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 28),
        children: [
          if (_error != null)
            FeatureErrorBox(
              text: _error!,
              onRetry: _loading ? null : _load,
              retryKey: const ValueKey<String>('notification-retry'),
            ),
          if (_loading)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 24),
              child: Center(child: CircularProgressIndicator()),
            )
          else
            FeatureCard(
              title: '提醒偏好',
              child: Column(
                children: [
                  for (final (String key, String title, String desc) in _items)
                    Material(
                      color: Colors.transparent,
                      child: SwitchListTile.adaptive(
                        key: ValueKey<String>('notify-$key'),
                        contentPadding: EdgeInsets.zero,
                        title: Text(title, style: AppText.t145m),
                        subtitle: Text(
                          desc,
                          style: AppText.t12.copyWith(color: AppColors.text3),
                        ),
                        value: _prefs.flag(key),
                        onChanged: _saving
                            ? null
                            : (bool value) => _toggle(key, value),
                      ),
                    ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------- 可用设备

class AvailableDevicesPage extends StatefulWidget {
  const AvailableDevicesPage({
    super.key,
    required this.client,
    this.selectedDeviceId,
    this.onSelected,
  });

  final ApiClient client;
  final String? selectedDeviceId;
  final Future<void> Function(String deviceId)? onSelected;

  @override
  State<AvailableDevicesPage> createState() => _AvailableDevicesPageState();
}

class _AvailableDevicesPageState extends State<AvailableDevicesPage> {
  bool _loading = true;
  String? _error;
  List<DeviceInfo> _devices = const <DeviceInfo>[];
  String? _selectedId;
  final DevicePrefs _prefs = DevicePrefs();

  @override
  void initState() {
    super.initState();
    _selectedId = widget.selectedDeviceId;
    _load();
    _loadSaved();
  }

  Future<void> _loadSaved() async {
    try {
      final String? saved = await _prefs.load();
      if (!mounted) return;
      if (saved != null && saved.isNotEmpty) {
        setState(() => _selectedId = saved);
      }
    } catch (_) {
      // 本地偏好读不到时仍以会话页传入的选中项为准
    }
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final List<DeviceInfo> devices = await widget.client.fetchDevices();
      if (!mounted) return;
      setState(() {
        _devices = devices;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = featureErrorText(e);
        _loading = false;
      });
    }
  }

  Future<void> _select(DeviceInfo device) async {
    if (!device.isOnline) return;
    setState(() => _selectedId = device.deviceId);
    await _prefs.save(device.deviceId);
    await widget.onSelected?.call(device.deviceId);
  }

  @override
  Widget build(BuildContext context) {
    return FeatureScaffold(
      key: const ValueKey<String>('feature-device-settings'),
      compact: true,
      title: '可用设备',
      actions: [
        IconButton(
          key: const ValueKey<String>('device-settings-refresh'),
          tooltip: '刷新',
          onPressed: _loading ? null : _load,
          icon: const Icon(Icons.refresh, size: 20),
        ),
      ],
      body: ListView(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 28),
        children: [
          if (_error != null)
            FeatureErrorBox(
              text: _error!,
              onRetry: _loading ? null : _load,
              retryKey: const ValueKey<String>('device-settings-retry'),
            ),
          if (_loading)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 24),
              child: Center(child: CircularProgressIndicator()),
            )
          else if (_devices.isEmpty)
            const FeatureCard(child: Text('当前账号没有可用设备', style: AppText.t13))
          else
            FeatureCard(
              title: '共 ${_devices.length} 台设备',
              child: Column(
                children: [
                  for (final DeviceInfo device in _devices)
                    Material(
                      color: Colors.transparent,
                      child: ListTile(
                        key: ValueKey<String>('device-row-${device.deviceId}'),
                        contentPadding: EdgeInsets.zero,
                        enabled: device.isOnline,
                        leading: Icon(
                          device.kind == 'cloud'
                              ? Icons.cloud_outlined
                              : Icons.desktop_windows_outlined,
                          size: 20,
                        ),
                        title: Text(device.displayName, style: AppText.t145m),
                        subtitle: Text(
                          '${device.os.isEmpty ? '未知系统' : device.os} · ${device.isOnline ? '在线' : '离线'}',
                          style: AppText.t12.copyWith(color: AppColors.text3),
                        ),
                        trailing: device.deviceId == _selectedId
                            ? const FeatureBadge(text: '当前', tone: 'ok')
                            : (device.isOnline
                                  ? const Icon(
                                      Icons.chevron_right,
                                      size: 18,
                                      color: AppColors.text3,
                                    )
                                  : null),
                        onTap: device.isOnline ? () => _select(device) : null,
                      ),
                    ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------- 安全会话

class SecuritySessionsPage extends StatefulWidget {
  const SecuritySessionsPage({super.key, required this.client});

  final ApiClient client;

  @override
  State<SecuritySessionsPage> createState() => _SecuritySessionsPageState();
}

class _SecuritySessionsPageState extends State<SecuritySessionsPage> {
  bool _loading = true;
  bool _revoking = false;
  String? _error;
  String? _message;
  List<AuthSessionInfo> _sessions = const <AuthSessionInfo>[];

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final List<AuthSessionInfo> sessions = await widget.client
          .fetchAuthSessions();
      if (!mounted) return;
      setState(() {
        _sessions = sessions;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = featureErrorText(e);
        _loading = false;
      });
    }
  }

  Future<void> _revokeOthers() async {
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext dialogContext) => AlertDialog(
        title: const Text('退出其他设备'),
        content: const Text('将退出除当前设备外的其他登录会话，确定继续吗？'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('取消'),
          ),
          TextButton(
            key: const ValueKey<String>('security-revoke-confirm'),
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('确认退出'),
          ),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    setState(() {
      _revoking = true;
      _error = null;
      _message = null;
    });
    try {
      final int revoked = await widget.client.revokeOtherAuthSessions();
      if (!mounted) return;
      setState(() {
        _revoking = false;
        _message = '已退出 $revoked 个其他设备';
      });
      await _load();
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _revoking = false;
        _error = featureErrorText(e);
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final int others = _sessions
        .where((AuthSessionInfo s) => !s.current)
        .length;
    return FeatureScaffold(
      key: const ValueKey<String>('feature-security-sessions'),
      compact: true,
      title: '安全会话',
      actions: [
        IconButton(
          key: const ValueKey<String>('security-refresh'),
          tooltip: '刷新',
          onPressed: _loading ? null : _load,
          icon: const Icon(Icons.refresh, size: 20),
        ),
      ],
      body: ListView(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 28),
        children: [
          if (_error != null)
            FeatureErrorBox(
              text: _error!,
              onRetry: _loading ? null : _load,
              retryKey: const ValueKey<String>('security-retry'),
            ),
          if (_message != null)
            FeatureBanner(
              key: const ValueKey<String>('security-message'),
              text: _message!,
            ),
          if (_loading)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 24),
              child: Center(child: CircularProgressIndicator()),
            )
          else ...[
            FeatureCard(
              title: '登录会话（${_sessions.length}）',
              child: _sessions.isEmpty
                  ? const Text('服务端未返回登录会话', style: AppText.t13)
                  : Column(
                      children: [
                        for (final AuthSessionInfo session in _sessions)
                          Material(
                            color: Colors.transparent,
                            child: ListTile(
                              key: ValueKey<String>(
                                'auth-session-${session.id}',
                              ),
                              contentPadding: EdgeInsets.zero,
                              leading: const Icon(
                                Icons.devices_outlined,
                                size: 20,
                              ),
                              title: Text(
                                session.device.isNotEmpty
                                    ? session.device
                                    : (session.userAgent.isNotEmpty
                                          ? session.userAgent
                                          : session.id),
                                maxLines: 2,
                                overflow: TextOverflow.ellipsis,
                                style: AppText.t145m,
                              ),
                              subtitle: Text(
                                <String>[
                                  if (session.ip.isNotEmpty) session.ip,
                                  if (session.lastSeen.isNotEmpty)
                                    '最近活跃 ${featureFmtTime(session.lastSeen)}',
                                ].join(' · '),
                                style: AppText.t12.copyWith(
                                  color: AppColors.text3,
                                ),
                              ),
                              trailing: session.current
                                  ? const FeatureBadge(text: '当前', tone: 'ok')
                                  : null,
                            ),
                          ),
                      ],
                    ),
            ),
            SizedBox(
              height: 44,
              child: OutlinedButton.icon(
                key: const ValueKey<String>('security-revoke-others'),
                onPressed: _revoking || others == 0 ? null : _revokeOthers,
                icon: _revoking
                    ? const SizedBox(
                        width: 16,
                        height: 16,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const Icon(Icons.logout, size: 18),
                label: Text(others == 0 ? '没有其他登录设备' : '退出其他设备（$others）'),
              ),
            ),
          ],
        ],
      ),
    );
  }
}
