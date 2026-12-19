import 'package:material_ui/material_ui.dart';

import '../core/feature_models.dart';
import '../theme/app_theme.dart';
import 'feature_ui.dart';

/// 输入区弹层共用的彩色圆角图标（沿用项目已有色板）。
const List<Color> _kEntryColors = <Color>[
  Color(0xFF3B7BF6),
  Color(0xFF8B5CF6),
  Color(0xFF22C55E),
  Color(0xFFFFB648),
];

Color _entryColor(int seed) => _kEntryColors[seed.abs() % _kEntryColors.length];

/// 统一底部抽屉外壳（移动端全宽、无外框、圆角顶部 20、柔和阴影）。
///
/// 顺序：拖条/标题 → 可滚动列表 → 底部操作区（1px 弱分隔线）→ 底部搜索框。
class _SheetLayout extends StatelessWidget {
  const _SheetLayout({
    required this.sheetKey,
    required this.title,
    required this.searchController,
    required this.searchHint,
    required this.onSearchChanged,
    required this.onClose,
    required this.body,
    required this.footer,
  });

  final Key sheetKey;
  final String title;
  final TextEditingController searchController;
  final String searchHint;
  final ValueChanged<String> onSearchChanged;
  final VoidCallback onClose;
  final Widget body;
  final Widget? footer;

  @override
  Widget build(BuildContext context) {
    final double bottomInset = MediaQuery.viewInsetsOf(context).bottom;
    return Container(
      key: sheetKey,
      width: double.infinity,
      decoration: const BoxDecoration(
        color: AppColors.surface,
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
        // 去掉外框（border/outline），只用轻量背景 + 柔和阴影区分浮层。
        boxShadow: <BoxShadow>[
          BoxShadow(
            color: Color(0x1F111114),
            blurRadius: 24,
            offset: Offset(0, -6),
          ),
        ],
      ),
      child: SafeArea(
        top: false,
        bottom: false,
        child: Column(
          children: <Widget>[
            Center(
              child: Container(
                width: 32,
                height: 4,
                margin: const EdgeInsets.only(top: 6),
                decoration: BoxDecoration(
                  color: AppColors.surfaceSunken,
                  borderRadius: BorderRadius.circular(AppRadius.pill),
                ),
              ),
            ),
            SizedBox(
              key: const ValueKey<String>('composer-sheet-titlebar'),
              height: 44,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(14, 0, 4, 0),
                child: Row(
                  children: <Widget>[
                    Expanded(child: Text(title, style: AppText.t16)),
                    SizedBox(
                      width: 40,
                      height: 40,
                      child: IconButton(
                        key: const ValueKey<String>('composer-sheet-close'),
                        tooltip: '关闭',
                        padding: EdgeInsets.zero,
                        onPressed: onClose,
                        constraints: const BoxConstraints(
                          minWidth: 40,
                          minHeight: 40,
                        ),
                        icon: const Icon(
                          Icons.close,
                          size: 18,
                          color: AppColors.text2,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
            Expanded(child: body),
            if (footer != null) ...<Widget>[
              const Divider(
                height: 1,
                thickness: 1,
                color: AppColors.line,
              ),
              footer!,
            ],
            Padding(
              padding: EdgeInsets.fromLTRB(
                14,
                6,
                14,
                8 + bottomInset,
              ),
              child: Container(
                height: 40,
                padding: const EdgeInsets.symmetric(horizontal: 12),
                decoration: BoxDecoration(
                  color: AppColors.surfaceSunken,
                  borderRadius: BorderRadius.circular(AppRadius.pill),
                ),
                child: Row(
                  children: <Widget>[
                    const Icon(Icons.search, size: 18, color: AppColors.text3),
                    const SizedBox(width: 8),
                    Expanded(
                      child: TextField(
                        key: const ValueKey<String>('composer-sheet-search'),
                        controller: searchController,
                        onChanged: onSearchChanged,
                        style: AppText.t13.copyWith(color: AppColors.text),
                        decoration: InputDecoration(
                          isDense: true,
                          border: InputBorder.none,
                          contentPadding: EdgeInsets.zero,
                          hintText: searchHint,
                          hintStyle: AppText.t13.copyWith(
                            color: AppColors.text3,
                          ),
                        ),
                      ),
                    ),
                    if (searchController.text.isNotEmpty)
                      GestureDetector(
                        key: const ValueKey<String>(
                          'composer-sheet-search-clear',
                        ),
                        onTap: () {
                          searchController.clear();
                          onSearchChanged('');
                        },
                        child: const SizedBox(
                          width: 28,
                          height: 36,
                          child: Align(
                            alignment: Alignment.centerRight,
                            child: Icon(
                              Icons.cancel,
                              size: 16,
                              color: AppColors.text3,
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _SheetLoading extends StatelessWidget {
  const _SheetLoading(this.text);

  final String text;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          const SizedBox(
            width: 22,
            height: 22,
            child: CircularProgressIndicator(strokeWidth: 2),
          ),
          const SizedBox(height: AppGap.x2),
          Text(text, style: AppText.t13.copyWith(color: AppColors.text3)),
        ],
      ),
    );
  }
}

class _SheetError extends StatelessWidget {
  const _SheetError({
    required this.text,
    required this.onRetry,
    required this.retryKey,
  });

  final String text;
  final VoidCallback onRetry;
  final Key retryKey;

  @override
  Widget build(BuildContext context) {
    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
      children: <Widget>[
        FeatureErrorBox(text: text, onRetry: onRetry, retryKey: retryKey),
      ],
    );
  }
}

class _SheetEmpty extends StatelessWidget {
  const _SheetEmpty({required this.text, this.reasonKey});

  final String text;
  final Key? reasonKey;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 12),
        child: Text(
          text,
          key: reasonKey,
          textAlign: TextAlign.center,
          style: AppText.t13.copyWith(color: AppColors.text2),
        ),
      ),
    );
  }
}

class _GroupHeader extends StatelessWidget {
  const _GroupHeader(this.text, {this.textKey});

  final String text;
  final Key? textKey;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 6, 14, 2),
      child: Text(
        text,
        key: textKey,
        style: AppText.mixed(
          AppText.t12.copyWith(color: AppColors.text3, height: 1.4),
        ),
      ),
    );
  }
}

class _RoundedEntryIcon extends StatelessWidget {
  const _RoundedEntryIcon({
    super.key,
    required this.color,
    required this.icon,
  });

  final Color color;
  final IconData icon;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 40,
      height: 40,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: color,
        borderRadius: BorderRadius.circular(10),
      ),
      child: Icon(icon, size: 20, color: Colors.white),
    );
  }
}

/// 底部操作区里的整行无边框操作行（高 46，左 16px 图标 + 14px 文案 + 右箭头）。
class _ActionRow extends StatelessWidget {
  const _ActionRow({
    required this.rowKey,
    required this.label,
    required this.icon,
    required this.onTap,
    this.busy = false,
  });

  final Key rowKey;
  final String label;
  final IconData icon;
  final VoidCallback? onTap;
  final bool busy;

  @override
  Widget build(BuildContext context) {
    final bool active = onTap != null && !busy;
    return InkWell(
      key: rowKey,
      onTap: active ? onTap : null,
      child: SizedBox(
        height: 46,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14),
          child: Row(
            children: <Widget>[
              if (busy)
                const SizedBox(
                  width: 16,
                  height: 16,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              else
                Icon(
                  icon,
                  size: 16,
                  color: active ? AppColors.text2 : AppColors.text3,
                ),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: AppText.mixed(
                    AppText.t145.copyWith(
                      color: active ? AppColors.text : AppColors.text3,
                      fontWeight: FontWeight.w500,
                    ),
                  ),
                ),
              ),
              const Icon(
                Icons.north_east,
                size: 16,
                color: AppColors.text3,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _FooterActionButton extends StatelessWidget {
  const _FooterActionButton({
    required this.buttonKey,
    required this.label,
    required this.onTap,
    this.enabled = true,
  });

  final Key buttonKey;
  final String label;
  final VoidCallback? onTap;
  final bool enabled;

  @override
  Widget build(BuildContext context) {
    final bool active = enabled && onTap != null;
    return InkWell(
      key: buttonKey,
      onTap: active ? onTap : null,
      borderRadius: BorderRadius.circular(12),
      child: Container(
        constraints: const BoxConstraints(minHeight: 44),
        padding: const EdgeInsets.symmetric(horizontal: 12),
        decoration: BoxDecoration(
          color: active ? AppColors.surfaceSunken : Colors.transparent,
          borderRadius: BorderRadius.circular(12),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: AppText.mixed(
                AppText.t13.copyWith(
                  color: active ? AppColors.text : AppColors.text3,
                  fontWeight: FontWeight.w500,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// 弹层内紧凑单行列表行（图标容器 40 圆角方形 + 名称 14/600 + 描述 13 灰同行）。
class _CompactRow extends StatelessWidget {
  const _CompactRow({
    super.key,
    required this.iconWidget,
    required this.title,
    required this.description,
    required this.selected,
    required this.onTap,
    this.titleMaxWidth = 116,
    this.leadingAfterTitle,
    this.trailing,
    this.checkKey,
  });

  final Widget iconWidget;
  final String title;
  final String description;
  final bool selected;
  final VoidCallback? onTap;
  final double titleMaxWidth;
  final Widget? leadingAfterTitle;
  final Widget? trailing;
  final Key? checkKey;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 4),
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(12),
        child: Container(
          constraints: const BoxConstraints(minHeight: 46),
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 2),
          decoration: BoxDecoration(
            color: selected ? AppColors.surfaceSunken : Colors.transparent,
            borderRadius: BorderRadius.circular(12),
          ),
          child: Row(
            children: <Widget>[
              iconWidget,
              const SizedBox(width: 14),
              ConstrainedBox(
                constraints: BoxConstraints(maxWidth: titleMaxWidth),
                child: Text(
                  title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: AppText.mixed(
                    const TextStyle(
                      fontSize: 14,
                      height: 1.4,
                      fontWeight: FontWeight.w600,
                      color: AppColors.text,
                    ),
                  ),
                ),
              ),
              if (leadingAfterTitle != null) ...<Widget>[
                const SizedBox(width: 5),
                leadingAfterTitle!,
              ],
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  description,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: AppText.mixed(
                    const TextStyle(
                      fontSize: 13,
                      height: 1.4,
                      color: AppColors.text3,
                    ),
                  ),
                ),
              ),
              if (trailing != null) ...<Widget>[
                const SizedBox(width: 8),
                trailing!,
              ],
              if (selected) ...<Widget>[
                const SizedBox(width: 6),
                Icon(
                  Icons.check,
                  key: checkKey,
                  size: 18,
                  color: AppColors.text,
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------- 技能

class SkillsEntrySheet extends StatefulWidget {
  const SkillsEntrySheet({
    super.key,
    required this.skills,
    required this.recentIds,
    required this.selectedIds,
    required this.loading,
    required this.error,
    required this.emptyReason,
    required this.onRetry,
    required this.onToggle,
    required this.onClear,
    required this.onClose,
  });

  final List<SkillInfo> skills;
  final List<String> recentIds;
  final Set<String> selectedIds;
  final bool loading;
  final String? error;
  final String? emptyReason;
  final VoidCallback onRetry;
  final ValueChanged<SkillInfo> onToggle;
  final VoidCallback onClear;
  final VoidCallback onClose;

  @override
  State<SkillsEntrySheet> createState() => _SkillsEntrySheetState();
}

class _SkillsEntrySheetState extends State<SkillsEntrySheet> {
  final TextEditingController _search = TextEditingController();
  String _query = '';

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  bool _matches(SkillInfo skill) {
    final String q = _query.trim().toLowerCase();
    if (q.isEmpty) return true;
    return skill.name.toLowerCase().contains(q) ||
        (skill.description ?? '').toLowerCase().contains(q);
  }

  @override
  Widget build(BuildContext context) {
    final List<SkillInfo> filtered = widget.skills
        .where(_matches)
        .toList(growable: false);
    final List<SkillInfo> recent = <SkillInfo>[];
    for (final String id in widget.recentIds) {
      for (final SkillInfo skill in filtered) {
        if (skill.id == id && !recent.any((SkillInfo e) => e.id == id)) {
          recent.add(skill);
        }
      }
    }

    return _SheetLayout(
      sheetKey: const ValueKey<String>('composer-sheet-skills'),
      title: '技能',
      searchController: _search,
      searchHint: '搜索技能名称或描述',
      onSearchChanged: (String value) => setState(() => _query = value),
      onClose: widget.onClose,
      body: _buildBody(filtered, recent),
      footer: Padding(
        padding: const EdgeInsets.fromLTRB(14, 2, 10, 2),
        child: Row(
          children: <Widget>[
            Expanded(
              child: Text(
                '已选 ${widget.selectedIds.length} 项',
                key: const ValueKey<String>('composer-skills-selected-count'),
                style: AppText.t13.copyWith(color: AppColors.text2),
              ),
            ),
            _FooterActionButton(
              buttonKey: const ValueKey<String>('composer-skills-clear'),
              label: '清空所选',
              onTap: widget.selectedIds.isEmpty ? null : widget.onClear,
              enabled: widget.selectedIds.isNotEmpty,
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildBody(List<SkillInfo> filtered, List<SkillInfo> recent) {
    if (widget.loading && widget.skills.isEmpty) {
      return const _SheetLoading('正在读取技能…');
    }
    if (widget.error != null) {
      return _SheetError(
        text: '技能读取失败：${widget.error}',
        onRetry: widget.onRetry,
        retryKey: const ValueKey<String>('composer-skills-retry'),
      );
    }
    if (widget.skills.isEmpty) {
      final String reason = (widget.emptyReason ?? '').trim();
      return _SheetEmpty(
        reasonKey: const ValueKey<String>('composer-skills-empty-reason'),
        text: reason.isEmpty ? '服务端返回技能列表为空（未提供原因）' : reason,
      );
    }
    if (filtered.isEmpty) {
      return const _SheetEmpty(text: '没有匹配的技能');
    }
    final List<Widget> children = <Widget>[];
    if (recent.isNotEmpty) {
      children.add(_GroupHeader('常用 (${recent.length})'));
      for (int i = 0; i < recent.length; i++) {
        final SkillInfo skill = recent[i];
        children.add(
          _SkillRow(
            key: ValueKey<String>('composer-skill-recent-${skill.id}'),
            checkKey: ValueKey<String>(
              'composer-skill-recent-check-${skill.id}',
            ),
            skill: skill,
            color: _entryColor(i),
            selected: widget.selectedIds.contains(skill.id),
            onTap: () => widget.onToggle(skill),
          ),
        );
      }
    }
    children.add(_GroupHeader('全部技能 (${filtered.length})'));
    for (int i = 0; i < filtered.length; i++) {
      final SkillInfo skill = filtered[i];
      children.add(
        _SkillRow(
          key: ValueKey<String>('composer-skill-row-${skill.id}'),
          checkKey: ValueKey<String>('composer-skill-check-${skill.id}'),
          skill: skill,
          color: _entryColor(i),
          selected: widget.selectedIds.contains(skill.id),
          onTap: () => widget.onToggle(skill),
        ),
      );
    }
    return ListView(
      padding: const EdgeInsets.only(bottom: 4),
      children: children,
    );
  }
}

class _SkillRow extends StatelessWidget {
  const _SkillRow({
    super.key,
    required this.checkKey,
    required this.skill,
    required this.color,
    required this.selected,
    required this.onTap,
  });

  final Key checkKey;
  final SkillInfo skill;
  final Color color;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final String desc = (skill.description ?? '').trim();
    return _CompactRow(
      iconWidget: _RoundedEntryIcon(
        key: ValueKey<String>('composer-skill-row-icon-${skill.id}'),
        color: color,
        icon: Icons.auto_awesome,
      ),
      title: skill.name,
      description: desc.isEmpty ? '暂无描述' : desc,
      selected: selected,
      onTap: onTap,
      checkKey: checkKey,
    );
  }
}

// ---------------------------------------------------------------- 插件

class ConnectorsEntrySheet extends StatefulWidget {
  const ConnectorsEntrySheet({
    super.key,
    required this.connectors,
    required this.selectedIds,
    required this.loading,
    required this.error,
    required this.actionError,
    required this.busyId,
    required this.onRetry,
    required this.onToggle,
    required this.onAdd,
    required this.onManage,
    required this.onClose,
  });

  final List<ConnectorInfo> connectors;
  final Set<String> selectedIds;
  final bool loading;
  final String? error;
  final String? actionError;
  final String? busyId;
  final VoidCallback onRetry;
  final ValueChanged<ConnectorInfo> onToggle;
  final VoidCallback onAdd;
  final VoidCallback onManage;
  final VoidCallback onClose;

  @override
  State<ConnectorsEntrySheet> createState() => _ConnectorsEntrySheetState();
}

class _ConnectorsEntrySheetState extends State<ConnectorsEntrySheet> {
  final TextEditingController _search = TextEditingController();
  String _query = '';

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  bool _matches(ConnectorInfo connector) {
    final String q = _query.trim().toLowerCase();
    if (q.isEmpty) return true;
    return connector.name.toLowerCase().contains(q) ||
        (connector.desc ?? '').toLowerCase().contains(q) ||
        (connector.kind ?? '').toLowerCase().contains(q);
  }

  @override
  Widget build(BuildContext context) {
    final List<ConnectorInfo> filtered = widget.connectors
        .where(_matches)
        .toList(growable: false);
    return _SheetLayout(
      sheetKey: const ValueKey<String>('composer-sheet-plugins'),
      title: '插件',
      searchController: _search,
      searchHint: '搜索插件名称或描述',
      onSearchChanged: (String value) => setState(() => _query = value),
      onClose: widget.onClose,
      body: _buildBody(filtered),
      footer: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          if (widget.actionError != null)
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 6, 14, 4),
              child: FeatureErrorBox(
                key: const ValueKey<String>('composer-connector-error'),
                text: widget.actionError!,
                onRetry: widget.onRetry,
                retryKey: const ValueKey<String>('composer-connectors-retry'),
              ),
            ),
          _ActionRow(
            rowKey: const ValueKey<String>('composer-plugin-add'),
            label: '添加插件',
            icon: Icons.add,
            onTap: widget.onAdd,
          ),
          _ActionRow(
            rowKey: const ValueKey<String>('composer-plugin-manage'),
            label: '管理插件',
            icon: Icons.settings_outlined,
            onTap: widget.onManage,
          ),
          const SizedBox(height: 2),
        ],
      ),
    );
  }

  Widget _buildBody(List<ConnectorInfo> filtered) {
    if (widget.loading && widget.connectors.isEmpty) {
      return const _SheetLoading('正在读取插件…');
    }
    if (widget.error != null) {
      return _SheetError(
        text: '插件读取失败：${widget.error}',
        onRetry: widget.onRetry,
        retryKey: const ValueKey<String>('composer-connectors-retry'),
      );
    }
    if (widget.connectors.isEmpty) {
      return const _SheetEmpty(text: '服务端暂无插件连接器');
    }
    if (filtered.isEmpty) {
      return const _SheetEmpty(text: '没有匹配的插件');
    }
    return ListView.builder(
      padding: const EdgeInsets.only(top: 2, bottom: 4),
      itemCount: filtered.length,
      itemBuilder: (BuildContext context, int index) {
        final ConnectorInfo connector = filtered[index];
        final bool selected = widget.selectedIds.contains(connector.id);
        final bool busy = widget.busyId == connector.id;
        final bool isMcp = (connector.kind ?? '').toLowerCase() == 'mcp';
        return _CompactRow(
          key: ValueKey<String>('composer-connector-row-${connector.id}'),
          iconWidget: _RoundedEntryIcon(
            key: ValueKey<String>('composer-plugin-row-icon-${connector.id}'),
            color: _entryColor(index),
            icon: Icons.extension_outlined,
          ),
          title: connector.name,
          titleMaxWidth: 104,
          description: (connector.desc ?? '').trim().isEmpty
              ? '暂无描述'
              : connector.desc!.trim(),
          selected: selected,
          onTap: busy ? null : () => widget.onToggle(connector),
          leadingAfterTitle: isMcp
              ? Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 5,
                    vertical: 1,
                  ),
                  decoration: BoxDecoration(
                    color: AppColors.surface,
                    borderRadius: BorderRadius.circular(AppRadius.pill),
                    border: Border.all(color: AppColors.line, width: 0.5),
                  ),
                  child: Text(
                    'MCP',
                    key: ValueKey<String>('composer-connector-mcp-${connector.id}'),
                    style: AppText.t11.copyWith(color: AppColors.text2),
                  ),
                )
              : null,
          trailing: busy
              ? const SizedBox(
                  width: 14,
                  height: 14,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              : Row(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Container(
                      width: 6,
                      height: 6,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: connector.enabled
                            ? AppColors.online
                            : AppColors.offline,
                      ),
                    ),
                    const SizedBox(width: 4),
                    Text(
                      connector.enabled ? '已启用' : '未启用',
                      key: ValueKey<String>(
                        'composer-connector-status-${connector.id}',
                      ),
                      style: AppText.mixed(
                        const TextStyle(
                          fontSize: 12,
                          height: 1.4,
                          color: AppColors.text3,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                    ),
                  ],
                ),
        );
      },
    );
  }
}

// ---------------------------------------------------------------- 文件

/// 输入区「文件」弹层：仅展示当前会话最近 10 条文件，点击只做引用，
/// 上传按钮自动绑定到当前会话；完整文件管理在「查看文件」页面。
class FilesEntrySheet extends StatefulWidget {
  const FilesEntrySheet({
    super.key,
    required this.sessionFiles,
    required this.sessionId,
    required this.selectedIds,
    required this.loading,
    required this.error,
    required this.uploading,
    required this.uploadMessage,
    required this.uploadError,
    required this.onRetry,
    required this.onUpload,
    required this.onToggle,
    required this.onClose,
  });

  final List<DataObjectInfo> sessionFiles;
  final String? sessionId;
  final Set<String> selectedIds;
  final bool loading;
  final String? error;
  final bool uploading;
  final String? uploadMessage;
  final String? uploadError;
  final VoidCallback onRetry;
  final VoidCallback onUpload;
  final ValueChanged<DataObjectInfo> onToggle;
  final VoidCallback onClose;

  @override
  State<FilesEntrySheet> createState() => _FilesEntrySheetState();
}

class _FilesEntrySheetState extends State<FilesEntrySheet> {
  final TextEditingController _search = TextEditingController();
  String _query = '';

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  bool _matches(DataObjectInfo item) {
    final String q = _query.trim().toLowerCase();
    if (q.isEmpty) return true;
    return item.title.toLowerCase().contains(q) ||
        (item.filename ?? '').toLowerCase().contains(q) ||
        (item.mime ?? '').toLowerCase().contains(q);
  }

  static int _byRecent(DataObjectInfo a, DataObjectInfo b) {
    final DateTime? da = parseFeatureTime(a.updatedAt ?? a.boundAt ?? a.createdAt);
    final DateTime? db = parseFeatureTime(b.updatedAt ?? b.boundAt ?? b.createdAt);
    if (da == null && db == null) return 0;
    if (da == null) return 1;
    if (db == null) return -1;
    return db.compareTo(da);
  }

  @override
  Widget build(BuildContext context) {
    final List<DataObjectInfo> recent =
        (List<DataObjectInfo>.from(widget.sessionFiles)..sort(_byRecent))
            .take(10)
            .where(_matches)
            .toList(growable: false);
    return _SheetLayout(
      sheetKey: const ValueKey<String>('composer-sheet-files'),
      title: '文件',
      searchController: _search,
      searchHint: '搜索本会话文件名称或类型',
      onSearchChanged: (String value) => setState(() => _query = value),
      onClose: widget.onClose,
      body: _buildBody(recent),
      footer: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          if (widget.uploadError != null)
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 6, 14, 4),
              child: FeatureErrorBox(
                key: const ValueKey<String>('composer-file-upload-error'),
                text: widget.uploadError!,
              ),
            ),
          if (widget.uploadMessage != null)
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 6, 14, 2),
              child: Row(
                children: <Widget>[
                  const Icon(
                    Icons.check_circle_outline,
                    size: 15,
                    color: AppColors.text2,
                  ),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      widget.uploadMessage!,
                      key: const ValueKey<String>(
                        'composer-file-upload-message',
                      ),
                      style: AppText.t12.copyWith(color: AppColors.text2),
                    ),
                  ),
                ],
              ),
            ),
          _ActionRow(
            rowKey: const ValueKey<String>('composer-file-upload'),
            label: widget.uploading ? '上传中…' : '上传文件',
            icon: Icons.add,
            busy: widget.uploading,
            onTap: widget.uploading ? null : widget.onUpload,
          ),
          const SizedBox(height: 2),
        ],
      ),
    );
  }

  Widget _buildBody(List<DataObjectInfo> rows) {
    final String? sid = widget.sessionId;
    if (sid == null || sid.isEmpty) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          _GroupHeader(
            '本会话文件 (0)',
            textKey: const ValueKey<String>('composer-session-files-title'),
          ),
          const Expanded(
            child: _SheetEmpty(
              text: '尚未创建会话；点击下方「上传文件」会自动创建会话并绑定。',
            ),
          ),
        ],
      );
    }
    if (widget.loading && widget.sessionFiles.isEmpty) {
      return const _SheetLoading('正在读取本会话文件…');
    }
    if (widget.error != null) {
      return _SheetError(
        text: '会话文件读取失败：${widget.error}',
        onRetry: widget.onRetry,
        retryKey: const ValueKey<String>('composer-files-retry'),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        _GroupHeader(
          '本会话文件 (${rows.length})',
          textKey: const ValueKey<String>('composer-session-files-title'),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(14, 0, 14, 4),
          child: Text(
            '仅显示最近 10 条，点击引用到输入框；完整管理请用「查看文件」',
            key: const ValueKey<String>('composer-session-files-hint'),
            style: AppText.t11.copyWith(color: AppColors.text3),
          ),
        ),
        Expanded(
          child: widget.sessionFiles.isEmpty
              ? const _SheetEmpty(text: '本会话还没有文件，点击下方「上传文件」上传并绑定。')
              : rows.isEmpty
              ? const _SheetEmpty(text: '没有匹配的本会话文件')
              : ListView.builder(
                  padding: const EdgeInsets.only(top: 2, bottom: 4),
                  itemCount: rows.length,
                  itemBuilder: (BuildContext context, int index) {
                    final DataObjectInfo item = rows[index];
                    final bool selected = widget.selectedIds.contains(item.id);
                    final String mime = (item.mime ?? '').trim();
                    final String desc =
                        '${mime.isEmpty ? _typeLabel(item) : mime} · '
                        '${featureFmtBytes(item.sizeBytes)}';
                    return _CompactRow(
                      key: ValueKey<String>(
                        'composer-session-file-row-${item.id}',
                      ),
                      iconWidget: _RoundedEntryIcon(
                        key: ValueKey<String>(
                          'composer-file-row-icon-${item.id}',
                        ),
                        color: const Color(0xFF64748B),
                        icon: Icons.insert_drive_file_outlined,
                      ),
                      title: item.title,
                      description: desc,
                      selected: selected,
                      onTap: () => widget.onToggle(item),
                    );
                  },
                ),
        ),
      ],
    );
  }

  String _typeLabel(DataObjectInfo item) {
    final String filename = (item.filename ?? item.title).toLowerCase();
    final int dot = filename.lastIndexOf('.');
    if (dot >= 0 && dot < filename.length - 1) {
      return filename.substring(dot + 1).toUpperCase();
    }
    return '文件';
  }
}