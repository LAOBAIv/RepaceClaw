import 'dart:async';
import 'dart:convert' show jsonDecode;
import 'dart:typed_data';
import 'dart:ui' show ImageFilter;

import 'package:flutter/services.dart'
    show Clipboard, ClipboardData, LogicalKeyboardKey;
import 'package:material_ui/material_ui.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../core/account_profile_store.dart';
import '../core/api_client.dart';
import '../core/app_prefs.dart';
import '../core/composer_attachments.dart';
import '../core/device_prefs.dart';
import '../core/feature_models.dart';
import '../core/file_transfer.dart';
import '../core/model_prefs.dart';
import '../core/models.dart';
import '../core/reasoning.dart';
import '../core/reply_export.dart';
import '../core/session_pin_store.dart';
import '../core/session_streams.dart';
import '../core/session_tree.dart';
import '../core/settings_models.dart';
import '../core/task_status.dart';
import '../theme/app_theme.dart';
import '../widgets/account_panel.dart';
import '../widgets/composer_entry_sheets.dart';
import '../widgets/device_chip_popover.dart';
import '../widgets/feature_ui.dart'
    show featureErrorText, featureFmtBytes, featureFmtTime;
import '../widgets/markdown_message.dart';
import '../widgets/session_drawer.dart';
import 'data_library_page.dart';
import 'plugins_page.dart';
import 'schedules_page.dart';
import 'session_files_page.dart';
import 'session_list_page.dart' show groupTasksByDay, parseTaskTime;
import 'settings_page.dart';
import 'workbench_page.dart';

/// 会话页：顶栏 + 首屏 / 对话 + 输入栏（左侧单抽屉 + 设备浮层）。
///
/// 页面只负责呈现，数据走既有 [ApiClient]。
class ConversationPage extends StatefulWidget {
  const ConversationPage({
    super.key,
    required this.client,
    this.prefs,
    this.onLogout,
    this.sessionClock,
    this.onPickFile,
    this.onSaveFile,
    this.onExportFile,
  });

  final ApiClient client;

  /// 允许测试注入（默认用 SharedPreferences）。
  final DevicePrefs? prefs;

  final Future<void> Function()? onLogout;

  /// 抽屉里会话时间的基准时钟，测试注入固定值，运行时为空即用系统时间。
  final DateTime? sessionClock;

  /// 文件弹层选择文件；运行时走原生文件选择通道，测试可注入。
  final Future<PickedUploadFile?> Function()? onPickFile;

  /// 下载会话文件时保存到本地；为空走原生下载目录通道。
  final SaveDownloadFileCallback? onSaveFile;

  /// 代码块/整条回复导出通道；为空走原生下载目录并回读校验。
  final ExportSaveCallback? onExportFile;

  @override
  State<ConversationPage> createState() => _ConversationPageState();
}

/// 推荐 chips，逐字取自 `ui-copy.md`。
const List<String> kSuggestions = <String>[
  '设计一个独特的修仙世界观',
  '多个 AI agent 如何实现跨任务自主协作？',
  '创作一份高质量的短视频脚本',
  '和 work buddy 相处有哪些注意事项？',
];

enum _ComposerEntry { skills, plugins, files }

class _ConversationPageState extends State<ConversationPage>
        // 左右抽屉各一个 AnimationController，所以用多 ticker 版本
        with
        TickerProviderStateMixin,
        WidgetsBindingObserver {
  late final DevicePrefs _prefs = widget.prefs ?? DevicePrefs();
  final TextEditingController _composer = TextEditingController();

  /// 抽屉「随手问」点击后要把焦点落到输入框。
  final FocusNode _composerFocus = FocusNode();

  late final AnimationController _drawerCtl = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 260),
  );

  /// 右抽屉：与左抽屉同一曲线，位移方向镜像。
  static const Curve _drawerCurve = Cubic(0.22, 0.61, 0.36, 1);

  List<DeviceInfo> _devices = const <DeviceInfo>[];
  String? _devicesError;
  String? _selectedDeviceId;

  /// 当前登录账号：只来自 `GET /api/v1/auth/me`，未登录或未取到时为空。
  AccountProfile? _profile;
  late final AccountProfileStore _profileStore;

  List<TaskRecord> _tasks = const <TaskRecord>[];
  TaskRecord? _activeTask;

  /// 会话历史回放：按会话 id 缓存该会话的对话条目（created_at 升序）。
  /// 只作为对话区的只读视图，不参与任务列表与分组同步，
  /// 所以回放既不会触发重复下发，也不会改动会话的 running / done 分组。
  final Map<String, List<TaskRecord>> _history = <String, List<TaskRecord>>{};

  /// 父子会话：本地持久化的会话树与折叠状态，服务端接口未就绪也不阻塞。
  final SessionTreeStore _treeStore = SessionTreeStore();
  final SessionPinStore _pinStore = SessionPinStore();
  final Set<String> _exportingReplies = <String>{};
  String? _pinScope;
  Map<String, bool> _pinOverrides = <String, bool>{};
  List<SessionNode> _storedSessions = const <SessionNode>[];
  List<SessionNode> _sessions = const <SessionNode>[];
  Set<String> _collapsed = <String>{};

  /// true = 当前列表来自服务端接口；false = 回落本地缓存。
  bool _serverTree = false;

  /// 当前会话 id（可能是还没有任务的本地新会话）。
  String? _activeSessionId;

  /// 多会话并发：事件流按会话隔离，切会话只切视图，不取消别的会话订阅。
  late final SessionStreamHub _hub = SessionStreamHub(
    client: widget.client,
    onEvent: (String sessionId, TaskEvent event) {
      _onStreamEvent(sessionId, event);
    },
  );

  /// 当前会话的事件缓冲（只读视图，其它会话的缓冲各自独立）。
  List<TaskEvent> get _events => _hub.eventsOf(_activeSessionId ?? '');

  bool _sending = false;
  bool _stopping = false;
  bool _creatingSession = false;
  int _segment = 0;

  /// 当前会话标题投影：唯一数据源是 `_sessions` 里当前会话节点的 `title`。
  /// 列表（SessionDrawer）与顶部标题都读同一字段；这里只缓存其归一后的显示值。
  String _title = '新会话';
  bool _titleEditing = false;
  late final TextEditingController _titleCtl = TextEditingController();

  /// 每个会话的改名请求序号：旧的 PATCH 迟到（成功/失败）不得覆盖最新一次编辑。
  final Map<String, int> _titlePushSeq = <String, int>{};

  bool _drawerOpen = false;
  int? _pId;
  Offset? _pStart;
  Offset? _pLast;

  /// 设备 chip 的浮层锚点：浮层贴在 chip 正上方（与 PC `.chip-pop` 同位置）。
  final LayerLink _chipLink = LayerLink();
  final LayerLink _moreLink = LayerLink();
  OverlayEntry? _chipEntry;

  /// 窄屏时被收进「⋯ 更多功能」的入口。
  bool _overflowOpen = false;
  List<_OverflowItem> _overflowItems = <_OverflowItem>[];
  bool _deviceChipVisible = true;

  /// 模型切换：清单来自 `GET /api/v1/models`，取不到就回落内置三档。
  List<ModelOption> _models = kBuiltinModels;
  String _defaultModelId = kBuiltinDefaultModelId;

  /// 按会话记住的选择（`repace_model_v1`）。
  final ModelPrefs _modelPrefs = ModelPrefs();
  Map<String, String> _modelBySession = <String, String>{};
  bool _modelSheetOpen = false;

  /// 按会话记住的推理强度（`repace_reasoning_v1`），默认中。
  final ReasoningPrefs _reasoningPrefs = ReasoningPrefs();
  Map<String, String> _reasoningBySession = <String, String>{};
  bool _reasoningSheetOpen = false;

  // ------------------------------------------------------------ 技能 / 插件 / 文件

  /// 当前打开的输入区底部弹层；同一时间只允许一个。
  _ComposerEntry? _entrySheet;

  /// 技能：来自 `GET /api/v1/skills`，空列表原因用服务端返回的 reason。
  List<SkillInfo> _skills = const <SkillInfo>[];
  String? _skillsError;
  String? _skillsEmptyReason;
  bool _skillsLoading = false;
  List<SkillInfo> _selectedSkills = <SkillInfo>[];
  List<String> _recentSkillIds = <String>[];
  bool _recentSkillsLoaded = false;
  static const String _recentSkillsKey = 'repace_recent_skills_v1';

  /// 插件：来自 `GET /api/v1/connectors`，启用走真实 PATCH。
  List<ConnectorInfo> _connectors = const <ConnectorInfo>[];
  String? _connectorsError;
  String? _connectorActionError;
  bool _connectorsLoading = false;
  String? _busyConnectorId;
  List<ConnectorInfo> _selectedConnectors = <ConnectorInfo>[];

  /// 文件弹层只列当前会话文件，唯一来源 `GET /api/v1/sessions/{id}/files`。
  bool _fileUploading = false;
  String? _fileUploadMessage;
  String? _fileUploadError;
  List<DataObjectInfo> _selectedFiles = <DataObjectInfo>[];
  final Map<String, Uint8List> _localThumbCache = <String, Uint8List>{};
  final Map<String, Future<Uint8List?>> _thumbFutures =
      <String, Future<Uint8List?>>{};

  /// 当前会话已关联文件：唯一来源 `GET /api/v1/sessions/{id}/files`。
  /// 切换会话会先清空并按序号丢弃旧请求迟到结果，绝不沿用上一会话文件。
  List<DataObjectInfo> _sessionFiles = <DataObjectInfo>[];
  bool _sessionFilesLoading = false;
  String? _sessionFilesError;
  int _sessionFilesSeq = 0;

  /// 长按会话打开的操作菜单：存该会话 id，null 表示没开。
  String? _menuSessionId;

  // ------------------------------------------------------------ 滚动与多端同步

  /// 会话区滚动控制：进入 / 切会话到底，流式回复按「是否贴底」决定跟随。
  final ScrollController _scroll = ScrollController();

  /// true = 跟随到底；用户上滑离开底部 80 逻辑像素后置 false。
  bool _follow = true;

  /// 不跟随时新到的条目数（右下角回底按钮上的角标）。
  int _pendingNew = 0;

  /// 另一台设备正在生成时记它的标识（本端为 `app`），非空即置灰发送键。
  String? _remoteOwner;

  /// 对话消息（多端同步）：按会话缓存，按 message_id 去重。
  final Map<String, List<ChatMessage>> _chat = <String, List<ChatMessage>>{};
  final Set<String> _seenMessageIds = <String>{};

  /// 本端流式发送时临时占位消息（`local-` 前缀）的序号。
  /// 占位 id 不写入 `_seenMessageIds`，服务端落库回流后按同角色同文归并。
  int _localMsgSeq = 0;

  /// 本端正在读对话 SSE；期间定时轮询先让路，避免服务端回流与本地增量重复显示。
  bool _chatStreaming = false;

  /// `_pollChat` 非 404 错误的低频日志节流（同一错误 30 秒最多打一条）。
  DateTime? _chatPollErrorLoggedAt;
  String? _chatPollErrorLoggedMessage;

  Timer? _chatTimer;
  Timer? _drawerTimer;

  @override
  void initState() {
    super.initState();
    _profileStore = AccountProfileStore(client: widget.client);
    _profileStore.addListener(_onProfileStoreChanged);
    unawaited(_profileStore.preloadCache());
    WidgetsBinding.instance.addObserver(this);
    _scroll.addListener(_onScroll);
    _startSync();
    _loadAll();
    unawaited(_loadRecentSkills());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _profileStore.removeListener(_onProfileStoreChanged);
    _profileStore.dispose();
    _chatTimer?.cancel();
    _drawerTimer?.cancel();
    _scroll.removeListener(_onScroll);
    _chipEntry?.remove();
    _chipEntry = null;
    _hub.disposeAll();
    _drawerCtl.dispose();
    _titleCtl.dispose();
    _composerFocus.dispose();
    _composer.dispose();
    _scroll.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // 回到前台立刻补一次对话消息与抽屉刷新，不等下一个 5 秒
    if (state == AppLifecycleState.resumed) {
      _pollChat();
      _loadSessions();
    }
  }

  /// 多端同步的两个定时器：对话消息 5 秒增量拉，抽屉 15 秒刷新。
  void _startSync() {
    _chatTimer?.cancel();
    _drawerTimer?.cancel();
    _chatTimer = Timer.periodic(const Duration(seconds: 5), (_) => _pollChat());
    _drawerTimer = Timer.periodic(
      const Duration(seconds: 15),
      (_) => _loadSessions(),
    );
  }

  AccountEntry get _account {
    final AccountProfile? p = _profile;
    if (p == null) {
      return const AccountEntry(
        id: '',
        name: '未登录',
        initial: '未',
        c1: Color(0xFFE7E9F5),
        c2: Color(0xFFD5D9EE),
      );
    }
    final String name = p.displayOrId.isEmpty ? '未登录' : p.displayOrId;
    final String token = widget.client.token ?? '';
    return AccountEntry(
      id: p.userId,
      name: name,
      initial: name == '未登录' ? '未' : String.fromCharCode(name.runes.first),
      plan: p.deptName,
      org: p.deptName.isEmpty ? null : p.deptName,
      avatarUrl: widget.client.resolveUrl(p.avatarUrl),
      avatarHeaders: token.isEmpty
          ? null
          : <String, String>{'Authorization': 'Bearer $token'},
      c1: const Color(0xFFE7E9F5),
      c2: const Color(0xFFD5D9EE),
    );
  }

  String get _accountSubtitle {
    final AccountProfile? p = _profile;
    if (p == null || p.displayOrId.isEmpty) {
      return '未登录';
    }
    if (p.deptName.isNotEmpty) {
      return '${p.displayOrId} · ${p.deptName}';
    }
    return p.displayOrId;
  }

  // ---------------------------------------------------------------- 结构

  @override
  Widget build(BuildContext context) {
    // 左抽屉按确认版占 84% 屏宽，整高盖住顶栏，右侧留 16% 点一下收起
    final double panelW =
        MediaQuery.sizeOf(context).width * AppSidebarTokens.widthFactor;
    return Scaffold(
      backgroundColor: AppColors.bg,
      // 整页 Listener 铺满全屏：抽屉/遮罩也要覆盖状态栏与底部手势条区域；
      // 页面正文单独保留底部安全区，抽屉在 SessionDrawer 内部按
      // MediaQuery.padding 分别处理顶部与底部内边距（白底铺满整屏）。
      body: Listener(
        behavior: HitTestBehavior.translucent,
        onPointerDown: (PointerDownEvent e) {
          _pId = e.pointer;
          _pStart = e.position;
          _pLast = e.position;
        },
        onPointerMove: (PointerMoveEvent e) {
          if (e.pointer == _pId) {
            _pLast = e.position;
          }
        },
        onPointerCancel: (PointerCancelEvent e) => _resetPointer(),
        onPointerUp: (PointerUpEvent e) {
          if (e.pointer != _pId) {
            return;
          }
          _pLast = e.position;
          _onPointerEnd();
        },
        child: Stack(
          children: [
            SafeArea(
              top: false,
              bottom: true,
              child: Column(
                children: [
                  _header(context),
                  Expanded(child: _body(context)),
                  _composerBar(context),
                ],
              ),
            ),
            if (_overflowOpen) _overflowMenuLayer(context),
            if (_drawerOpen) _drawerLayer(context, panelW),
            if (_modelSheetOpen) _modelSheetLayer(context),
            if (_reasoningSheetOpen) _reasoningSheetLayer(context),
            if (_menuSessionId != null) _sessionMenuLayer(context),
            if (_entrySheet != null) _composerEntrySheetLayer(context),
          ],
        ),
      ),
    );
  }

  /// 顶栏：
  /// - 首页 = 头像 + 品牌字（头像进全屏设置页），与确认版 `.top` 一致；
  /// - 会话页：返回 + 居中标题（点击标题或标题右侧铅笔进入改名）+ 新建会话铅笔 + 文件 + 侧栏。
  ///
  /// 标题右侧的铅笔是「编辑标题」，与 PC `IconPencil` 同形（18px 线框、1.7 描边）；
  /// 行尾圆按钮里的铅笔仍是「新建会话」，两者 key / tooltip 独立。
  Widget _header(BuildContext context) {
    final bool inSession = _activeTask != null || _activeSessionId != null;
    if (inSession) {
      return SizedBox(
        key: const ValueKey<String>('app-header'),
        height: 48,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 8),
          child: Row(
            children: [
              _CircleButton(
                keyValue: 'back-entry',
                icon: Icons.arrow_back,
                label: '返回',
                onTap: _newChat,
              ),
              Expanded(child: _titleBlock(context)),
              _CircleButton(
                keyValue: 'pencil-entry',
                glyph: const _PencilGlyph(color: AppColors.text),
                label: '新建会话',
                tooltip: '新建会话',
                onTap: _startNewSession,
              ),
              const SizedBox(width: 2),
              _CircleButton(
                keyValue: 'session-view-files',
                icon: Icons.folder_open_outlined,
                label: '查看文件',
                tooltip: '查看文件',
                onTap: _openSessionFilesPage,
              ),
              const SizedBox(width: 2),
              _CircleButton(
                keyValue: 'panel-entry',
                glyph: const _SidebarGlyph(),
                label: '更多',
                onTap: _openDrawer,
              ),
            ],
          ),
        ),
      );
    }
    return SizedBox(
      key: const ValueKey<String>('app-header'),
      height: 48,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(8, 0, 8, 0),
        child: Row(
          children: [
            Semantics(
              label: '账户与设置',
              button: true,
              child: InkWell(
                key: const ValueKey<String>('avatar-entry'),
                onTap: _openSettings,
                borderRadius: BorderRadius.circular(20),
                child: SizedBox(
                  width: 40,
                  height: 40,
                  child: Center(child: _avatarEntry(_drawerOpen)),
                ),
              ),
            ),
            const SizedBox(width: AppGap.x2),
            Text('RepaceClaw', style: AppText.mixed(AppText.t155)),
          ],
        ),
      ),
    );
  }

  /// 32 圆头像 + 右下 9 在线点（2px 页面底色描边）；抽屉展开时外圈 2px 环。
  /// 底色很浅，必须给 0.5 的描边，否则圆在上半部看不出边界（像被裁掉一块）。
  Widget _avatarEntry(bool open) {
    return Container(
      width: 32,
      height: 32,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        border: Border.all(
          color: open ? AppColors.line : const Color(0xFFDEDEE7),
          width: open ? 2 : 0.5,
        ),
      ),
      child: Stack(
        clipBehavior: Clip.none,
        alignment: Alignment.center,
        children: [
          AccountAvatar(account: _account, size: open ? 28 : 31),
          Positioned(
            right: -1,
            bottom: -1,
            child: Container(
              width: 9,
              height: 9,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: AppColors.online,
                border: Border.all(color: AppColors.bg, width: 2),
              ),
            ),
          ),
        ],
      ),
    );
  }

  /// 中间标题：单击标题或右侧铅笔进入就地改名（回车/失焦保存，Esc 恢复）。
  /// 长按标题保留原名改入口，方便触屏误触后仍能进入编辑。
  Widget _titleBlock(BuildContext context) {
    if (_titleEditing) {
      return SizedBox(
        height: 36,
        child: CallbackShortcuts(
          bindings: <ShortcutActivator, VoidCallback>{
            const SingleActivator(LogicalKeyboardKey.escape): _cancelTitleEdit,
          },
          child: TextField(
            key: const ValueKey<String>('title-field'),
            controller: _titleCtl,
            autofocus: true,
            textAlign: TextAlign.center,
            textInputAction: TextInputAction.done,
            style: AppText.mixed(AppText.t16),
            decoration: const InputDecoration(
              isDense: true,
              border: InputBorder.none,
              contentPadding: EdgeInsets.symmetric(vertical: 6),
              hintText: '会话名称',
            ),
            onSubmitted: (_) => _commitTitle(),
            onTapOutside: (_) => _commitTitle(),
          ),
        ),
      );
    }
    return Center(
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Flexible(
            child: Semantics(
              label: '会话标题，点击重命名',
              button: true,
              child: GestureDetector(
                key: const ValueKey<String>('header-title'),
                behavior: HitTestBehavior.opaque,
                onTap: _startTitleEdit,
                onLongPress: _startTitleEdit,
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 2,
                  ),
                  child: Text(
                    _title,
                    maxLines: 1,
                    textAlign: TextAlign.center,
                    overflow: TextOverflow.ellipsis,
                    style: AppText.mixed(AppText.t16),
                  ),
                ),
              ),
            ),
          ),
          _TitleEditButton(onTap: _startTitleEdit),
        ],
      ),
    );
  }

  Widget _body(BuildContext context) {
    // 会话区白底（确认版 `main` 背景 #fff）；另一端生成中时顶部多一条提示，
    // 不加按钮、不改导航，只在内容区上方插一行文字。
    return ColoredBox(
      color: AppColors.surface,
      child: Column(
        children: [
          if (_remoteOwner != null) _remoteBanner(),
          Expanded(
            child: _activeTask == null && !_hasActiveChatMessages
                ? _welcome()
                : _conversation(),
          ),
        ],
      ),
    );
  }

  bool get _hasActiveChatMessages {
    final String sessionId = _activeSessionId ?? '';
    if (sessionId.isEmpty) {
      return false;
    }
    return _chat[sessionId]?.isNotEmpty ?? false;
  }

  /// 「另一台设备正在生成…」提示条（只读，不可点）。
  Widget _remoteBanner() {
    return Container(
      key: const ValueKey<String>('remote-banner'),
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
      color: AppColors.surfaceSunken,
      child: Text(
        '另一台设备正在生成…',
        style: AppText.t12.copyWith(color: AppColors.text2),
      ),
    );
  }

  /// 会话区：按时间顺序回放该会话的全部条目（用户浅灰气泡靠右，
  /// 智能体回复无气泡无描边，首行「共用时 N 秒」+ 回复下方灰字「重试」）。
  ///
  /// 只有一条时与单条视图完全一致；历史回放只读，不重发任何任务。
  /// 多端同步来的对话消息排在任务条目之前，按 message_id 去重。
  Widget _conversation() {
    final List<TaskRecord> entries = _entriesOf(_activeSessionId);
    final List<TaskRecord> list = entries.isNotEmpty
        ? entries
        : (_activeTask == null
              ? const <TaskRecord>[]
              : <TaskRecord>[_activeTask!]);
    final List<ChatMessage> messages =
        _chat[_activeSessionId ?? ''] ?? const <ChatMessage>[];
    return Stack(
      children: [
        ListView(
          key: const ValueKey<String>('chat-scroll'),
          controller: _scroll,
          padding: const EdgeInsets.fromLTRB(16, 14, 16, 20),
          children: <Widget>[
            for (final ChatMessage m in messages) ...<Widget>[
              if (m.isUser)
                _userBubble(m.text, createdAt: m.createdAt)
              else
                _assistantMessage(m),
              const SizedBox(height: 14),
            ],
            for (int i = 0; i < list.length; i++) ...<Widget>[
              if (i > 0) const SizedBox(height: 18),
              if ((list[i].instruction ?? '').trim().isNotEmpty)
                _userBubble(
                  list[i].instruction!.trim(),
                  createdAt: list[i].createdAt,
                ),
              _replyBlock(list[i], isLatest: i == list.length - 1),
            ],
          ],
        ),
        if (!_follow)
          Positioned(
            right: 16,
            bottom: 16,
            child: Semantics(
              label: '回到底部',
              button: true,
              child: InkWell(
                key: const ValueKey<String>('scroll-to-bottom'),
                onTap: _backToBottom,
                borderRadius: BorderRadius.circular(AppRadius.pill),
                child: Container(
                  height: 34,
                  padding: const EdgeInsets.symmetric(horizontal: 10),
                  decoration: BoxDecoration(
                    color: AppColors.surface,
                    borderRadius: BorderRadius.circular(AppRadius.pill),
                    border: Border.all(color: AppColors.line, width: 0.5),
                    boxShadow: const [
                      BoxShadow(
                        color: Color(0x1A111114),
                        blurRadius: 10,
                        offset: Offset(0, 2),
                      ),
                    ],
                  ),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const Icon(
                        Icons.arrow_downward,
                        size: 15,
                        color: AppColors.text2,
                      ),
                      if (_pendingNew > 0) ...[
                        const SizedBox(width: 4),
                        Text(
                          '$_pendingNew',
                          key: const ValueKey<String>('scroll-new-count'),
                          style: AppText.t11.copyWith(color: AppColors.text2),
                        ),
                      ],
                    ],
                  ),
                ),
              ),
            ),
          ),
      ],
    );
  }

  /// 只在距底 80 逻辑像素内算「贴底」，超出即停止跟随。
  void _onScroll() {
    if (!_scroll.hasClients) {
      return;
    }
    final ScrollPosition pos = _scroll.position;
    final bool near = pos.maxScrollExtent - pos.pixels <= 80;
    if (near == _follow) {
      return;
    }
    setState(() {
      _follow = near;
      if (near) {
        _pendingNew = 0;
      }
    });
  }

  /// 内容变化后补一次贴底：跟随中直接跳，不跟随时只累加角标。
  void _afterContent() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_scroll.hasClients) {
        return;
      }
      if (_follow) {
        _scroll.jumpTo(_scroll.position.maxScrollExtent);
      } else {
        setState(() => _pendingNew += 1);
      }
    });
  }

  /// 进入 / 切回会话：重置为跟随并直接跳到底（不长动画）。
  void _jumpToBottom() {
    _follow = true;
    _pendingNew = 0;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_scroll.hasClients) {
        return;
      }
      _scroll.jumpTo(_scroll.position.maxScrollExtent);
      // 异步撑高（图片、代码块）后再补跳一次
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && _scroll.hasClients && _follow) {
          _scroll.jumpTo(_scroll.position.maxScrollExtent);
        }
      });
    });
  }

  void _backToBottom() {
    setState(() {
      _follow = true;
      _pendingNew = 0;
    });
    if (_scroll.hasClients) {
      _scroll.jumpTo(_scroll.position.maxScrollExtent);
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted || !_follow || !_scroll.hasClients) return;
        _scroll.jumpTo(_scroll.position.maxScrollExtent);
      });
    }
  }

  Widget _userBubble(String text, {String? createdAt}) {
    final Widget bubble = LayoutBuilder(
      builder: (BuildContext context, BoxConstraints constraints) {
        return Align(
          alignment: Alignment.centerRight,
          child: Container(
            constraints: BoxConstraints(maxWidth: constraints.maxWidth * 0.80),
            padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 9),
            decoration: BoxDecoration(
              color: const Color(0xFFF4F4F6),
              borderRadius: BorderRadius.circular(16),
            ),
            child: Text(
              text,
              style: AppText.mixed(
                const TextStyle(
                  fontSize: 15.5,
                  height: 1.7,
                  color: AppColors.text,
                ),
              ),
            ),
          ),
        );
      },
    );
    if (createdAt == null || createdAt.trim().isEmpty) return bubble;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.end,
      children: <Widget>[
        bubble,
        const SizedBox(height: 3),
        Text(
          featureFmtTime(createdAt),
          style: AppText.mixed(
            const TextStyle(
              fontSize: 10.5,
              height: 1.3,
              color: AppColors.text3,
            ),
          ),
        ),
      ],
    );
  }

  Widget _assistantMessage(ChatMessage m) {
    final String clean = sanitizeAssistantText(m.text);
    if (clean.trim().isEmpty) return const SizedBox.shrink();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.only(left: 2),
          child: MarkdownMessage(
            key: ValueKey<String>('assistant-markdown-${m.messageId}'),
            text: clean,
            onSaveFile: widget.onExportFile,
            textStyle: AppText.mixed(
              const TextStyle(
                fontSize: 15.5,
                height: 1.7,
                color: AppColors.text,
              ),
            ),
          ),
        ),
        const SizedBox(height: 2),
        Row(
          children: <Widget>[
            if (m.createdAt != null &&
                m.createdAt!.trim().isNotEmpty) ...<Widget>[
              Text(
                featureFmtTime(m.createdAt),
                style: AppText.mixed(
                  const TextStyle(
                    fontSize: 10.5,
                    height: 1.3,
                    color: AppColors.text3,
                  ),
                ),
              ),
              const SizedBox(width: 10),
            ],
            InkWell(
              key: ValueKey<String>('chat-copy-${m.messageId}'),
              onTap: () {
                Clipboard.setData(ClipboardData(text: clean));
                final ScaffoldMessengerState? messenger =
                    ScaffoldMessenger.maybeOf(context);
                messenger?.hideCurrentSnackBar();
                messenger?.showSnackBar(
                  const SnackBar(
                    content: Text('已复制回复'),
                    duration: Duration(seconds: 1),
                  ),
                );
              },
              borderRadius: BorderRadius.circular(6),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 4),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    const Icon(
                      Icons.copy_outlined,
                      size: 13,
                      color: AppColors.text3,
                    ),
                    const SizedBox(width: 4),
                    Text(
                      '复制',
                      style: AppText.mixed(
                        const TextStyle(
                          fontSize: 11,
                          height: 1.3,
                          color: AppColors.text3,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
            const SizedBox(width: 2),
            _exportReplyButton(
              keyName: 'chat-export-${m.messageId}',
              text: clean,
              sourceId: m.messageId,
            ),
          ],
        ),
      ],
    );
  }

  Widget _exportReplyButton({
    required String keyName,
    required String text,
    required String? sourceId,
  }) {
    final bool busy = _exportingReplies.contains(keyName);
    return InkWell(
      key: ValueKey<String>(keyName),
      onTap: busy
          ? null
          : () =>
                _exportReply(keyName: keyName, text: text, sourceId: sourceId),
      borderRadius: BorderRadius.circular(6),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 4),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            const Icon(
              Icons.download_outlined,
              size: 13,
              color: AppColors.text3,
            ),
            const SizedBox(width: 4),
            Text(
              '导出',
              style: AppText.mixed(
                const TextStyle(
                  fontSize: 11,
                  height: 1.3,
                  color: AppColors.text3,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _exportReply({
    required String keyName,
    required String text,
    required String? sourceId,
  }) async {
    if (_exportingReplies.contains(keyName)) {
      return;
    }
    final String clean = sanitizeAssistantText(text);
    if (clean.trim().isEmpty) {
      _toast('导出失败：回复正文为空');
      return;
    }
    setState(() => _exportingReplies.add(keyName));
    try {
      final String name = replyExportFileName(sourceId: sourceId);
      final SavedFileResult saved = await saveExportText(
        name,
        clean,
        'text/markdown',
        saver: widget.onExportFile,
      );
      if (!mounted) return;
      final String shownName = saved.name.trim().isEmpty ? name : saved.name;
      _toast('已导出 $shownName（${featureFmtBytes(saved.size)}）\n${saved.path}');
    } catch (e) {
      if (!mounted) return;
      _toast('导出失败：${exportErrorText(e)}');
    } finally {
      if (mounted) {
        setState(() => _exportingReplies.remove(keyName));
      } else {
        _exportingReplies.remove(keyName);
      }
    }
  }

  Widget _replyBlock(TaskRecord t, {bool isLatest = true}) {
    final bool running = _isRunningStatus(t.status);
    final String replyText = _replyText(t);
    return Container(
      margin: const EdgeInsets.only(top: 14),
      padding: const EdgeInsets.only(top: 12),
      decoration: const BoxDecoration(
        border: Border(top: BorderSide(color: Color(0xFFE3E3E8), width: 0.5)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (running) _statusLine(t) else _durationLine(t),
          const SizedBox(height: 8),
          MarkdownMessage(
            text: replyText,
            onSaveFile: widget.onExportFile,
            textStyle: AppText.mixed(
              const TextStyle(
                fontSize: 15.5,
                height: 1.7,
                color: AppColors.text,
              ),
            ),
          ),
          if (sanitizeAssistantText(replyText).trim().isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Row(
                children: <Widget>[
                  _exportReplyButton(
                    keyName: 'reply-export-${t.taskId}',
                    text: replyText,
                    sourceId: t.taskId,
                  ),
                ],
              ),
            ),
          // 重试只挂在最新一条上：回放出来的老条目不再提供重跑入口，
          // 避免同屏出现多个「重试」把当前会话的重跑目标搞混。
          if (!running && isLatest) _retryLine(t),
        ],
      ),
    );
  }

  /// 首行共用时：优先 startedAt → endedAt，缺时间就不编秒数。
  Widget _durationLine(TaskRecord t) {
    final int? secs = _elapsedSeconds(t);
    return Row(
      children: [
        Text(
          secs == null ? '本次执行已结束' : '共用时 $secs 秒',
          key: const ValueKey<String>('reply-duration'),
          style: AppText.t12.copyWith(color: AppColors.text3),
        ),
        const SizedBox(width: 2),
        const Icon(Icons.chevron_right, size: 13, color: AppColors.text3),
      ],
    );
  }

  Widget _statusLine(TaskRecord t) {
    final int done = _events
        .where((TaskEvent e) => e.event == 'observation')
        .length;
    final int total = _events
        .where((TaskEvent e) => e.event == 'plan')
        .map((TaskEvent e) => (e.payload['total'] as num?)?.toInt() ?? 0)
        .fold<int>(0, (int a, int b) => a > b ? a : b);
    final String text = total > 0
        ? '正在执行 · 第 ${done + 1} 步，共 $total 步'
        : '正在执行';
    return Row(
      children: [
        Container(
          width: 6,
          height: 6,
          decoration: const BoxDecoration(
            color: AppColors.online,
            shape: BoxShape.circle,
          ),
        ),
        const SizedBox(width: 6),
        Text(
          text,
          key: const ValueKey<String>('reply-running'),
          style: AppText.t12.copyWith(color: AppColors.text3),
        ),
      ],
    );
  }

  /// 回复下方灰字重试：重跑该条任务（重发它的指令，语义与之前一致）。
  Widget _retryLine(TaskRecord t) {
    final bool canRetry = (t.instruction ?? '').trim().isNotEmpty && !_sending;
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: InkWell(
        key: const ValueKey<String>('reply-retry'),
        onTap: canRetry ? () => _retryTask(t) : null,
        borderRadius: BorderRadius.circular(6),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 2),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Icon(Icons.refresh, size: 13, color: AppColors.text3),
              const SizedBox(width: 5),
              Text('重试', style: AppText.t12.copyWith(color: AppColors.text3)),
            ],
          ),
        ),
      ),
    );
  }

  int? _elapsedSeconds(TaskRecord t) {
    final DateTime? start = _parseTime(t.startedAt ?? t.createdAt);
    final DateTime? end = _parseTime(t.endedAt);
    if (start == null) {
      return null;
    }
    final Duration d = (end ?? DateTime.now()).difference(start);
    if (d.isNegative) {
      return null;
    }
    return d.inSeconds;
  }

  static DateTime? _parseTime(String? raw) {
    if (raw == null || raw.trim().isEmpty) {
      return null;
    }
    return DateTime.tryParse(
      raw.replaceFirstMapped(
        RegExp(r'([+-]\d{2})(\d{2})$'),
        (Match m) => '${m[1]}:${m[2]}',
      ),
    );
  }

  /// 与服务端 `status` 对齐：这几种算「任务还在跑」。
  static bool _isRunningStatus(String raw) {
    switch (raw) {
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

  /// 回复正文全部由服务端结果驱动：成功展示 stdout，失败展示服务端错误，
  /// 没有结果就如实给状态与耗时，不写桩文案。
  String _replyText(TaskRecord t) {
    if (_isRunningStatus(t.status)) {
      return _latestStepText();
    }
    if (t.status == 'failed') {
      return _failureText(t);
    }
    if (t.status == 'canceled') {
      final int? secs = _elapsedSeconds(t);
      return secs == null ? '任务已取消。' : '任务已取消，共用时 $secs 秒。';
    }
    return _doneText(t);
  }

  /// 成功收尾：优先 stdout，其次其它可读输出，最后退回状态 + 耗时。
  String _doneText(TaskRecord t) {
    final Map<String, dynamic> json = _resultJson(t);
    final String? out = _outputOf(json);
    if (out != null && out.trim().isNotEmpty) {
      return out.trim();
    }
    final int? secs = _elapsedSeconds(t);
    final String state = (t.status.isEmpty ? 'done' : t.status);
    return secs == null
        ? '任务已完成（$state），服务端没有返回输出。'
        : '任务已完成（$state），共用时 $secs 秒，服务端没有返回输出。';
  }

  /// 失败收尾：服务端错误必须写出来，一条都不许吞。
  String _failureText(TaskRecord t) {
    final Map<String, dynamic> json = _resultJson(t);
    final String? err = _errorOf(json) ?? _streamErrorText();
    final int? secs = _elapsedSeconds(t);
    final String when = secs == null ? '' : '，共用时 $secs 秒';
    if (err != null && err.trim().isNotEmpty) {
      return '任务失败$when：${err.trim()}';
    }
    return '任务失败$when：服务端未返回错误详情（状态 ${t.status}）。';
  }

  /// 会话里最后一条 error 事件，拿不到任务详情时兜底用。
  String? _streamErrorText() {
    for (final TaskEvent e in _events.reversed) {
      if (e.event != 'error') {
        continue;
      }
      final Object? msg =
          e.payload['error'] ?? e.payload['message'] ?? e.payload['detail'];
      if (msg != null && '$msg'.trim().isNotEmpty) {
        return '$msg';
      }
      if (e.data.trim().isNotEmpty) {
        return e.data.trim();
      }
    }
    return null;
  }

  /// 任务 `result` 反序列化：可能是 JSON 字符串、Map 或纯文本。
  Map<String, dynamic> _resultJson(TaskRecord t) {
    final String? raw = t.result;
    if (raw == null || raw.trim().isEmpty) {
      return const <String, dynamic>{};
    }
    final String text = raw.trim();
    if (text.startsWith('{')) {
      try {
        final Object? decoded = jsonDecode(text);
        if (decoded is Map) {
          return Map<String, dynamic>.from(decoded);
        }
      } on FormatException {
        // 不是 JSON，当普通文本处理
      }
    }
    return <String, dynamic>{'text': text};
  }

  /// `result.stdout` 各式形状都认：顶层/ data / result 下，以及 output。
  String? _outputOf(Map<String, dynamic> json) {
    for (final String key in const <String>[
      'stdout',
      'output',
      'text',
      'summary',
      'message',
    ]) {
      final Object? v = json[key];
      if (v != null && '$v'.trim().isNotEmpty) {
        return '$v';
      }
    }
    for (final String nest in const <String>['data', 'result', 'output']) {
      final Object? inner = json[nest];
      if (inner is Map) {
        final String? nested = _outputOf(Map<String, dynamic>.from(inner));
        if (nested != null && nested.trim().isNotEmpty) {
          return nested;
        }
      }
    }
    return null;
  }

  String? _errorOf(Map<String, dynamic> json) {
    for (final String key in const <String>[
      'error',
      'detail',
      'message',
      'stderr',
      'reason',
    ]) {
      final Object? v = json[key];
      if (v != null && '$v'.trim().isNotEmpty) {
        return '$v';
      }
    }
    for (final String nest in const <String>['data', 'result']) {
      final Object? inner = json[nest];
      if (inner is Map) {
        final String? nested = _errorOf(Map<String, dynamic>.from(inner));
        if (nested != null && nested.trim().isNotEmpty) {
          return nested;
        }
      }
    }
    return null;
  }

  /// 运行中最后一步的说明，没有事件时给一句中性文案。
  String _latestStepText() {
    if (_events.isEmpty) {
      return '正在处理，进度会随状态更新。';
    }
    final TaskEvent last = _events.last;
    switch (last.event) {
      case 'tool_call':
        return '正在调用 ${last.payload['tool'] ?? last.payload['name'] ?? '工具'}…';
      case 'observation':
        return '上一步已完成，继续执行…';
      case 'plan':
        return '已生成执行计划，正在开始…';
      case 'retry':
        return '正在重试（第 ${last.payload['attempt'] ?? 1} 次）…';
      default:
        return '正在处理，进度会随状态更新。';
    }
  }

  Widget _welcome() {
    return ListView(
      key: const ValueKey<String>('home-scroll'),
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 12),
      children: [
        const Text('有什么我能\n帮你的吗？', maxLines: 2, style: AppText.t26),
        const SizedBox(height: AppGap.x1),
        Text(
          _accountSubtitle,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: AppText.mixed(AppText.t135),
        ),
        const SizedBox(height: AppGap.x3),
        _segmentBar(),
        const SizedBox(height: AppGap.x3),
        if (_segment == 0) ..._chatHome() else ..._workHome(),
      ],
    );
  }

  List<Widget> _chatHome() {
    return <Widget>[
      const Text('为你推荐', style: AppText.t12),
      const SizedBox(height: AppGap.x2),
      // 两列网格：每条单行、超长省略，左侧 14 星标
      LayoutBuilder(
        builder: (BuildContext context, BoxConstraints c) {
          final double w = (c.maxWidth - AppGap.x2) / 2;
          return Wrap(
            spacing: AppGap.x2,
            runSpacing: 6,
            children: [
              for (int i = 0; i < kSuggestions.length; i++)
                Container(
                  key: ValueKey<String>('home-suggestion-$i'),
                  width: w,
                  constraints: const BoxConstraints(minHeight: 40),
                  padding: const EdgeInsets.symmetric(
                    horizontal: 12,
                    vertical: 9,
                  ),
                  decoration: BoxDecoration(
                    color: AppColors.surface,
                    borderRadius: BorderRadius.circular(AppRadius.pill),
                    border: Border.all(color: AppColors.line, width: 0.5),
                  ),
                  child: InkWell(
                    onTap: () {
                      _composer.text = kSuggestions[i];
                      setState(() {});
                    },
                    borderRadius: BorderRadius.circular(AppRadius.pill),
                    child: Row(
                      children: [
                        const Icon(
                          Icons.auto_awesome,
                          size: 14,
                          color: AppColors.text3,
                        ),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            kSuggestions[i],
                            maxLines: 1,
                            softWrap: false,
                            overflow: TextOverflow.ellipsis,
                            style: AppText.t135.copyWith(
                              fontSize: 13.5,
                              color: AppColors.text,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
            ],
          );
        },
      ),
    ];
  }

  /// 工作页：任务 ▾（开左抽屉里的任务卡）+ 按自然日分组的任务。
  List<Widget> _workHome() {
    final Map<String, List<TaskRecord>> groups = groupTasksByDay(
      _tasks,
      now: DateTime.now(),
    );
    return <Widget>[
      Row(
        children: [
          InkWell(
            onTap: _openDrawer,
            borderRadius: BorderRadius.circular(AppRadius.pill),
            child: Row(
              children: [
                const Text(
                  '任务',
                  style: TextStyle(
                    fontSize: 16,
                    height: 1.4,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(width: 2),
                const Icon(
                  Icons.keyboard_arrow_down,
                  size: 18,
                  color: AppColors.text2,
                ),
              ],
            ),
          ),
          const Spacer(),
          Text('共 ${_tasks.length} 条', style: AppText.t12),
        ],
      ),
      const SizedBox(height: AppGap.x2),
      if (_tasks.isEmpty)
        const Padding(
          padding: EdgeInsets.symmetric(vertical: 12),
          child: Text('还没有任务', style: AppText.t13),
        ),
      for (final String label in <String>['今天', '昨天', '更早'])
        if ((groups[label] ?? <TaskRecord>[]).isNotEmpty) ...[
          Padding(
            padding: const EdgeInsets.only(bottom: 4, top: 4),
            child: Text(
              label,
              style: const TextStyle(
                fontSize: 12,
                height: 1.4,
                fontWeight: FontWeight.w500,
                letterSpacing: 0.48,
                color: AppColors.text3,
              ),
            ),
          ),
          Container(
            margin: const EdgeInsets.only(bottom: AppGap.x2),
            decoration: BoxDecoration(
              color: AppColors.surface,
              borderRadius: BorderRadius.circular(AppRadius.card),
            ),
            clipBehavior: Clip.antiAlias,
            child: Column(
              children: [
                for (int i = 0; i < groups[label]!.length; i++) ...[
                  if (i > 0)
                    const Divider(
                      height: 0.5,
                      thickness: 0.5,
                      color: AppColors.line,
                      indent: 14,
                      endIndent: 14,
                    ),
                  _WorkTaskRow(
                    task: groups[label]![i],
                    onTap: () => _selectTask(groups[label]![i]),
                  ),
                ],
              ],
            ),
          ),
        ],
    ];
  }

  Widget _segmentBar() {
    Widget item(int index, String label) {
      final bool active = _segment == index;
      return Expanded(
        child: GestureDetector(
          onTap: () => setState(() => _segment = index),
          child: Container(
            height: 26,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: active ? AppColors.surface : Colors.transparent,
              borderRadius: BorderRadius.circular(AppRadius.pill),
              boxShadow: active
                  ? const [
                      BoxShadow(
                        color: Color(0x14000000),
                        blurRadius: 6,
                        offset: Offset(0, 2),
                      ),
                    ]
                  : null,
            ),
            child: Text(
              label,
              style: TextStyle(
                fontSize: 13,
                height: 1.4,
                fontWeight: active ? FontWeight.w600 : FontWeight.w400,
                color: active ? AppColors.text : AppColors.text2,
              ),
            ),
          ),
        ),
      );
    }

    return Container(
      height: 30,
      padding: const EdgeInsets.all(2),
      decoration: BoxDecoration(
        color: AppColors.surfaceSunken,
        borderRadius: BorderRadius.circular(AppRadius.pill),
      ),
      child: Row(children: [item(0, '对话'), item(1, '工作')]),
    );
  }

  /// 输入区功能条：技能 / 插件 / 文件 + 设备 + 模型 + 推理。
  ///
  /// 与发送键同处输入框底部一行：左侧单行横向滚动（不溢出、不换行），
  /// 右侧固定「⋯ 更多功能」入口收纳全部真实入口。
  Widget _composerChipRow(
    String deviceLabel,
    String modelLabel,
    String reasoningLabel, {
    required bool online,
  }) {
    const double gap = 6;
    final String skillsLabel = _selectedSkills.isEmpty
        ? '技能'
        : '技能·${_selectedSkills.length}';
    final String pluginsLabel = _selectedConnectors.isEmpty
        ? '插件'
        : '插件·${_selectedConnectors.length}';
    final String filesLabel = _selectedFiles.isEmpty
        ? '文件'
        : '文件·${_selectedFiles.length}';

    double measure(String text) {
      final TextPainter tp = TextPainter(
        text: TextSpan(
          text: text,
          style: AppText.mixed(
            const TextStyle(
              fontSize: 13.5,
              height: 1.4,
              fontWeight: FontWeight.w500,
              color: AppColors.text,
            ),
          ),
        ),
        maxLines: 1,
        textDirection: Directionality.of(context),
      )..layout();
      return tp.width;
    }

    double chipWidth(
      String label, {
      double leading = 18,
      double horizontal = 12,
      double max = 160,
    }) {
      final double w = horizontal * 2 + leading + 6 + measure(label) + 2;
      return w > max ? max : w;
    }

    final List<_ChipSpec> specs = <_ChipSpec>[
      _ChipSpec(
        id: 'skills',
        label: skillsLabel,
        icon: Icons.widgets_outlined,
        width: chipWidth(skillsLabel, horizontal: 8, max: 132),
        builder: () => _EntryChip(
          chipKey: const ValueKey<String>('composer-skill-entry'),
          icon: Icons.widgets_outlined,
          label: skillsLabel,
          selected: _selectedSkills.isNotEmpty,
          onTap: () => _toggleEntrySheet(_ComposerEntry.skills),
        ),
      ),
      _ChipSpec(
        id: 'plugins',
        label: pluginsLabel,
        icon: Icons.extension_outlined,
        width: chipWidth(pluginsLabel, horizontal: 8, max: 132),
        builder: () => _EntryChip(
          chipKey: const ValueKey<String>('composer-plugin-entry'),
          icon: Icons.extension_outlined,
          label: pluginsLabel,
          selected: _selectedConnectors.isNotEmpty,
          onTap: () => _toggleEntrySheet(_ComposerEntry.plugins),
        ),
      ),
      _ChipSpec(
        id: 'files',
        label: filesLabel,
        icon: Icons.attach_file,
        width: chipWidth(filesLabel, horizontal: 8, max: 132),
        builder: () => _EntryChip(
          chipKey: const ValueKey<String>('composer-file-entry'),
          icon: Icons.attach_file,
          label: filesLabel,
          selected: _selectedFiles.isNotEmpty,
          onTap: () => _toggleEntrySheet(_ComposerEntry.files),
        ),
      ),
      _ChipSpec(
        id: 'device',
        label: deviceLabel,
        icon: Icons.computer_outlined,
        width: chipWidth(deviceLabel, leading: 8, max: 180),
        builder: () => CompositedTransformTarget(
          link: _chipLink,
          child: _DeviceChip(
            label: deviceLabel,
            online: online,
            onTap: _toggleDevicePopover,
          ),
        ),
      ),
      _ChipSpec(
        id: 'model',
        label: modelLabel,
        icon: Icons.auto_awesome,
        width: chipWidth(modelLabel, max: 170),
        builder: () => _ModelChip(label: modelLabel, onTap: _openModelSheet),
      ),
      _ChipSpec(
        id: 'reasoning',
        label: reasoningLabel,
        icon: Icons.tune,
        width: chipWidth(reasoningLabel, max: 160),
        builder: () =>
            _ReasoningChip(label: reasoningLabel, onTap: _openReasoningSheet),
      ),
    ];

    _deviceChipVisible = true;
    final List<_OverflowItem> overflowItems = specs
        .map(
          (_ChipSpec spec) => _OverflowItem(
            id: spec.id,
            label: switch (spec.id) {
              'device' => '选择设备',
              'model' => '选择模型',
              'reasoning' => '推理强度',
              'skills' => '技能',
              'plugins' => '插件',
              'files' => '文件',
              _ => spec.label,
            },
            icon: spec.icon,
            onTap: switch (spec.id) {
              'device' => () => _openDeviceFromOverflow(),
              'model' => _openModelSheet,
              'reasoning' => _openReasoningSheet,
              'skills' => () => _toggleEntrySheet(_ComposerEntry.skills),
              'plugins' => () => _toggleEntrySheet(_ComposerEntry.plugins),
              _ => () => _toggleEntrySheet(_ComposerEntry.files),
            },
          ),
        )
        .toList(growable: false);

    final List<Widget> children = <Widget>[];
    for (int i = 0; i < specs.length; i++) {
      if (i > 0) children.add(const SizedBox(width: gap));
      children.add(
        ConstrainedBox(
          constraints: BoxConstraints(maxWidth: specs[i].width),
          child: specs[i].builder(),
        ),
      );
    }
    return SizedBox(
      key: const ValueKey<String>('composer-chip-row'),
      height: 40,
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.center,
        children: <Widget>[
          Expanded(
            child: ScrollConfiguration(
              behavior: ScrollConfiguration.of(context)
                  .copyWith(scrollbars: false),
              child: SingleChildScrollView(
                key: const ValueKey<String>('composer-tool-scroll'),
                scrollDirection: Axis.horizontal,
                physics: const ClampingScrollPhysics(),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.center,
                  children: children,
                ),
              ),
            ),
          ),
          const SizedBox(width: 4),
          CompositedTransformTarget(
            link: _moreLink,
            child: _MoreChip(onTap: () => _openOverflowMenu(overflowItems)),
          ),
        ],
      ),
    );
  }

  void _openDeviceFromOverflow() {
    _closeDevicePopover();
    unawaited(_openDevicePopover());
  }

  void _openOverflowMenu(List<_OverflowItem> items) {
    _closeDevicePopover();
    setState(() {
      _entrySheet = null;
      _modelSheetOpen = false;
      _reasoningSheetOpen = false;
      _overflowItems = items;
      _overflowOpen = true;
    });
  }

  void _closeOverflowMenu() {
    if (!_overflowOpen) return;
    setState(() => _overflowOpen = false);
  }

  void _runOverflowItem(_OverflowItem item) {
    setState(() => _overflowOpen = false);
    item.onTap();
  }

  Widget _overflowMenuLayer(BuildContext context) {
    final double maxH = MediaQuery.sizeOf(context).height * 0.60;
    return Positioned.fill(
      child: Stack(
        children: <Widget>[
          Positioned.fill(
            child: GestureDetector(
              key: const ValueKey<String>('composer-more-barrier'),
              behavior: HitTestBehavior.opaque,
              onTap: _closeOverflowMenu,
              child: const ColoredBox(color: AppColors.barrier),
            ),
          ),
          Align(
            alignment: Alignment.bottomCenter,
            child: ConstrainedBox(
              constraints: BoxConstraints(maxHeight: maxH),
              child: Container(
                key: const ValueKey<String>('composer-more-menu'),
                width: double.infinity,
                decoration: const BoxDecoration(
                  color: AppColors.surface,
                  borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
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
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.stretch,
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
                        key: const ValueKey<String>('composer-more-titlebar'),
                        height: 44,
                        child: Padding(
                          padding: const EdgeInsets.fromLTRB(14, 0, 4, 0),
                          child: Row(
                            children: <Widget>[
                              Expanded(child: Text('更多功能', style: AppText.t16)),
                              SizedBox(
                                width: 40,
                                height: 40,
                                child: IconButton(
                                  key: const ValueKey<String>(
                                    'composer-more-close',
                                  ),
                                  tooltip: '关闭',
                                  padding: EdgeInsets.zero,
                                  onPressed: _closeOverflowMenu,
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
                      Flexible(
                        child: ListView.builder(
                          shrinkWrap: true,
                          padding: const EdgeInsets.fromLTRB(4, 0, 4, 8),
                          itemCount: _overflowItems.length,
                          itemBuilder: (BuildContext context, int index) {
                            final _OverflowItem item = _overflowItems[index];
                            return InkWell(
                              key: ValueKey<String>(
                                'composer-more-option-${item.id}',
                              ),
                              onTap: () => _runOverflowItem(item),
                              borderRadius: BorderRadius.circular(12),
                              child: SizedBox(
                                height: 44,
                                child: Padding(
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 10,
                                  ),
                                  child: Row(
                                    children: <Widget>[
                                      Container(
                                        width: 30,
                                        height: 30,
                                        alignment: Alignment.center,
                                        decoration: BoxDecoration(
                                          color: AppColors.surfaceSunken,
                                          borderRadius: BorderRadius.circular(
                                            9,
                                          ),
                                        ),
                                        child: Icon(
                                          item.icon,
                                          size: 17,
                                          color: AppColors.text,
                                        ),
                                      ),
                                      const SizedBox(width: 10),
                                      Expanded(
                                        child: Text(
                                          item.label,
                                          style: AppText.mixed(
                                            AppText.t15.copyWith(
                                              fontWeight: FontWeight.w500,
                                            ),
                                          ),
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
                          },
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _composerBar(BuildContext context) {
    final DeviceInfo? current = _currentDevice;
    final bool direct = _isDirectChat;
    // 直连「对话」不依赖电脑设备，始终可发送；真实设备仍要求在线。
    final bool online = direct || (current != null && current.isOnline);
    final bool hasText = _composer.text.trim().isNotEmpty;
    // 另一端生成中（generation_owner 不是本端）时发送与执行都置灰
    final bool canSend = online && hasText && !_sending && _remoteOwner == null;
    final bool running =
        _activeTask != null && _isRunningStatus(_activeTask!.status);
    final String deviceLabel = direct
        ? '对话'
        : (current == null
              ? '设备'
              : (current.kind == 'cloud' ? '云电脑' : current.displayName));
    final ReasoningLevel reasoning = _activeReasoningLevel;
    return Container(
      key: const ValueKey<String>('composer-bar'),
      padding: const EdgeInsets.fromLTRB(12, 4, 12, 10),
      child: Container(
        key: const ValueKey<String>('composer-input-card'),
        constraints: const BoxConstraints(minHeight: 44),
        padding: const EdgeInsets.fromLTRB(12, 3, 8, 3),
        decoration: BoxDecoration(
          color: AppColors.surface,
          borderRadius: BorderRadius.circular(AppRadius.input),
          border: Border.all(color: AppColors.line, width: 1),
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (_hasComposerSelections) ...<Widget>[
              Padding(
                padding: const EdgeInsets.only(right: 8, bottom: 6),
                child: _selectedTagsRow(),
              ),
            ],
            ScrollConfiguration(
              behavior: ScrollConfiguration.of(context)
                  .copyWith(scrollbars: false),
              child: TextField(
                key: const ValueKey<String>('composer-input'),
                controller: _composer,
                focusNode: _composerFocus,
                enabled: online,
                minLines: 1,
                maxLines: 6,
                keyboardType: TextInputType.multiline,
                textInputAction: TextInputAction.newline,
                onChanged: (_) => setState(() {}),
                style: const TextStyle(fontSize: 16, height: 1.625),
                decoration: const InputDecoration(
                  isDense: true,
                  contentPadding: EdgeInsets.symmetric(vertical: 5),
                  border: InputBorder.none,
                  hintText: '发消息...',
                  hintStyle: TextStyle(
                    fontSize: 16,
                    height: 1.625,
                    color: AppColors.text3,
                  ),
                ),
              ),
            ),
            const SizedBox(height: 2),
            Row(
              key: const ValueKey<String>('composer-tools-row'),
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                Expanded(
                  child: _composerChipRow(
                    deviceLabel,
                    _activeModel.name,
                    '推理 · ${reasoning.label}',
                    online: online,
                  ),
                ),
                const SizedBox(width: 6),
                GestureDetector(
                  key: const ValueKey<String>('composer-send'),
                  // 运行中：发送键变停止（同尺寸圆形 + 白色圆角方块），复用 _stopActiveTask
                  onTap: running
                      ? (_stopping ? null : _stopActiveTask)
                      : (canSend ? _send : null),
                  child: Container(
                    width: 34,
                    height: 34,
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      color: running || canSend
                          ? AppColors.accent
                          : AppColors.surfaceSunken,
                    ),
                    child: running
                        ? Container(
                            key: const ValueKey<String>('composer-stop-glyph'),
                            width: 10,
                            height: 10,
                            decoration: BoxDecoration(
                              color: AppColors.accentFg,
                              borderRadius: BorderRadius.circular(3),
                            ),
                          )
                        : Icon(
                            Icons.arrow_upward,
                            size: 18,
                            color: canSend
                                ? AppColors.accentFg
                                : AppColors.text3,
                          ),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  // ------------------------------------------------------------ 技能 / 插件 / 文件弹层

  bool get _hasComposerSelections =>
      _selectedSkills.isNotEmpty ||
      _selectedConnectors.isNotEmpty ||
      _selectedFiles.isNotEmpty;

  Set<String> get _selectedSkillIds =>
      _selectedSkills.map((SkillInfo e) => e.id).toSet();

  Set<String> get _selectedConnectorIds =>
      _selectedConnectors.map((ConnectorInfo e) => e.id).toSet();

  Set<String> get _selectedFileIds =>
      _selectedFiles.map((DataObjectInfo e) => e.id).toSet();

  void _toggleEntrySheet(_ComposerEntry entry) {
    if (_entrySheet == entry) {
      _closeEntrySheet();
      return;
    }
    _closeDevicePopover();
    setState(() {
      _modelSheetOpen = false;
      _reasoningSheetOpen = false;
      _menuSessionId = null;
      _entrySheet = entry;
      _connectorActionError = null;
      _fileUploadMessage = null;
      _fileUploadError = null;
    });
    switch (entry) {
      case _ComposerEntry.skills:
        unawaited(_loadSkillsForSheet());
        return;
      case _ComposerEntry.plugins:
        unawaited(_loadConnectorsForSheet());
        return;
      case _ComposerEntry.files:
        final String? sid = _activeSessionId;
        if (sid != null && sid.isNotEmpty) {
          unawaited(_loadSessionFiles(sid));
        }
        return;
    }
  }

  void _closeEntrySheet() {
    if (_entrySheet == null) {
      return;
    }
    if (mounted) {
      setState(() => _entrySheet = null);
    } else {
      _entrySheet = null;
    }
  }

  Future<void> _loadRecentSkills() async {
    if (_recentSkillsLoaded) {
      return;
    }
    try {
      final SharedPreferences prefs = await SharedPreferences.getInstance();
      _recentSkillIds =
          prefs.getStringList(_recentSkillsKey) ?? const <String>[];
    } catch (_) {
      _recentSkillIds = const <String>[];
    }
    _recentSkillsLoaded = true;
    if (mounted) {
      setState(() {});
    }
  }

  Future<void> _recordRecentSkills(List<SkillInfo> used) async {
    if (used.isEmpty) {
      return;
    }
    final List<String> next = <String>[];
    for (final String id in <String>[
      ...used.map((SkillInfo e) => e.id),
      ..._recentSkillIds,
    ]) {
      if (id.isNotEmpty && !next.contains(id)) {
        next.add(id);
      }
    }
    _recentSkillIds = next.take(8).toList(growable: false);
    try {
      final SharedPreferences prefs = await SharedPreferences.getInstance();
      await prefs.setStringList(_recentSkillsKey, _recentSkillIds);
    } catch (_) {
      // 最近使用只是本地偏好；写盘失败不影响发送。
    }
  }

  Future<void> _loadSkillsForSheet() async {
    if (mounted) {
      setState(() {
        _skillsLoading = true;
        _skillsError = null;
      });
    }
    await _loadRecentSkills();
    try {
      final SkillsCatalog catalog = await widget.client.fetchSkills();
      if (!mounted) {
        return;
      }
      final List<SkillInfo> list = catalog.skills;
      setState(() {
        _skills = list;
        _skillsEmptyReason = catalog.reason;
        _skillsLoading = false;
        _selectedSkills = _selectedSkills
            .map((SkillInfo old) {
              for (final SkillInfo current in list) {
                if (current.id == old.id) {
                  return current;
                }
              }
              return old;
            })
            .where((SkillInfo e) => list.any((SkillInfo s) => s.id == e.id))
            .toList(growable: false);
        _recentSkillIds = _recentSkillIds
            .where((String id) => list.any((SkillInfo s) => s.id == id))
            .toList(growable: false);
      });
    } catch (e) {
      if (mounted) {
        setState(() {
          _skillsLoading = false;
          _skillsError = featureErrorText(e);
        });
      }
    }
  }

  Future<void> _loadConnectorsForSheet() async {
    if (mounted) {
      setState(() {
        _connectorsLoading = true;
        _connectorsError = null;
        _connectorActionError = null;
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
        // 只有服务端当前仍为 enabled 的连接器才保留选中，避免发送停用插件。
        _selectedConnectors = _selectedConnectors
            .map((ConnectorInfo old) {
              for (final ConnectorInfo current in list) {
                if (current.id == old.id) {
                  return current;
                }
              }
              return old;
            })
            .where(
              (ConnectorInfo e) =>
                  e.enabled && list.any((ConnectorInfo c) => c.id == e.id),
            )
            .toList(growable: false);
      });
    } catch (e) {
      if (mounted) {
        setState(() {
          _connectorsLoading = false;
          _connectorsError = featureErrorText(e);
        });
      }
    }
  }

  Future<void> _toggleConnectorSelection(ConnectorInfo connector) async {
    if (_busyConnectorId != null) {
      return;
    }
    final int existing = _selectedConnectors.indexWhere(
      (ConnectorInfo e) => e.id == connector.id,
    );
    if (existing >= 0) {
      setState(() {
        final List<ConnectorInfo> next = List<ConnectorInfo>.from(
          _selectedConnectors,
        );
        next.removeAt(existing);
        _selectedConnectors = next;
      });
      return;
    }
    if (connector.enabled) {
      setState(
        () => _selectedConnectors = <ConnectorInfo>[
          ..._selectedConnectors,
          connector,
        ],
      );
      return;
    }
    setState(() {
      _busyConnectorId = connector.id;
      _connectorActionError = null;
    });
    try {
      await widget.client.updateConnectorStatus(connector.id, 'enabled');
      if (!mounted) {
        return;
      }
      final ConnectorInfo enabled = ConnectorInfo(
        id: connector.id,
        name: connector.name,
        status: 'enabled',
        version: connector.version,
        kind: connector.kind,
        desc: connector.desc,
        raw: <String, dynamic>{...connector.raw, 'status': 'enabled'},
      );
      setState(() {
        _connectors = _connectors
            .map((ConnectorInfo e) => e.id == connector.id ? enabled : e)
            .toList(growable: false);
        if (!_selectedConnectors.any((ConnectorInfo e) => e.id == enabled.id)) {
          _selectedConnectors = <ConnectorInfo>[
            ..._selectedConnectors,
            enabled,
          ];
        }
      });
    } catch (e) {
      if (mounted) {
        setState(() {
          _connectorActionError = '启用插件失败：${featureErrorText(e)}';
        });
      }
    } finally {
      if (mounted) {
        setState(() => _busyConnectorId = null);
      }
    }
  }

  void _clearSessionFileState({bool clearSelected = true}) {
    _sessionFilesSeq += 1;
    _sessionFiles = <DataObjectInfo>[];
    _sessionFilesLoading = false;
    _sessionFilesError = null;
    _fileUploadMessage = null;
    _fileUploadError = null;
    if (clearSelected) {
      _selectedFiles = <DataObjectInfo>[];
    }
  }

  /// 打开/切换会话：立即清空上一会话文件并重新拉取当前会话文件。
  void _switchActiveSessionFiles(String? sessionId) {
    if (mounted) {
      setState(() => _clearSessionFileState());
    } else {
      _clearSessionFileState();
    }
    if (sessionId != null && sessionId.isNotEmpty && _hasSessionApi) {
      unawaited(_loadSessionFiles(sessionId));
    }
  }

  Future<void> _loadSessionFiles(
    String sessionId, {
    bool showLoading = true,
  }) async {
    final int seq = ++_sessionFilesSeq;
    if (mounted && _activeSessionId == sessionId) {
      setState(() {
        _sessionFilesLoading = showLoading;
        _sessionFilesError = null;
      });
    }
    try {
      final List<DataObjectInfo> files = await widget.client.fetchSessionFiles(
        sessionId,
      );
      if (!mounted ||
          seq != _sessionFilesSeq ||
          _activeSessionId != sessionId) {
        return;
      }
      setState(() {
        _sessionFiles = files;
        _sessionFilesLoading = false;
        _sessionFilesError = null;
      });
    } catch (e) {
      if (!mounted ||
          seq != _sessionFilesSeq ||
          _activeSessionId != sessionId) {
        return;
      }
      setState(() {
        _sessionFiles = <DataObjectInfo>[];
        _sessionFilesLoading = false;
        _sessionFilesError = featureErrorText(e);
      });
    }
  }

  Future<void> _openSessionFilesPage() async {
    final String? sid = _activeSessionId;
    if (sid == null || sid.isEmpty) {
      _toast('当前尚未创建会话，发送消息或上传文件后可查看本会话文件');
      return;
    }
    _closeEntrySheet();
    _closeOverflowMenu();
    _closeDevicePopover();
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (BuildContext _) => SessionFilesPage(
          client: widget.client,
          sessionId: sid,
          sessionTitle: _title,
          onSaveFile: widget.onSaveFile == null
              ? null
              : (String name, Uint8List bytes, String? mime) =>
                    widget.onSaveFile!(name, bytes, mime),
        ),
      ),
    );
    if (mounted && _activeSessionId == sid) {
      await _loadSessionFiles(sid, showLoading: false);
    }
  }

  Future<void> _bindPendingFiles(
    String sessionId,
    List<DataObjectInfo> pending,
  ) async {
    final Set<String> alreadyBound = _sessionFiles
        .map((DataObjectInfo e) => e.id)
        .toSet();
    final List<DataObjectInfo> toBind = pending
        .where(
          (DataObjectInfo e) =>
              !alreadyBound.contains(e.id) &&
              (e.sessionId ?? '').trim() != sessionId,
        )
        .toList(growable: false);
    if (toBind.isEmpty) {
      return;
    }
    final List<String> ids = toBind
        .map((DataObjectInfo e) => e.id)
        .where((String e) => e.isNotEmpty)
        .toList();
    if (ids.isEmpty) {
      return;
    }
    final List<DataObjectInfo> bound = await widget.client.bindSessionFiles(
      sessionId,
      ids,
    );
    if (!mounted || _activeSessionId != sessionId) {
      return;
    }
    final Set<String> boundIds = ids.toSet();
    setState(() {
      _sessionFiles = bound;
      _sessionFilesError = null;
      _selectedFiles = _selectedFiles
          .where((DataObjectInfo e) => !boundIds.contains(e.id))
          .toList(growable: false);
    });
  }

  bool _isImageFile(DataObjectInfo item) {
    final String mime = (item.mime ?? '').toLowerCase();
    if (mime.startsWith('image/')) {
      return true;
    }
    final String title = item.title.toLowerCase();
    return title.endsWith('.png') ||
        title.endsWith('.jpg') ||
        title.endsWith('.jpeg') ||
        title.endsWith('.gif') ||
        title.endsWith('.webp') ||
        title.endsWith('.bmp');
  }

  Future<Uint8List?> _loadFileThumbnail(DataObjectInfo item) {
    if (!_isImageFile(item)) {
      return Future<Uint8List?>.value(null);
    }
    final Uint8List? local = _localThumbCache[item.id];
    if (local != null) {
      return Future<Uint8List?>.value(local);
    }
    return _thumbFutures.putIfAbsent(item.id, () async {
      try {
        final DataDownload download = await widget.client.downloadDataObject(
          item.id,
        );
        if (download.bytes.isEmpty) {
          return null;
        }
        _localThumbCache[item.id] = download.bytes;
        return download.bytes;
      } catch (_) {
        return null;
      }
    });
  }

  Future<void> _uploadFileFromSheet() async {
    if (_fileUploading) {
      return;
    }
    setState(() {
      _fileUploadError = null;
      _fileUploadMessage = null;
    });
    PickedUploadFile? picked;
    try {
      picked = await (widget.onPickFile ?? FileTransferChannel.pickFile)();
    } catch (e) {
      if (mounted) {
        setState(() => _fileUploadError = '选择文件失败：${featureErrorText(e)}');
      }
      return;
    }
    if (picked == null || !mounted) {
      return;
    }
    setState(() => _fileUploading = true);
    try {
      String? sid = _activeSessionId;
      if (sid == null || sid.isEmpty) {
        // 未创建会话时先真实创建会话，再上传并绑定到该会话。
        sid = await _ensureSessionForSend();
      }
      if (sid == null || sid.isEmpty || !mounted) {
        setState(() {
          _fileUploading = false;
          _fileUploadError = '上传失败：尚未创建会话，无法上传并绑定文件';
        });
        return;
      }
      DataObjectInfo uploaded = await widget.client.uploadDataObject(
        filename: picked.name,
        bytes: picked.bytes,
        mimeType: picked.mimeType,
        title: picked.name,
        kind: 'file',
        visibility: 'dept',
        sessionId: sid,
      );
      if (!mounted) {
        return;
      }
      if (_isImageFile(uploaded)) {
        _localThumbCache[uploaded.id] = picked.bytes;
      }
      // 后端未按 session_id 自动归属时，显式走真实绑定接口补齐。
      if (uploaded.sessionId != sid) {
        try {
          final List<DataObjectInfo> bound = await widget.client
              .bindSessionFiles(sid, <String>[uploaded.id]);
          if (!mounted) {
            return;
          }
          uploaded = bound.firstWhere(
            (DataObjectInfo e) => e.id == uploaded.id,
            orElse: () => uploaded.copyWith(sessionId: sid),
          );
        } catch (e) {
          if (mounted) {
            setState(() {
              _fileUploadError =
                  '已上传 ${uploaded.title}，但绑定到本会话失败：'
                  '${featureErrorText(e)}';
              _fileUploadMessage = null;
            });
            await _loadSessionFiles(sid, showLoading: false);
          }
          return;
        }
      }
      if (!mounted) {
        return;
      }
      setState(() {
        _fileUploadMessage = '已上传并绑定 ${uploaded.title} 到本会话';
        _fileUploadError = null;
        _sessionFiles = <DataObjectInfo>[
          uploaded,
          ..._sessionFiles.where((DataObjectInfo e) => e.id != uploaded.id),
        ];
      });
      await _loadSessionFiles(sid, showLoading: false);
    } catch (e) {
      if (mounted) {
        setState(() => _fileUploadError = '上传失败：${featureErrorText(e)}');
      }
    } finally {
      if (mounted) {
        setState(() => _fileUploading = false);
      }
    }
  }

  void _toggleSkill(SkillInfo skill) {
    final int idx = _selectedSkills.indexWhere(
      (SkillInfo e) => e.id == skill.id,
    );
    setState(() {
      final List<SkillInfo> next = List<SkillInfo>.from(_selectedSkills);
      if (idx >= 0) {
        next.removeAt(idx);
      } else {
        next.add(skill);
      }
      _selectedSkills = next;
    });
  }

  void _toggleFileReference(DataObjectInfo item) => _toggleFile(item);

  void _toggleFile(DataObjectInfo item) {
    final String owner = (item.sessionId ?? '').trim();
    if (owner.isNotEmpty &&
        owner != (_activeSessionId ?? '') &&
        !_sessionFiles.any((DataObjectInfo e) => e.id == item.id)) {
      final String msg = '文件「${item.title}」已在其他会话中，不能跨会话使用';
      setState(() => _fileUploadError = msg);
      _toast(msg);
      return;
    }
    final int idx = _selectedFiles.indexWhere(
      (DataObjectInfo e) => e.id == item.id,
    );
    setState(() {
      _fileUploadError = null;
      final List<DataObjectInfo> next = List<DataObjectInfo>.from(
        _selectedFiles,
      );
      if (idx >= 0) {
        next.removeAt(idx);
      } else {
        next.add(item);
      }
      _selectedFiles = next;
    });
  }

  void _clearComposerSelections({List<SkillInfo>? usedSkills}) {
    if (usedSkills != null && usedSkills.isNotEmpty) {
      unawaited(_recordRecentSkills(usedSkills));
    }
    _selectedSkills = <SkillInfo>[];
    _selectedConnectors = <ConnectorInfo>[];
    _selectedFiles = <DataObjectInfo>[];
    // 注意：_sessionFiles 是当前会话已关联文件，不清空。
  }

  Future<void> _openPluginsManage() async {
    if (!mounted) {
      return;
    }
    _closeEntrySheet();
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (BuildContext _) => PluginsPage(client: widget.client),
      ),
    );
  }

  Widget _composerEntrySheetLayer(BuildContext context) {
    final _ComposerEntry entry = _entrySheet!;
    Widget sheet;
    switch (entry) {
      case _ComposerEntry.skills:
        sheet = SkillsEntrySheet(
          skills: _skills,
          recentIds: _recentSkillIds,
          selectedIds: _selectedSkillIds,
          loading: _skillsLoading,
          error: _skillsError,
          emptyReason: _skillsEmptyReason,
          onRetry: () => unawaited(_loadSkillsForSheet()),
          onToggle: _toggleSkill,
          onClear: () => setState(() => _selectedSkills = <SkillInfo>[]),
          onClose: _closeEntrySheet,
        );
        break;
      case _ComposerEntry.plugins:
        sheet = ConnectorsEntrySheet(
          connectors: _connectors,
          selectedIds: _selectedConnectorIds,
          loading: _connectorsLoading,
          error: _connectorsError,
          actionError: _connectorActionError,
          busyId: _busyConnectorId,
          onRetry: () => unawaited(_loadConnectorsForSheet()),
          onToggle: (ConnectorInfo c) =>
              unawaited(_toggleConnectorSelection(c)),
          onAdd: _openPluginsManage,
          onManage: _openPluginsManage,
          onClose: _closeEntrySheet,
        );
        break;
      case _ComposerEntry.files:
        sheet = FilesEntrySheet(
          sessionFiles: _sessionFiles,
          sessionId: _activeSessionId,
          selectedIds: _selectedFileIds,
          loading: _sessionFilesLoading,
          error: _sessionFilesError,
          uploading: _fileUploading,
          uploadMessage: _fileUploadMessage,
          uploadError: _fileUploadError,
          onRetry: () {
            final String? sid = _activeSessionId;
            if (sid != null && sid.isNotEmpty) {
              unawaited(_loadSessionFiles(sid));
            }
          },
          onUpload: () => unawaited(_uploadFileFromSheet()),
          onToggle: _toggleFileReference,
          onClose: _closeEntrySheet,
        );
        break;
    }
    return Positioned.fill(
      child: Stack(
        children: <Widget>[
          Positioned.fill(
            child: GestureDetector(
              key: const ValueKey<String>('composer-sheet-barrier'),
              behavior: HitTestBehavior.opaque,
              onTap: _closeEntrySheet,
              child: const ColoredBox(color: AppColors.barrier),
            ),
          ),
          Align(
            alignment: Alignment.bottomCenter,
            child: FractionallySizedBox(
              widthFactor: 1,
              heightFactor: 0.70,
              child: sheet,
            ),
          ),
        ],
      ),
    );
  }

  Widget _selectedTagsRow() {
    return SizedBox(
      height: 28,
      child: SingleChildScrollView(
        key: const ValueKey<String>('composer-selected-tags'),
        scrollDirection: Axis.horizontal,
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            for (final SkillInfo skill in _selectedSkills)
              Padding(
                padding: const EdgeInsets.only(right: 6),
                child: _ComposerTag(
                  key: ValueKey<String>('composer-tag-skill-${skill.id}'),
                  removeKey: ValueKey<String>(
                    'composer-tag-remove-skill-${skill.id}',
                  ),
                  icon: Icons.widgets_outlined,
                  label: '技能 · ${skill.name}',
                  onRemove: () => setState(
                    () => _selectedSkills = _selectedSkills
                        .where((SkillInfo e) => e.id != skill.id)
                        .toList(growable: false),
                  ),
                ),
              ),
            for (final ConnectorInfo connector in _selectedConnectors)
              Padding(
                padding: const EdgeInsets.only(right: 6),
                child: _ComposerTag(
                  key: ValueKey<String>('composer-tag-plugin-${connector.id}'),
                  removeKey: ValueKey<String>(
                    'composer-tag-remove-plugin-${connector.id}',
                  ),
                  icon: Icons.extension_outlined,
                  label: '插件 · ${connector.name}',
                  onRemove: () => setState(
                    () => _selectedConnectors = _selectedConnectors
                        .where((ConnectorInfo e) => e.id != connector.id)
                        .toList(growable: false),
                  ),
                ),
              ),
            for (final DataObjectInfo file in _selectedFiles)
              Padding(
                padding: const EdgeInsets.only(right: 6),
                child: _ComposerTag(
                  key: ValueKey<String>('composer-tag-file-${file.id}'),
                  removeKey: ValueKey<String>(
                    'composer-tag-remove-file-${file.id}',
                  ),
                  icon: Icons.attach_file,
                  label: '文件 · ${file.title}',
                  thumbnail: _isImageFile(file)
                      ? _loadFileThumbnail(file)
                      : null,
                  onRemove: () => setState(
                    () => _selectedFiles = _selectedFiles
                        .where((DataObjectInfo e) => e.id != file.id)
                        .toList(growable: false),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }

  // ---------------------------------------------------------------- 模型浮层

  /// 底部紧凑模型浮层：最大高度约 60vh；选项行高 46，当前项浅灰圆角底 + 勾选；
  /// 底部独立「推理强度」入口（约 44px）。
  Widget _modelSheetLayer(BuildContext context) {
    final double maxH = MediaQuery.sizeOf(context).height * 0.60;
    final String activeId = _activeModelId;
    final ReasoningLevel reasoning = _activeReasoningLevel;
    return Positioned.fill(
      child: Stack(
        children: [
          Positioned.fill(
            child: GestureDetector(
              key: const ValueKey<String>('model-sheet-barrier'),
              behavior: HitTestBehavior.opaque,
              onTap: _closeModelSheet,
              child: const ColoredBox(color: AppColors.barrier),
            ),
          ),
          Align(
            alignment: Alignment.bottomCenter,
            child: ConstrainedBox(
              constraints: BoxConstraints(maxHeight: maxH),
              child: Container(
                key: const ValueKey<String>('model-sheet'),
                width: double.infinity,
                decoration: const BoxDecoration(
                  color: AppColors.surface,
                  borderRadius: BorderRadius.vertical(
                    top: Radius.circular(AppRadius.sheet),
                  ),
                ),
                child: SafeArea(
                  top: false,
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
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
                        key: const ValueKey<String>('model-sheet-titlebar'),
                        height: 44,
                        child: Padding(
                          padding: const EdgeInsets.fromLTRB(14, 0, 14, 0),
                          child: Align(
                            alignment: Alignment.centerLeft,
                            child: Text(
                              '选择模型',
                              key: const ValueKey<String>('model-sheet-title'),
                              style: AppText.mixed(AppText.t16),
                            ),
                          ),
                        ),
                      ),
                      Flexible(
                        child: ListView(
                          shrinkWrap: true,
                          padding: const EdgeInsets.fromLTRB(4, 0, 4, 2),
                          children: <Widget>[
                            for (final ModelOption m in _models)
                              _ModelRow(
                                model: m,
                                selected: m.id == activeId,
                                onTap: () => _chooseModel(m),
                              ),
                          ],
                        ),
                      ),
                      const Divider(
                        height: 1,
                        thickness: 0.5,
                        color: AppColors.line,
                      ),
                      InkWell(
                        key: const ValueKey<String>('model-reasoning-entry'),
                        onTap: _openReasoningSheet,
                        child: SizedBox(
                          height: 46,
                          child: Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 14),
                            child: Row(
                              children: <Widget>[
                                const Icon(
                                  Icons.tune,
                                  size: 18,
                                  color: AppColors.text2,
                                ),
                                const SizedBox(width: 8),
                                Expanded(
                                  child: Text(
                                    '推理强度',
                                    style: AppText.mixed(
                                      const TextStyle(
                                        fontSize: 14,
                                        height: 1.4,
                                        fontWeight: FontWeight.w500,
                                        color: AppColors.text,
                                      ),
                                    ),
                                  ),
                                ),
                                Text(
                                  reasoning.label,
                                  style: AppText.mixed(
                                    const TextStyle(
                                      fontSize: 13,
                                      height: 1.4,
                                      color: AppColors.text2,
                                    ),
                                  ),
                                ),
                                const SizedBox(width: 2),
                                const Icon(
                                  Icons.chevron_right,
                                  size: 18,
                                  color: AppColors.text3,
                                ),
                              ],
                            ),
                          ),
                        ),
                      ),
                      const Divider(
                        height: 0.5,
                        thickness: 0.5,
                        color: AppColors.line,
                      ),
                      Padding(
                        padding: const EdgeInsets.fromLTRB(14, 6, 14, 8),
                        child: Text(
                          '切换只影响当前会话后续发送',
                          key: const ValueKey<String>('model-sheet-note'),
                          style: AppText.t12.copyWith(color: AppColors.text3),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  // ---------------------------------------------------------------- 推理强度浮层

  /// 底部紧凑推理强度浮层：选项行高 44、间距 4，当前项高亮 + 勾选。
  Widget _reasoningSheetLayer(BuildContext context) {
    final ReasoningLevel active = _activeReasoningLevel;
    final double maxH = MediaQuery.sizeOf(context).height * 0.60;
    return Positioned.fill(
      child: Stack(
        children: [
          Positioned.fill(
            child: GestureDetector(
              key: const ValueKey<String>('reasoning-sheet-barrier'),
              behavior: HitTestBehavior.opaque,
              onTap: _closeReasoningSheet,
              child: const ColoredBox(color: AppColors.barrier),
            ),
          ),
          Align(
            alignment: Alignment.bottomCenter,
            child: ConstrainedBox(
              constraints: BoxConstraints(maxHeight: maxH),
              child: Container(
                key: const ValueKey<String>('reasoning-sheet'),
                width: double.infinity,
                decoration: const BoxDecoration(
                  color: AppColors.surface,
                  borderRadius: BorderRadius.vertical(
                    top: Radius.circular(AppRadius.sheet),
                  ),
                ),
                child: SafeArea(
                  top: false,
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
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
                        key: const ValueKey<String>('reasoning-sheet-titlebar'),
                        height: 44,
                        child: Padding(
                          padding: const EdgeInsets.fromLTRB(14, 0, 14, 0),
                          child: Align(
                            alignment: Alignment.centerLeft,
                            child: Text(
                              '推理强度',
                              key: const ValueKey<String>(
                                'reasoning-sheet-title',
                              ),
                              style: AppText.mixed(AppText.t16),
                            ),
                          ),
                        ),
                      ),
                      Flexible(
                        child: ListView(
                          shrinkWrap: true,
                          padding: const EdgeInsets.fromLTRB(4, 0, 4, 0),
                          children: <Widget>[
                            for (final ReasoningLevel level
                                in ReasoningLevel.values)
                              Padding(
                                padding: const EdgeInsets.only(bottom: 4),
                                child: _ReasoningRow(
                                  level: level,
                                  selected: level == active,
                                  onTap: () => _chooseReasoning(level),
                                ),
                              ),
                          ],
                        ),
                      ),
                      Padding(
                        padding: const EdgeInsets.fromLTRB(14, 4, 14, 8),
                        child: Text(
                          '切换只影响当前会话后续发送',
                          key: const ValueKey<String>('reasoning-sheet-note'),
                          style: AppText.t12.copyWith(color: AppColors.text3),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  // ---------------------------------------------------------------- 会话菜单

  /// 会话操作菜单：置顶/取消置顶 / 重命名 / 归档或取消归档 / 删除 /
  /// 复制会话 ID / 复制 Agent ID。
  /// 两个复制项分开成两行、提示文案也不同，长按不再直接归档。
  Widget _sessionMenuLayer(BuildContext context) {
    final String id = _menuSessionId ?? '';
    final SessionNode? node = _nodeOf(id);
    final bool archived = node?.archived ?? false;
    final bool pinned = node?.pinned ?? false;
    Widget item(String key, String label, VoidCallback onTap) {
      return InkWell(
        key: ValueKey<String>(key),
        onTap: onTap,
        child: Container(
          height: 46,
          padding: const EdgeInsets.symmetric(horizontal: 14),
          alignment: Alignment.centerLeft,
          child: Text(
            label,
            style: AppText.mixed(AppText.t145).copyWith(color: AppColors.text),
          ),
        ),
      );
    }

    return Positioned.fill(
      child: Stack(
        children: [
          Positioned.fill(
            child: GestureDetector(
              key: const ValueKey<String>('session-menu-barrier'),
              behavior: HitTestBehavior.opaque,
              onTap: _closeSessionMenu,
              child: const ColoredBox(color: AppColors.barrier),
            ),
          ),
          Align(
            alignment: Alignment.bottomCenter,
            child: Container(
              key: const ValueKey<String>('session-menu'),
              width: double.infinity,
              decoration: const BoxDecoration(
                color: AppColors.surface,
                borderRadius: BorderRadius.vertical(
                  top: Radius.circular(AppRadius.sheet),
                ),
              ),
              child: SafeArea(
                top: false,
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Center(
                      child: Container(
                        width: 36,
                        height: 4,
                        margin: const EdgeInsets.only(top: 8),
                        decoration: BoxDecoration(
                          color: AppColors.surfaceSunken,
                          borderRadius: BorderRadius.circular(AppRadius.pill),
                        ),
                      ),
                    ),
                    Padding(
                      padding: const EdgeInsets.fromLTRB(14, 6, 14, 2),
                      child: Text(
                        shortSessionId(id),
                        key: const ValueKey<String>('session-menu-title'),
                        style: AppText.t12.copyWith(color: AppColors.text2),
                      ),
                    ),
                    if (!archived)
                      item(
                        'menu-pin',
                        pinned ? '取消置顶' : '置顶',
                        () => _menuPin(id, pinned: !pinned),
                      ),
                    item('menu-rename', '重命名', () => _menuRename(id)),
                    if (!archived)
                      item('menu-archive', '归档', () => _menuArchive(id))
                    else
                      item('menu-restore', '取消归档', () => _menuRestore(id)),
                    item('menu-delete', '删除', () => _menuDelete(id)),
                    item(
                      'menu-copy-session',
                      '复制会话 ID',
                      () => _menuCopy(id, agent: false),
                    ),
                    item(
                      'menu-copy-agent',
                      '复制 Agent ID',
                      () => _menuCopy(id, agent: true),
                    ),
                    const SizedBox(height: 8),
                  ],
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  void _openSessionMenu(String id) {
    setState(() => _menuSessionId = id);
  }

  void _closeSessionMenu() {
    if (_menuSessionId == null) {
      return;
    }
    setState(() => _menuSessionId = null);
  }

  SessionNode? _nodeOf(String id) {
    for (final SessionNode node in _sessions) {
      if (node.sessionId == id) {
        return node;
      }
    }
    return null;
  }

  /// 菜单里的重命名：先选中该会话，再进标题编辑（不另开弹窗）。
  Future<void> _menuRename(String id) async {
    _closeSessionMenu();
    await _dismissThen(() async {
      _selectSession(id);
      _startTitleEdit();
    });
  }

  Future<void> _menuPin(String id, {required bool pinned}) async {
    _closeSessionMenu();
    await _setSessionPinned(id, pinned);
  }

  Future<void> _menuArchive(String id) async {
    _closeSessionMenu();
    await _setSessionArchived(id, archived: true);
  }

  Future<void> _menuRestore(String id) async {
    _closeSessionMenu();
    await _setSessionArchived(id, archived: false);
  }

  Future<void> _menuDelete(String id) async {
    _closeSessionMenu();
    await _archiveSession(id);
  }

  /// 真实 PATCH `{"pinned": true/false}`，成功后写入当前账号的本地置顶覆盖，
  /// 再重新拉服务端列表重新分组（服务端丢 pinned 时由本地覆盖兜底恢复）。
  Future<void> _setSessionPinned(String id, bool pinned) async {
    if (!_hasSessionApi) {
      _toast('${pinned ? '置顶' : '取消置顶'}失败：请先登录');
      return;
    }
    try {
      await widget.client.patchSessionFlags(id, pinned: pinned);
    } on ApiException catch (e) {
      _toastRetry('${pinned ? '置顶' : '取消置顶'}失败：${e.message}', _loadSessions);
      return;
    }
    await _ensurePinScope();
    final String? scope = _pinScope;
    if (scope != null) {
      final Map<String, bool> next = Map<String, bool>.of(_pinOverrides);
      next[id] = pinned;
      _pinOverrides = next;
      await _pinStore.saveOverrides(scope, next);
    }
    if (!mounted) {
      return;
    }
    await _loadSessions();
    if (!mounted) {
      return;
    }
    _toast(pinned ? '已置顶' : '已取消置顶');
  }

  /// 真实 PATCH `{"archived": true/false}`，成功后重新拉服务端列表重新分组。
  Future<void> _setSessionArchived(String id, {required bool archived}) async {
    if (!_hasSessionApi) {
      _toast('${archived ? '归档' : '取消归档'}失败：请先登录');
      return;
    }
    try {
      await widget.client.patchSessionFlags(id, archived: archived);
    } on ApiException catch (e) {
      _toastRetry('${archived ? '归档' : '取消归档'}失败：${e.message}', _loadSessions);
      return;
    }
    if (archived) {
      await _removePinnedIds(_goneWithChildren(id));
    }
    if (!mounted) {
      return;
    }
    await _loadSessions();
    if (!mounted) {
      return;
    }
    _toast(archived ? '已归档' : '已取消归档');
  }

  /// 两个复制项分开：会话 ID 与会话 Agent ID 各自复制、各自提示。
  Future<void> _menuCopy(String id, {required bool agent}) async {
    _closeSessionMenu();
    final SessionNode? node = _nodeOf(id);
    final String value = agent ? (node?.agentId ?? 'default') : id;
    await Clipboard.setData(ClipboardData(text: value));
    if (!mounted) {
      return;
    }
    _toast(agent ? 'Agent ID 已复制' : '会话 ID 已复制');
  }

  // ---------------------------------------------------------------- 抽屉

  void _openDrawer() {
    if (_drawerOpen) {
      return;
    }
    // 打开抽屉时收起键盘，避免键盘压缩抽屉可视高度/遮住底部会话。
    FocusManager.instance.primaryFocus?.unfocus();
    setState(() => _drawerOpen = true);
    _drawerCtl.forward();
  }

  Future<void> _closeDrawer() async {
    if (!_drawerOpen) {
      return;
    }
    await _drawerCtl.reverse();
    if (mounted) {
      setState(() => _drawerOpen = false);
    }
  }

  /// 头像 → 全屏设置页（真实账号、套餐、设备与偏好设置）。
  void _openSettings() {
    // 每次进入设置页都强制拉一次 /auth/me（外端修改头像后进入即刷新）。
    unawaited(_profileStore.refresh(force: true));
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (BuildContext ctx) => SettingsPage(
          client: widget.client,
          account: _account,
          profile: _profile,
          profileStore: _profileStore,
          deviceCount: _devices.length,
          onLogout: widget.onLogout,
          onAccountUpdated: (AccountProfile updated) {
            if (!mounted) return;
            unawaited(_profileStore.applyLocalProfile(updated));
            _bindPinScope(profile: updated).then((_) {
              _applyLocalPinsToCachedTree();
            });
          },
          onDeviceSelected: (String deviceId) async {
            await _prefs.save(deviceId);
            if (mounted) {
              setState(() => _selectedDeviceId = deviceId);
            }
          },
        ),
      ),
    );
  }

  /// 手势只按「起手点 + 位移」判定：左缘 28px 内右滑开左抽屉；
  /// 抽屉开着时左滑超过 42px 收起；纵向位移大于横向 1.2 倍不算横滑。
  void _resetPointer() {
    _pId = null;
    _pStart = null;
    _pLast = null;
  }

  void _onPointerEnd() {
    final Offset? start = _pStart;
    final Offset? last = _pLast;
    _resetPointer();
    if (start == null || last == null) {
      return;
    }
    final Offset d = last - start;
    if (d.dx.abs() <= 42 || d.dy.abs() > d.dx.abs() * 1.2) {
      return;
    }
    if (_drawerOpen) {
      if (d.dx < 0) {
        _closeDrawer();
      }
      return;
    }
    if (start.dx <= 28 && d.dx > 0) {
      _openDrawer();
    }
  }

  Future<void> _dismissThen(Future<void> Function() action) async {
    await _closeDrawer();
    if (mounted) {
      await action();
    }
  }

  /// 打开抽屉四个功能入口对应的真实页面。
  /// 页面通过 Navigator 压在会话页上方，返回即回到原会话，不丢当前会话与输入。
  Future<void> _openFeaturePage(String label) async {
    if (!mounted) {
      return;
    }
    switch (label) {
      case '工作台':
        final String? sessionId = await Navigator.of(context).push<String>(
          MaterialPageRoute<String>(
            builder: (BuildContext _) =>
                WorkbenchPage(client: widget.client, onLogout: widget.onLogout),
          ),
        );
        if (sessionId != null && mounted) {
          _selectSession(sessionId);
        }
        return;
      case '定时任务':
        await Navigator.of(context).push<void>(
          MaterialPageRoute<void>(
            builder: (BuildContext _) => SchedulesPage(client: widget.client),
          ),
        );
        return;
      case '插件 · 技能':
        await Navigator.of(context).push<void>(
          MaterialPageRoute<void>(
            builder: (BuildContext _) => PluginsPage(client: widget.client),
          ),
        );
        return;
      case '文件管理':
      case '资料库':
        await Navigator.of(context).push<void>(
          MaterialPageRoute<void>(
            builder: (BuildContext _) => DataLibraryPage(
              client: widget.client,
              onSaveFile: widget.onSaveFile,
            ),
          ),
        );
        return;
    }
  }

  Widget _drawerLayer(BuildContext context, double width) {
    return AnimatedBuilder(
      animation: _drawerCtl,
      builder: (BuildContext context, Widget? _) {
        final double t = _drawerCurve.transform(_drawerCtl.value);
        return Stack(
          children: [
            Positioned.fill(
              child: IgnorePointer(
                ignoring: t == 0,
                child: GestureDetector(
                  onTap: _closeDrawer,
                  child: Opacity(
                    opacity: (0.24 * t).clamp(0.0, 1.0),
                    child: BackdropFilter(
                      filter: ImageFilter.blur(
                        sigmaX: 1.5 * t,
                        sigmaY: 1.5 * t,
                      ),
                      child: const ColoredBox(color: Color(0xFF111114)),
                    ),
                  ),
                ),
              ),
            ),
            Positioned(
              left: 0,
              top: 0,
              bottom: 0,
              width: width,
              child: Transform.translate(
                offset: Offset(-width * (1 - t), 0),
                child: SessionDrawer(
                  key: const ValueKey<String>('session-panel'),
                  sessions: _sessions,
                  currentId: _activeSessionId,
                  collapsed: _collapsed,
                  onOpenSession: (String id) =>
                      _dismissThen(() async => _selectSession(id)),
                  onToggle: _toggleSession,
                  onNewSub: (String id) =>
                      _dismissThen(() async => _newSubSession(id)),
                  onPromote: (String id) =>
                      _dismissThen(() async => _promoteSession(id)),
                  // 搜索页「新对话」复用同一条新建路径
                  onNewChat: () => _dismissThen(() async => _startNewSession()),
                  onNav: (String label) =>
                      _dismissThen(() async => _openFeaturePage(label)),
                  // 置顶「随手问」：收起抽屉 → 回到新会话（无输入框的页面等同新建）→ 聚焦输入框
                  onPinTap: () => _dismissThen(_openPinChat),
                  // 下拉刷新重新拉 GET /api/v1/sessions；长按行打开会话操作菜单
                  onRefresh: _loadSessions,
                  onMenu: _openSessionMenu,
                  now: widget.sessionClock,
                ),
              ),
            ),
          ],
        );
      },
    );
  }

  /// 抽屉「随手问」的落地动作：不在会话里就开一条新会话，然后把焦点交给输入框。
  Future<void> _openPinChat() async {
    if (_activeTask != null) {
      _newChat();
    }
    await Future<void>.delayed(Duration.zero);
    if (mounted) {
      _composerFocus.requestFocus();
    }
  }

  void _newChat() {
    setState(() {
      _activeTask = null;
      _activeSessionId = null;
      _segment = 0;
      _title = '新会话';
      _titleCtl.text = _title;
      _titleEditing = false;
      _clearSessionFileState();
    });
  }

  // ---------------------------------------------------------------- 标题

  /// 从会话列表（唯一数据源）取某会话的归一标题；节点不存在返回 null。
  String? _titleFromSessions(String id) {
    for (final SessionNode node in _sessions) {
      if (node.sessionId == id) {
        return normalizeSessionTitle(node.title);
      }
    }
    return null;
  }

  /// 把指定会话的标题同时写入列表节点与顶部标题（唯一来源 `_sessions`）。
  void _setSessionTitleLocally(String id, String title) {
    final String canonical = normalizeSessionTitle(title);
    _sessions = _sessions
        .map(
          (SessionNode node) =>
              node.sessionId == id ? node.copyWith(title: canonical) : node,
        )
        .toList();
    if (_activeSessionId == id) {
      _title = canonical;
      _titleCtl.text = canonical;
    }
  }

  /// 列表/远端刷新后把当前会话顶部标题重新投影为 `_sessions` 里的 title，
  /// 避免列表已更新而顶部仍停留旧值；编辑中不打断用户输入。
  void _syncActiveTitleFromSessions() {
    if (_titleEditing) {
      return;
    }
    final String? id = _activeSessionId;
    if (id == null) {
      return;
    }
    final String? title = _titleFromSessions(id);
    if (title == null) {
      return;
    }
    if (_title != title) {
      _title = title;
      _titleCtl.text = title;
    }
  }

  void _startTitleEdit() {
    final String? id = _activeSessionId;
    final String current = id == null
        ? normalizeSessionTitle(_title)
        : (_titleFromSessions(id) ?? normalizeSessionTitle(_title));
    _title = current;
    _titleCtl.text = current;
    _titleCtl.selection = TextSelection(
      baseOffset: 0,
      extentOffset: _titleCtl.text.length,
    );
    setState(() => _titleEditing = true);
  }

  /// Esc：放弃这次改名，回到原标题。
  void _cancelTitleEdit() {
    if (!_titleEditing) {
      return;
    }
    setState(() {
      _titleEditing = false;
      _titleCtl.text = _title;
    });
  }

  /// 提交改名：空串回落到「新会话」；先本地同步列表与顶部标题，
  /// 服务端会话再 PATCH 一次标题，成功以服务端返回值为准，失败回滚并提示。
  void _commitTitle() {
    if (!_titleEditing) {
      return;
    }
    final String next = normalizeSessionTitle(_titleCtl.text);
    final String? id = _activeSessionId;
    final String previousTitle = id == null
        ? normalizeSessionTitle(_title)
        : (_titleFromSessions(id) ?? normalizeSessionTitle(_title));
    final bool hasNode =
        id != null && _sessions.any((SessionNode n) => n.sessionId == id);
    setState(() {
      _title = next;
      _titleCtl.text = next;
      _titleEditing = false;
      if (id != null && hasNode) {
        _setSessionTitleLocally(id, next);
      }
    });
    if (id == null) {
      return;
    }
    if (hasNode) {
      _persistTree();
    }
    if (_serverTree && _hasSessionApi) {
      final int seq = (_titlePushSeq[id] ?? 0) + 1;
      _titlePushSeq[id] = seq;
      _pushSessionTitle(id, next, previousTitle, seq);
    }
  }

  Future<void> _pushSessionTitle(
    String id,
    String title,
    String previousTitle,
    int seq,
  ) async {
    try {
      final SessionNode updated = await widget.client.updateSession(
        id,
        title: title,
      );
      if (!mounted || _titlePushSeq[id] != seq) {
        return;
      }
      final String serverTitle = updated.title.trim();
      final String canonical = normalizeSessionTitle(
        serverTitle.isEmpty ? title : serverTitle,
      );
      // 以服务端返回行同步左栏列表与顶部标题（同一会话标题只有一份状态）
      setState(() {
        _setSessionTitleLocally(id, canonical);
      });
      await _persistTree();
    } catch (e) {
      if (!mounted || _titlePushSeq[id] != seq) {
        return;
      }
      // 失败回滚列表与顶部标题，不保留假更新，并给出可重试提示
      setState(() {
        _setSessionTitleLocally(id, previousTitle);
      });
      await _persistTree();
      final String message = e is ApiException ? e.message : '$e';
      _toastRetry('改名同步失败：$message', _loadSessions);
    }
  }

  // ---------------------------------------------------------------- 入口

  void _toast(String message) {
    if (!mounted) {
      return;
    }
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(message)));
  }

  // ---------------------------------------------------------------- 数据

  DeviceInfo? get _currentDevice {
    if (_isDirectChat) {
      return null;
    }
    final String? id = _selectedDeviceId;
    if (id == null) {
      return null;
    }
    for (final DeviceInfo device in _devices) {
      if (device.deviceId == id) {
        return device;
      }
    }
    return null;
  }

  /// 当前选中的是不是「对话」直连（哨兵 [kDirectChatDeviceId]）。
  bool get _isDirectChat => _selectedDeviceId == kDirectChatDeviceId;

  Future<void> _loadAll() async {
    await _loadTree();
    // 先取账号身份（失败也会绑定 token 级本地范围），再拉会话列表并合并置顶覆盖。
    await _loadProfile();
    await _loadSessions();
    await Future.wait<void>([
      _loadDevices(),
      _loadTasks(),
      _loadModels(),
      _loadReasoning(),
      _loadAppPrefs(),
    ]);
  }

  Future<void> _ensurePinScope() async {
    if (_pinScope == null) {
      await _bindPinScope();
    }
  }

  /// 绑定当前登录用户/租户的本地置顶存储范围；profile 不可用时回落
  /// 「上次该 token 对应的账号范围」或 token 指纹范围，仍按登录态隔离。
  Future<void> _bindPinScope({AccountProfile? profile}) async {
    final String? token = widget.client.token;
    if (token == null || token.isEmpty) {
      _pinScope = null;
      _pinOverrides = <String, bool>{};
      return;
    }
    final AccountProfile? current = profile ?? _profile;
    String scope;
    if (current != null && current.userId.trim().isNotEmpty) {
      scope = SessionPinStore.scopeForProfile(current);
      await _pinStore.saveScopeForToken(token, scope);
    } else {
      scope =
          await _pinStore.loadScopeForToken(token) ??
          SessionPinStore.tokenScope(token);
    }
    if (scope == _pinScope) {
      return;
    }
    final String? previousScope = _pinScope;
    final Map<String, bool> previousOverrides = _pinOverrides;
    final Map<String, bool> loaded = await _pinStore.loadOverrides(scope);
    // 首次身份尚未取到时的 token 级暂存，在 profile 到达后并入真实账号范围。
    if (previousScope != null &&
        previousScope.startsWith('token:') &&
        previousOverrides.isNotEmpty) {
      previousOverrides.forEach((String id, bool pinned) {
        loaded.putIfAbsent(id, () => pinned);
      });
    }
    _pinScope = scope;
    _pinOverrides = loaded;
    await _pinStore.saveOverrides(scope, loaded);
  }

  Future<void> _persistPinOverrides() async {
    final String? scope = _pinScope;
    if (scope == null) {
      return;
    }
    await _pinStore.saveOverrides(scope, _pinOverrides);
  }

  Future<void> _removePinnedIds(Iterable<String> ids) async {
    final Set<String> targets = ids.toSet();
    if (targets.isEmpty) {
      return;
    }
    final Map<String, bool> next = Map<String, bool>.of(_pinOverrides)
      ..removeWhere((String id, bool _) => targets.contains(id));
    if (next.length == _pinOverrides.length) {
      return;
    }
    _pinOverrides = next;
    await _persistPinOverrides();
  }

  /// 把本地置顶覆盖合并进本地缓存树（启动首帧即可恢复置顶状态）。
  Future<void> _applyLocalPinsToCachedTree() async {
    if (widget.client.token == null) {
      return;
    }
    final SessionPinMergeResult stored = mergeSessionPins(
      _storedSessions,
      _pinOverrides,
      pruneMissing: false,
      seedFromPinned: false,
    );
    _pinOverrides = Map<String, bool>.of(stored.overrides);
    if (!mounted) {
      return;
    }
    setState(() {
      _storedSessions = stored.nodes;
      if (_serverTree) {
        final SessionPinMergeResult live = mergeSessionPins(
          _sessions,
          _pinOverrides,
          pruneMissing: false,
          seedFromPinned: false,
        );
        _pinOverrides = Map<String, bool>.of(live.overrides);
        _sessions = assembleSessionTree(live.nodes);
        _refreshRemoteOwner();
      } else {
        _syncSessions();
      }
    });
    await _persistPinOverrides();
  }

  /// 账号 store 更新（启动/恢复/30 秒轮询/本端上传删除）统一落到页面状态。
  void _onProfileStoreChanged() {
    if (!mounted) return;
    final AccountProfile? next = _profileStore.profile;
    final AccountProfile? prev = _profile;
    final bool listChanged =
        next?.avatarUrl != prev?.avatarUrl ||
        next?.displayName != prev?.displayName ||
        next?.userId != prev?.userId ||
        next?.deptId != prev?.deptId ||
        next?.deptName != prev?.deptName;
    if (!listChanged) return;
    final bool identityChanged =
        next?.userId != prev?.userId ||
        next?.deptId != prev?.deptId ||
        next?.raw['tenant_id'] != prev?.raw['tenant_id'];
    setState(() => _profile = next);
    if (next != null && identityChanged) {
      unawaited(
        _bindPinScope(profile: next).then((_) {
          if (mounted) {
            return _applyLocalPinsToCachedTree();
          }
        }),
      );
    }
  }

  /// 当前账号资料：有登录 token 时走 `GET /api/v1/auth/me`，未登录不打接口。
  /// 启动先读本地缓存秒显，再由共享 store 强制刷新覆盖（缓存不遮蔽真相）。
  Future<void> _loadProfile() async {
    final String? token = widget.client.token;
    if (token == null || token.isEmpty) {
      await _bindPinScope();
      if (mounted) {
        setState(() {
          _profile = null;
        });
      }
      return;
    }
    await _profileStore.preloadCache();
    final AccountProfile? me = await _profileStore.start();
    if (!mounted) return;
    if (me != null) {
      setState(() => _profile = me);
      await _bindPinScope(profile: me);
      await _applyLocalPinsToCachedTree();
    } else {
      await _bindPinScope();
      if (!mounted) return;
      setState(() {
        _profile = null;
      });
      await _applyLocalPinsToCachedTree();
    }
  }

  /// 拉取服务端字号偏好，让外观设置启动即生效。
  Future<void> _loadAppPrefs() async {
    final String? token = widget.client.token;
    if (token == null || token.isEmpty) {
      return;
    }
    try {
      final UserPrefs prefs = await widget.client.fetchPrefs();
      AppTextScale.apply(prefs.fontSize);
    } catch (_) {
      // 偏好接口异常不阻塞主页面，设置页内会显示真实错误与重试
    }
  }

  /// 拉服务端会话列表（`GET /api/v1/sessions`）并组装两级树。
  ///
  /// 失败或断网时回落本地 `session_tree_v1` 缓存，页面不崩，给出可重试提示；
  /// 网络恢复后下拉刷新或点提示里的重试即可再拉。
  Future<void> _loadSessions() async {
    if (widget.client.token == null) {
      // 没有登录态就不打接口，直接用本地缓存（首启未登录时也只到这里）
      return;
    }
    if (_pinScope == null) {
      await _bindPinScope();
    }
    try {
      final List<SessionNode> remote = await widget.client.fetchSessions();
      final SessionPinMergeResult merged = mergeSessionPins(
        remote,
        _pinOverrides,
        pruneMissing: true,
      );
      _pinOverrides = Map<String, bool>.of(merged.overrides);
      await _persistPinOverrides();
      if (!mounted) {
        return;
      }
      setState(() {
        _serverTree = true;
        _sessions = assembleSessionTree(merged.nodes);
        // 顶部标题与左栏列表读同一份 `_sessions[].title`；远端改名/自动生成标题刷新后同步
        _syncActiveTitleFromSessions();
        _refreshRemoteOwner();
      });
      _storedSessions = _sessions;
      await _treeStore.save(_sessions);
    } on ApiException catch (e) {
      if (!mounted) {
        return;
      }
      final List<SessionNode> cached = await _treeStore.load();
      final SessionPinMergeResult merged = mergeSessionPins(
        cached,
        _pinOverrides,
        pruneMissing: false,
        seedFromPinned: false,
      );
      _pinOverrides = Map<String, bool>.of(merged.overrides);
      await _persistPinOverrides();
      if (!mounted) {
        return;
      }
      setState(() {
        _serverTree = false;
        _storedSessions = merged.nodes;
        _sessions = assembleSessionTree(merged.nodes);
        _syncActiveTitleFromSessions();
      });
      _toastRetry('会话列表拉取失败：${e.message}', _loadSessions);
    }
  }

  /// 带重试按钮的提示（只弹 SnackBar，不加页面元素）。
  void _toastRetry(String message, Future<void> Function() retry) {
    if (!mounted) {
      return;
    }
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(message),
          action: SnackBarAction(
            label: '重试',
            onPressed: () {
              retry();
            },
          ),
        ),
      );
  }

  /// 读取本地会话树与折叠状态。
  Future<void> _loadTree() async {
    final List<SessionNode> nodes = await _treeStore.load();
    final Set<String> folded = await _treeStore.loadCollapsed();
    if (!mounted) {
      return;
    }
    setState(() {
      _storedSessions = nodes;
      _collapsed = folded;
      _syncSessions();
    });
  }

  /// 合并「本地会话树」与「服务端任务」：任务在会话树里有节点就沿用父级，
  /// 没有就按任务生成一个主会话节点。服务端会话接口就绪后以服务端为准，
  /// 这条本地合并只在回落缓存时生效。
  void _syncSessions() {
    if (_serverTree) {
      return;
    }
    final List<SessionNode> merged = <SessionNode>[];
    final Set<String> used = <String>{};
    for (final SessionNode node in _storedSessions) {
      TaskRecord? task;
      for (final TaskRecord t in _tasks) {
        if (t.taskId == node.sessionId || t.sessionId == node.sessionId) {
          task = t;
          break;
        }
      }
      merged.add(
        task == null
            ? node
            : node.copyWith(
                // 标题只认会话节点自己的 title，不再用任务 instruction 覆盖，
                // 否则离线/回放时左栏标题会变成首条用户指令，与顶部标题分裂。
                status: _sessionStatus(node.sessionId, task),
                updatedAt: task.createdAt ?? node.updatedAt,
              ),
      );
      used.add(node.sessionId);
    }
    for (final TaskRecord task in _tasks) {
      if (used.contains(task.taskId)) {
        continue;
      }
      final bool sameSession = _storedSessions.any(
        (SessionNode n) => n.sessionId == task.sessionId,
      );
      if (sameSession) {
        continue;
      }
      merged.add(
        SessionNode(
          sessionId: task.taskId,
          title: normalizeSessionTitle(task.instruction ?? task.taskId),
          status: _sessionStatus(task.taskId, task),
          updatedAt: task.createdAt,
        ),
      );
      used.add(task.taskId);
    }
    _sessions = merged;
    _syncActiveTitleFromSessions();
    _refreshRemoteOwner();
  }

  /// 另一端在生成：会话 running 且 generation_owner 不是本端（`app`）。
  void _refreshRemoteOwner() {
    String? owner;
    final String? sid = _activeSessionId;
    if (sid != null) {
      for (final SessionNode node in _sessions) {
        if (node.sessionId == sid) {
          if (node.status == 'running' &&
              node.generationOwner != null &&
              node.generationOwner != 'app') {
            owner = node.generationOwner;
          }
          break;
        }
      }
    }
    _remoteOwner = owner;
  }

  /// 会话状态：以该会话自己的事件流为第一依据（多会话各自独立），
  /// 刚被主动停止 / 流重连耗尽置 failed 的会话先落到已完成，不看还没刷新的任务列表。
  String _sessionStatus(String sessionId, TaskRecord? task) {
    if (_hub.isRunning(sessionId)) {
      return 'running';
    }
    final String? hubStatus = _hub.statusOf(sessionId);
    if (hubStatus == 'canceled' || hubStatus == 'failed') {
      return 'done';
    }
    if (task != null && _isRunningStatus(task.status)) {
      return 'running';
    }
    return 'done';
  }

  /// 落盘：只写本地会话树，不改服务端任务。
  Future<void> _persistTree() async {
    _storedSessions = _sessions;
    await _treeStore.save(_sessions);
    await _treeStore.saveCollapsed(_collapsed);
  }

  /// 折叠 / 展开某个主会话（只动本地状态）。
  void _toggleSession(String id) {
    setState(() {
      if (_collapsed.contains(id)) {
        _collapsed.remove(id);
      } else {
        _collapsed.add(id);
      }
    });
    _treeStore.saveCollapsed(_collapsed);
  }

  /// 有没有可用的会话接口：没有登录态就不硬打接口，只走本地。
  bool get _hasSessionApi => widget.client.token != null;

  /// 新建主会话：`POST /api/v1/sessions`（parent_id 为空），成功后置为当前会话。
  ///
  /// 铅笔与抽屉「新建会话」共用这条路径：必须先从服务端拿到真实 session_id，
  /// 再插入列表顶部、选中它、清空输入区并把焦点落到输入框；
  /// 失败时保留原会话与输入内容并给出可重试提示，不落本地假 ID。
  Future<void> _startNewSession() async {
    if (_creatingSession) {
      return;
    }
    if (!_hasSessionApi) {
      _toast('新建会话失败：请先登录');
      return;
    }
    _creatingSession = true;
    try {
      final String? device = _isDirectChat ? null : _selectedDeviceId;
      final SessionNode created = await widget.client.createSession(
        title: '新会话',
        deviceId: device,
      );
      if (!mounted) {
        return;
      }
      if (created.sessionId.trim().isEmpty) {
        throw ApiException('新建会话响应缺少 session_id');
      }
      setState(() {
        _serverTree = true;
        _sessions = assembleSessionTree(<SessionNode>[
          created,
          ..._sessions.where(
            (SessionNode n) => n.sessionId != created.sessionId,
          ),
        ]);
        _activeTask = null;
        _activeSessionId = created.sessionId;
        _title = normalizeSessionTitle(created.title);
        _titleCtl.text = _title;
        _titleEditing = false;
        _segment = 0;
        _composer.clear();
      });
      _storedSessions = _sessions;
      await _treeStore.save(_sessions);
      _switchActiveSessionFiles(created.sessionId);
      await _focusComposer();
    } on ApiException catch (e) {
      _toastRetry('新建会话失败：${e.message}', _startNewSession);
    } catch (e) {
      _toastRetry('新建会话失败：$e', _startNewSession);
    } finally {
      _creatingSession = false;
    }
  }

  Future<void> _focusComposer() async {
    if (!mounted) {
      return;
    }
    await Future<void>.delayed(Duration.zero);
    if (mounted) {
      _composerFocus.requestFocus();
      // 键盘弹起时也贴底
      _jumpToBottom();
    }
  }

  bool _isLocalChatId(String id) => id.startsWith('local-');

  String _nextLocalId(String role) {
    _localMsgSeq += 1;
    return 'local-$role-${DateTime.now().microsecondsSinceEpoch}-$_localMsgSeq';
  }

  static bool _sameChatText(String a, String b) {
    final String x = a.trim();
    final String y = b.trim();
    if (x == y) {
      return true;
    }
    final String xn = x.replaceAll(RegExp(r'\s+'), '');
    final String yn = y.replaceAll(RegExp(r'\s+'), '');
    if (xn.isEmpty || yn.isEmpty) {
      return false;
    }
    if (xn == yn) {
      return true;
    }
    // 服务端可能截断/补全少量尾部，长文本按前缀包含归并，短文本不做模糊匹配。
    return xn.length >= 20 &&
        yn.length >= 20 &&
        (xn.startsWith(yn) || yn.startsWith(xn));
  }

  /// 带技能/插件上下文的用户消息：服务端落库正文含固定前后缀，
  /// 本端气泡仍显示原文，回流归并时按「包含原文且带上下文标记」识别为同一条。
  static bool _isComposedUserEcho(String localText, String incomingText) {
    final String original = localText.trim();
    if (original.isEmpty || !incomingText.contains(original)) {
      return false;
    }
    return incomingText.contains('[使用技能：') || incomingText.contains('[使用插件：');
  }

  /// 增量拉对话消息：`since` 取本会话最后一条 message_id，按 id 去重追加。
  ///
  /// 服务端没有这个接口时（404）本次静默返回，不弹错、不影响任务链路。
  Future<void> _pollChat({bool force = false}) async {
    if (_chatStreaming && !force) {
      return;
    }
    final String? sessionId = _activeSessionId;
    if (sessionId == null || sessionId.isEmpty || !_hasSessionApi) {
      return;
    }
    final List<ChatMessage> known = _chat[sessionId] ?? const <ChatMessage>[];
    // 增量游标只认服务端 message_id：本地 `local-` 占位传给服务端会被当未知游标，
    // 进而回全量、导致整段历史重复。
    String? since;
    for (int i = known.length - 1; i >= 0; i--) {
      if (!_isLocalChatId(known[i].messageId)) {
        since = known[i].messageId;
        break;
      }
    }
    try {
      final List<ChatMessage> incoming = await widget.client.fetchChatMessages(
        sessionId: sessionId,
        since: since,
      );
      if (!mounted || incoming.isEmpty) {
        return;
      }
      final List<ChatMessage> bucket = List<ChatMessage>.from(
        _chat[sessionId] ?? const <ChatMessage>[],
      );
      bool appended = false;
      for (final ChatMessage m in incoming) {
        if (!_seenMessageIds.add(m.messageId)) {
          continue;
        }
        // 服务端落库回流：同角色同句的本端本地占位让位给服务端行（换服务端 id，
        // 正文取更长的一份），避免同一句回复画两遍。
        final int twin = bucket.indexWhere(
          (ChatMessage local) =>
              _isLocalChatId(local.messageId) &&
              local.role == m.role &&
              (_sameChatText(local.text, m.text) ||
                  (m.role == 'user' &&
                      _isComposedUserEcho(local.text, m.text))),
        );
        if (twin >= 0) {
          final ChatMessage local = bucket[twin];
          if (m.text.length >= local.text.length) {
            bucket[twin] = m;
          } else {
            bucket[twin] = ChatMessage(
              messageId: m.messageId,
              sessionId: m.sessionId,
              role: m.role,
              text: local.text,
              createdAt: m.createdAt,
              deviceId: m.deviceId,
            );
          }
          appended = true;
        } else {
          bucket.add(m);
          appended = true;
        }
        // 另一端接着发：本端停止跟随旧的流，提示已由另一台设备接管
        if (m.isRemoteUser('app') && _activeTask != null) {
          _toast('已在另一台设备继续此会话');
          _stopActiveTask();
        }
      }
      if (!appended) {
        return;
      }
      setState(() => _chat[sessionId] = bucket);
      _afterContent();
    } on ApiException catch (e) {
      // 接口未就绪（404）：保持现有条目，不白屏也不打断轮询。
      if (e.statusCode == 404) {
        return;
      }
      // 其它错误（断网 / 超时 / 5xx / 401）不再完全静默：低频打到调试日志，
      // 同一错误 30 秒最多一条，避免 5 秒轮询把日志刷爆。
      final String msg = e.statusCode == null
          ? e.message
          : 'HTTP ${e.statusCode} ${e.message}';
      final DateTime now = DateTime.now();
      final DateTime? last = _chatPollErrorLoggedAt;
      final bool same = msg == _chatPollErrorLoggedMessage;
      if (!same ||
          last == null ||
          now.difference(last) >= const Duration(seconds: 30)) {
        _chatPollErrorLoggedMessage = msg;
        _chatPollErrorLoggedAt = now;
        debugPrint('[pollChat] 拉取对话消息失败 session=$sessionId：$msg');
      }
    }
  }

  /// 新建子会话：`POST /api/v1/sessions`，parent_id 填主会话 id，
  /// workspace_id 继承父会话；收起抽屉并聚焦输入框。
  Future<void> _newSubSession(String parentId) async {
    SessionNode? parent;
    for (final SessionNode node in _sessions) {
      if (node.sessionId == parentId) {
        parent = node;
        break;
      }
    }
    final String? workspace = parent == null
        ? null
        : effectiveWorkspaceId(parent, _sessions);
    if (!_hasSessionApi) {
      await _newLocalChild(parentId);
      return;
    }
    try {
      final SessionNode created = await widget.client.createSession(
        title: '新会话',
        parentId: parentId,
        workspaceId: workspace,
        deviceId: _isDirectChat ? null : _selectedDeviceId,
      );
      if (!mounted) {
        return;
      }
      setState(() {
        _serverTree = true;
        _sessions = assembleSessionTree(<SessionNode>[..._sessions, created]);
        _activeTask = null;
        _activeSessionId = created.sessionId;
        _title = normalizeSessionTitle(created.title);
        _titleCtl.text = _title;
        _titleEditing = false;
        _collapsed.remove(parentId);
      });
      _storedSessions = _sessions;
      await _treeStore.save(_sessions);
      _switchActiveSessionFiles(created.sessionId);
      await _focusComposer();
    } on ApiException catch (e) {
      // 断网也别让加号失灵：先建在本地，网络恢复后刷新以服务端为准
      await _newLocalChild(parentId);
      _toastRetry('新建子会话失败，已先建在本地：${e.message}', _loadSessions);
    }
  }

  /// 本地新建子会话（无接口 / 接口失败时的回落路径）。
  Future<void> _newLocalChild(String parentId) async {
    final String id = 's-${DateTime.now().millisecondsSinceEpoch}';
    final SessionNode child = SessionNode(
      sessionId: id,
      parentId: parentId,
      title: '新会话',
      status: 'running',
      updatedAt: DateTime.now().toIso8601String(),
    );
    setState(() {
      _sessions = assembleSessionTree(<SessionNode>[..._sessions, child]);
      _activeTask = null;
      _activeSessionId = id;
      _title = normalizeSessionTitle(child.title);
      _titleCtl.text = _title;
      _titleEditing = false;
      _collapsed.remove(parentId);
    });
    await _persistTree();
    _switchActiveSessionFiles(id);
    await _focusComposer();
  }

  /// 子会话提升为主会话：`PATCH /api/v1/sessions/{id}`，parent_id 置空。
  Future<void> _promoteSession(String id) async {
    if (!_hasSessionApi) {
      await _promoteLocal(id);
      return;
    }
    try {
      final SessionNode updated = await widget.client.updateSession(
        id,
        clearParent: true,
      );
      if (!mounted) {
        return;
      }
      setState(() {
        _sessions = assembleSessionTree(
          _sessions.map((SessionNode node) {
            if (node.sessionId != id) {
              return node;
            }
            return node.copyWith(
              clearParent: true,
              workspaceId: updated.workspaceId ?? node.workspaceId,
              status: updated.status,
              title: normalizeSessionTitle(updated.title),
            );
          }).toList(),
        );
        _collapsed.remove(id);
        _syncActiveTitleFromSessions();
      });
      await _persistTree();
    } on ApiException catch (e) {
      await _promoteLocal(id);
      _toastRetry('提升失败，已先改本地：${e.message}', _loadSessions);
    }
  }

  /// 本地提升（无接口 / 接口失败时的回落路径）。
  Future<void> _promoteLocal(String id) async {
    setState(() {
      _sessions = assembleSessionTree(
        _sessions.map((SessionNode node) {
          if (node.sessionId != id || !node.isChild) {
            return node;
          }
          return node.copyWith(
            clearParent: true,
            workspaceId: node.workspaceId ?? 'ws-$id',
            status: node.status,
          );
        }).toList(),
      );
      _collapsed.remove(id);
    });
    await _persistTree();
  }

  /// 删除会话（沿用既有 `DELETE /api/v1/sessions/{id}`）：服务端级联子会话，
  /// 本地按删除处理（父与子一起移出列表，缓存同步）。
  Future<void> _archiveSession(String id) async {
    if (_hasSessionApi) {
      try {
        await widget.client.archiveSession(id);
      } on ApiException catch (e) {
        // 删除动作接口没成功就不在界面上假装删掉了
        _toastRetry('删除失败：${e.message}', _loadSessions);
        return;
      }
    }
    if (!mounted) {
      return;
    }
    final Set<String> gone = _goneWithChildren(id);
    _removeSessionLocally(id);
    await _removePinnedIds(gone);
    await _persistTree();
    _toast('已删除');
  }

  Set<String> _goneWithChildren(String id) => <String>{
    id,
    for (final SessionNode n in _sessions)
      if (n.parentId == id) n.sessionId,
  };

  void _removeSessionLocally(String id) {
    final Set<String> gone = _goneWithChildren(id);
    setState(() {
      _sessions = _sessions
          .where((SessionNode n) => !gone.contains(n.sessionId))
          .toList();
      _collapsed.removeAll(gone);
      if (gone.contains(_activeSessionId)) {
        _activeTask = null;
        _activeSessionId = null;
        _title = '新会话';
        _titleCtl.text = _title;
        _titleEditing = false;
        _clearSessionFileState();
      }
    });
  }

  /// 打开某个会话：有任务就进任务视图，没有任务就进空白新会话。
  void _selectSession(String id) {
    SessionNode? node;
    for (final SessionNode candidate in _sessions) {
      if (candidate.sessionId == id) {
        node = candidate;
        break;
      }
    }
    setState(() {
      _activeSessionId = id;
      _title = normalizeSessionTitle(node?.title ?? '新会话');
      _titleCtl.text = _title;
      _titleEditing = false;
      // 切会话：跟随状态重置为跟随
      _follow = true;
      _pendingNew = 0;
    });
    // 打开会话即回放该会话的历史（只回放它自己的任务，父子与兄弟不串台）
    _loadHistory(id);
    // 切换会话必须重新拉取本会话文件，绝不沿用上一会话标签/缓存。
    _switchActiveSessionFiles(id);
  }

  Future<void> _loadDevices() async {
    setState(() {
      _devicesError = null;
    });
    try {
      final List<DeviceInfo> devices = await widget.client.fetchDevices();
      final String? saved = await _prefs.load();
      if (!mounted) {
        return;
      }
      String? selected = saved;
      final bool exists =
          selected == kDirectChatDeviceId ||
          devices.any((d) => d.deviceId == selected);
      if (!exists) {
        selected = _firstOnlineId(devices);
        if (selected != null) {
          await _prefs.save(selected);
        }
      }
      if (!mounted) {
        return;
      }
      setState(() {
        _devices = devices;
        _selectedDeviceId = selected;
      });
    } on ApiException catch (e) {
      if (mounted) {
        setState(() {
          _devicesError = e.message;
        });
      }
    } catch (e) {
      if (mounted) {
        setState(() {
          _devicesError = '加载设备失败：$e';
        });
      }
    }
  }

  // ---------------------------------------------------------------- 模型

  /// 当前会话该用的模型 id：该会话选过就用选的，否则用服务端默认。
  String get _activeModelId =>
      _modelBySession[_activeSessionId ?? 'default'] ?? _defaultModelId;

  /// 胶囊上显示的模型（清单里找不到就显示默认档的名字）。
  ModelOption get _activeModel {
    final String id = _activeModelId;
    for (final ModelOption m in _models) {
      if (m.id == id) {
        return m;
      }
    }
    for (final ModelOption m in _models) {
      if (m.id == _defaultModelId) {
        return m;
      }
    }
    return _models.isEmpty ? kBuiltinModels.first : _models.first;
  }

  /// 拉模型清单：404 / 超时 / 断网都回落内置三档，不报错不白屏。
  Future<void> _loadModels() async {
    Map<String, String> saved = <String, String>{};
    try {
      saved = await _modelPrefs.loadAll();
    } catch (_) {
      saved = <String, String>{};
    }
    List<ModelOption> remote = const <ModelOption>[];
    try {
      remote = await widget.client.fetchModels();
    } on ApiException {
      remote = const <ModelOption>[];
    } catch (_) {
      remote = const <ModelOption>[];
    }
    final List<ModelOption> list = remote.isEmpty ? kBuiltinModels : remote;
    String fallbackDefault = kBuiltinDefaultModelId;
    for (final ModelOption m in list) {
      if (m.isDefault) {
        fallbackDefault = m.id;
        break;
      }
    }
    final bool defaultExists = list.any(
      (ModelOption m) => m.id == fallbackDefault,
    );
    if (!mounted) {
      return;
    }
    setState(() {
      _models = list;
      _defaultModelId = defaultExists
          ? fallbackDefault
          : (list.isEmpty ? kBuiltinDefaultModelId : list.first.id);
      _modelBySession = saved;
    });
  }

  void _openModelSheet() {
    _closeDevicePopover();
    setState(() {
      _reasoningSheetOpen = false;
      _entrySheet = null;
      _menuSessionId = null;
      _overflowOpen = false;
      _modelSheetOpen = true;
    });
  }

  void _closeModelSheet() {
    if (!_modelSheetOpen) {
      return;
    }
    setState(() => _modelSheetOpen = false);
  }

  /// 点选模型：更新胶囊 → 按会话写进 `repace_model_v1` → 关浮层。
  Future<void> _chooseModel(ModelOption model) async {
    final String sessionId = _activeSessionId ?? 'default';
    setState(() {
      _modelBySession = <String, String>{
        ..._modelBySession,
        sessionId: model.id,
      };
      _modelSheetOpen = false;
    });
    try {
      await _modelPrefs.saveAll(_modelBySession);
    } catch (_) {
      // 存不下来也不挡使用：本次会话内仍然生效
    }
  }

  // ---------------------------------------------------------------- 推理强度

  /// 当前会话的推理强度：该会话选过就用选的，否则默认「中」。
  ReasoningLevel get _activeReasoningLevel =>
      ReasoningLevel.parse(_reasoningBySession[_activeSessionId ?? 'default']);

  /// 读本地推理强度偏好（`repace_reasoning_v1`）；失败回落空表即全部默认中。
  Future<void> _loadReasoning() async {
    Map<String, String> saved;
    try {
      saved = await _reasoningPrefs.loadAll();
    } catch (_) {
      saved = <String, String>{};
    }
    if (!mounted) {
      return;
    }
    setState(() {
      _reasoningBySession = saved;
    });
  }

  void _openReasoningSheet() {
    _closeDevicePopover();
    setState(() {
      _modelSheetOpen = false;
      _entrySheet = null;
      _menuSessionId = null;
      _overflowOpen = false;
      _reasoningSheetOpen = true;
    });
  }

  void _closeReasoningSheet() {
    if (!_reasoningSheetOpen) {
      return;
    }
    setState(() => _reasoningSheetOpen = false);
  }

  /// 点选推理强度：更新胶囊 → 按会话写进 `repace_reasoning_v1` → 关浮层。
  Future<void> _chooseReasoning(ReasoningLevel level) async {
    final String sessionId = _activeSessionId ?? 'default';
    setState(() {
      _reasoningBySession = <String, String>{
        ..._reasoningBySession,
        sessionId: level.wire,
      };
      _reasoningSheetOpen = false;
    });
    try {
      await _reasoningPrefs.saveAll(_reasoningBySession);
    } catch (_) {
      // 存不下来也不挡使用：本次会话内仍然生效
    }
  }

  /// 该会话回放用的条目：优先用已拉到的历史，其次退回当前活动任务。
  List<TaskRecord> _entriesOf(String? sessionId) {
    if (sessionId == null || sessionId.isEmpty) {
      return const <TaskRecord>[];
    }
    return _history[sessionId] ?? const <TaskRecord>[];
  }

  /// 任务是否属于该会话：真实接口看 session_id；
  /// 本地假数据模式里会话节点 id 就是任务 id，也要认。
  static bool _belongs(TaskRecord t, String sessionId) =>
      t.sessionId == sessionId || t.taskId == sessionId;

  /// 按 created_at 升序（缺时间的排最后，保持服务端给的相对顺序）。
  static List<TaskRecord> _ascending(List<TaskRecord> tasks) {
    final List<TaskRecord> ordered = List<TaskRecord>.of(tasks);
    final Map<String, int> index = <String, int>{
      for (int i = 0; i < ordered.length; i++) ordered[i].taskId: i,
    };
    ordered.sort((TaskRecord a, TaskRecord b) {
      final DateTime? ta = _parseTime(a.createdAt ?? a.startedAt);
      final DateTime? tb = _parseTime(b.createdAt ?? b.startedAt);
      if (ta == null && tb == null) {
        return index[a.taskId]!.compareTo(index[b.taskId]!);
      }
      if (ta == null) {
        return 1;
      }
      if (tb == null) {
        return -1;
      }
      final int byTime = ta.compareTo(tb);
      return byTime != 0
          ? byTime
          : index[a.taskId]!.compareTo(index[b.taskId]!);
    });
    return ordered;
  }

  /// 打开会话时回放历史：`GET /api/v1/tasks?session_id=<会话 id>`，
  /// 先清空再拉，避免上一个会话的条目串台；失败保留本地已有条目并给可重试提示。
  Future<void> _loadHistory(String sessionId) async {
    if (!mounted) {
      return;
    }
    // 只有「正在看的会话」才清空视图；旧会话迟到的重试不应动当前会话的条目。
    if (_activeSessionId == sessionId) {
      setState(() {
        // 切会话先清空视图，新会话的数据回来之前不显示别人家的条目
        _activeTask = null;
      });
    }
    try {
      final List<TaskRecord> raw = await widget.client.fetchTasks(
        sessionId: sessionId,
      );
      if (!mounted || _activeSessionId != sessionId) {
        return; // 已经切走了，别把迟到的结果盖到新会话上
      }
      final List<TaskRecord> ordered = _ascending(
        raw.where((TaskRecord t) => _belongs(t, sessionId)).toList(),
      );
      final Set<String> seen = <String>{};
      final List<TaskRecord> deduped = <TaskRecord>[
        for (final TaskRecord t in ordered)
          if (seen.add(t.taskId)) t,
      ];
      setState(() {
        _history[sessionId] = deduped;
        _activeTask = deduped.isEmpty ? null : deduped.last;
        _syncSessions();
      });
      final TaskRecord? last = deduped.isEmpty ? null : deduped.last;
      // 只有最新一条还在跑、且这条会话还没有订阅时才恢复订阅：
      // 回放本身不重发任务，也不去动正在跑的那条流
      if (last != null &&
          _isRunningStatus(last.status) &&
          _hub.streamOf(sessionId) == null) {
        _openStream(sessionId, last);
      }
      // 历史加载完成即到底（异步撑高后再补一次）
      _jumpToBottom();
      // 顺便拉一条增量消息，回放里也有别的端发的内容
      _pollChat();
    } on ApiException catch (e) {
      if (!mounted) {
        return;
      }
      final List<TaskRecord> cached =
          _history[sessionId] ?? const <TaskRecord>[];
      if (_activeSessionId == sessionId) {
        setState(() {
          // 断网不清空：本地已经有的条目继续显示，不白屏
          _activeTask = cached.isEmpty ? null : cached.last;
        });
      } else {
        // 已经切到别的会话：这次失败是旧会话迟到的结果，
        // 只保留旧会话自己的缓存，绝不回写到当前会话的视图（不串台）。
        _history[sessionId] = cached;
      }
      // 重试仍指向失败的那个会话（原会话），不跟当前活跃会话走。
      _toastRetry('会话历史加载失败：${e.message}', () => _loadHistory(sessionId));
    }
  }

  Future<void> _loadTasks() async {
    try {
      final List<TaskRecord> tasks = await widget.client.fetchTasks();
      if (!mounted) {
        return;
      }
      final TaskRecord? active = _activeTask;
      final TaskRecord? stillThere = active == null
          ? null
          : tasks.where((t) => t.taskId == active.taskId).firstOrNull;
      setState(() {
        _tasks = tasks;
        // 首页优先：列表加载完不自动跳进某个任务，点了会话才进对话页
        _activeTask = stillThere;
        _syncSessions();
      });
      // 断线重连后按会话恢复订阅：只补没在跑的那条，已完成的会话不再订阅
      final String? resumeSession = _activeSessionId;
      if (stillThere != null && resumeSession != null) {
        if (_hub.streamOf(resumeSession) == null &&
            _isRunningStatus(stillThere.status)) {
          _openStream(resumeSession, stillThere);
        }
      }
    } on ApiException catch (e) {
      _toast('加载任务失败：${e.message}');
    } catch (e) {
      _toast('加载任务失败：$e');
    }
  }

  void _selectTask(TaskRecord task, {String? sessionId}) {
    // 事件流按会话隔离：优先用调用方给的会话 id（抽屉节点），
    // 其次任务自带的 session_id，最后才退回任务 id。
    final String key = (sessionId != null && sessionId.trim().isNotEmpty)
        ? sessionId
        : (task.sessionId.trim().isEmpty ? task.taskId : task.sessionId);
    setState(() {
      _activeTask = task;
      _activeSessionId = key;
      // 顶部标题与左栏列表保持同一数据源：优先取会话节点 title，
      // 只有列表里确实还没有该会话节点时才回落任务指令。
      final String? nodeTitle = _titleFromSessions(key);
      _title = normalizeSessionTitle(
        nodeTitle ?? task.instruction ?? task.taskId,
      );
      _titleCtl.text = _title;
      _titleEditing = false;
    });
    // 点开任务也进它所属会话的历史视图；在跑的流不去打断
    if (_isRunningStatus(task.status) && _hub.streamOf(key) == null) {
      _openStream(key, task);
    }
    _loadHistory(key);
    _switchActiveSessionFiles(key);
  }

  /// 打开某条会话的事件流：已有订阅就复用，不打断别的会话正在跑的流。
  void _openStream(String sessionId, TaskRecord task) {
    if (!_isRunningStatus(task.status)) {
      _hub.markDone(sessionId, task.status == 'failed' ? 'failed' : 'done');
      return;
    }
    _hub.open(sessionId, task.taskId);
    setState(() {});
  }

  /// 已收尾的任务，避免 done / error 反复触发同一段收尾逻辑。
  final Set<String> _finalized = <String>{};

  /// 流事件入口：先刷新当前会话的回复区，再在 done / error 时收尾。
  void _onStreamEvent(String sessionId, TaskEvent event) {
    if (!mounted) {
      return;
    }
    setState(() {});
    // 流式每来一段文本就补一次贴底（只有跟随时才跟着动）
    if (sessionId == _activeSessionId) {
      _afterContent();
    }
    if (event.event == 'done' || event.event == 'error') {
      _finalizeTask(sessionId, event);
    }
  }

  /// 任务收尾：拉一次任务详情拿到真实结果，写入回复区，
  /// 并把该会话从进行中移到已完成（本地与服务端一起改）。
  Future<void> _finalizeTask(String sessionId, TaskEvent event) async {
    final String? taskId = _hub.streamOf(sessionId)?.taskId;
    if (taskId == null || !_finalized.add(taskId)) {
      return;
    }
    TaskRecord? fresh;
    try {
      fresh = await widget.client.fetchTask(taskId);
    } on ApiException {
      fresh = null; // 详情拿不到就退回事件里的状态，不静默停在 running
    }
    if (!mounted) {
      return;
    }
    setState(() {
      if (fresh != null) {
        // 收到 error（含流重连耗尽）但服务端详情里还停在 running：按失败收尾，
        // 否则发送键会一直是停止方块、抽屉一直挂在「进行中」。
        final TaskRecord rec =
            (event.event == 'error' && _isRunningStatus(fresh.status))
            ? _withStatus(fresh, 'failed')
            : fresh;
        _tasks = _tasks
            .map((TaskRecord t) => t.taskId == rec.taskId ? rec : t)
            .toList();
        _replaceInHistory(sessionId, rec);
        if (_activeTask?.taskId == rec.taskId) {
          _activeTask = rec;
        }
      } else {
        final String status = event.event == 'error' ? 'failed' : 'done';
        _tasks = _tasks
            .map(
              (TaskRecord t) => t.taskId == taskId ? _withStatus(t, status) : t,
            )
            .toList();
        final TaskRecord? active = _activeTask;
        if (active != null && active.taskId == taskId) {
          final TaskRecord next = _withStatus(active, status);
          _activeTask = next;
          _replaceInHistory(sessionId, next);
        }
      }
      _applySessionStatus(sessionId, 'done');
    });
    await _persistTree();
    await _pushSessionStatus(sessionId, 'done');
  }

  /// 用服务端终态替换回放里的同一条目（找不到就补到末尾）。
  void _replaceInHistory(String sessionId, TaskRecord rec) {
    final List<TaskRecord> current =
        _history[sessionId] ?? const <TaskRecord>[];
    final int at = current.indexWhere((TaskRecord t) => t.taskId == rec.taskId);
    final List<TaskRecord> next = List<TaskRecord>.of(current);
    if (at >= 0) {
      next[at] = rec;
    } else {
      next.add(rec);
    }
    _history[sessionId] = next;
  }

  TaskRecord _withStatus(TaskRecord t, String status) => TaskRecord(
    taskId: t.taskId,
    sessionId: t.sessionId,
    status: status,
    deviceId: t.deviceId,
    instruction: t.instruction,
    result: t.result,
    createdAt: t.createdAt,
    startedAt: t.startedAt,
    endedAt: t.endedAt ?? DateTime.now().toIso8601String(),
  );

  /// 改本会话在抽屉里的分组（running → 进行中，其它 → 已完成）。
  void _applySessionStatus(String sessionId, String status) {
    bool changed = false;
    _sessions = _sessions.map((SessionNode n) {
      if (n.sessionId != sessionId || n.status == status) {
        return n;
      }
      changed = true;
      return n.copyWith(status: status);
    }).toList();
    if (changed) {
      _storedSessions = _sessions;
    }
  }

  /// 会话状态同步到服务端；本地会话（没有服务端 id）或未登录时跳过。
  Future<void> _pushSessionStatus(String sessionId, String status) async {
    if (!_serverTree || !_hasSessionApi) {
      return;
    }
    try {
      await widget.client.updateSession(sessionId, status: status);
    } on ApiException catch (e) {
      _toastRetry('会话状态同步失败：${e.message}', _loadSessions);
    }
  }

  Future<void> _selectDevice(DeviceInfo device) async {
    await _prefs.save(device.deviceId);
    if (!mounted) {
      return;
    }
    setState(() => _selectedDeviceId = device.deviceId);
  }

  Future<void> _selectDirectChat() async {
    await _prefs.save(kDirectChatDeviceId);
    if (!mounted) {
      return;
    }
    setState(() => _selectedDeviceId = kDirectChatDeviceId);
  }

  void _toggleDevicePopover() {
    if (_chipEntry != null) {
      _closeDevicePopover();
      return;
    }
    if (_entrySheet != null ||
        _modelSheetOpen ||
        _reasoningSheetOpen ||
        _overflowOpen) {
      setState(() {
        _entrySheet = null;
        _modelSheetOpen = false;
        _reasoningSheetOpen = false;
        _overflowOpen = false;
      });
    }
    _openDevicePopover();
  }

  void _closeDevicePopover() {
    _chipEntry?.remove();
    _chipEntry = null;
  }

  /// 打开设备列表浮层：贴在 chip 正上方（PC `.chip-pop`），不再用底部 sheet。
  Future<void> _openDevicePopover() async {
    List<DeviceInfo> devices = _devices;
    String? error = _devicesError;
    if (devices.isEmpty) {
      try {
        devices = await widget.client.fetchDevices();
      } on ApiException catch (e) {
        error = e.message;
      } catch (e) {
        error = '$e';
      }
    }
    if (!mounted || _chipEntry != null) {
      return;
    }
    final OverlayEntry entry = OverlayEntry(
      builder: (BuildContext overlayContext) => Stack(
        children: [
          Positioned.fill(
            child: GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTap: _closeDevicePopover,
              child: const ColoredBox(color: Color(0x00000000)),
            ),
          ),
          CompositedTransformFollower(
            link: _deviceChipVisible ? _chipLink : _moreLink,
            showWhenUnlinked: false,
            targetAnchor: Alignment.topLeft,
            followerAnchor: Alignment.bottomLeft,
            offset: const Offset(0, -6),
            child: Material(
              color: Colors.transparent,
              child: DeviceChipPopover(
                devices: devices,
                selectedId: _selectedDeviceId,
                note: error ?? '还没有设备。先让 PC 端注册并保持连接。',
                onSelect: _onPickDevice,
                onSelectDirectChat: _onPickDirectChat,
              ),
            ),
          ),
        ],
      ),
    );
    _chipEntry = entry;
    Overlay.of(context, rootOverlay: true).insert(entry);
  }

  Future<void> _onPickDevice(DeviceInfo device) async {
    _closeDevicePopover();
    await _selectDevice(device);
  }

  Future<void> _onPickDirectChat() async {
    _closeDevicePopover();
    await _selectDirectChat();
  }

  /// 主按钮（发送）：普通消息走真实流式对话 `POST /api/v1/chat`，
  /// `/run ` 前缀仍走电脑任务（输入区不再显示执行次按钮，统一走主发送键）。
  /// 失败如实提示并恢复发送状态，绝不回退成派任务冒充回答。
  Future<void> _send() async {
    final String text = _composer.text.trim();
    if (text.isEmpty || _sending) {
      return;
    }
    final bool direct = _isDirectChat;
    final DeviceInfo? current = _currentDevice;
    if (text.startsWith('/run ')) {
      if (direct) {
        _toast('当前为对话模式，不能执行电脑任务；请先切换到真实电脑设备。');
        return;
      }
      if (current != null && !current.isOnline) {
        _toast('当前设备离线，先换一台在线设备');
        return;
      }
      if (current == null) {
        _toast('当前没有可用设备，请先选择在线设备');
        return;
      }
      await _runOnDevice(stripRunPrefix: true);
      return;
    }
    if (!direct) {
      if (current == null) {
        _toast('当前没有可用设备，请先选择在线设备');
        return;
      }
      if (!current.isOnline) {
        _toast('当前设备离线，先换一台在线设备');
        return;
      }
    }
    await _sendChat(text);
  }

  /// 流式对话前确保有真实 session_id：当前没有会话时按新建会话流程先建一个，
  /// 不落本地假 id，也不清空用户已输入的内容。
  Future<String?> _ensureSessionForSend() async {
    final String? active = _activeSessionId;
    if (active != null && active.isNotEmpty) {
      return active;
    }
    if (_creatingSession) {
      return null;
    }
    if (!_hasSessionApi) {
      _toastChatError('请先登录后使用对话');
      return null;
    }
    _creatingSession = true;
    try {
      final SessionNode created = await widget.client.createSession(
        title: '新会话',
        deviceId: _isDirectChat ? null : _selectedDeviceId,
      );
      if (!mounted) {
        return null;
      }
      if (created.sessionId.trim().isEmpty) {
        throw ApiException('新建会话响应缺少 session_id');
      }
      setState(() {
        _serverTree = true;
        _sessions = assembleSessionTree(<SessionNode>[
          created,
          ..._sessions.where(
            (SessionNode n) => n.sessionId != created.sessionId,
          ),
        ]);
        _activeTask = null;
        _activeSessionId = created.sessionId;
        _title = normalizeSessionTitle(created.title);
        _titleCtl.text = _title;
        _titleEditing = false;
        _segment = 0;
        _clearSessionFileState(clearSelected: false);
      });
      _storedSessions = _sessions;
      await _treeStore.save(_sessions);
      return created.sessionId;
    } on ApiException catch (e) {
      _toastChatError('新建会话失败：${e.message}');
      return null;
    } catch (e) {
      _toastChatError('新建会话失败：$e');
      return null;
    } finally {
      _creatingSession = false;
    }
  }

  /// 普通消息：把用户气泡与流式 assistant 回复接入 `_chat[sessionId]`，
  /// 流结束后调用一次 `_pollChat` 与服务端落库消息按 message_id 归并。
  List<DataObjectInfo> _pendingFilesForSend() =>
      List<DataObjectInfo>.from(_selectedFiles);

  void _restoreComposerDraft(
    String text,
    List<SkillInfo> skills,
    List<ConnectorInfo> connectors,
    List<DataObjectInfo> files,
  ) {
    _composer.text = text;
    _composer.selection = TextSelection.collapsed(offset: text.length);
    if (!mounted) {
      return;
    }
    setState(() {
      _selectedSkills = List<SkillInfo>.from(skills);
      _selectedConnectors = List<ConnectorInfo>.from(connectors);
      _selectedFiles = List<DataObjectInfo>.from(files);
    });
  }

  void _rollbackOptimisticMessages(
    String? sessionId,
    String? userLocalId,
    String? assistantLocalId,
  ) {
    if (sessionId == null || !mounted) {
      return;
    }
    final List<ChatMessage> list =
        List<ChatMessage>.from(_chat[sessionId] ?? const <ChatMessage>[])
          ..removeWhere(
            (ChatMessage m) =>
                m.messageId == userLocalId || m.messageId == assistantLocalId,
          );
    setState(() => _chat[sessionId] = list);
  }

  Future<void> _sendChat(String text) async {
    if (!_hasSessionApi) {
      _toastChatError('请先登录后使用对话');
      return;
    }
    if (_sending) {
      return;
    }
    final List<SkillInfo> pendingSkills = List<SkillInfo>.from(_selectedSkills);
    final List<ConnectorInfo> pendingConnectors = List<ConnectorInfo>.from(
      _selectedConnectors,
    );
    final List<DataObjectInfo> pendingFiles = _pendingFilesForSend();
    setState(() => _sending = true);
    String? sessionId;
    String? userLocalId;
    String? assistantLocalId;
    try {
      sessionId = await _ensureSessionForSend();
      if (sessionId == null || sessionId.isEmpty || !mounted) {
        return;
      }
      final String sid = sessionId;
      final List<String> fileIds = pendingFiles
          .map((DataObjectInfo e) => e.id)
          .toList(growable: false);
      if (fileIds.isNotEmpty) {
        try {
          // 先把未绑定文件真实绑定到当前会话；409 原样展示后端中文错误并保留输入。
          await _bindPendingFiles(sid, pendingFiles);
        } on ApiException catch (e) {
          if (mounted) {
            _restoreComposerDraft(
              text,
              pendingSkills,
              pendingConnectors,
              pendingFiles,
            );
            _toastChatError(e.message);
          }
          return;
        } catch (e) {
          if (mounted) {
            _restoreComposerDraft(
              text,
              pendingSkills,
              pendingConnectors,
              pendingFiles,
            );
            _toastChatError('绑定文件失败：$e');
          }
          return;
        }
      }
      final String model = _modelBySession[sid] ?? _defaultModelId;
      final String reasoningEffort = ReasoningLevel.parse(
        _reasoningBySession[sid],
      ).wire;
      final bool direct = _isDirectChat;
      final String? deviceId = direct ? null : _currentDevice?.deviceId;
      userLocalId = _nextLocalId('u');
      assistantLocalId = _nextLocalId('a');
      final String nowIso = DateTime.now().toIso8601String();
      final List<SkillInfo> usedSkills = pendingSkills;
      final String contentToSend = ComposerAttachments(
        skills: pendingSkills.map((SkillInfo e) => e.name).toList(),
        connectors: pendingConnectors.map((ConnectorInfo e) => e.name).toList(),
      ).applyTo(text);
      final ChatMessage userMsg = ChatMessage(
        messageId: userLocalId,
        sessionId: sid,
        role: 'user',
        text: text,
        createdAt: nowIso,
        deviceId: 'app',
      );
      final ChatMessage assistantMsg = ChatMessage(
        messageId: assistantLocalId,
        sessionId: sid,
        role: 'assistant',
        text: '',
        createdAt: nowIso,
      );
      setState(() {
        _chat[sid] = <ChatMessage>[...?_chat[sid], userMsg, assistantMsg];
        _composer.clear();
        _clearComposerSelections(usedSkills: usedSkills);
      });
      _jumpToBottom();

      bool done = false;
      String streamed = '';
      _chatStreaming = true;
      await widget.client.streamChat(
        sessionId: sid,
        content: contentToSend,
        model: model,
        deviceId: deviceId,
        reasoningEffort: reasoningEffort,
        fileIds: fileIds,
        onDelta: (String piece) {
          if (!mounted) {
            return;
          }
          streamed += piece;
          setState(() {
            _replaceLocalAssistant(sid, assistantLocalId!, streamed);
          });
          _afterContent();
        },
        onDone: (ChatStreamDone _) {
          done = true;
        },
      );
      if (!mounted) {
        return;
      }
      if (!done) {
        throw ApiException('AI 回复连接中断，请重试');
      }
      final String finalText = streamed.trim().isEmpty
          ? '（模型没有返回内容）'
          : streamed;
      if (streamed.trim().isEmpty) {
        setState(() {
          _replaceLocalAssistant(sid, assistantLocalId!, finalText);
        });
      }
      _applySessionStatus(sid, 'done');
      _syncSessions();
      // 回流一次服务端落库消息：同角色同句的本地占位会换成服务端 message_id。
      _chatStreaming = false;
      await _pollChat(force: true);
      if (mounted) {
        _afterContent();
      }
      await _pushSessionStatus(sid, 'done');
      // 发送新选文件成功后刷新当前会话文件（保留已关联文件标签展示）。
      if (mounted && _activeSessionId == sid) {
        await _loadSessionFiles(sid, showLoading: false);
      }
    } on ApiException catch (e) {
      if (mounted) {
        if (e.statusCode == 409) {
          // 单会话限制：不假装成功、不自动改绑；撤回乐观消息并恢复原文与附件。
          _rollbackOptimisticMessages(sessionId, userLocalId, assistantLocalId);
          _restoreComposerDraft(
            text,
            pendingSkills,
            pendingConnectors,
            pendingFiles,
          );
          _toastChatError(e.message);
          if (sessionId != null && sessionId.isNotEmpty) {
            unawaited(_loadSessionFiles(sessionId, showLoading: false));
          }
        } else {
          _dropEmptyLocalAssistant(sessionId, assistantLocalId);
          _toastChatError(e.message);
        }
      }
    } catch (e) {
      if (mounted) {
        _dropEmptyLocalAssistant(sessionId, assistantLocalId);
        _toastChatError('对话失败：$e');
      }
    } finally {
      _chatStreaming = false;
      if (mounted) {
        setState(() => _sending = false);
      }
    }
  }

  void _replaceLocalAssistant(String sessionId, String localId, String text) {
    final List<ChatMessage> list = List<ChatMessage>.from(
      _chat[sessionId] ?? const <ChatMessage>[],
    );
    final int idx = list.indexWhere((ChatMessage m) => m.messageId == localId);
    if (idx < 0) {
      return;
    }
    final ChatMessage old = list[idx];
    list[idx] = ChatMessage(
      messageId: old.messageId,
      sessionId: old.sessionId,
      role: old.role,
      text: text,
      createdAt: old.createdAt,
      deviceId: old.deviceId,
    );
    _chat[sessionId] = list;
  }

  void _dropEmptyLocalAssistant(String? sessionId, String? localId) {
    if (sessionId == null || localId == null) {
      return;
    }
    final List<ChatMessage> list = List<ChatMessage>.from(
      _chat[sessionId] ?? const <ChatMessage>[],
    );
    final int idx = list.indexWhere((ChatMessage m) => m.messageId == localId);
    if (idx >= 0 && list[idx].text.trim().isEmpty) {
      list.removeAt(idx);
      setState(() => _chat[sessionId] = list);
    }
  }

  /// 红字提示：流式对话失败原因（保留用户消息与已有增量，不假装成功）。
  void _toastChatError(String message) {
    if (!mounted) {
      return;
    }
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          backgroundColor: AppColors.surface,
          content: Text(
            message,
            key: const ValueKey<String>('chat-error'),
            style: AppText.t135.copyWith(color: AppColors.danger),
          ),
        ),
      );
  }

  /// 在本机跑这条指令，走 `POST /api/v1/tasks`（由主发送键的 `/run ` 前缀触发）。
  Future<void> _runOnDevice({bool stripRunPrefix = false}) async {
    if (_isDirectChat) {
      _toast('当前为对话模式，不能执行电脑任务；请先切换到真实电脑设备。');
      return;
    }
    String text = _composer.text.trim();
    if (stripRunPrefix && text.startsWith('/run ')) {
      text = text.substring(5).trim();
    }
    if (text.isEmpty) {
      return;
    }
    final DeviceInfo? current = _currentDevice;
    if (current != null && !current.isOnline) {
      _toast('当前设备离线，先换一台在线设备');
      return;
    }
    final List<SkillInfo> usedSkills = List<SkillInfo>.from(_selectedSkills);
    final List<ConnectorInfo> usedConnectors = List<ConnectorInfo>.from(
      _selectedConnectors,
    );
    final List<DataObjectInfo> pendingFiles = _pendingFilesForSend();
    String? sessionId = _activeSessionId;
    // 只有携带待绑定文件时才必须先有真实会话；纯 /run 指令保持既有
    // `default` 兜底行为，不因空会话额外创建请求。
    if (pendingFiles.isNotEmpty && (sessionId == null || sessionId.isEmpty)) {
      sessionId = await _ensureSessionForSend();
      if (sessionId == null || sessionId.isEmpty || !mounted) {
        return;
      }
    }
    final List<String> fileIds = pendingFiles
        .map((DataObjectInfo e) => e.id)
        .toList(growable: false);
    if (fileIds.isNotEmpty) {
      final String? bindSid = sessionId;
      if (bindSid == null || bindSid.isEmpty) {
        return;
      }
      try {
        await _bindPendingFiles(bindSid, pendingFiles);
      } on ApiException catch (e) {
        if (mounted) {
          _restoreComposerDraft(text, usedSkills, usedConnectors, pendingFiles);
          _toast('下发失败：${e.message}');
        }
        return;
      } catch (e) {
        if (mounted) {
          _restoreComposerDraft(text, usedSkills, usedConnectors, pendingFiles);
          _toast('下发失败：$e');
        }
        return;
      }
    }
    final String contentToSend = ComposerAttachments(
      skills: usedSkills.map((SkillInfo e) => e.name).toList(),
      connectors: usedConnectors.map((ConnectorInfo e) => e.name).toList(),
    ).applyTo(text);
    final bool ok = await _submit(
      contentToSend,
      fileIds: fileIds,
      sessionId: sessionId,
    );
    if (ok && mounted) {
      _composer.clear();
      setState(() {
        _clearComposerSelections(usedSkills: usedSkills);
      });
      if (_activeSessionId != null && _activeSessionId!.isNotEmpty) {
        await _loadSessionFiles(_activeSessionId!, showLoading: false);
      }
    }
  }

  Future<bool> _submit(
    String instruction, {
    String? modelId,
    List<String>? fileIds,
    String? sessionId,
  }) async {
    // 设备可选：没选设备就只带 instruction 与会话 id
    final DeviceInfo? current = _currentDevice;
    if (current != null && !current.isOnline) {
      _toast('当前设备离线，先换一台在线设备');
      return false;
    }
    setState(() => _sending = true);
    try {
      // 任务与会话同一个 session_id：子会话的任务不会并到父会话
      final String targetSession = sessionId ?? _activeSessionId ?? 'default';
      // 模型按会话取：重试沿用该会话上次的模型，普通发送用胶囊当前值
      final String model = (modelId != null && modelId.isNotEmpty)
          ? modelId
          : (_modelBySession[targetSession] ?? _defaultModelId);
      final String reasoningEffort = ReasoningLevel.parse(
        _reasoningBySession[targetSession],
      ).wire;
      final TaskRecord task = await widget.client.createTask(
        instruction: instruction,
        sessionId: targetSession,
        deviceId: current?.deviceId,
        model: model,
        reasoningEffort: reasoningEffort,
        fileIds: fileIds,
      );
      if (!mounted) {
        return false;
      }
      setState(() {
        _tasks = <TaskRecord>[task, ..._tasks];
        _activeTask = task;
        _activeSessionId = targetSession;
        // 新任务接在回放的最后一条后面，视图像一条连续对话
        _history[targetSession] = <TaskRecord>[
          ...?_history[targetSession],
          task,
        ];
        _applySessionStatus(targetSession, 'running');
        _syncSessions();
      });
      _openStream(targetSession, task);
      // 自己发出去的这条也贴底
      _jumpToBottom();
      await _persistTree();
      await _pushSessionStatus(targetSession, 'running');
      return true;
    } on ApiException catch (e) {
      _toast('下发失败：${e.message}');
      return false;
    } catch (e) {
      _toast('下发失败：$e');
      return false;
    } finally {
      if (mounted) {
        setState(() => _sending = false);
      }
    }
  }

  Future<void> _stopActiveTask() async {
    final TaskRecord? task = _activeTask;
    if (task == null) {
      return;
    }
    // 只停当前会话：先断这条流，再请求服务端停止，别的会话继续跑
    final String? stopSession = _activeSessionId;
    setState(() => _stopping = true);
    try {
      final String state = await widget.client.cancelTask(task.taskId);
      if (stopSession != null) {
        _hub.stop(stopSession);
        setState(() {
          _applySessionStatus(stopSession, 'done');
          // 回放里的这条也立刻显示为已取消，不等列表刷新
          final TaskRecord canceled = _withStatus(task, 'canceled');
          if (_activeTask?.taskId == task.taskId) {
            _activeTask = canceled;
          }
          _replaceInHistory(stopSession, canceled);
        });
      }
      _toast('已请求停止：$state');
      await _persistTree();
      if (stopSession != null) {
        await _pushSessionStatus(stopSession, 'done');
      }
      await _loadTasks();
    } on ApiException catch (e) {
      _toast('停止失败：${e.message}');
    } finally {
      if (mounted) {
        setState(() => _stopping = false);
      }
    }
  }

  Future<void> _retryTask(TaskRecord task) async {
    final String instruction = (task.instruction ?? '').trim();
    if (instruction.isEmpty) {
      return;
    }
    await _submit(instruction);
  }

  static String? _firstOnlineId(List<DeviceInfo> devices) {
    for (final DeviceInfo device in devices) {
      if (device.isOnline) {
        return device.deviceId;
      }
    }
    return null;
  }
}

/// 标题右侧「编辑标题」铅笔：32×32 点击热区，图标本体 18×18，
/// 与 PC `IconPencil` 同路径（viewBox 24、线宽 1.7、圆头圆角、AppColors.text）。
class _TitleEditButton extends StatelessWidget {
  const _TitleEditButton({required this.onTap});

  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: '编辑标题',
      child: Semantics(
        label: '编辑标题',
        button: true,
        child: InkWell(
          key: const ValueKey<String>('title-edit-entry'),
          onTap: onTap,
          borderRadius: BorderRadius.circular(10),
          child: const SizedBox(
            width: 32,
            height: 32,
            child: Center(
              child: _PencilGlyph(
                color: AppColors.text,
                glyphKey: 'title-edit-icon',
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// 线框铅笔 glyph：按 PC `IconPencil` 的 SVG 路径绘制，保证两端同形/同线宽/同色。
class _PencilGlyph extends StatelessWidget {
  const _PencilGlyph({required this.color, this.glyphKey});

  final Color color;
  final String? glyphKey;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      key: glyphKey == null ? null : ValueKey<String>(glyphKey!),
      width: 18,
      height: 18,
      child: CustomPaint(
        painter: _PencilGlyphPainter(color: color, strokeWidth: 1.7),
      ),
    );
  }
}

class _PencilGlyphPainter extends CustomPainter {
  const _PencilGlyphPainter({required this.color, required this.strokeWidth});

  final Color color;
  final double strokeWidth;

  @override
  void paint(Canvas canvas, Size size) {
    final double s = size.width / 24.0;
    final Paint paint = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = strokeWidth * s
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round
      ..isAntiAlias = true;
    // PC IconPencil:
    // M4 20h4l10.5-10.5a2 2 0 0 0 0-2.8l-1.2-1.2a2 2 0 0 0-2.8 0L4 16z
    // M14.5 5.5 18.5 9.5
    final Path body = Path()
      ..moveTo(4 * s, 20 * s)
      ..lineTo(8 * s, 20 * s)
      ..lineTo(18.5 * s, 9.5 * s)
      ..cubicTo(19.3 * s, 8.7 * s, 19.3 * s, 7.5 * s, 18.5 * s, 6.7 * s)
      ..lineTo(17.3 * s, 5.5 * s)
      ..cubicTo(16.5 * s, 4.7 * s, 15.3 * s, 4.7 * s, 14.5 * s, 5.5 * s)
      ..lineTo(4 * s, 16 * s)
      ..close();
    final Path seam = Path()
      ..moveTo(14.5 * s, 5.5 * s)
      ..lineTo(18.5 * s, 9.5 * s);
    canvas.drawPath(body, paint);
    canvas.drawPath(seam, paint);
  }

  @override
  bool shouldRepaint(covariant _PencilGlyphPainter oldDelegate) =>
      oldDelegate.color != color || oldDelegate.strokeWidth != strokeWidth;
}

/// 顶栏 38 圆形按钮（白底 + 细线）。
class _CircleButton extends StatelessWidget {
  const _CircleButton({
    required this.keyValue,
    this.icon,
    this.glyph,
    required this.label,
    required this.onTap,
    this.tooltip,
  });

  final String keyValue;
  final IconData? icon;

  /// 自定义 glyph（当前用于侧栏图标，沿用 currentColor）。
  final Widget? glyph;
  final String label;
  final VoidCallback onTap;

  /// 有 tooltip 的按钮（铅笔）连悬停提示一起给，文案与 label 一致。
  final String? tooltip;

  @override
  Widget build(BuildContext context) {
    final Widget button = Semantics(
      label: label,
      button: true,
      child: InkWell(
        key: ValueKey<String>(keyValue),
        onTap: onTap,
        borderRadius: BorderRadius.circular(20),
        child: SizedBox(
          width: 40,
          height: 40,
          child: Center(
            child: Container(
              key: ValueKey<String>('$keyValue-visual'),
              width: 32,
              height: 32,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: AppColors.surface,
                border: Border.all(color: AppColors.line),
              ),
              child: glyph != null
                  ? Center(child: glyph)
                  : Icon(icon, size: 18, color: AppColors.text),
            ),
          ),
        ),
      ),
    );
    if (tooltip == null) {
      return button;
    }
    return Tooltip(message: tooltip!, child: button);
  }
}

/// 顶部左侧侧栏图标：22×22、2px 描边圆角方框 + 框内靠左竖向圆角实心条，
/// 颜色沿用 currentColor（传 AppColors.text）。
class _SidebarGlyph extends StatelessWidget {
  const _SidebarGlyph();

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      key: const ValueKey<String>('panel-sidebar-glyph'),
      width: 22,
      height: 22,
      child: CustomPaint(
        painter: const _SidebarGlyphPainter(color: AppColors.text),
      ),
    );
  }
}

class _SidebarGlyphPainter extends CustomPainter {
  const _SidebarGlyphPainter({required this.color});

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final Paint stroke = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 2
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    final RRect frame = RRect.fromRectAndRadius(
      Rect.fromLTWH(1, 1, size.width - 2, size.height - 2),
      const Radius.circular(5),
    );
    canvas.drawRRect(frame, stroke);
    final Paint fill = Paint()
      ..color = color
      ..style = PaintingStyle.fill;
    final RRect bar = RRect.fromRectAndRadius(
      Rect.fromLTWH(5, 5, 3, size.height - 10),
      const Radius.circular(1.5),
    );
    canvas.drawRRect(bar, fill);
  }

  @override
  bool shouldRepaint(covariant _SidebarGlyphPainter oldDelegate) =>
      oldDelegate.color != color;
}

/// 工作页里的一行任务。
class _WorkTaskRow extends StatelessWidget {
  const _WorkTaskRow({required this.task, required this.onTap});

  final TaskRecord task;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        child: Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    task.instruction ?? task.taskId,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppText.mixed(AppText.t145),
                  ),
                  const SizedBox(height: 3),
                  Text(
                    '${_hm(task.createdAt)} · ${taskStatusLabel(task.status)}',
                    maxLines: 1,
                    style: AppText.mixed(AppText.t115),
                  ),
                ],
              ),
            ),
            const Icon(Icons.chevron_right, size: 16, color: Color(0xFFCFCFD6)),
          ],
        ),
      ),
    );
  }

  String _hm(String? raw) {
    final DateTime? at = parseTaskTime(raw);
    if (at == null) {
      return '--:--';
    }
    final DateTime local = at.toLocal();
    return '${local.hour.toString().padLeft(2, '0')}:'
        '${local.minute.toString().padLeft(2, '0')}';
  }
}

/// 输入区技能 / 插件 / 文件 chip：与模型 / 推理 chip 同高同圆角同字号。
class _EntryChip extends StatelessWidget {
  const _EntryChip({
    required this.chipKey,
    required this.icon,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final Key chipKey;
  final IconData icon;
  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      key: chipKey,
      onTap: onTap,
      borderRadius: BorderRadius.circular(12),
      hoverColor: AppColors.surfaceSunken.withValues(alpha: 0.45),
      focusColor: AppColors.surfaceSunken.withValues(alpha: 0.7),
      child: SizedBox(
        height: 40,
        child: Center(
          child: Container(
            key: ValueKey<String>(
              '${(chipKey as ValueKey<String>).value}-visual',
            ),
            height: 30,
            padding: const EdgeInsets.symmetric(horizontal: 8),
            decoration: const BoxDecoration(color: Colors.transparent),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Icon(icon, size: 18, color: AppColors.text2),
                const SizedBox(width: 6),
                Flexible(
                  child: Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppText.mixed(
                      TextStyle(
                        fontSize: 13.5,
                        height: 1.2,
                        fontWeight: selected
                            ? FontWeight.w600
                            : FontWeight.w500,
                        color: AppColors.text,
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// 输入框内已选上下文标签：图标/缩略图 + 名称 + ×。
class _ComposerTag extends StatelessWidget {
  const _ComposerTag({
    super.key,
    required this.removeKey,
    required this.icon,
    required this.label,
    required this.onRemove,
    this.thumbnail,
  });

  final Key removeKey;
  final IconData icon;
  final String label;
  final VoidCallback onRemove;
  final Future<Uint8List?>? thumbnail;

  @override
  Widget build(BuildContext context) {
    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 220),
      child: Container(
        height: 28,
        padding: const EdgeInsets.fromLTRB(8, 0, 2, 0),
        decoration: BoxDecoration(
          color: AppColors.surfaceSunken,
          borderRadius: BorderRadius.circular(AppRadius.pill),
          border: Border.all(color: AppColors.line, width: 0.5),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            SizedBox(width: 18, height: 18, child: _buildLeading()),
            const SizedBox(width: 6),
            Flexible(
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: AppText.mixed(
                  AppText.t11.copyWith(
                    color: AppColors.text,
                    fontWeight: FontWeight.w500,
                  ),
                ),
              ),
            ),
            const SizedBox(width: 2),
            GestureDetector(
              key: removeKey,
              behavior: HitTestBehavior.opaque,
              onTap: onRemove,
              child: const SizedBox(
                width: 28,
                height: 28,
                child: Center(
                  child: Icon(Icons.close, size: 14, color: AppColors.text2),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildLeading() {
    final Future<Uint8List?>? future = thumbnail;
    if (future == null) {
      return Icon(icon, size: 18, color: AppColors.text2);
    }
    return ClipRRect(
      borderRadius: BorderRadius.circular(4),
      child: FutureBuilder<Uint8List?>(
        future: future,
        builder: (BuildContext context, AsyncSnapshot<Uint8List?> snapshot) {
          final Uint8List? bytes = snapshot.data;
          if (bytes == null || bytes.isEmpty) {
            return Icon(icon, size: 18, color: AppColors.text2);
          }
          return Image.memory(
            bytes,
            key: const ValueKey<String>('composer-tag-thumb'),
            width: 18,
            height: 18,
            fit: BoxFit.cover,
            errorBuilder: (BuildContext _, Object _, StackTrace? _) =>
                Icon(icon, size: 18, color: AppColors.text2),
          );
        },
      ),
    );
  }
}

/// 输入区模型 chip：与设备 chip 同高同圆角同字号，图标 + 模型短名 + 下箭头。
class _ModelChip extends StatelessWidget {
  const _ModelChip({required this.label, required this.onTap});

  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      key: const ValueKey<String>('model-entry'),
      onTap: onTap,
      borderRadius: BorderRadius.circular(12),
      child: SizedBox(
        height: 40,
        child: Center(
          child: Container(
            key: const ValueKey<String>('model-chip-visual'),
            height: 30,
            padding: const EdgeInsets.symmetric(horizontal: 12),
            decoration: BoxDecoration(
              color: AppColors.surface,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: AppColors.line, width: 0.5),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                const Icon(
                  Icons.auto_awesome,
                  size: 18,
                  color: AppColors.text2,
                ),
                const SizedBox(width: 6),
                Flexible(
                  child: Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppText.mixed(
                      const TextStyle(
                        fontSize: 13.5,
                        height: 1.2,
                        fontWeight: FontWeight.w500,
                        color: AppColors.text,
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// 模型浮层里的一行：模型名 + 选中勾，整行可点。
class _ModelRow extends StatelessWidget {
  const _ModelRow({
    required this.model,
    required this.selected,
    required this.onTap,
  });

  final ModelOption model;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      key: ValueKey<String>('model-row-${model.id}'),
      onTap: onTap,
      borderRadius: BorderRadius.circular(12),
      child: Container(
        height: 46,
        padding: const EdgeInsets.symmetric(horizontal: 10),
        decoration: BoxDecoration(
          color: selected ? AppColors.surfaceSunken : Colors.transparent,
          borderRadius: BorderRadius.circular(12),
        ),
        child: Row(
          children: [
            const Icon(Icons.auto_awesome, size: 18, color: AppColors.text2),
            const SizedBox(width: 8),
            Expanded(
              child: Text(
                model.name,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style:
                    AppText.mixed(
                      const TextStyle(
                        fontSize: 14,
                        height: 1.4,
                        color: AppColors.text,
                      ),
                    ).copyWith(
                      fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                    ),
              ),
            ),
            if (model.isDefault) ...<Widget>[
              const SizedBox(width: 6),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                decoration: BoxDecoration(
                  color: AppColors.surface,
                  borderRadius: BorderRadius.circular(AppRadius.pill),
                  border: Border.all(color: AppColors.line, width: 0.5),
                ),
                child: Text(
                  '默认',
                  style: AppText.mixed(
                    const TextStyle(
                      fontSize: 11,
                      height: 1.2,
                      color: AppColors.text2,
                    ),
                  ),
                ),
              ),
            ],
            if (selected) ...[
              const SizedBox(width: 8),
              Icon(
                Icons.check,
                key: ValueKey<String>('model-check-${model.id}'),
                size: 18,
                color: AppColors.text,
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// 输入区推理强度 chip：与设备 / 模型 chip 同高同圆角同字号，图标 + 「推理 · 档位」+ 下箭头。
class _ReasoningChip extends StatelessWidget {
  const _ReasoningChip({required this.label, required this.onTap});

  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      key: const ValueKey<String>('reasoning-entry'),
      onTap: onTap,
      borderRadius: BorderRadius.circular(12),
      child: SizedBox(
        height: 40,
        child: Center(
          child: Container(
            key: const ValueKey<String>('reasoning-chip-visual'),
            height: 30,
            padding: const EdgeInsets.symmetric(horizontal: 12),
            decoration: BoxDecoration(
              color: AppColors.surface,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: AppColors.line, width: 0.5),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                const Icon(Icons.tune, size: 18, color: AppColors.text2),
                const SizedBox(width: 6),
                Flexible(
                  child: Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppText.mixed(
                      const TextStyle(
                        fontSize: 13.5,
                        height: 1.2,
                        fontWeight: FontWeight.w500,
                        color: AppColors.text,
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// 推理强度弹层里的一行：低 / 中 / 高 + 选中勾，整行可点。
class _ReasoningRow extends StatelessWidget {
  const _ReasoningRow({
    required this.level,
    required this.selected,
    required this.onTap,
  });

  final ReasoningLevel level;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      key: ValueKey<String>('reasoning-row-${level.wire}'),
      onTap: onTap,
      borderRadius: BorderRadius.circular(12),
      child: Container(
        height: 44,
        padding: const EdgeInsets.symmetric(horizontal: 10),
        decoration: BoxDecoration(
          color: selected ? AppColors.surfaceSunken : Colors.transparent,
          borderRadius: BorderRadius.circular(12),
        ),
        child: Row(
          children: [
            Expanded(
              child: Text(
                level.label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style:
                    AppText.mixed(
                      const TextStyle(
                        fontSize: 14,
                        height: 1.4,
                        color: AppColors.text,
                      ),
                    ).copyWith(
                      fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                    ),
              ),
            ),
            if (selected)
              Icon(
                Icons.check,
                key: ValueKey<String>('reasoning-check-${level.wire}'),
                size: 18,
                color: AppColors.text,
              ),
          ],
        ),
      ),
    );
  }
}

/// 输入区设备 chip：高 26，6px 状态点 + 名称 + 下箭头。
class _DeviceChip extends StatelessWidget {
  const _DeviceChip({
    required this.label,
    required this.online,
    required this.onTap,
  });

  final String label;
  final bool online;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      key: const ValueKey<String>('device-entry'),
      onTap: onTap,
      borderRadius: BorderRadius.circular(12),
      child: SizedBox(
        height: 40,
        child: Center(
          child: Container(
            key: const ValueKey<String>('device-chip-visual'),
            height: 30,
            padding: const EdgeInsets.symmetric(horizontal: 12),
            decoration: BoxDecoration(
              color: AppColors.surface,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: AppColors.line, width: 0.5),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Container(
                  width: 8,
                  height: 8,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: online ? AppColors.online : AppColors.offline,
                  ),
                ),
                const SizedBox(width: 6),
                Flexible(
                  child: Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppText.mixed(
                      const TextStyle(
                        fontSize: 13.5,
                        height: 1.2,
                        fontWeight: FontWeight.w500,
                        color: AppColors.text,
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// 窄屏溢出按钮「⋯」：可访问名称「更多功能」。
class _MoreChip extends StatelessWidget {
  const _MoreChip({required this.onTap});

  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Semantics(
      label: '更多功能',
      button: true,
      child: InkWell(
        key: const ValueKey<String>('composer-more-entry'),
        onTap: onTap,
        borderRadius: BorderRadius.circular(12),
        child: SizedBox(
          width: 40,
          height: 40,
          child: Center(
            child: Container(
              key: const ValueKey<String>('composer-more-visual'),
              width: 32,
              height: 32,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: AppColors.surface,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: AppColors.line, width: 0.5),
              ),
              child: const Icon(
                Icons.more_horiz,
                size: 18,
                color: AppColors.text2,
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _ChipSpec {
  const _ChipSpec({
    required this.id,
    required this.label,
    required this.icon,
    required this.width,
    required this.builder,
  });

  final String id;
  final String label;
  final IconData icon;
  final double width;
  final Widget Function() builder;
}

class _OverflowItem {
  const _OverflowItem({
    required this.id,
    required this.label,
    required this.icon,
    required this.onTap,
  });

  final String id;
  final String label;
  final IconData icon;
  final VoidCallback onTap;
}
