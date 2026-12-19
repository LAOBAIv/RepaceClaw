import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/feature_models.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/settings_models.dart';
import 'package:mobile_app/pages/settings_detail_pages.dart';
import 'package:mobile_app/pages/settings_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:mobile_app/widgets/account_panel.dart';
import 'package:mobile_app/widgets/feature_ui.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/fake_account_defaults.dart';

class _HeaderClient extends ApiClient with FakeAccountDefaults {
  _HeaderClient() : super(token: 'header-token', baseUrl: 'https://probe.test');

  @override
  Future<AccountProfile> fetchMe() async => const AccountProfile(
    userId: 'admin',
    displayName: '管理员A',
    deptName: '研发部',
  );

  @override
  Future<SubscriptionInfo> fetchSubscription() async =>
      const SubscriptionInfo(planId: 'standard', planName: '标准版');

  @override
  Future<PlanCatalog> fetchPlans() async =>
      const PlanCatalog(plans: <PlanInfo>[], currentPlanId: 'standard');

  @override
  Future<ModelQuota> fetchModelQuota() async =>
      const ModelQuota(used: 1, limit: 10, unit: '次/月');

  @override
  Future<ModelCatalog> fetchModelDetails() async =>
      const ModelCatalog(defaultId: 'm', models: <ModelInfoDetail>[]);

  @override
  Future<List<DeviceInfo>> fetchDevices() async => const <DeviceInfo>[];

  @override
  Future<UserPrefs> fetchPrefs() async =>
      const UserPrefs(<String, dynamic>{'font_size': 'medium'});

  @override
  Future<List<AuthSessionInfo>> fetchAuthSessions() async =>
      const <AuthSessionInfo>[];
}

Future<void> _pumpPage(
  WidgetTester tester,
  Widget home, {
  double width = 390,
  double height = 844,
  double safeTop = 0,
}) async {
  tester.view.physicalSize = Size(width, height);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.light(),
      home: MediaQuery(
        data: MediaQueryData(
          size: Size(width, height),
          padding: EdgeInsets.only(top: safeTop),
          viewPadding: EdgeInsets.only(top: safeTop),
        ),
        child: home,
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void _expectFeatureHeader48(WidgetTester tester, {double safeTop = 0}) {
  final Rect appBar = tester.getRect(find.byType(AppBar).first);
  expect(appBar.top, 0);
  expect(appBar.height, safeTop + 48);
  final Rect back = tester.getRect(
    find.byKey(const ValueKey<String>('feature-back')),
  );
  expect(back.width, greaterThanOrEqualTo(40));
  expect(back.height, greaterThanOrEqualTo(40));
  expect(back.top, greaterThanOrEqualTo(safeTop));
  expect(back.bottom, lessThanOrEqualTo(safeTop + 48));
  final Rect titleArea = tester.getRect(
    find.byKey(const ValueKey<String>('feature-title')),
  );
  expect(titleArea.height, greaterThanOrEqualTo(40));
  expect(titleArea.top, greaterThanOrEqualTo(safeTop));
  expect(titleArea.bottom, lessThanOrEqualTo(safeTop + 48));
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{});
  });

  testWidgets('账号信息（设置→账号管理）390×844/430×932 顶栏 48、热区≥40、首卡 y=60', (
    WidgetTester tester,
  ) async {
    const AccountProfile profile = AccountProfile(
      userId: 'admin',
      displayName: '管理员A',
      deptName: '研发部',
    );
    for (final (double w, double h) in <(double, double)>[
      (390, 844),
      (430, 932),
    ]) {
      final _HeaderClient client = _HeaderClient();
      await _pumpPage(
        tester,
        AccountInfoPage(
          client: client,
          profile: profile,
          onLogout: () async {},
        ),
        width: w,
        height: h,
      );
      expect(find.text('账号信息'), findsOneWidget);
      _expectFeatureHeader48(tester);
      final Rect appBar = tester.getRect(find.byType(AppBar).first);
      expect(appBar.height, 48);
      final Rect firstCard = tester.getRect(find.byType(FeatureCard).first);
      expect(firstCard.top, 60); // 48 顶栏 + 12 正文上留白
      expect(tester.takeException(), isNull);
    }
  });

  testWidgets('相邻设置二级页共用 FeatureScaffold：顶栏统一 48px，返回/刷新热区≥40', (
    WidgetTester tester,
  ) async {
    final _HeaderClient client = _HeaderClient();
    final List<(String, Widget)> pages = <(String, Widget)>[
      (
        '账号信息',
        AccountInfoPage(
          client: client,
          profile: const AccountProfile(userId: 'admin', displayName: '管理员A'),
        ),
      ),
      ('订阅与额度', SubscriptionSettingsPage(client: client)),
      ('外观与字号', AppearanceSettingsPage(client: client)),
      ('模型', ModelSettingsPage(client: client)),
      ('通知设置', NotificationSettingsPage(client: client)),
      ('可用设备', AvailableDevicesPage(client: client)),
      ('安全会话', SecuritySessionsPage(client: client)),
    ];
    for (final (String label, Widget page) in pages) {
      await _pumpPage(tester, page);
      expect(find.text(label), findsWidgets);
      _expectFeatureHeader48(tester);
      expect(tester.getRect(find.byType(AppBar).first).height, 48);
      if (find.byTooltip('刷新').evaluate().isNotEmpty) {
        final Rect action = tester.getRect(find.byTooltip('刷新').first);
        expect(action.width, greaterThanOrEqualTo(40));
        expect(action.height, greaterThanOrEqualTo(40));
        expect(action.top, greaterThanOrEqualTo(0));
        expect(action.bottom, lessThanOrEqualTo(48));
      }
      expect(tester.takeException(), isNull);
    }
  });

  testWidgets('顶部安全区 44：48px 内容顶栏叠加安全区，不被压缩；设置首页 44px 返回栏保留安全区', (
    WidgetTester tester,
  ) async {
    final _HeaderClient client = _HeaderClient();
    await _pumpPage(
      tester,
      AccountInfoPage(
        client: client,
        profile: const AccountProfile(userId: 'admin', displayName: '管理员A'),
      ),
      safeTop: 44,
    );
    final Rect appBar = tester.getRect(find.byType(AppBar).first);
    expect(appBar.top, 0);
    expect(appBar.height, 92); // 44 安全区 + 48 顶栏
    final Rect back = tester.getRect(
      find.byKey(const ValueKey<String>('feature-back')),
    );
    expect(back.top, 44);
    expect(back.width, 48);
    expect(back.height, 48);
    expect(tester.getRect(find.byType(FeatureCard).first).top, 104); // 44+48+12

    await _pumpPage(
      tester,
      SettingsPage(
        client: client,
        account: const AccountEntry(id: 'admin', name: '管理员A', initial: '管'),
        profile: const AccountProfile(userId: 'admin', displayName: '管理员A'),
      ),
      safeTop: 44,
    );
    final Rect settingsBack = tester.getRect(
      find.byKey(const ValueKey<String>('settings-back')),
    );
    expect(settingsBack.top, 44);
    expect(settingsBack.width, greaterThanOrEqualTo(40));
    expect(settingsBack.height, greaterThanOrEqualTo(40));
    expect(
      tester
          .getRect(find.byKey(const ValueKey<String>('settings-account-name')))
          .top,
      172 + 44,
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('设置首页 390×844/430×932：44px 紧凑返回栏、热区 48×44、正文从 y=44 开始', (
    WidgetTester tester,
  ) async {
    final _HeaderClient client = _HeaderClient();
    for (final (double w, double h) in <(double, double)>[
      (390, 844),
      (430, 932),
    ]) {
      await _pumpPage(
        tester,
        SettingsPage(
          client: client,
          account: const AccountEntry(id: 'admin', name: '管理员A', initial: '管'),
          profile: const AccountProfile(userId: 'admin', displayName: '管理员A'),
        ),
        width: w,
        height: h,
      );
      final Rect back = tester.getRect(
        find.byKey(const ValueKey<String>('settings-back')),
      );
      expect(back.top, 0);
      expect(back.width, greaterThanOrEqualTo(40));
      expect(back.height, greaterThanOrEqualTo(40));
      expect(back.height, 44);
      expect(tester.getRect(find.byType(ListView)).top, 44);
      expect(
        tester
            .getRect(
              find.byKey(const ValueKey<String>('settings-account-name')),
            )
            .top,
        172,
      );
      expect(tester.takeException(), isNull);
    }
  });

  testWidgets('账号信息页正文独立滚动，不压坏顶栏与滚动区域', (WidgetTester tester) async {
    final _HeaderClient client = _HeaderClient();
    await _pumpPage(
      tester,
      AccountInfoPage(
        client: client,
        profile: const AccountProfile(
          userId: 'admin',
          displayName: '管理员A',
          deptName: '研发部',
        ),
        onLogout: () async {},
      ),
    );
    final double beforeTop = tester.getRect(find.byType(FeatureCard).first).top;
    await tester.drag(find.byType(ListView), const Offset(0, -500));
    await tester.pumpAndSettle();
    final double afterTop = tester.getRect(find.byType(FeatureCard).first).top;
    expect(afterTop, lessThan(beforeTop));
    _expectFeatureHeader48(tester);
    expect(tester.getRect(find.byType(AppBar).first).height, 48);
    expect(tester.takeException(), isNull);
  });

  testWidgets('FeatureScaffold 副标题 + 右侧操作：48px 内垂直居中不溢出', (
    WidgetTester tester,
  ) async {
    await _pumpPage(
      tester,
      FeatureScaffold(
        compact: true,
        title: '测试页',
        subtitle: '副标题说明',
        actions: <Widget>[
          IconButton(
            tooltip: '操作',
            onPressed: () {},
            icon: const Icon(Icons.refresh, size: 20),
          ),
        ],
        body: const SizedBox.expand(),
      ),
    );
    _expectFeatureHeader48(tester);
    expect(find.text('测试页'), findsOneWidget);
    expect(find.text('副标题说明'), findsOneWidget);
    expect(tester.getRect(find.byType(AppBar).first).height, 48);
    expect(tester.takeException(), isNull);
  });
}
