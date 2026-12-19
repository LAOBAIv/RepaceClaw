import 'package:material_ui/material_ui.dart';

import '../core/api_client.dart';
import '../core/api_config.dart';
import '../core/search_history.dart';
import '../core/session_tree.dart';
import '../core/token_store.dart';
import '../theme/app_theme.dart';

/// 整屏搜索页：抽屉头搜索按钮 push 出来的全屏页面（不是 Dialog、不是 bottom sheet）。
///
/// 顶部两行：搜索输入（自动聚焦）+ 五个筛选 chip；
/// 输入为空时给「搜索历史 / 快捷创建 / 最近对话」，有输入时按
/// 会话 / 资料 / 技能 / 插件 四组给结果。
class SearchPage extends StatefulWidget {
  const SearchPage({
    super.key,
    required this.sessions,
    this.client,
    this.onNewChat,
    this.onNewTask,
    this.onOpenSession,
    this.onOpenData,
    this.history,
    this.now,
  });

  /// 抽屉当前持有的会话列表（会话组只在本地过滤，不请求接口）。
  final List<SessionNode> sessions;

  /// 资料检索用的客户端；为 null 时自己按登录态建一个（测试可直接注入假实现）。
  final ApiClient? client;

  /// 「新对话」：走页面现有的新建会话逻辑（调用方负责 pop 前/后处理）。
  final VoidCallback? onNewChat;

  /// 「新工作任务」：调用方负责回到对话页并聚焦主输入框。
  final VoidCallback? onNewTask;

  /// 点击会话结果：切换会话。
  final ValueChanged<String>? onOpenSession;

  /// 点击资料结果：进资料库页。
  final VoidCallback? onOpenData;

  /// 搜索历史；为 null 时用默认实现。
  final SearchHistory? history;

  /// 注入「现在」以便出图稳定。
  final DateTime? now;

  @override
  State<SearchPage> createState() => _SearchPageState();
}

/// 筛选维度。
enum _Tab { all, session, data, skill, plugin }

class _SearchPageState extends State<SearchPage> {
  static const Color _activeBg = Color(0xFFEAF1FF);
  static const Color _activeFg = Color(0xFF1A56DB);
  static const Color _idleBg = Color(0xFFF4F4F6);
  static const Color _idleFg = Color(0xFF4B4B55);
  static const Color _warnFg = Color(0xFFD92D20);
  static const Color _warnBg = Color(0xFFFEF3F2);
  static const Color _warnBorder = Color(0xFFFDA29B);
  static const Color _emptyFg = Color(0xFF8A8A93);

  final TextEditingController _input = TextEditingController();
  late final SearchHistory _history = widget.history ?? SearchHistory();

  _Tab _tab = _Tab.all;
  List<String> _words = const <String>[];

  /// 资料组状态。
  bool _dataLoading = false;
  String? _dataError;
  List<Map<String, dynamic>> _data = const <Map<String, dynamic>>[];

  /// 页底红字（创建新文档 / 创建画布未实现）。
  String? _notice;

  String get _query => _input.text.trim();

  @override
  void initState() {
    super.initState();
    _loadHistory();
  }

  @override
  void dispose() {
    _input.dispose();
    super.dispose();
  }

  Future<void> _loadHistory() async {
    final List<String> list = await _history.load();
    if (!mounted) {
      return;
    }
    setState(() => _words = list);
  }

  Future<void> _remember() async {
    if (_query.isEmpty) {
      return;
    }
    final List<String> list = await _history.add(_query);
    if (!mounted) {
      return;
    }
    setState(() => _words = list);
  }

  ApiClient? _resolveClient() {
    if (widget.client != null) {
      return widget.client;
    }
    return null;
  }

  /// 资料组：只在有输入且当前维度需要资料时请求一次。
  Future<void> _loadData() async {
    final String q = _query;
    if (q.isEmpty) {
      return;
    }
    setState(() {
      _dataLoading = true;
      _dataError = null;
    });
    try {
      final ApiClient? client = _resolveClient();
      final List<Map<String, dynamic>> rows = client == null
          ? await _fetchWithToken(q)
          : await client.listData(q: q, limit: 5);
      if (!mounted) {
        return;
      }
      setState(() {
        _data = rows;
        _dataLoading = false;
      });
    } on ApiException catch (e) {
      if (!mounted) {
        return;
      }
      setState(() {
        _dataError = e.message;
        _data = const <Map<String, dynamic>>[];
        _dataLoading = false;
      });
    }
  }

  /// 没注入 client 时，按已登录的 token 现建一个（只读检索）。
  Future<List<Map<String, dynamic>>> _fetchWithToken(String q) async {
    final TokenStore store = TokenStore();
    final String? token = await store.read();
    final String base = await store.readBaseUrl() ?? ApiConfig.defaultBaseUrl;
    final ApiClient client = ApiClient(baseUrl: base, token: token);
    return client.listData(q: q, limit: 5);
  }

  void _onQueryChanged(String value) {
    setState(() {
      _notice = null;
    });
    if (value.trim().isEmpty) {
      setState(() => _data = const <Map<String, dynamic>>[]);
      return;
    }
    if (_tab == _Tab.all || _tab == _Tab.data) {
      _loadData();
    }
  }

  void _pickTab(_Tab tab) {
    setState(() {
      _tab = tab;
      _notice = null;
    });
    if ((tab == _Tab.all || tab == _Tab.data) && _query.isNotEmpty) {
      _loadData();
    }
  }

  String _hhmm(String? raw) {
    if (raw == null || raw.isEmpty) {
      return '';
    }
    final DateTime? t = DateTime.tryParse(raw);
    final DateTime at = t ?? widget.now ?? DateTime.now();
    final String hh = at.hour.toString().padLeft(2, '0');
    final String mm = at.minute.toString().padLeft(2, '0');
    return '$hh:$mm';
  }

  List<SessionNode> get _matchedSessions {
    final String q = _query.toLowerCase();
    if (q.isEmpty) {
      return const <SessionNode>[];
    }
    return widget.sessions
        .where((SessionNode n) => n.title.toLowerCase().contains(q))
        .toList(growable: false);
  }

  List<SessionNode> get _recent {
    final List<SessionNode> mains = widget.sessions
        .where((SessionNode n) => !n.isChild)
        .toList(growable: false);
    return mains.take(10).toList(growable: false);
  }

  @override
  Widget build(BuildContext context) {
    final String q = _query;
    return Scaffold(
      key: const ValueKey<String>('search-sheet'),
      backgroundColor: AppColors.surface,
      body: SafeArea(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _searchRow(),
            _tabRow(),
            const Divider(height: 0.5, color: AppColors.line),
            Expanded(
              child: ListView(
                padding: const EdgeInsets.fromLTRB(0, 8, 0, 24),
                children: q.isEmpty ? _emptyState() : _resultState(q),
              ),
            ),
            if (_notice != null) _warnBanner(_notice!),
          ],
        ),
      ),
    );
  }

  Widget _searchRow() {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 8, 8, 4),
      child: Row(
        children: [
          const Icon(Icons.search, size: 20, color: Color(0xFF6B7280)),
          const SizedBox(width: 10),
          Expanded(
            child: TextField(
              key: const ValueKey<String>('search-input'),
              controller: _input,
              autofocus: true,
              textInputAction: TextInputAction.search,
              onChanged: _onQueryChanged,
              onSubmitted: (String value) {
                _remember();
                _onQueryChanged(value);
              },
              style: const TextStyle(fontSize: 15, height: 1.4),
              decoration: const InputDecoration(
                isDense: true,
                border: InputBorder.none,
                contentPadding: EdgeInsets.symmetric(vertical: 8),
                hintText: '搜索',
                hintStyle: TextStyle(
                  fontSize: 15,
                  height: 1.4,
                  color: AppColors.text3,
                ),
              ),
            ),
          ),
          IconButton(
            key: const ValueKey<String>('search-close'),
            tooltip: '关闭搜索',
            onPressed: () => Navigator.of(context).maybePop(),
            icon: const Icon(Icons.close, size: 20, color: Color(0xFF4B4B55)),
            constraints: const BoxConstraints.tightFor(width: 32, height: 32),
            padding: EdgeInsets.zero,
          ),
        ],
      ),
    );
  }

  Widget _tabRow() {
    const List<(_Tab, String, String)> tabs = <(_Tab, String, String)>[
      (_Tab.all, '全部', 'search-tab-all'),
      (_Tab.session, '会话', 'search-tab-session'),
      (_Tab.data, '资料', 'search-tab-data'),
      (_Tab.skill, '技能', 'search-tab-skill'),
      (_Tab.plugin, '插件', 'search-tab-plugin'),
    ];
    return SizedBox(
      height: 40,
      child: ListView(
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.symmetric(horizontal: 16),
        children: [
          for (final (_Tab tab, String label, String key) in tabs)
            Padding(
              padding: const EdgeInsets.only(right: 8),
              child: GestureDetector(
                key: ValueKey<String>(key),
                onTap: () => _pickTab(tab),
                child: Container(
                  height: 28,
                  padding: const EdgeInsets.symmetric(horizontal: 12),
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: _tab == tab ? _activeBg : _idleBg,
                    borderRadius: BorderRadius.circular(14),
                  ),
                  child: Text(
                    label,
                    style: TextStyle(
                      fontSize: 13,
                      height: 1.2,
                      fontWeight: _tab == tab ? FontWeight.w600 : FontWeight.w400,
                      color: _tab == tab ? _activeFg : _idleFg,
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  // ------------------------------------------------------------ 空输入段

  List<Widget> _emptyState() {
    return <Widget>[
      if (_words.isNotEmpty) ...<Widget>[
        _sectionHeader('搜索历史', trailing: _clearHistory()),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
          child: Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              for (final String word in _words)
                GestureDetector(
                  key: ValueKey<String>('history-$word'),
                  onTap: () {
                    _input.text = word;
                    _onQueryChanged(word);
                  },
                  child: Container(
                    height: 28,
                    padding: const EdgeInsets.symmetric(horizontal: 12),
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      color: _idleBg,
                      borderRadius: BorderRadius.circular(14),
                    ),
                    child: Text(
                      word,
                      style: const TextStyle(
                        fontSize: 13,
                        height: 1.2,
                        color: _idleFg,
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ),
      ],
      _sectionHeader('快捷创建'),
      _quickRow(
        keyValue: 'quick-new-task',
        icon: Icons.task_alt,
        label: '新工作任务',
        onTap: () {
          Navigator.of(context).maybePop();
          widget.onNewTask?.call();
        },
      ),
      _quickRow(
        keyValue: 'quick-new-chat',
        icon: Icons.chat_bubble_outline,
        label: '新对话',
        onTap: () {
          Navigator.of(context).maybePop();
          widget.onNewChat?.call();
        },
      ),
      _quickRow(
        keyValue: 'quick-new-doc',
        icon: Icons.description_outlined,
        label: '创建新文档',
        onTap: () => setState(() => _notice = 'POST /api/v1/docs 未实现'),
      ),
      _quickRow(
        keyValue: 'quick-new-canvas',
        icon: Icons.dashboard_outlined,
        label: '创建画布',
        onTap: () => setState(() => _notice = 'POST /api/v1/canvas 未实现'),
      ),
      _sectionHeader('最近对话'),
      for (final SessionNode n in _recent)
        InkWell(
          key: ValueKey<String>('recent-${n.sessionId}'),
          onTap: () {
            Navigator.of(context).maybePop();
            widget.onOpenSession?.call(n.sessionId);
          },
          child: SizedBox(
            height: 44,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      n.title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 14, height: 1.3),
                    ),
                  ),
                  const SizedBox(width: 12),
                  Text(
                    _hhmm(n.updatedAt),
                    style: AppText.t11.copyWith(color: AppColors.text3),
                  ),
                ],
              ),
            ),
          ),
        ),
    ];
  }

  Widget _clearHistory() {
    return GestureDetector(
      key: const ValueKey<String>('history-clear'),
      onTap: () async {
        await _history.clear();
        if (!mounted) {
          return;
        }
        setState(() => _words = const <String>[]);
      },
      child: Text(
        '管理',
        style: AppText.t11.copyWith(color: AppColors.text2),
      ),
    );
  }

  Widget _quickRow({
    required String keyValue,
    required IconData icon,
    required String label,
    required VoidCallback onTap,
  }) {
    return InkWell(
      key: ValueKey<String>(keyValue),
      onTap: onTap,
      child: SizedBox(
        height: 48,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: Row(
            children: [
              Icon(icon, size: 18, color: AppColors.text2),
              const SizedBox(width: 12),
              Expanded(
                child: Text(
                  label,
                  style: const TextStyle(fontSize: 14.5, height: 1.3),
                ),
              ),
              const Icon(
                Icons.chevron_right,
                size: 18,
                color: AppColors.text3,
              ),
            ],
          ),
        ),
      ),
    );
  }

  // ------------------------------------------------------------ 有输入段

  List<Widget> _resultState(String q) {
    final List<SessionNode> sessions = _matchedSessions;
    return switch (_tab) {
      _Tab.all => _allGroups(q, sessions),
      _Tab.session => _sessionGroup(sessions, showAll: true),
      _Tab.data => _dataGroup(q, showAll: true),
      _Tab.skill => <Widget>[
        _warnLine('技能检索接口 /api/v1/skills 未实现', keyValue: 'skill-note'),
      ],
      _Tab.plugin => <Widget>[
        _warnLine('插件检索接口 /api/v1/plugins 未实现', keyValue: 'plugin-note'),
      ],
    };
  }

  List<Widget> _allGroups(String q, List<SessionNode> sessions) {
    final List<Widget> out = <Widget>[];
    if (sessions.isEmpty && _data.isEmpty) {
      out.add(_emptyHint());
    }
    out.addAll(_sessionGroup(sessions, showAll: false, header: '会话'));
    out.addAll(_dataGroup(q, showAll: false, header: '资料'));
    out.add(
      _groupHeader(
        '技能',
        count: 0,
        keyValue: 'group-skill',
      ),
    );
    out.add(_warnLine('技能检索接口 /api/v1/skills 未实现', keyValue: 'skill-note'));
    out.add(_groupHeader('插件', count: 0, keyValue: 'group-plugin'));
    out.add(_warnLine('插件检索接口 /api/v1/plugins 未实现', keyValue: 'plugin-note'));
    return out;
  }

  List<Widget> _sessionGroup(
    List<SessionNode> sessions, {
    required bool showAll,
    String? header,
  }) {
    final List<SessionNode> shown = showAll ? sessions : sessions.take(5).toList();
    return <Widget>[
      _groupHeader(
        header ?? '会话',
        count: sessions.length,
        keyValue: 'group-session',
      ),
      for (final SessionNode n in shown)
        InkWell(
          key: ValueKey<String>('search-session-${n.sessionId}'),
          onTap: () {
            Navigator.of(context).maybePop();
            widget.onOpenSession?.call(n.sessionId);
          },
          child: SizedBox(
            height: 44,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Align(
                alignment: Alignment.centerLeft,
                child: Text(
                  n.title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 14, height: 1.3),
                ),
              ),
            ),
          ),
        ),
      if (!showAll && sessions.length > 5)
        _moreRow(
          keyValue: 'more-session',
          label: '查看全部 ${sessions.length} 条',
          onTap: () => setState(() => _tab = _Tab.session),
        ),
    ];
  }

  List<Widget> _dataGroup(String q, {required bool showAll, String? header}) {
    final List<Widget> out = <Widget>[
      _groupHeader(
        header ?? '资料',
        count: _data.length,
        keyValue: 'group-data',
      ),
    ];
    if (_dataLoading) {
      out.add(
        const Padding(
          padding: EdgeInsets.fromLTRB(16, 4, 16, 12),
          child: Text('检索中…', style: AppText.t13),
        ),
      );
      return out;
    }
    if (_dataError != null) {
      out.add(
        _warnLine(
          '资料检索接口 /api/v1/data 未就绪：$_dataError',
          keyValue: 'data-note',
        ),
      );
      return out;
    }
    final List<Map<String, dynamic>> shown = _data.take(5).toList(growable: false);
    for (final Map<String, dynamic> row in shown) {
      final String title =
          '${row['title'] ?? row['name'] ?? row['id'] ?? '未命名资料'}';
      final String kind = '${row['type'] ?? row['kind'] ?? '资料'}';
      out.add(
        InkWell(
          key: ValueKey<String>('search-data-$title'),
          onTap: () {
            Navigator.of(context).maybePop();
            widget.onOpenData?.call();
          },
          child: SizedBox(
            height: 52,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Row(
                children: [
                  Container(
                    height: 20,
                    padding: const EdgeInsets.symmetric(horizontal: 6),
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      color: _idleBg,
                      borderRadius: BorderRadius.circular(4),
                    ),
                    child: Text(
                      kind,
                      style: const TextStyle(fontSize: 11, color: _idleFg),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 14, height: 1.3),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      );
    }
    if (!showAll && _data.length > 5) {
      out.add(
        _moreRow(
          keyValue: 'more-data',
          label: '查看全部 ${_data.length} 条',
          onTap: () => setState(() => _tab = _Tab.data),
        ),
      );
    }
    if (shown.isEmpty) {
      out.add(
        const Padding(
          padding: EdgeInsets.fromLTRB(16, 0, 16, 8),
          child: Text(
            '没有匹配的内容',
            style: TextStyle(fontSize: 13, color: _emptyFg),
          ),
        ),
      );
    }
    return out;
  }

  Widget _groupHeader(String label, {required int count, required String keyValue}) {
    return Padding(
      key: ValueKey<String>(keyValue),
      padding: const EdgeInsets.fromLTRB(16, 10, 16, 4),
      child: Row(
        children: [
          Expanded(
            child: Text(
              label,
              style: AppText.t11.copyWith(color: AppColors.text3),
            ),
          ),
          Text(
            '$count',
            style: AppText.t11.copyWith(color: AppColors.text3),
          ),
        ],
      ),
    );
  }

  Widget _sectionHeader(String label, {Widget? trailing}) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 10, 16, 8),
      child: Row(
        children: [
          Expanded(
            child: Text(
              label,
              style: const TextStyle(
                fontSize: 12.5,
                height: 1.2,
                fontWeight: FontWeight.w600,
                color: Color(0xFF4B4B55),
              ),
            ),
          ),
          ?trailing,
        ],
      ),
    );
  }

  Widget _moreRow({
    required String keyValue,
    required String label,
    required VoidCallback onTap,
  }) {
    return InkWell(
      key: ValueKey<String>(keyValue),
      onTap: onTap,
      child: SizedBox(
        height: 40,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: Align(
            alignment: Alignment.centerLeft,
            child: Text(
              label,
              style: const TextStyle(fontSize: 13, color: _activeFg),
            ),
          ),
        ),
      ),
    );
  }

  Widget _warnLine(String text, {required String keyValue}) {
    return Padding(
      key: ValueKey<String>(keyValue),
      padding: const EdgeInsets.fromLTRB(16, 2, 16, 6),
      child: Text(
        text,
        style: const TextStyle(fontSize: 12.5, height: 1.4, color: _warnFg),
      ),
    );
  }

  Widget _emptyHint() {
    return const Padding(
      padding: EdgeInsets.fromLTRB(16, 4, 16, 8),
      child: Text(
        '没有匹配的内容',
        style: TextStyle(fontSize: 13, color: _emptyFg),
      ),
    );
  }

  Widget _warnBanner(String text) {
    return Container(
      key: const ValueKey<String>('search-notice'),
      margin: const EdgeInsets.fromLTRB(16, 0, 16, 12),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      decoration: BoxDecoration(
        color: _warnBg,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: _warnBorder),
      ),
      child: Row(
        children: [
          Expanded(
            child: Text(
              text,
              style: const TextStyle(
                fontSize: 12.5,
                height: 1.4,
                color: _warnFg,
              ),
            ),
          ),
          GestureDetector(
            onTap: () => setState(() => _notice = null),
            child: const Icon(Icons.close, size: 14, color: _warnFg),
          ),
        ],
      ),
    );
  }
}
