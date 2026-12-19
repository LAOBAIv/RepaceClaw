import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/app_prefs.dart';
import 'package:mobile_app/core/feature_models.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/session_tree.dart';
import 'package:mobile_app/core/settings_models.dart';
import 'package:mobile_app/pages/conversation_page.dart';
import 'package:mobile_app/pages/workbench_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _UxClient extends ApiClient {
  _UxClient({super.token = 't'}) : super(baseUrl: 'https://example.test');

  List<DeviceInfo> devices = const <DeviceInfo>[
    DeviceInfo(
      deviceId: 'dev-pc',
      displayName: 'DESKTOP-I64L1VM',
      kind: 'pc',
      os: 'windows',
      capabilities: <String>['shell'],
      status: 'online',
    ),
    DeviceInfo(
      deviceId: 'dev-cloud',
      displayName: '云电脑',
      kind: 'cloud',
      os: 'linux',
      capabilities: <String>['shell'],
      status: 'offline',
    ),
  ];

  List<SessionNode> sessions = const <SessionNode>[
    SessionNode(
      sessionId: 's-1',
      title: '周报整理',
      status: 'running',
      updatedAt: '2026-12-16T09:30:00+0800',
    ),
  ];

  ModelCatalog catalog = const ModelCatalog(
    defaultId: 'deepseek-chat',
    models: <ModelInfoDetail>[
      ModelInfoDetail(
        id: 'deepseek-chat',
        name: 'DeepSeek Chat',
        isDefault: true,
        enabled: true,
        context: '128k',
        priceIn: 1,
        priceOut: 2,
      ),
    ],
  );

  ModelQuota quota = const ModelQuota(
    used: 40,
    limit: 100,
    unit: '次/月',
    byModel: <ModelQuotaRow>[ModelQuotaRow(id: 'deepseek-chat', used: 40)],
  );

  String displayName = '管理员A';
  String loginName = 'admin';
  UserPrefs prefs = const UserPrefs(<String, dynamic>{
    'font_size': 'medium',
    'memory_enabled': false,
    'theme': 'light',
  });

  int fetchMeCalls = 0;
  int updateMeCalls = 0;
  int changePasswordCalls = 0;
  int putPrefsCalls = 0;
  int revokeCalls = 0;
  Map<String, dynamic> lastPut = <String, dynamic>{};
  String lastOldPassword = '';
  String lastNewPassword = '';

  @override
  Future<AccountProfile> fetchMe() async {
    fetchMeCalls += 1;
    return AccountProfile(
      userId: loginName,
      displayName: displayName,
      role: 'admin',
      deptName: '研发部',
    );
  }

  @override
  Future<AccountProfile> updateMe({String? displayName}) async {
    updateMeCalls += 1;
    if (displayName != null) {
      this.displayName = displayName;
    }
    return AccountProfile(
      userId: loginName,
      displayName: this.displayName,
      role: 'admin',
      deptName: '研发部',
      raw: <String, dynamic>{'display_name': this.displayName},
    );
  }

  @override
  Future<void> changePassword({
    required String oldPassword,
    required String newPassword,
  }) async {
    changePasswordCalls += 1;
    lastOldPassword = oldPassword;
    lastNewPassword = newPassword;
  }

  @override
  Future<SubscriptionInfo> fetchSubscription() async {
    return const SubscriptionInfo(
      planId: 'standard',
      status: 'active',
      renewAt: '2026-12-31T00:00:00+0800',
      seats: 5,
      usedSeats: 2,
      quotaUsed: 63,
      quotaLimit: 10,
      quotaUnit: '次/月',
    );
  }

  @override
  Future<PlanCatalog> fetchPlans() async {
    return const PlanCatalog(
      plans: <PlanInfo>[
        PlanInfo(id: 'free', name: '免费版'),
        PlanInfo(
          id: 'standard',
          name: '标准版',
          price: 99,
          period: '月',
          features: <String>['模型额度', '定时任务'],
        ),
      ],
    );
  }

  @override
  Future<List<DeviceInfo>> fetchDevices() async => devices;

  @override
  Future<List<SessionNode>> fetchSessions({String? status}) async => sessions;

  @override
  Future<UserPrefs> fetchPrefs() async => prefs;

  @override
  Future<UserPrefs> putPrefs(Map<String, dynamic> value) async {
    putPrefsCalls += 1;
    lastPut = Map<String, dynamic>.from(value);
    prefs = UserPrefs(Map<String, dynamic>.from(value));
    return prefs;
  }

  @override
  Future<List<AuthSessionInfo>> fetchAuthSessions() async {
    return const <AuthSessionInfo>[
      AuthSessionInfo(
        id: 'cur',
        device: '当前手机',
        ip: '127.0.0.1',
        lastSeen: '2026-12-17T09:10:00+0800',
        current: true,
      ),
      AuthSessionInfo(
        id: 'other',
        device: '办公室电脑',
        ip: '10.0.0.2',
        lastSeen: '2026-12-16T18:00:00+0800',
        current: false,
      ),
    ];
  }

  @override
  Future<int> revokeOtherAuthSessions() async {
    revokeCalls += 1;
    return 1;
  }

  @override
  Future<List<ModelOption>> fetchModels() async {
    return catalog.models
        .map(
          (ModelInfoDetail m) =>
              ModelOption(id: m.id, name: m.name, isDefault: m.isDefault),
        )
        .toList();
  }

  @override
  Future<ModelCatalog> fetchModelDetails() async => catalog;

  @override
  Future<ModelQuota> fetchModelQuota() async => quota;

  @override
  Future<List<TaskRecord>> fetchAllTasks({int limit = 100}) async {
    return const <TaskRecord>[];
  }

  @override
  Future<List<TaskRecord>> fetchTasks({String sessionId = 'default'}) async {
    return const <TaskRecord>[];
  }

  @override
  Future<List<ChatMessage>> fetchChatMessages({
    required String sessionId,
    String? since,
  }) async => const <ChatMessage>[];

  @override
  Stream<TaskEvent> streamTaskEvents(
    String taskId, {
    String? lastEventId,
    CancelToken? cancelToken,
  }) => const Stream<TaskEvent>.empty();
}

const List<String> _banned = <String>[
  '待接入',
  '只做界面',
  '本轮只做',
  '老白',
  '山海奇豫记',
  '快鱼公域',
  '笛莎旗舰店',
];

Future<void> _pumpConversation(
  WidgetTester tester,
  _UxClient client, {
  Future<void> Function()? onLogout,
}) async {
  SharedPreferences.setMockInitialValues(<String, Object>{});
  tester.view.physicalSize = const Size(390, 844);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.light(),
      home: ConversationPage(
        key: ValueKey<String>('conv-${client.token ?? 'none'}'),
        client: client,
        onLogout: onLogout ?? () async {},
        sessionClock: DateTime(2026, 12, 17, 9, 30),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 400));
  await tester.pump(const Duration(milliseconds: 400));
}

Future<void> _openSettings(WidgetTester tester) async {
  await tester.tap(find.byKey(const ValueKey<String>('avatar-entry')));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 400));
  await tester.pump(const Duration(milliseconds: 400));
  await tester.pump(const Duration(milliseconds: 400));
}

void main() {
  setUp(AppTextScale.reset);
  tearDown(AppTextScale.reset);

  testWidgets('顶部头像与设置页显示真实账号/套餐/设备，无假账号与占位文案', (
    WidgetTester tester,
  ) async {
    final _UxClient client = _UxClient();
    await _pumpConversation(tester, client);

    expect(client.fetchMeCalls, greaterThan(0));
    expect(find.text('管理员A · 研发部'), findsOneWidget);
    for (final String word in _banned) {
      expect(find.textContaining(word), findsNothing);
    }

    await _openSettings(tester);
    expect(find.byKey(const ValueKey<String>('settings-page')), findsOneWidget);
    expect(find.text('管理员A'), findsOneWidget);
    expect(find.text('账号：admin'), findsOneWidget);
    expect(find.text('套餐：标准版'), findsOneWidget);
    expect(find.text('设备：2 台'), findsOneWidget);
    expect(
      find.descendant(
        of: find.byKey(const ValueKey<String>('settings-page')),
        matching: find.byIcon(Icons.add),
      ),
      findsNothing,
    );
    expect(find.text('豆包形象'), findsNothing);
    expect(find.text('开启新话题'), findsNothing);
    for (final String word in _banned) {
      expect(find.textContaining(word), findsNothing);
    }

    });

  testWidgets('未登录时顶部与设置页入口显示未登录，不调用 auth/me', (
    WidgetTester tester,
  ) async {
    final _UxClient loggedOut = _UxClient(token: '');
    await _pumpConversation(tester, loggedOut);
    expect(find.text('未登录'), findsOneWidget);
    expect(loggedOut.fetchMeCalls, 0);
    await _openSettings(tester);
    expect(find.byKey(const ValueKey<String>('settings-page')), findsOneWidget);
    expect(find.text('未登录'), findsWidgets);
  });

  testWidgets('设置页所有条目真实可用：记忆、字号、模型、通知、设备、安全会话、账号与退出', (
    WidgetTester tester,
  ) async {
    final _UxClient client = _UxClient();
    int logoutCalls = 0;
    await _pumpConversation(tester, client, onLogout: () async {
      logoutCalls += 1;
    });
    await _openSettings(tester);

    // 记忆开关走 PUT /api/v1/prefs
    final Finder memorySwitch = find.byKey(
      const ValueKey<String>('settings-memory-switch'),
    );
    expect(memorySwitch, findsOneWidget);
    await tester.tap(memorySwitch);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(client.putPrefsCalls, 1);
    expect(client.lastPut['memory_enabled'], isTrue);

    // 外观与字号：保存到服务端并即时影响全局字号
    await tester.tap(
      find.byKey(const ValueKey<String>('settings-row-appearance')),
    );
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('feature-appearance')),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const ValueKey<String>('font-large')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(client.lastPut['font_size'], 'large');
    expect(AppTextScale.scale.value, greaterThan(1.0));
    expect(
      find.byKey(const ValueKey<String>('appearance-message')),
      findsOneWidget,
    );
    AppTextScale.reset();
    await tester.tap(find.byKey(const ValueKey<String>('feature-back')));
    await tester.pumpAndSettle();

    // 模型页：真实模型与配额
    await tester.tap(find.byKey(const ValueKey<String>('settings-row-model')));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('feature-model-settings')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('model-settings-row-deepseek-chat')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('model-settings-quota')),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const ValueKey<String>('feature-back')));
    await tester.pumpAndSettle();

    // 通知页：开关真实写偏好
    await tester.scrollUntilVisible(
      find.byKey(const ValueKey<String>('settings-row-notification')),
      120,
    );
    await tester.tap(
      find.byKey(const ValueKey<String>('settings-row-notification')),
    );
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('feature-notification-settings')),
      findsOneWidget,
    );
    await tester.tap(
      find.byKey(const ValueKey<String>('notify-notify_task_done')),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(client.lastPut['notify_task_done'], isFalse);
    await tester.tap(find.byKey(const ValueKey<String>('feature-back')));
    await tester.pumpAndSettle();

    // 可用设备页：真实设备并可设为当前（写 DevicePrefs）
    await tester.scrollUntilVisible(
      find.byKey(const ValueKey<String>('settings-row-devices')),
      120,
    );
    await tester.tap(
      find.byKey(const ValueKey<String>('settings-row-devices')),
    );
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('feature-device-settings')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('device-row-dev-pc')),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const ValueKey<String>('device-row-dev-pc')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    final SharedPreferences saved = await SharedPreferences.getInstance();
    expect(saved.getString('selected_device_id'), 'dev-pc');
    await tester.tap(find.byKey(const ValueKey<String>('feature-back')));
    await tester.pumpAndSettle();

    // 安全会话页：真实会话列表与退出其他设备
    await tester.scrollUntilVisible(
      find.byKey(const ValueKey<String>('settings-row-security')),
      120,
    );
    await tester.tap(
      find.byKey(const ValueKey<String>('settings-row-security')),
    );
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('feature-security-sessions')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('auth-session-cur')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('auth-session-other')),
      findsOneWidget,
    );
    await tester.tap(
      find.byKey(const ValueKey<String>('security-revoke-others')),
    );
    await tester.pumpAndSettle();
    await tester.tap(
      find.byKey(const ValueKey<String>('security-revoke-confirm')),
    );
    await tester.pumpAndSettle();
    expect(client.revokeCalls, 1);
    expect(find.text('已退出 1 个其他设备'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey<String>('feature-back')));
    await tester.pumpAndSettle();

    // 账号信息页：真实修改显示名称与密码
    await tester.scrollUntilVisible(
      find.byKey(const ValueKey<String>('settings-row-account')),
      -120,
    );
    await tester.tap(
      find.byKey(const ValueKey<String>('settings-row-account')),
    );
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('feature-account-info')),
      findsOneWidget,
    );
    await tester.enterText(
      find.byKey(const ValueKey<String>('account-display-name')),
      '管理员B',
    );
    await tester.tap(find.byKey(const ValueKey<String>('account-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(client.updateMeCalls, 1);
    expect(client.displayName, '管理员B');
    await tester.enterText(
      find.byKey(const ValueKey<String>('account-old-password')),
      'oldpass',
    );
    await tester.enterText(
      find.byKey(const ValueKey<String>('account-new-password')),
      'newpass1',
    );
    await tester.enterText(
      find.byKey(const ValueKey<String>('account-confirm-password')),
      'newpass1',
    );
    await tester.tap(
      find.byKey(const ValueKey<String>('account-password-save')),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(client.changePasswordCalls, 1);
    await tester.tap(find.byKey(const ValueKey<String>('feature-back')));
    await tester.pumpAndSettle();
    expect(find.text('管理员B'), findsOneWidget);

    // 退出登录：确认后调用真实回调
    await tester.scrollUntilVisible(
      find.byKey(const ValueKey<String>('settings-logout')),
      160,
    );
    await tester.tap(find.byKey(const ValueKey<String>('settings-logout')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey<String>('confirm-logout')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey<String>('confirm-logout')));
    await tester.pumpAndSettle();
    expect(logoutCalls, 1);
  });

  testWidgets('工作台 70 条会话默认收起，展开可看到全部；63/10 显示 630% 与超限提示', (
    WidgetTester tester,
  ) async {
    final _UxClient client = _UxClient()
      ..sessions = List<SessionNode>.generate(
        70,
        (int i) => SessionNode(
          sessionId: 'sess-${i + 1}',
          title: '会话 ${i + 1}',
          status: i == 0 ? 'running' : 'done',
          updatedAt: '2026-12-17T09:${(i % 60).toString().padLeft(2, '0')}:00+0800',
        ),
      )
      ..quota = const ModelQuota(
        used: 63,
        limit: 10,
        unit: '次/月',
        byModel: <ModelQuotaRow>[ModelQuotaRow(id: 'deepseek-chat', used: 63)],
      );
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.light(),
        home: WorkbenchPage(client: client),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump(const Duration(milliseconds: 400));

    expect(find.text('共 70 条'), findsOneWidget);
    expect(find.text('630% · 已超限'), findsOneWidget);
    await tester.scrollUntilVisible(
      find.byKey(const ValueKey<String>('wb-sessions-summary')),
      160,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pump();
    // 会话按 updatedAt 倒序展示：最新的是 sess-60..sess-51
    expect(
      find.byKey(const ValueKey<String>('wb-session-sess-60')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('wb-session-sess-51')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('wb-session-sess-50')),
      findsNothing,
    );
    expect(
      find.byKey(const ValueKey<String>('wb-session-sess-1')),
      findsNothing,
    );
    expect(
      find.textContaining('已收起，显示前 10 条'),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('wb-sessions-expand')),
      findsOneWidget,
    );
    expect(find.text('已用 630%'), findsOneWidget);
    expect(
      find.text('已超限：超出 53 次/月'),
      findsOneWidget,
    );

    await tester.tap(
      find.byKey(const ValueKey<String>('wb-sessions-expand')),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200));
    expect(find.textContaining('已展开全部 70 条'), findsOneWidget);
    await tester.scrollUntilVisible(
      find.byKey(const ValueKey<String>('wb-session-sess-1')),
      200,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pump();
    expect(
      find.byKey(const ValueKey<String>('wb-session-sess-1')),
      findsOneWidget,
    );
    await tester.scrollUntilVisible(
      find.byKey(const ValueKey<String>('wb-sessions-collapse')),
      120,
      scrollable: find.byType(Scrollable).first,
    );
    expect(
      find.byKey(const ValueKey<String>('wb-sessions-collapse')),
      findsOneWidget,
    );

    await tester.tap(
      find.byKey(const ValueKey<String>('wb-sessions-collapse')),
    );
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('wb-sessions-expand')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('wb-session-sess-50')),
      findsNothing,
    );
    expect(
      find.byKey(const ValueKey<String>('wb-session-sess-51')),
      findsOneWidget,
    );
  });
}