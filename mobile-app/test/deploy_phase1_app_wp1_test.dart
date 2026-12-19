import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/api_client.dart';
import 'package:mobile_app/core/deploy_reference_fixtures.dart';
import 'package:mobile_app/core/deploy_reference_model.dart';
import 'package:mobile_app/core/deploy_reference_models.dart';
import 'package:mobile_app/core/feature_models.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/core/settings_models.dart';
import 'package:mobile_app/pages/deploy_reference_page.dart';
import 'package:mobile_app/pages/settings_page.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:mobile_app/widgets/account_panel.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/fake_account_defaults.dart';

const int _fixedNow = 1797650000000;

class _SettingsClient extends ApiClient with FakeAccountDefaults {
  _SettingsClient() : super(token: 'mock-token', baseUrl: 'https://probe.test');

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
  Future<List<AuthSessionInfo>> fetchAuthSessions() async =>
      const <AuthSessionInfo>[];
}

Future<void> _pumpDeploy(
  WidgetTester tester, {
  double width = 390,
  double height = 844,
}) async {
  tester.view.physicalSize = Size(width, height);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.light(),
      home: DeployReferencePage(clock: () => _fixedNow, autoTick: false),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _scrollTap(WidgetTester tester, String key) async {
  final Finder f = find.byKey(ValueKey<String>(key));
  await tester.ensureVisible(f);
  await tester.pumpAndSettle();
  await tester.tap(f);
  await tester.pumpAndSettle();
}

FilledButton _filled(WidgetTester tester, String key) {
  return tester.widget<FilledButton>(find.byKey(ValueKey<String>(key)));
}

class _CountingHttpOverrides extends HttpOverrides {
  int clientCreations = 0;

  @override
  HttpClient createHttpClient(SecurityContext? context) {
    clientCreations++;
    return super.createHttpClient(context);
  }
}

void main() {
  group('DeployReference 状态模型（与 Web 对齐）', () {
    test('默认 runtime 关：device_local 禁用，server_reserved 永远硬禁用', () {
      final DeployMockState state = createDeployMockState(_fixedNow);
      final DeployDevice online = state.devices.first;
      expect(state.mock, isTrue);
      expect(state.runtimeEnabled, isFalse);
      expect(state.source, 'mock-fixture://bu-phase1-app-wp1');
      final DeployDeviceAvailability local = deployDeviceSelectable(
        state,
        online,
      );
      expect(local.selectable, isFalse);
      expect(local.reason, 'runtime_disabled');
      final DeployProvider reserved = state.providers.firstWhere(
        (DeployProvider p) => p.id == DeployProviderId.serverReserved,
      );
      final DeployDeviceAvailability res = deployProviderAvailability(
        state,
        reserved,
      );
      expect(res.selectable, isFalse);
      expect(res.reason, 'reserved_not_implemented');
      expect(reserved.hardDisabled, isTrue);
    });

    test('runtime 开启后仅在线且不忙的本地设备可选；离线仍禁用', () {
      final DeployMockState off = createDeployMockState(_fixedNow);
      final DeployMockState on = deploySetRuntimeEnabled(
        off,
        true,
        _fixedNow + 1,
      );
      expect(deployDeviceSelectable(on, on.devices[0]).selectable, isTrue);
      final DeployDeviceAvailability offline = deployDeviceSelectable(
        on,
        on.devices[1],
      );
      expect(offline.selectable, isFalse);
      expect(offline.reason, 'device_offline');
    });

    test('Mock 派发：runtime 关返回 409 runtime_disabled；开则创建 queued APP 任务', () {
      final DeployMockState off = createDeployMockState(_fixedNow);
      final DeployMutationResult blocked = deployCreateMockTask(
        off,
        _fixedNow + 1,
        createdFrom: DeployCreatedFrom.app,
      );
      expect(blocked.error?.http, 409);
      expect(blocked.error?.code, 'runtime_disabled');
      expect(blocked.state.tasks.length, off.tasks.length);

      final DeployMockState on = deploySetRuntimeEnabled(
        off,
        true,
        _fixedNow + 1,
      );
      final DeployMutationResult created = deployCreateMockTask(
        on,
        _fixedNow + 2,
        createdFrom: DeployCreatedFrom.app,
      );
      expect(created.error, isNull);
      expect(created.taskId, 't_mock_new_1');
      final DeployTask task = created.state.tasks.first;
      expect(task.phase, DeployTaskPhase.queued);
      expect(task.createdFrom, DeployCreatedFrom.app);
      expect(task.runtime, DeployRuntimeKind.phase1);
    });

    test(
      '取消：queued 立即 canceled；lease 进入 canceling，10s 到期强制 canceled 不走 offline',
      () {
        final DeployMockState state = deploySetRuntimeEnabled(
          createDeployMockState(_fixedNow),
          true,
          _fixedNow,
        );
        final DeployMutationResult queued = deployRequestCancelMock(
          state,
          't_mock_queued',
          _fixedNow + 1,
        );
        final DeployTask q = queued.state.tasks.firstWhere(
          (DeployTask t) => t.taskId == 't_mock_queued',
        );
        expect(q.phase, DeployTaskPhase.canceled);
        expect(queued.error, isNull);

        final DeployMutationResult active = deployRequestCancelMock(
          state,
          't_mock_lease',
          _fixedNow + 2,
        );
        final DeployTask a = active.state.tasks.firstWhere(
          (DeployTask t) => t.taskId == 't_mock_lease',
        );
        expect(a.phase, DeployTaskPhase.canceling);
        expect(a.cancelDeadlineMs, _fixedNow + 2 + deployCancelGraceMs);
        final DeployMockState after = deployAdvanceMockState(
          active.state,
          _fixedNow + 2 + deployCancelGraceMs,
        );
        final DeployTask done = after.tasks.firstWhere(
          (DeployTask t) => t.taskId == 't_mock_lease',
        );
        expect(done.phase, DeployTaskPhase.canceled);
        expect(done.errorCode, 'canceled_by_user');
        expect(done.errorCode, isNot('device_offline'));
        expect(done.leaseState, DeployLeaseState.released);
      },
    );

    test('审批：不能自审批、过期 409、allow/deny 与 runtime 门控', () {
      final DeployMockState base = deploySetRuntimeEnabled(
        createDeployMockState(_fixedNow),
        true,
        _fixedNow,
      );
      final DeployTask approvalTask = base.tasks.firstWhere(
        (DeployTask t) => t.taskId == 't_mock_approval',
      );
      final DeployApproval approval = approvalTask.approval!;
      expect(
        deployApprovalViewerEligibility(base, approval, _fixedNow).ok,
        isTrue,
      );
      final DeployMockState initiator = deploySetViewerRole(
        base,
        DeployViewerRole.initiator,
      );
      final DeployDecisionEligibility self = deployApprovalViewerEligibility(
        initiator,
        approval,
        _fixedNow,
      );
      expect(self.ok, isFalse);
      expect(self.code, 'self_approval_forbidden');
      final DeployMutationResult selfDenied = deployDecideMockApproval(
        initiator,
        't_mock_approval',
        'allow',
        _fixedNow + 1,
      );
      expect(selfDenied.error?.http, 403);
      expect(selfDenied.error?.code, 'self_approval_forbidden');

      final DeployMockState off = createDeployMockState(_fixedNow);
      final DeployMutationResult offDenied = deployDecideMockApproval(
        off,
        't_mock_approval',
        'allow',
        _fixedNow + 1,
      );
      expect(offDenied.error?.code, 'runtime_disabled');

      final DeployMutationResult allowed = deployDecideMockApproval(
        base,
        't_mock_approval',
        'allow',
        _fixedNow + 2,
      );
      expect(allowed.error, isNull);
      final DeployTask afterAllow = allowed.state.tasks.firstWhere(
        (DeployTask t) => t.taskId == 't_mock_approval',
      );
      expect(afterAllow.approval?.status, DeployApprovalStatus.allowed);
      expect(afterAllow.approval?.decisionSource, 'mock');
      expect(afterAllow.phase, DeployTaskPhase.leaseActive);

      final DeployMutationResult denied = deployDecideMockApproval(
        base,
        't_mock_approval',
        'deny',
        _fixedNow + 3,
      );
      final DeployTask afterDeny = denied.state.tasks.firstWhere(
        (DeployTask t) => t.taskId == 't_mock_approval',
      );
      expect(afterDeny.approval?.status, DeployApprovalStatus.denied);
      expect(afterDeny.phase, DeployTaskPhase.canceled);
      expect(afterDeny.errorCode, 'approval_denied');

      final DeployMockState expiredState = deployAdvanceMockState(
        base,
        _fixedNow + 5 * 60 * 1000 + 1,
      );
      final DeployTask expiredTask = expiredState.tasks.firstWhere(
        (DeployTask t) => t.taskId == 't_mock_approval',
      );
      expect(expiredTask.approval?.status, DeployApprovalStatus.expired);
      expect(expiredTask.phase, DeployTaskPhase.canceled);
      expect(expiredTask.errorCode, 'approval_expired');
      final DeployDecisionEligibility expired = deployApprovalViewerEligibility(
        expiredState,
        expiredTask.approval!,
        _fixedNow + 5 * 60 * 1000 + 1,
      );
      expect(expired.code, 'approval_expired');
      expect(expired.ok, isFalse);
    });

    test('未知事件忽略且不改任务；旧 native 只读不可取消', () {
      final DeployMockState state = createDeployMockState(_fixedNow);
      final DeployRuntimeEventResult result = deployReduceRuntimeEvent(
        state,
        const DeployRuntimeEventEnvelope(
          seq: 42,
          event: 'runtime.future_event',
          taskId: 't_mock_lease',
        ),
        _fixedNow + 1,
      );
      expect(result.ignored, isTrue);
      expect(result.reason, 'unknown_event_ignored');
      expect(result.state.tasks.length, state.tasks.length);
      for (int i = 0; i < state.tasks.length; i++) {
        expect(result.state.tasks[i].phase, state.tasks[i].phase);
        expect(result.state.tasks[i].status, state.tasks[i].status);
      }
      expect(result.state.logs.last.ignored, isTrue);
      expect(result.state.logs.last.type, 'runtime.future_event');

      final DeployMutationResult nativeCancel = deployRequestCancelMock(
        state,
        't_mock_native',
        _fixedNow + 1,
      );
      expect(nativeCancel.error?.code, 'native_readonly');
      expect(
        deployIsCancelableTask(
          state.tasks.firstWhere((DeployTask t) => t.taskId == 't_mock_native'),
          _fixedNow,
        ),
        isFalse,
      );
    });
  });

  group('DeployReferencePage Widget（Mock 参考界面）', () {
    testWidgets(
      '显式 MOCK 标识；默认 runtime 关，仅 device_local 可选规则与 server_reserved 硬禁用',
      (WidgetTester tester) async {
        await _pumpDeploy(tester);
        expect(
          find.byKey(const ValueKey<String>('mock-banner')),
          findsOneWidget,
        );
        expect(find.text('MOCK 参考界面'), findsOneWidget);
        expect(
          find.textContaining('source: mock-fixture://bu-phase1-app-wp1'),
          findsOneWidget,
        );

        final Finder localRow = find.byKey(
          const ValueKey<String>('device-option-dev_local_win_01'),
        );
        final Finder reservedRow = find.byKey(
          const ValueKey<String>('device-option-server_reserved'),
        );
        expect(localRow, findsOneWidget);
        expect(reservedRow, findsOneWidget);
        expect(tester.widget<InkWell>(localRow).onTap, isNull);
        expect(
          find.descendant(of: reservedRow, matching: find.byType(InkWell)),
          findsNothing,
        );
        expect(find.textContaining('runtime_disabled'), findsWidgets);
        expect(find.textContaining('reserved_not_implemented'), findsWidgets);
        expect(find.textContaining('硬禁用'), findsWidgets);
        expect(tester.takeException(), isNull);
      },
    );

    testWidgets('runtime 关闭时模拟派发返回 409 runtime_disabled；开启后可派发 queued 任务', (
      WidgetTester tester,
    ) async {
      await _pumpDeploy(tester);
      await _scrollTap(tester, 'mock-dispatch');
      expect(
        find.byKey(const ValueKey<String>('deploy-error-409')),
        findsOneWidget,
      );
      expect(find.text('HTTP 409 · runtime_disabled'), findsOneWidget);
      expect(
        find.byKey(const ValueKey<String>('task-item-t_mock_new_1')),
        findsNothing,
      );

      await _scrollTap(tester, 'mock-runtime-switch');
      final Finder online = find.byKey(
        const ValueKey<String>('device-option-dev_local_win_01'),
      );
      final Finder offline = find.byKey(
        const ValueKey<String>('device-option-dev_local_win_02'),
      );
      expect(tester.widget<InkWell>(online).onTap, isNotNull);
      expect(tester.widget<InkWell>(offline).onTap, isNull);
      expect(
        find.byKey(const ValueKey<String>('device-reason-dev_local_win_02')),
        findsOneWidget,
      );
      expect(tester.takeException(), isNull);

      await _scrollTap(tester, 'mock-dispatch');
      expect(
        find.byKey(const ValueKey<String>('deploy-error-409')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey<String>('task-item-t_mock_new_1')),
        findsOneWidget,
      );
      expect(find.textContaining('Mock：已创建排队任务'), findsOneWidget);
      // 新任务为当前选中，来源应显示 APP
      expect(find.textContaining('createdFrom: APP'), findsNothing); // 不暴露内部字段名
      expect(find.textContaining('（APP）'), findsOneWidget);
    });

    testWidgets('任务状态：queued 无倒计时、lease/grace/canceling 倒计时、offline 终态', (
      WidgetTester tester,
    ) async {
      await _pumpDeploy(tester);
      await _scrollTap(tester, 'task-item-t_mock_queued');
      expect(
        find.byKey(const ValueKey<String>('state-box-queued')),
        findsOneWidget,
      );
      expect(find.textContaining('队列位置 #2'), findsWidgets);

      await _scrollTap(tester, 'task-item-t_mock_lease');
      expect(
        find.byKey(const ValueKey<String>('state-box-lease')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('lease-countdown')),
        findsOneWidget,
      );
      expect(find.textContaining('剩余 00:30'), findsOneWidget);

      await _scrollTap(tester, 'task-item-t_mock_grace');
      expect(
        find.byKey(const ValueKey<String>('state-box-grace')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('grace-countdown')),
        findsOneWidget,
      );
      expect(find.textContaining('剩余 00:46'), findsOneWidget);

      await _scrollTap(tester, 'task-item-t_mock_canceling');
      expect(
        find.byKey(const ValueKey<String>('state-box-canceling')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('cancel-countdown')),
        findsOneWidget,
      );
      expect(find.textContaining('截止倒计时 00:10'), findsOneWidget);
      expect(_filled(tester, 'cancel-task-btn').onPressed, isNull);

      await _scrollTap(tester, 'task-item-t_mock_offline');
      expect(
        find.byKey(const ValueKey<String>('state-box-offline')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('cancel-task-btn')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey<String>('cancel-unavailable')),
        findsOneWidget,
      );
      expect(tester.takeException(), isNull);
    });

    testWidgets('取消二次确认：先取消不改变状态；确认后 queued 立即取消，lease 进入 canceling 10s', (
      WidgetTester tester,
    ) async {
      await _pumpDeploy(tester);
      await _scrollTap(tester, 'task-item-t_mock_queued');
      await _scrollTap(tester, 'cancel-task-btn');
      expect(
        find.byKey(const ValueKey<String>('cancel-confirm-dialog')),
        findsOneWidget,
      );
      await _scrollTap(tester, 'cancel-confirm-dismiss');
      expect(
        find.byKey(const ValueKey<String>('cancel-confirm-dialog')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey<String>('state-box-queued')),
        findsOneWidget,
      );

      await _scrollTap(tester, 'cancel-task-btn');
      expect(
        find.byKey(const ValueKey<String>('cancel-confirm-dialog')),
        findsOneWidget,
      );
      await _scrollTap(tester, 'cancel-confirm-ok');
      expect(
        find.byKey(const ValueKey<String>('state-box-canceled')),
        findsOneWidget,
      );
      expect(find.textContaining('Mock：排队任务已取消'), findsOneWidget);

      await _scrollTap(tester, 'task-item-t_mock_lease');
      await _scrollTap(tester, 'cancel-task-btn');
      await _scrollTap(tester, 'cancel-confirm-ok');
      expect(
        find.byKey(const ValueKey<String>('state-box-canceling')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('cancel-countdown')),
        findsOneWidget,
      );
      expect(find.textContaining('截止倒计时 00:10'), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    testWidgets('审批：倒计时、不能自审批、切换其他管理员可 allow/deny', (
      WidgetTester tester,
    ) async {
      await _pumpDeploy(tester);
      expect(find.byKey(const ValueKey<String>('mock-notice')), findsNothing);
      await _scrollTap(tester, 'mock-runtime-switch');
      expect(
        find.byKey(const ValueKey<String>('approval-card')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('approval-countdown')),
        findsOneWidget,
      );
      expect(find.text('05:00'), findsOneWidget);
      expect(find.textContaining('不能自审批'), findsWidgets);
      expect(_filled(tester, 'approval-allow').onPressed, isNotNull);
      expect(_filled(tester, 'approval-deny').onPressed, isNotNull);

      await _scrollTap(tester, 'mock-viewer-initiator');
      expect(
        find.byKey(const ValueKey<String>('self-approval-blocked')),
        findsOneWidget,
      );
      expect(_filled(tester, 'approval-allow').onPressed, isNull);
      expect(_filled(tester, 'approval-deny').onPressed, isNull);
      expect(find.textContaining('self_approval_forbidden'), findsWidgets);

      await _scrollTap(tester, 'mock-viewer-other');
      expect(_filled(tester, 'approval-allow').onPressed, isNotNull);
      await _scrollTap(tester, 'approval-allow');
      expect(
        find.byKey(const ValueKey<String>('approval-result')),
        findsOneWidget,
      );
      expect(find.textContaining('已允许（Mock）'), findsWidgets);
      expect(find.textContaining('decision_source: mock'), findsWidgets);
      expect(
        find.byKey(const ValueKey<String>('state-box-lease')),
        findsOneWidget,
      );
      expect(find.textContaining('HTTP 409 · approval_expired'), findsNothing);
      expect(tester.takeException(), isNull);
    });

    testWidgets('审批拒绝与过期：deny 后任务取消；过期 409 状态不可再审批', (
      WidgetTester tester,
    ) async {
      await _pumpDeploy(tester);
      await _scrollTap(tester, 'mock-runtime-switch');
      await _scrollTap(tester, 'approval-deny');
      expect(find.textContaining('已拒绝（Mock）'), findsWidgets);
      expect(
        find.byKey(const ValueKey<String>('state-box-canceled')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('cancel-unavailable')),
        findsOneWidget,
      );

      await _scrollTap(tester, 'task-item-t_mock_approval_expired');
      expect(
        find.byKey(const ValueKey<String>('approval-expired-notice')),
        findsOneWidget,
      );
      expect(find.textContaining('409 approval_expired'), findsWidgets);
      expect(find.text('00:00'), findsOneWidget);
      expect(_filled(tester, 'approval-allow').onPressed, isNull);
      expect(_filled(tester, 'approval-deny').onPressed, isNull);
      expect(tester.takeException(), isNull);
    });

    testWidgets('证据不可用降级与恢复、注入未知事件被忽略', (WidgetTester tester) async {
      await _pumpDeploy(tester);
      expect(
        find.byKey(const ValueKey<String>('evidence-available')),
        findsOneWidget,
      );
      await _scrollTap(tester, 'mock-evidence-toggle');
      expect(
        find.byKey(const ValueKey<String>('evidence-unavailable')),
        findsOneWidget,
      );
      expect(find.textContaining('evidence_unavailable'), findsWidgets);
      await _scrollTap(tester, 'evidence-retry');
      expect(
        find.byKey(const ValueKey<String>('evidence-available')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('evidence-unavailable')),
        findsNothing,
      );

      await _scrollTap(tester, 'mock-inject-unknown');
      expect(find.text('已忽略未知事件 1'), findsOneWidget);
      expect(
        find.byKey(const ValueKey<String>('unknown-event-notice')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('unknown-event-ignored')),
        findsOneWidget,
      );
      expect(find.textContaining('runtime.future_event'), findsWidgets);
      // 任务数量与状态不变
      expect(
        find.byKey(const ValueKey<String>('task-item-t_mock_approval')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('approval-card')),
        findsOneWidget,
      );
      expect(tester.takeException(), isNull);
    });

    testWidgets('旧 native 只读兼容：无取消/审批/Phase1 证据入口', (
      WidgetTester tester,
    ) async {
      await _pumpDeploy(tester);
      await _scrollTap(tester, 'task-item-t_mock_native');
      expect(
        find.byKey(const ValueKey<String>('native-compat-note')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('native-readonly-note')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('native-evidence-note')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('cancel-task-btn')),
        findsNothing,
      );
      expect(find.byKey(const ValueKey<String>('approval-card')), findsNothing);
      expect(find.textContaining('已完成（旧 native）'), findsWidgets);
      expect(tester.takeException(), isNull);
    });

    testWidgets('窄屏 320×640 无溢出、页面可滚动到底', (WidgetTester tester) async {
      await _pumpDeploy(tester, width: 320, height: 640);
      expect(tester.takeException(), isNull);
      expect(
        tester
            .getSize(
              find.byKey(const ValueKey<String>('deploy-reference-scroll')),
            )
            .width,
        320,
      );
      await _scrollTap(tester, 'mock-runtime-switch');
      await _scrollTap(tester, 'mock-dispatch');
      await tester.ensureVisible(
        find.byKey(const ValueKey<String>('event-log')),
      );
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey<String>('event-log')), findsOneWidget);
      expect(find.textContaining('兼容性说明'), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    testWidgets('界面不发起真实网络请求，源码无网络/WS 依赖', (WidgetTester tester) async {
      final HttpOverrides? previous = HttpOverrides.current;
      final _CountingHttpOverrides overrides = _CountingHttpOverrides();
      HttpOverrides.global = overrides;
      addTearDown(() => HttpOverrides.global = previous);

      await _pumpDeploy(tester);
      await _scrollTap(tester, 'mock-runtime-switch');
      await _scrollTap(tester, 'mock-dispatch');
      await _scrollTap(tester, 'mock-inject-unknown');
      await _scrollTap(tester, 'mock-evidence-toggle');
      await _scrollTap(tester, 'task-item-t_mock_approval');
      expect(_filled(tester, 'approval-allow').onPressed, isNotNull);
      await _scrollTap(tester, 'approval-allow');
      expect(overrides.clientCreations, 0);
      expect(tester.takeException(), isNull);

      for (final String path in <String>[
        'lib/pages/deploy_reference_page.dart',
        'lib/core/deploy_reference_models.dart',
        'lib/core/deploy_reference_model.dart',
        'lib/core/deploy_reference_fixtures.dart',
      ]) {
        final List<String> imports = File(path)
            .readAsLinesSync()
            .where((String l) => l.trimLeft().startsWith('import '))
            .toList();
        final String joined = imports.join('\n');
        expect(joined.contains('api_client'), isFalse, reason: path);
        expect(joined.contains('dio'), isFalse, reason: path);
        expect(joined.contains('web_socket'), isFalse, reason: path);
        expect(joined.contains('http/'), isFalse, reason: path);
      }
    });

    testWidgets('独立入口：设置页新增“执行控制（参考）”MOCK 入口且不破坏现有设置', (
      WidgetTester tester,
    ) async {
      SharedPreferences.setMockInitialValues(<String, Object>{});
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      final _SettingsClient client = _SettingsClient();
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light(),
          home: SettingsPage(
            client: client,
            account: const AccountEntry(
              id: 'admin',
              name: '管理员A',
              initial: '管',
            ),
            profile: const AccountProfile(userId: 'admin', displayName: '管理员A'),
          ),
        ),
      );
      await tester.pumpAndSettle();
      // 既有设置入口仍在
      expect(find.text('账号信息'), findsOneWidget);
      expect(find.text('订阅与额度管理'), findsOneWidget);
      expect(find.text('执行控制（参考）'), findsOneWidget);
      expect(find.text('MOCK'), findsOneWidget);

      final Finder row = find.byKey(
        const ValueKey<String>('settings-row-deploy-reference'),
      );
      await tester.scrollUntilVisible(
        row,
        240,
        scrollable: find.byType(Scrollable).first,
      );
      await tester.pumpAndSettle();
      await tester.tap(row);
      await tester.pumpAndSettle();
      expect(
        find.byKey(const ValueKey<String>('deploy-reference')),
        findsOneWidget,
      );
      expect(find.byKey(const ValueKey<String>('mock-banner')), findsOneWidget);
      expect(find.text('MOCK 参考界面'), findsOneWidget);
      expect(tester.takeException(), isNull);
    });
  });
}
