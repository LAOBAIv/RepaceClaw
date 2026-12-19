import 'package:flutter/services.dart' show LogicalKeyboardKey;
import 'package:material_ui/material_ui.dart';

import '../core/session_tree.dart';
import '../pages/search_page.dart';
import '../theme/app_theme.dart';

/// 入口区到置顶「随手问」的间距（[SessionDrawer] 内部与 [_PinRow] 共用）。
const double _kNavToPin = AppSidebarTokens.navToPinGap;

/// 分组标题上下间距（[_GroupLabel] 用）：紧凑分组头，紧贴首行。
const double _kGroupTop = AppSidebarTokens.groupPadTop;
const double _kGroupBottom = AppSidebarTokens.groupPadBottom;

/// 主会话标题前图标触控区宽度（移动端 36–44px 口径取 40），视觉图标为 30px 圆形。
const double _kLeadingSlot = AppSidebarTokens.leadingSlot;

/// 会话行高（侧栏最终口径 48dp；普通行与置顶/选中行一致）。
const double _kRowHeight = AppSidebarTokens.rowHeight;

/// 标题前会话图标圆形底的直径（30dp；内部图标本体 18dp）。
const double _kIconCircle = AppSidebarTokens.iconCircle;

/// 左抽屉（会话栏），按确认版 `确认版-移动端.html` 对齐样式：
/// 顶部固定只有品牌字 RepaceClaw（无箭头、无按钮，不参与滚动）→ 其下单一滚动容器：
/// → 四条功能入口 → 置顶「随手问」→ 会话三分类（置顶 / 进行中 / 已归档）。
///
/// 会话分类以服务端真实 pinned / archived 字段为准，归档优先于置顶；
/// 每个分组内按父子会话两级渲染：主会话在上，子会话缩进 12px 挂在父会话下方。
/// 运行中的会话行右侧显示小旋转指示，未运行不显示。
///
/// 主会话行拆成两个可点击区域：标题前的会话图标（折叠箭头，仅展开 / 收起子会话，
/// 不切换会话）与标题文字（直接进入该会话）；行尾仍有新建子会话按钮，
/// 子会话行尾有提升按钮。
class SessionDrawer extends StatefulWidget {
  const SessionDrawer({
    super.key,
    required this.sessions,
    required this.currentId,
    required this.collapsed,
    required this.onOpenSession,
    required this.onToggle,
    required this.onNewSub,
    required this.onPromote,
    required this.onNewChat,
    required this.onNav,
    required this.onPinTap,
    required this.onRefresh,
    required this.onMenu,
    this.now,
  });

  /// 已合并任务状态的会话节点（含主会话与子会话）。
  final List<SessionNode> sessions;

  /// 当前打开的会话 id；null 表示停在新对话。
  final String? currentId;

  /// 已折叠的主会话 id 集合（本地保存）。
  final Set<String> collapsed;

  final ValueChanged<String> onOpenSession;

  /// 折叠 / 展开某个主会话。
  final ValueChanged<String> onToggle;

  /// 给某个主会话新建子会话。
  final ValueChanged<String> onNewSub;

  /// 把某个子会话提升为主会话。
  final ValueChanged<String> onPromote;

  /// 搜索页「新对话」复用这条新建路径（抽屉内已无「新建会话」入口）。
  final VoidCallback onNewChat;

  /// 「工作台 / 定时任务 / 插件 · 技能 / 资料库」入口：
  /// 由会话页收起抽屉后打开对应的真实功能页。
  final ValueChanged<String> onNav;

  /// 置顶「随手问」：收起抽屉并聚焦输入框（见确认版 `.pinrow`）。
  final VoidCallback onPinTap;

  /// 下拉刷新：重新拉服务端会话列表（只加手势，不加可见元素）。
  final Future<void> Function() onRefresh;

  /// 长按某条会话：打开会话操作菜单（置顶/取消置顶、重命名、归档/取消归档、删除、
  /// 复制会话 ID / 复制 Agent ID），长按本身不直接归档。
  final ValueChanged<String> onMenu;

  /// 注入「现在」以便出图稳定。
  final DateTime? now;

  @override
  State<SessionDrawer> createState() => _SessionDrawerState();
}

class _SessionDrawerState extends State<SessionDrawer> {
  /// 侧栏列表区左右内距（侧栏最终口径 10dp）。
  static const double _padX = AppSidebarTokens.listPadX;

  /// 会话行左内距（紧凑行内边距，与图标左边距 8dp 对齐）。
  static const double _rowPadL = AppSidebarTokens.rowPadLeft;

  /// 高亮竖条宽度（保留旧常量兼容，布局中已不再占列宽）。
  static const double _barW = 0;

  /// 竖条到标题的间距。
  static const double _barGap = 0;

  /// logo 的文字左边缘 = 行首图标列左缘：10 + 8 = 18。
  static const double _titleLeft = _padX + _rowPadL + _barW + _barGap;

  /// 抽屉顶部内边距。
  static const double _topPad = AppSidebarTokens.headerTopPad;

  /// logo 到搜索框。
  static const double _logoGap = AppSidebarTokens.logoToSearchGap;

  /// 入口区下沿留白。
  static const double _searchGap = AppSidebarTokens.entrySectionBottomPadding;

  /// 入口之间。
  static const double _navGap = AppSidebarTokens.navGap;

  static const List<(String, IconData)> _entries = <(String, IconData)>[
    ('工作台', Icons.grid_view_rounded),
    ('定时任务', Icons.schedule),
    ('插件 · 技能', Icons.layers_outlined),
    ('文件管理', Icons.description_outlined),
  ];

  static bool _running(String status) {
    switch (status) {
      case 'running':
      case 'submitted':
      case 'queued':
      case 'pending':
      case 'in_progress':
        return true;
      default:
        return false;
    }
  }

  /// 打开整屏搜索页（抽屉内不再放搜索输入框）。
  void _openSearchPage() {
    Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (BuildContext _) => SearchPage(
          sessions: widget.sessions,
          onNewChat: widget.onNewChat,
          onNewTask: widget.onPinTap,
          onOpenSession: widget.onOpenSession,
          onOpenData: () {
            Navigator.of(context).pop();
            widget.onNav('文件管理');
          },
          now: widget.now,
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final SessionGroups groups = buildSessionGroups(widget.sessions);
    final bool noSessions = groups.isEmpty;
    // 抽屉面板铺满全屏：顶部让开状态栏/刘海，底部让开手势条；
    // 列表底部 padding 叠加底部安全区，最后一行可滚到手势条上方。
    final EdgeInsets safeInsets = MediaQuery.paddingOf(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final Color panelBg = dark ? AppDarkColors.sidebarBg : AppColors.sidebarBg;
    final Color line = dark ? AppDarkColors.line : AppColors.line;
    final Color textColor = dark ? AppDarkColors.text : AppColors.text;
    final Color text2Color = dark ? AppDarkColors.text2 : AppColors.text2;

    List<Widget> branch(
      SessionNode main,
      List<SessionNode> groupNodes,
    ) {
      final List<SessionNode> kids = groupNodes
          .where((SessionNode n) => n.parentId == main.sessionId)
          .toList(growable: false);
      final bool folded = widget.collapsed.contains(main.sessionId);
      final bool mainActive = widget.currentId == main.sessionId;
      return <Widget>[
        _SessionRow(
          keyValue: 'session-${main.sessionId}',
          title: main.title,
          active: mainActive,
          running: _running(main.status),
          onTap: () => widget.onOpenSession(main.sessionId),
          onLongPress: () => widget.onMenu(main.sessionId),
          // 标题前的折叠图标：独立可点区，只切换折叠态，不进入会话。
          leading: _MainToggle(
            folded: folded,
            hasChildren: kids.isNotEmpty,
            onToggle: () => widget.onToggle(main.sessionId),
            badgeColor: mainActive
                ? (dark ? AppDarkColors.rowSelected : AppColors.rowSelected)
                : panelBg,
          ),
          trailing: _MainTrailing(
            onNewSub: () => widget.onNewSub(main.sessionId),
          ),
        ),
        if (!folded)
          for (final SessionNode kid in kids)
            _SessionRow(
              keyValue: 'session-${kid.sessionId}',
              title: kid.title,
              active: widget.currentId == kid.sessionId,
              running: _running(kid.status),
              // 子会话整体缩进 12；标题前同样有 30dp 圆形会话图标（40dp 槽位），
              // 保证子会话标题相对主会话标题仍缩进 12px。
              indent: AppSidebarTokens.childIndent,
              onTap: () => widget.onOpenSession(kid.sessionId),
              onLongPress: () => widget.onMenu(kid.sessionId),
              leading: _ChildLeading(
                keyValue: 'session-${kid.sessionId}-icon',
                onTap: () => widget.onOpenSession(kid.sessionId),
                onLongPress: () => widget.onMenu(kid.sessionId),
              ),
              trailing: _ChildTrailing(
                onPromote: () => widget.onPromote(kid.sessionId),
              ),
            ),
      ];
    }

    List<Widget> groupSection(
      String label,
      String groupKey,
      List<SessionNode> nodes,
    ) {
      if (nodes.isEmpty) {
        return const <Widget>[];
      }
      final List<SessionNode> mains = nodes
          .where((SessionNode n) => !n.isChild)
          .toList(growable: false);
      return <Widget>[
        _GroupLabel(label, keyValue: 'session-group-label-$groupKey'),
        for (final SessionNode main in mains) ...branch(main, nodes),
      ];
    }

    final List<Widget> sessionSections = <Widget>[
      ...groupSection('置顶', 'pinned', groups.pinned),
      ...groupSection('进行中', 'active', groups.active),
      ...groupSection('已归档', 'archived', groups.archived),
    ];

    return Container(
      decoration: BoxDecoration(
        color: panelBg,
        borderRadius: BorderRadius.horizontal(
          right: Radius.circular(AppSidebarTokens.drawerRadius),
        ),
        boxShadow: const <BoxShadow>[AppSidebarTokens.drawerShadow],
      ),
      clipBehavior: Clip.antiAlias,
      child: Material(
        color: panelBg,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            // 固定头：logo（纯静态文字，不可点）+ 右侧搜索按钮；不参与滚动
            Padding(
              key: const ValueKey<String>('drawer-header'),
              padding: EdgeInsets.fromLTRB(
                _titleLeft,
                _topPad + safeInsets.top,
                _padX,
                0,
              ),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      'RepaceClaw',
                      key: const ValueKey<String>('drawer-logo'),
                      style: AppSidebarTokens.logoStyle.copyWith(
                        color: textColor,
                      ),
                    ),
                  ),
                  IconButton(
                    key: const ValueKey<String>('nav-search'),
                    tooltip: '搜索',
                    onPressed: _openSearchPage,
                    style: IconButton.styleFrom(
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                    constraints: const BoxConstraints.tightFor(
                      width: AppSidebarTokens.searchButton,
                      height: AppSidebarTokens.searchButton,
                    ),
                    padding: EdgeInsets.zero,
                    icon: Icon(
                      Icons.search,
                      size: AppSidebarTokens.searchIcon,
                      color: text2Color,
                    ),
                  ),
                ],
              ),
            ),
            // 除 logo 头之外全部进这一个滚动容器：四条入口 → 随手问 → 会话列表
            Expanded(
              child: RefreshIndicator(
                onRefresh: widget.onRefresh,
                child: ListView(
                  key: const ValueKey<String>('drawer-scroll'),
                  physics: const AlwaysScrollableScrollPhysics(),
                  padding: EdgeInsets.fromLTRB(
                    _padX,
                    _logoGap,
                    _padX,
                    AppSidebarTokens.listPadBottom + safeInsets.bottom,
                  ),
                  children: [
                    Container(
                      padding: const EdgeInsets.only(bottom: _searchGap),
                      decoration: BoxDecoration(
                        border: Border(
                          bottom: BorderSide(
                            color: line,
                            width: AppSidebarTokens.entryDividerWidth,
                          ),
                        ),
                      ),
                      child: Column(
                        children: [
                          for (var i = 0; i < _entries.length; i++) ...<Widget>[
                            if (i > 0) const SizedBox(height: _navGap),
                            _NavRow(
                              label: _entries[i].$1,
                              icon: _entries[i].$2,
                              onTap: () => widget.onNav(_entries[i].$1),
                            ),
                          ],
                        ],
                      ),
                    ),
                    // 置顶会话「随手问」：常驻，不参与搜索过滤（确认版 `.pinrow`）
                    _PinRow(onTap: widget.onPinTap),
                    ...sessionSections,
                    if (noSessions)
                      const Padding(
                        padding: EdgeInsets.fromLTRB(10, 14, 10, 0),
                        child: Text('还没有会话', style: AppText.t13),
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

class _NavRow extends StatelessWidget {
  const _NavRow({
    required this.label,
    required this.icon,
    required this.onTap,
  });

  final String label;
  final IconData icon;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final Color text = dark ? AppDarkColors.text : AppColors.text;
    final Color hover = dark ? AppDarkColors.hover : AppColors.hover;
    return InkWell(
      key: ValueKey<String>('nav-$label'),
      onTap: onTap,
      hoverColor: hover,
      borderRadius: BorderRadius.circular(AppSidebarTokens.navRadius),
      child: SizedBox(
        height: AppSidebarTokens.navHeight,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: AppSidebarTokens.navPadH),
          child: Row(
            children: [
              Icon(icon, size: AppSidebarTokens.navIconSize, color: text),
              const SizedBox(width: AppSidebarTokens.navIconGap),
              Text(
                label,
                style: AppSidebarTokens.navStyle.copyWith(color: text),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 置顶行「随手问」：高 54、左右与五入口对齐（外 8 内 10）、左图钉 18 细线图标、
/// 标题 14.5 + 副行 11。常驻显示，不受搜索影响。
class _PinRow extends StatelessWidget {
  const _PinRow({required this.onTap});

  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final Color text = dark ? AppDarkColors.text : AppColors.text;
    final Color text2 = dark ? AppDarkColors.text2 : AppColors.text2;
    final Color pinIcon = dark ? AppDarkColors.pinIcon : AppColors.pinIcon;
    final Color hover = dark ? AppDarkColors.hover : AppColors.hover;
    return Padding(
      padding: const EdgeInsets.fromLTRB(0, _kNavToPin, 0, 0),
      child: InkWell(
        key: const ValueKey<String>('pin-chat'),
        onTap: onTap,
        hoverColor: hover,
        borderRadius: BorderRadius.circular(AppSidebarTokens.navRadius),
        child: Container(
          constraints: const BoxConstraints(minHeight: AppSidebarTokens.pinHeight),
          padding: const EdgeInsets.symmetric(horizontal: AppSidebarTokens.pinPadH),
          child: Row(
            children: [
              SizedBox(
                width: AppSidebarTokens.pinIconSlot,
                height: AppSidebarTokens.pinIconSlot,
                child: Icon(
                  Icons.push_pin_outlined,
                  size: AppSidebarTokens.pinIconSize,
                  color: pinIcon,
                ),
              ),
              const SizedBox(width: AppSidebarTokens.pinIconGap),
              Expanded(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '随手问',
                      style: AppSidebarTokens.pinTitleStyle.copyWith(color: text),
                    ),
                    Text(
                      '随时开聊 · 不限主题',
                      style: AppText.t11.copyWith(color: text2),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _GroupLabel extends StatelessWidget {
  const _GroupLabel(this.text, {this.keyValue});

  final String text;
  final String? keyValue;

  @override
  Widget build(BuildContext context) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final Color color = dark ? AppDarkColors.text2 : AppColors.text2;
    return Padding(
      key: keyValue == null ? null : ValueKey<String>(keyValue!),
      padding: const EdgeInsets.fromLTRB(
        AppSidebarTokens.groupPadH,
        _kGroupTop,
        AppSidebarTokens.groupPadH,
        _kGroupBottom,
      ),
      child: Text(
        text,
        style: AppSidebarTokens.groupLabelStyle.copyWith(color: color),
      ),
    );
  }
}

/// 会话行（无边框平铺样式）：行高 48、无行间隔、无左条/边框/阴影。
/// 当前选中行使用圆角 16 的纯白底（亮色 #FFFFFF / 暗色 #30303C），
/// 其余行透明；悬停标题区亮 #F1F1F5 / 暗 #2D2D38，选中行 hover 不加灰。
/// 所有行标题统一常规字重 w500 + 常规色，无加粗/描边/激活色。
///
/// 左侧 40dp 槽位内是 30dp 圆形浅底会话图标（主会话叠加折叠箭头）；标题 16.5dp 单行省略。
/// 主会话行拆成两个独立可点区：
/// - [leading]（标题前图标，40×40，button 语义）：只展开 / 收起子会话，不切换当前会话；
/// - 标题区（键 `session-<id>-title`）：进入会话、长按打开菜单，不触发折叠。
///
/// 子会话通过 [indent]（12dp）缩进挂在主会话下面，行高同为 48。
class _SessionRow extends StatelessWidget {
  const _SessionRow({
    required this.keyValue,
    required this.title,
    required this.active,
    required this.onTap,
    this.running = false,
    this.onLongPress,
    this.leading,
    this.trailing,
    this.indent = 0,
  });

  final String keyValue;
  final String title;

  /// 当前选中会话（active-row-white v2：唯一视觉激活态 = 当前选中行底色）。
  final bool active;
  final bool running;
  final VoidCallback onTap;
  final VoidCallback? onLongPress;
  final Widget? leading;
  final Widget? trailing;
  final double indent;

  @override
  Widget build(BuildContext context) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final Color hoverColor = dark ? AppDarkColors.hover : AppColors.hover;
    final Color selectedColor =
        dark ? AppDarkColors.rowSelected : AppColors.rowSelected;
    final Widget titleArea = FocusableActionDetector(
      shortcuts: const <ShortcutActivator, Intent>{
        SingleActivator(LogicalKeyboardKey.enter): ActivateIntent(),
        SingleActivator(LogicalKeyboardKey.space): ActivateIntent(),
      },
      actions: <Type, Action<Intent>>{
        ActivateIntent: CallbackAction<ActivateIntent>(
          onInvoke: (ActivateIntent _) {
            onTap();
            return null;
          },
        ),
      },
      child: Semantics(
        button: true,
        selected: active,
        child: InkWell(
          key: ValueKey<String>('$keyValue-title'),
          onTap: onTap,
          onLongPress: onLongPress,
          // 选中行 hover 仍是白底（暗色 #30303C），不被 hover 叠灰。
          hoverColor: active ? Colors.transparent : hoverColor,
          borderRadius: BorderRadius.circular(AppSidebarTokens.rowTitleRadius),
          child: SizedBox(
            height: _kRowHeight,
            child: Align(
              alignment: Alignment.centerLeft,
              child: Text(
                title,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: AppSidebarTokens.rowTitleStyle(dark: dark),
              ),
            ),
          ),
        ),
      ),
    );
    // active-row-white v2：激活 = 当前选中行，不依赖焦点/前台；
    // 选中行只有圆角底色，无左条/边框/阴影；行高 48 与热区保持不变。
    return SizedBox(
      key: ValueKey<String>(keyValue),
      height: _kRowHeight,
      child: Material(
        color: active ? selectedColor : Colors.transparent,
        borderRadius: BorderRadius.circular(AppSidebarTokens.rowRadius),
        clipBehavior: Clip.antiAlias,
        child: Padding(
          padding: EdgeInsets.only(
            left: AppSidebarTokens.rowPadLeft + indent,
            right: AppSidebarTokens.rowPadRight,
          ),
          child: Row(
            children: [
              ?leading,
              Expanded(child: titleArea),
              if (running) ...<Widget>[
                const SizedBox(width: 4),
                _RunningIndicator(keyValue: '$keyValue-running'),
              ],
              ?trailing,
            ],
          ),
        ),
      ),
    );
  }
}

/// 运行中会话行右侧的小旋转指示；未运行时不渲染。
class _RunningIndicator extends StatelessWidget {
  const _RunningIndicator({required this.keyValue});

  final String keyValue;

  @override
  Widget build(BuildContext context) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    return Semantics(
      label: '运行中',
      child: SizedBox(
        key: ValueKey<String>(keyValue),
        width: AppSidebarTokens.runningDot,
        height: AppSidebarTokens.runningDot,
        child: CircularProgressIndicator(
          strokeWidth: AppSidebarTokens.runningStroke,
          color: dark ? AppDarkColors.text2 : AppColors.text2,
          backgroundColor: dark
              ? AppDarkColors.progressTrack
              : AppColors.progressTrack,
        ),
      ),
    );
  }
}

/// 30dp 圆形浅底 + 会话气泡图标；主会话且有子会话时右下角叠加 14dp 折叠箭头。
class _LeadingCircle extends StatelessWidget {
  const _LeadingCircle({
    required this.folded,
    required this.hasChildren,
    this.showChevron,
    this.badgeColor,
  });

  final bool folded;
  final bool hasChildren;
  final bool? showChevron;
  final Color? badgeColor;

  @override
  Widget build(BuildContext context) {
    final bool chevron = showChevron ?? hasChildren;
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final Color iconBg = dark ? AppDarkColors.iconBg : AppColors.iconBg;
    final Color surface = dark ? AppDarkColors.sidebarBg : AppColors.sidebarBg;
    final Color text2 = dark ? AppDarkColors.text2 : AppColors.text2;
    final Color text3 = dark ? AppDarkColors.text3 : AppColors.text3;
    return SizedBox(
      width: _kIconCircle,
      height: _kIconCircle,
      child: Stack(
        clipBehavior: Clip.none,
        alignment: Alignment.center,
        children: [
          Container(
            width: _kIconCircle,
            height: _kIconCircle,
            decoration: BoxDecoration(
              shape: BoxShape.circle,
              color: iconBg,
            ),
            alignment: Alignment.center,
            child: Icon(
              Icons.chat_bubble_outline,
              size: AppSidebarTokens.iconGlyph,
              color: hasChildren ? text2 : text3,
            ),
          ),
          if (chevron)
            Positioned(
              right: -2,
              bottom: -2,
              child: Container(
                width: AppSidebarTokens.chevronBadge,
                height: AppSidebarTokens.chevronBadge,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: badgeColor ?? surface,
                ),
                alignment: Alignment.center,
                child: Icon(
                  folded ? Icons.keyboard_arrow_right : Icons.keyboard_arrow_down,
                  size: AppSidebarTokens.chevronIcon,
                  color: hasChildren ? text2 : text3,
                ),
              ),
            ),
        ],
      ),
    );
  }
}

/// 主会话标题前的折叠图标（40×40 触控热区，button 语义，支持 Enter / Space）。
/// 视觉为 30dp 圆形浅底会话图标 + 折叠态箭头（无子会话不显示箭头）。
/// 只负责展开 / 收起子会话，与标题区是两个独立可点区域，不会触发会话切换。
class _MainToggle extends StatelessWidget {
  const _MainToggle({
    required this.folded,
    required this.hasChildren,
    required this.onToggle,
    this.badgeColor,
  });

  final bool folded;
  final bool hasChildren;
  final VoidCallback onToggle;
  final Color? badgeColor;

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: folded ? '展开子会话' : '收起子会话',
      child: FocusableActionDetector(
        shortcuts: const <ShortcutActivator, Intent>{
          SingleActivator(LogicalKeyboardKey.enter): ActivateIntent(),
          SingleActivator(LogicalKeyboardKey.space): ActivateIntent(),
        },
        actions: <Type, Action<Intent>>{
          ActivateIntent: CallbackAction<ActivateIntent>(
            onInvoke: (ActivateIntent _) {
              onToggle();
              return null;
            },
          ),
        },
        child: Semantics(
          button: true,
          child: InkWell(
            key: const ValueKey<String>('session-toggle'),
            onTap: onToggle,
            borderRadius: BorderRadius.circular(_kLeadingSlot / 2),
            child: SizedBox(
              width: _kLeadingSlot,
              height: _kLeadingSlot,
              child: Align(
                alignment: Alignment.centerLeft,
                child: _LeadingCircle(
                  folded: folded,
                  hasChildren: hasChildren,
                  badgeColor: badgeColor,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// 子会话标题前的 30dp 圆形会话图标（40×40 槽位，点击进入子会话）。
class _ChildLeading extends StatelessWidget {
  const _ChildLeading({
    required this.keyValue,
    required this.onTap,
    this.onLongPress,
  });

  final String keyValue;
  final VoidCallback onTap;
  final VoidCallback? onLongPress;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      key: ValueKey<String>(keyValue),
      onTap: onTap,
      onLongPress: onLongPress,
      borderRadius: BorderRadius.circular(_kLeadingSlot / 2),
      child: SizedBox(
        width: _kLeadingSlot,
        height: _kLeadingSlot,
        child: Align(
          alignment: Alignment.centerLeft,
          child: _LeadingCircle(
            folded: false,
            hasChildren: false,
            showChevron: false,
          ),
        ),
      ),
    );
  }
}

/// 主会话行尾：新建子会话。
class _MainTrailing extends StatelessWidget {
  const _MainTrailing({required this.onNewSub});

  final VoidCallback onNewSub;

  @override
  Widget build(BuildContext context) {
    final Color color = Theme.of(context).brightness == Brightness.dark
        ? AppDarkColors.text2
        : AppColors.text2;
    return Semantics(
      label: '新建子会话',
      button: true,
      child: InkResponse(
        key: const ValueKey<String>('new-sub'),
        onTap: onNewSub,
        radius: 20,
        child: SizedBox(
          width: AppSidebarTokens.trailingHit,
          height: AppSidebarTokens.trailingHit,
          child: Align(
            alignment: Alignment.center,
            child: Icon(
              Icons.add,
              size: AppSidebarTokens.trailingIcon,
              color: color,
            ),
          ),
        ),
      ),
    );
  }
}

/// 子会话行尾：提升为主会话。
class _ChildTrailing extends StatelessWidget {
  const _ChildTrailing({required this.onPromote});

  final VoidCallback onPromote;

  @override
  Widget build(BuildContext context) {
    final Color color = Theme.of(context).brightness == Brightness.dark
        ? AppDarkColors.text2
        : AppColors.text2;
    return Semantics(
      label: '提升为主会话',
      button: true,
      child: InkResponse(
        key: const ValueKey<String>('promote-sub'),
        onTap: onPromote,
        radius: 20,
        child: SizedBox(
          width: AppSidebarTokens.trailingHit,
          height: AppSidebarTokens.trailingHit,
          child: Align(
            alignment: Alignment.center,
            child: Icon(
              Icons.north_east,
              size: AppSidebarTokens.trailingIcon,
              color: color,
            ),
          ),
        ),
      ),
    );
  }
}
