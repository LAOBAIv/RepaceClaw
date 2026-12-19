import 'dart:convert';

import 'package:material_ui/material_ui.dart';

import '../core/api_client.dart';
import '../core/feature_models.dart';
import '../theme/app_theme.dart';
import '../widgets/feature_ui.dart';

/// 插件 · 技能：真实展示连接器与技能，支持连接器启停与详情。
class PluginsPage extends StatefulWidget {
  const PluginsPage({super.key, required this.client});

  final ApiClient client;

  @override
  State<PluginsPage> createState() => _PluginsPageState();
}

class _PluginsPageState extends State<PluginsPage> {
  List<ConnectorInfo> _connectors = const <ConnectorInfo>[];
  SkillsCatalog _skills = const SkillsCatalog(skills: <SkillInfo>[]);

  bool _connectorsLoading = true;
  bool _skillsLoading = true;
  String? _connectorsError;
  String? _skillsError;

  String? _busyConnectorId;
  String? _openConnectorId;
  String? _openSkillId;
  String? _actionError;
  String? _message;

  @override
  void initState() {
    super.initState();
    _loadConnectors();
    _loadSkills();
  }

  Future<void> _loadConnectors() async {
    if (mounted) {
      setState(() {
        _connectorsLoading = true;
        _connectorsError = null;
      });
    }
    try {
      final List<ConnectorInfo> list = await widget.client.fetchConnectors();
      if (!mounted) {
        return;
      }
      setState(() {
        _connectors = list;
        _connectorsLoading = false;
      });
    } catch (e) {
      if (!mounted) {
        return;
      }
      setState(() {
        _connectors = const <ConnectorInfo>[];
        _connectorsError = featureErrorText(e);
        _connectorsLoading = false;
      });
    }
  }

  Future<void> _loadSkills() async {
    if (mounted) {
      setState(() {
        _skillsLoading = true;
        _skillsError = null;
      });
    }
    try {
      final SkillsCatalog catalog = await widget.client.fetchSkills();
      if (!mounted) {
        return;
      }
      setState(() {
        _skills = catalog;
        _skillsLoading = false;
      });
    } catch (e) {
      if (!mounted) {
        return;
      }
      setState(() {
        _skills = const SkillsCatalog(skills: <SkillInfo>[]);
        _skillsError = featureErrorText(e);
        _skillsLoading = false;
      });
    }
  }

  Future<void> _refresh() async {
    setState(() {
      _actionError = null;
      _message = null;
    });
    await Future.wait<void>(<Future<void>>[_loadConnectors(), _loadSkills()]);
  }

  Future<void> _toggleConnector(ConnectorInfo connector) async {
    if (_busyConnectorId != null) {
      return;
    }
    final String next = connector.enabled ? 'disabled' : 'enabled';
    setState(() {
      _busyConnectorId = connector.id;
      _actionError = null;
      _message = null;
    });
    try {
      await widget.client.updateConnectorStatus(connector.id, next);
      if (!mounted) {
        return;
      }
      setState(() => _message = next == 'enabled' ? '连接器已启用' : '连接器已停用');
      await _loadConnectors();
    } catch (e) {
      if (mounted) {
        setState(() => _actionError = '连接器操作失败：${featureErrorText(e)}');
      }
    } finally {
      if (mounted) {
        setState(() => _busyConnectorId = null);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    return FeatureScaffold(
      key: const ValueKey<String>('feature-plugins'),
      title: '插件 · 技能',
      subtitle: '连接器与技能目录',
      actions: [
        IconButton(
          key: const ValueKey<String>('plugins-refresh'),
          tooltip: '刷新',
          onPressed: _refresh,
          icon: const Icon(Icons.refresh),
        ),
      ],
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 32),
        children: [
          Text(
            '连接器 ${_connectors.length} 个 · 技能 ${_skills.skills.length} 个',
            style: AppText.t12.copyWith(color: AppColors.text3),
          ),
          const SizedBox(height: AppGap.x3),
          if (_message != null) FeatureBanner(text: _message!),
          if (_actionError != null)
            FeatureErrorBox(
              text: _actionError!,
              onRetry: _loadConnectors,
              retryKey: const ValueKey<String>('plugins-action-retry'),
            ),
          _buildConnectors(),
          const SizedBox(height: AppGap.x3),
          _buildSkills(),
        ],
      ),
    );
  }

  Widget _buildConnectors() {
    return FeatureCard(
      title: '插件 / 连接器',
      trailing: _connectorsLoading
          ? const SizedBox(
              width: 16,
              height: 16,
              child: CircularProgressIndicator(strokeWidth: 2),
            )
          : Text('${_connectors.length}', style: AppText.t12),
      child: _connectorsError != null
          ? FeatureErrorBox(
              key: const ValueKey<String>('connectors-error'),
              text: '连接器读取失败：$_connectorsError',
              onRetry: _loadConnectors,
              retryKey: const ValueKey<String>('connectors-retry'),
            )
          : _connectors.isEmpty
          ? FeatureSectionEmpty(
              text: '暂无插件连接器',
              loading: _connectorsLoading,
            )
          : Column(
              children: [
                for (final ConnectorInfo connector in _connectors)
                  _connectorRow(connector),
              ],
            ),
    );
  }

  Widget _connectorRow(ConnectorInfo connector) {
    final bool busy = _busyConnectorId == connector.id;
    final bool open = _openConnectorId == connector.id;
    return Container(
      key: ValueKey<String>('plugin-row-${connector.id}'),
      margin: const EdgeInsets.only(bottom: AppGap.x2),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: AppColors.eventCard,
        borderRadius: BorderRadius.circular(AppRadius.row),
        border: Border.all(color: AppColors.eventLine, width: 0.5),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      connector.name,
                      style: AppText.t15m,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    const SizedBox(height: 2),
                    Text(
                      '${connector.id}'
                      '${connector.version == null || connector.version!.isEmpty ? '' : ' · v${connector.version}'}'
                      '${connector.kind == null || connector.kind!.isEmpty ? '' : ' · ${connector.kind}'}',
                      style: AppText.t11.copyWith(color: AppColors.text3),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              const SizedBox(width: AppGap.x2),
              FeatureBadge(
                text: connector.enabled ? '已启用' : '已停用',
                tone: connector.enabled ? 'ok' : 'neutral',
              ),
            ],
          ),
          if (connector.desc != null && connector.desc!.isNotEmpty) ...[
            const SizedBox(height: AppGap.x2),
            Text(
              connector.desc!,
              style: AppText.t13.copyWith(color: AppColors.text2),
            ),
          ],
          const SizedBox(height: AppGap.x2),
          Wrap(
            spacing: 4,
            children: [
              FeatureActionButton(
                key: ValueKey<String>('plugin-detail-${connector.id}'),
                label: open ? '收起详情' : '详情',
                onPressed: () {
                  setState(() {
                    _openConnectorId = open ? null : connector.id;
                  });
                },
              ),
              FeatureActionButton(
                key: ValueKey<String>('plugin-toggle-${connector.id}'),
                label: busy
                    ? '处理中…'
                    : connector.enabled
                    ? '停用'
                    : '启用',
                onPressed: busy ? null : () => _toggleConnector(connector),
              ),
            ],
          ),
          if (open)
            Container(
              key: ValueKey<String>('plugin-detail-panel-${connector.id}'),
              width: double.infinity,
              margin: const EdgeInsets.only(top: AppGap.x2),
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                color: AppColors.surface,
                borderRadius: BorderRadius.circular(AppRadius.tile),
                border: Border.all(color: AppColors.line, width: 0.5),
              ),
              child: SelectableText(
                const JsonEncoder.withIndent('  ').convert(connector.raw),
                style: AppText.t11.copyWith(color: AppColors.text2),
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildSkills() {
    return FeatureCard(
      title: '技能',
      trailing: _skillsLoading
          ? const SizedBox(
              width: 16,
              height: 16,
              child: CircularProgressIndicator(strokeWidth: 2),
            )
          : Text('${_skills.skills.length}', style: AppText.t12),
      child: _skillsError != null
          ? FeatureErrorBox(
              key: const ValueKey<String>('skills-error'),
              text: '技能读取失败：$_skillsError',
              onRetry: _loadSkills,
              retryKey: const ValueKey<String>('skills-retry'),
            )
          : _skills.skills.isEmpty
          ? _buildSkillsEmpty()
          : Column(
              children: [
                for (final SkillInfo skill in _skills.skills) _skillRow(skill),
              ],
            ),
    );
  }

  Widget _buildSkillsEmpty() {
    if (_skillsLoading) {
      return const FeatureSectionEmpty(
        text: '正在读取技能目录…',
        loading: true,
      );
    }
    final String reason = (_skills.reason ?? '').trim().isEmpty
        ? '服务端返回技能列表为空（未提供原因）'
        : _skills.reason!.trim();
    return Container(
      key: const ValueKey<String>('skills-empty'),
      width: double.infinity,
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: AppColors.eventCard,
        borderRadius: BorderRadius.circular(AppRadius.row),
        border: Border.all(color: AppColors.eventLine, width: 0.5),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            '技能目录为空',
            style: AppText.t13.copyWith(color: AppColors.text),
          ),
          const SizedBox(height: AppGap.x2),
          Text(
            reason,
            key: const ValueKey<String>('skills-empty-reason'),
            style: AppText.t13.copyWith(color: AppColors.text2),
          ),
          if (_skills.sourcesChecked.isNotEmpty) ...[
            const SizedBox(height: AppGap.x3),
            Text(
              '服务端已检查目录',
              style: AppText.t11.copyWith(color: AppColors.text3),
            ),
            const SizedBox(height: AppGap.x1),
            for (final Map<String, dynamic> source in _skills.sourcesChecked)
              Padding(
                padding: const EdgeInsets.only(bottom: 3),
                child: Text(
                  '${source['path'] ?? source['dir'] ?? '—'}'
                  '${source['exists'] == null ? '' : ' · ${source['exists'] == true ? '存在' : '不存在'}'}',
                  style: AppText.t11.copyWith(color: AppColors.text3),
                ),
              ),
          ],
        ],
      ),
    );
  }

  Widget _skillRow(SkillInfo skill) {
    final bool open = _openSkillId == skill.id;
    return Container(
      key: ValueKey<String>('skill-row-${skill.id}'),
      margin: const EdgeInsets.only(bottom: AppGap.x2),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: AppColors.eventCard,
        borderRadius: BorderRadius.circular(AppRadius.row),
        border: Border.all(color: AppColors.eventLine, width: 0.5),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  skill.name,
                  style: AppText.t15m,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              const SizedBox(width: AppGap.x2),
              FeatureBadge(
                text: skill.statusLabel,
                tone: skill.isEnabled ? 'ok' : 'neutral',
              ),
            ],
          ),
          const SizedBox(height: 2),
          Text(
            '${skill.id}'
            '${skill.version == null || skill.version!.isEmpty ? '' : ' · v${skill.version}'}',
            style: AppText.t11.copyWith(color: AppColors.text3),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          if (skill.description != null && skill.description!.isNotEmpty) ...[
            const SizedBox(height: AppGap.x2),
            Text(
              skill.description!,
              maxLines: open ? 20 : 3,
              overflow: TextOverflow.ellipsis,
              style: AppText.t13.copyWith(color: AppColors.text2),
            ),
          ],
          const SizedBox(height: AppGap.x2),
          FeatureActionButton(
            key: ValueKey<String>('skill-detail-${skill.id}'),
            label: open ? '收起详情' : '详情',
            onPressed: () {
              setState(() {
                _openSkillId = open ? null : skill.id;
              });
            },
          ),
          if (open)
            Container(
              key: ValueKey<String>('skill-detail-panel-${skill.id}'),
              width: double.infinity,
              margin: const EdgeInsets.only(top: AppGap.x2),
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                color: AppColors.surface,
                borderRadius: BorderRadius.circular(AppRadius.tile),
                border: Border.all(color: AppColors.line, width: 0.5),
              ),
              child: SelectableText(
                const JsonEncoder.withIndent('  ').convert(skill.raw),
                style: AppText.t11.copyWith(color: AppColors.text2),
              ),
            ),
        ],
      ),
    );
  }
}