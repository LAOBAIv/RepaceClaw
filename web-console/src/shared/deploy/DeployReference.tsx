import { useEffect, useState } from "react";
import {
  approvalEffectiveStatus,
  approvalRemainingMs,
  approvalViewerEligibility,
  deviceSelectable,
  dispatchDeviceGate,
  formatClock,
  formatCountdown,
  isCancelableTask,
  phaseTone,
  providerAvailability,
  taskEffectivePhase,
  taskStatusLabel
} from "./model";
import { PHASE1_DEPLOY_FLAG_NAME } from "./flag";
import { useDeployRuntime } from "./useDeployRuntime";
import type { DeployPlatform, DeployTaskPhase } from "./types";
import "./deploy-reference.css";

function phaseTitle(phase: DeployTaskPhase): string {
  switch (phase) {
    case "queued":
      return "queued · 排队中";
    case "lease_active":
      return "lease · 执行中";
    case "grace":
      return "grace · 宽限期";
    case "offline":
      return "offline · 设备离线";
    case "canceling":
      return "canceling · 取消中";
    case "waiting_approval":
      return "等待审批";
    case "canceled":
      return "canceled · 已取消";
    case "completed":
      return "completed · 已完成";
    case "failed":
      return "failed · 失败";
    case "unknown":
      return "unknown · 状态未知";
    default:
      return phase;
  }
}

export function DeployReference({ platform }: { platform: DeployPlatform }) {
  const isH5 = platform === "h5";
  const r = useDeployRuntime(isH5 ? "H5(WAP)" : "PC Web");
  const [now, setNow] = useState(() => Date.now());
  const [instruction, setInstruction] = useState("");
  const [cancelTaskId, setCancelTaskId] = useState<string | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const state = r.controlState;
  const selectedTask = r.selectedTask;
  const selectedPhase: DeployTaskPhase | null = selectedTask ? taskEffectivePhase(selectedTask, now) : null;
  const approval = selectedTask?.approval ?? null;
  const approvalStatus = approval ? approvalEffectiveStatus(approval, now) : null;
  const approvalRemaining = approval ? approvalRemainingMs(approval, now) : 0;
  const eligibility = approval ? approvalViewerEligibility(state, approval, now) : null;
  const canClickApproval =
    !r.readOnly &&
    r.busyAction !== "decide" &&
    !!approval &&
    approvalStatus === "pending" &&
    !!eligibility?.ok &&
    selectedTask?.phase === "waiting_approval";
  const ignoredCount = r.unknownEvents;
  const localProvider = state.providers.find((p) => p.id === "device_local");
  const reservedProvider = state.providers.find((p) => p.id === "server_reserved");
  const reservedAvail = reservedProvider ? providerAvailability(state, reservedProvider) : null;
  const selectedDevice = state.devices.find((d) => d.device_id === r.selectedDeviceId) ?? null;
  const selectedDeviceAvail = selectedDevice ? deviceSelectable(state, selectedDevice) : null;
  const selectedDispatchGate = selectedDevice ? dispatchDeviceGate(state, selectedDevice) : null;
  const dispatchBlocked = !!selectedDevice && !selectedDispatchGate?.selectable;
  const viewerIsInitiator =
    !!approval && r.viewerId !== "anonymous" && r.viewerId === approval.initiated_by;
  const onlineCount = state.devices.filter((d) => d.status === "online").length;
  const approvedCount = state.devices.filter((d) => d.approved).length;
  const phase1Tasks = state.tasks.filter((t) => t.runtime === "phase1");
  const nativeTasks = state.tasks.filter((t) => t.runtime === "native");

  const onConfirmCancel = () => {
    const taskId = cancelTaskId;
    setCancelTaskId(null);
    if (taskId) void r.cancelSelected("canceled_by_user");
  };

  if (r.loadState === "flag_off") {
    return (
      <div className={`dref${isH5 ? " dref-h5" : " dref-web"}`} data-testid="deploy-reference" data-platform={platform} data-flag="off" data-load-state="flag_off">
        <section className="dref-banner" data-testid="deploy-flag-off">
          <div className="dref-banner-top">
            <span className="dref-pill dref-pill-ghost">FEATURE FLAG OFF</span>
            <strong>Phase 1 执行控制尚未启用</strong>
          </div>
          <p>
            功能开关 <code>{PHASE1_DEPLOY_FLAG_NAME}</code> 默认关闭（当前为关闭态）。本页不会发起任何 Phase1 接口请求，也不展示任何 Mock 或假数据。
            仅当构建显式设置 <code>{PHASE1_DEPLOY_FLAG_NAME}=1</code> 且后端提供 Phase1 路由时才接入真实控制面；服务端开关保持默认关闭。
          </p>
        </section>
      </div>
    );
  }

  if (r.loadState === "loading") {
    return (
      <div className={`dref${isH5 ? " dref-h5" : " dref-web"}`} data-testid="deploy-reference" data-platform={platform} data-flag="on" data-load-state="loading">
        <section className="dref-banner" data-testid="deploy-loading">
          <div className="dref-banner-top">
            <span className="dref-pill dref-pill-ghost">REAL API</span>
            <strong>正在读取 Phase 1 执行控制状态…</strong>
          </div>
          <p>读取 /api/v1/runtime/status、/api/v1/executor-providers、/api/v1/runtime/devices。</p>
        </section>
      </div>
    );
  }

  if (r.loadState === "routes_unavailable" || r.loadState === "unauthorized" || r.loadState === "error") {
    const title =
      r.loadState === "routes_unavailable"
        ? "Phase 1 执行控制接口不可用"
        : r.loadState === "unauthorized"
          ? "登录态无效或已过期"
          : "无法读取 Phase 1 执行控制状态";
    const desc =
      r.loadState === "routes_unavailable"
        ? "后端未提供 Phase1 执行控制路由（/api/v1/runtime/status、/executor-providers 或 /runtime/devices 返回 404/405/501）。当前界面明确显示不可用，不展示任何 Mock 或假数据。"
        : r.error?.message || "后端暂不可用，请稍后重试。";
    return (
      <div className={`dref${isH5 ? " dref-h5" : " dref-web"}`} data-testid="deploy-reference" data-platform={platform} data-flag="on" data-load-state={r.loadState}>
        <section className="dref-banner" data-testid="deploy-unavailable" data-state={r.loadState}>
          <div className="dref-banner-top">
            <span className="dref-pill dref-pill-danger">{r.loadState === "routes_unavailable" ? "ROUTES UNAVAILABLE" : r.loadState.toUpperCase()}</span>
            <strong>{title}</strong>
          </div>
          <p>{desc}</p>
          {r.error && (
            <p>
              HTTP {r.error.http} · {r.error.code}
              {r.error.context ? ` · ${r.error.context}` : ""}
            </p>
          )}
          <button type="button" className="dref-btn" data-testid="deploy-unavailable-retry" onClick={r.refresh}>
            重试
          </button>
        </section>
      </div>
    );
  }

  const taskList = (
    <div className={isH5 ? "dref-task-strip" : "dref-tasks"} data-testid="task-run-list">
      <div className="dref-section-head">
        <h3>任务运行态</h3>
        <span className="dref-pill" data-testid="task-count-pill">
          Phase1 · {phase1Tasks.length} 条{nativeTasks.length ? ` · 旧 native ${nativeTasks.length}` : ""}
        </span>
      </div>
      <div className={isH5 ? "dref-task-strip-scroll" : "dref-task-list"}>
        {state.tasks.length === 0 ? (
          <div className="dref-empty" data-testid="task-list-empty">
            暂无真实任务。选择可用本地设备并填写指令后可创建任务；历史旧 native 任务若存在会只读显示在此。
          </div>
        ) : (
          state.tasks.map((task) => {
            const phase = taskEffectivePhase(task, now);
            const active = task.task_id === selectedTask?.task_id;
            return (
              <button
                key={task.task_id}
                type="button"
                className={`dref-task-item${active ? " is-on" : ""}`}
                data-testid={`task-item-${task.task_id}`}
                aria-pressed={active}
                onClick={() => r.selectTask(task.task_id)}
              >
                <span className="dref-task-item-top">
                  <span className={`dref-status dref-tone-${task.runtime === "native" ? "neutral" : phaseTone(phase)}`}>
                    {taskStatusLabel(task, now)}
                  </span>
                  <span className="dref-mini-tag">{task.runtime === "native" ? "旧 native" : task.provider}</span>
                </span>
                <span className="dref-task-item-title">{task.title}</span>
                <span className="dref-task-item-meta">
                  {task.task_id} · {phaseTitle(phase)}
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );

  return (
    <div
      className={`dref${isH5 ? " dref-h5" : " dref-web"}`}
      data-testid="deploy-reference"
      data-platform={platform}
      data-flag="on"
      data-mock="false"
      data-load-state={r.loadState}
      data-read-only={r.readOnly ? "true" : "false"}
      data-runtime-enabled={r.runtimeEnabled ? "true" : "false"}
    >
      <section className="dref-banner" data-testid="runtime-banner" data-source="real-phase1-api">
        <div className="dref-banner-top">
          <span className="dref-pill dref-pill-ok">REAL API · {r.readOnly ? "READ-ONLY" : "LIVE"}</span>
          <strong>BU Phase 1 · 执行控制（Web / H5 · WP2 真实接口接入）</strong>
          <span className="dref-pill dref-pill-ghost">api: /api/v1/runtime · flag on</span>
        </div>
        <p>
          {r.readOnly
            ? "后端暂不可用：当前为最后一次成功读取的真实快照只读降级，所有派发/取消/审批写操作均已禁用，不显示 Mock 假数据。"
            : "已接入真实 Phase1 控制面：设备列表、runtime 状态、任务创建/详情/SSE 事件流、审批 allow/deny 与取消均请求同源 /api/v1。敏感审批凭据不进入 UI、日志或本地存储；不连接设备 WS。"}
        </p>
      </section>

      <div className="dref-toolbar" data-testid="runtime-toolbar">
        <div className="dref-toolbar-row">
          <span className="dref-switch" data-testid="runtime-switch-readonly" data-enabled={r.runtimeEnabled ? "true" : "false"} aria-label="全局 runtime 开关（服务端只读）">
            <span className="dref-switch-track" aria-hidden="true" style={{ opacity: r.runtimeEnabled ? 1 : 0.55 }}>
              <span style={{ transform: r.runtimeEnabled ? "translateX(18px)" : "none" }} />
            </span>
            <span>
              全局 runtime 开关：<b>{r.runtimeEnabled ? "开" : "关（默认）"}</b>
            </span>
          </span>
          <span className="dref-chip" data-testid="sse-state" data-state={r.sseState}>
            SSE：{r.sseState === "open" ? "已连接" : r.sseState === "connecting" ? "连接中…" : r.sseState === "closed" ? "已结束" : r.sseState === "error" ? "重试中" : "未订阅"}
          </span>
          <span className="dref-chip" data-testid="viewer-chip">
            当前用户：{r.viewerName}（{r.viewerId}）
          </span>
        </div>
        <div className="dref-toolbar-row">
          <button type="button" className="dref-btn" data-testid="runtime-refresh" onClick={r.refresh}>
            刷新真实状态
          </button>
          <span className="dref-pill" data-testid="server-executor-hard-disabled">
            server_reserved：{r.serverExecutorHardDisabled ? "硬禁用" : "未确认"}
          </span>
          {r.statusPhase && <span className="dref-chip">服务端阶段：{r.statusPhase}</span>}
        </div>
        <div className="dref-toolbar-hint">
          真实控制面只读状态：本页不提供开启 runtime 开关的入口（服务端无 HTTP 开启路由）；开关关闭时派发将由服务端返回 409 runtime_disabled。SSE 使用 Authorization Header，不把 token 放入 URL/日志。
        </div>
      </div>

      {(r.error || r.notice) && (
        <div className="dref-feedback">
          {r.error && (
            <div
              className="dref-alert dref-alert-danger"
              role="alert"
              data-testid={r.error.http === 409 ? "deploy-error-409" : "deploy-error"}
              data-http={r.error.http}
              data-code={r.error.code}
            >
              <div className="dref-alert-title">
                <strong>
                  HTTP {r.error.http} · {r.error.code}
                </strong>
                <span className="dref-pill dref-pill-danger">服务端真实响应</span>
              </div>
              <div>{r.error.message}</div>
              {r.error.context && <small>{r.error.context}</small>}
              <button type="button" className="dref-btn dref-btn-sm" onClick={r.clearFeedback}>
                关闭提示
              </button>
            </div>
          )}
          {r.notice && !r.error && (
            <div className="dref-notice" role="status" data-testid="runtime-notice">
              {r.notice}
            </div>
          )}
        </div>
      )}

      <div className={isH5 ? "dref-layout-h5" : "dref-layout-web"}>
        {!isH5 && <aside className="dref-sidecard">{taskList}</aside>}

        <div className="dref-main">
          {isH5 && taskList}

          {/* 创建任务 */}
          <section className="dref-card" data-testid="dispatch-card" aria-label="创建执行任务">
            <div className="dref-card-head">
              <div>
                <h3>创建任务（真实 POST /api/v1/runtime/tasks）</h3>
                <p className="dref-card-sub">带 Idempotency-Key 单次提交；runtime=resident、provider=device_local。</p>
              </div>
              <span className="dref-pill dref-pill-ghost">REAL</span>
            </div>
            <label className="dref-field" style={{ display: "block", marginBottom: 8 }}>
              <span style={{ display: "block", fontSize: 12, marginBottom: 4 }}>任务指令</span>
              <textarea
                className="dref-textarea"
                data-testid="dispatch-instruction"
                rows={isH5 ? 3 : 2}
                value={instruction}
                disabled={r.readOnly}
                onChange={(e) => setInstruction(e.target.value)}
                placeholder="例如：打开 ERP 待办订单并整理摘要"
                style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", borderRadius: 8, border: "1px solid currentColor", background: "transparent", color: "inherit", font: "inherit" }}
              />
            </label>
            <div className="dref-toolbar-row">
              <button
                type="button"
                className="dref-btn dref-btn-primary"
                data-testid="dispatch-task-btn"
                disabled={r.readOnly || r.busyAction === "create" || !instruction.trim() || dispatchBlocked}
                onClick={() => {
                  void r.dispatchTask(instruction).then((task) => {
                    if (task) setInstruction("");
                  });
                }}
              >
                {r.busyAction === "create" ? "派发中…" : "派发任务"}
              </button>
              <span className="dref-action-hint">
                {r.readOnly
                  ? "只读降级中，写操作已禁用"
                  : !selectedDevice
                    ? "请选择可用的本地设备（device_local）"
                    : dispatchBlocked
                      ? `当前设备不可派发：${selectedDispatchGate?.reasonText || "设备不可用"}`
                      : !r.runtimeEnabled
                        ? "runtime 开关关闭：点击派发将收到服务端 409 runtime_disabled（真实错误态预览）"
                        : selectedDeviceAvail?.selectable
                          ? `已选设备 ${selectedDevice?.device_id}`
                          : "请选择可用的本地设备（device_local）"}
              </span>
            </div>
          </section>

          {/* 设备选择器 */}
          <section className="dref-card" data-testid="device-selector" aria-label="执行设备选择器">
            <div className="dref-card-head">
              <div>
                <h3>执行设备选择</h3>
                <p className="dref-card-sub">仅 device_local 本地节点可选；server_reserved 预留项硬禁用；开关关闭/离线/忙碌时禁用。</p>
              </div>
              <span className="dref-pill dref-pill-ghost" data-testid="device-source">
                真实设备 · {state.devices.length}
              </span>
            </div>
            <div className="dref-runtime-strip" data-testid="runtime-strip">
              <span className={`dref-chip ${r.runtimeEnabled ? "dref-chip-ok" : "dref-chip-warn"}`} data-testid="runtime-switch-chip">
                runtime 开关：{r.runtimeEnabled ? "开" : "关"}
              </span>
              <span className="dref-chip">设备审批：已批准 {approvedCount} / 在线 {onlineCount}</span>
              <span className="dref-chip">
                已选：
                {selectedDevice ? selectedDevice.device_id : "未选择"}
                {selectedDeviceAvail && !selectedDeviceAvail.selectable ? `（${selectedDeviceAvail.reason}）` : ""}
              </span>
            </div>

            <div className="dref-provider-row" data-testid="provider-device_local">
              <div>
                <span className={`dref-radio${localProvider?.selectable ? " is-on" : ""}`} aria-hidden="true" />
                <b>{localProvider?.label ?? "device_local"}</b>
              </div>
              <span className={`dref-mini-tag ${localProvider?.selectable ? "ok" : "warn"}`} data-testid="provider-device_local-state">
                {localProvider?.selectable ? "已启用 · 可选" : localProvider?.reason || "runtime_disabled"}
              </span>
            </div>

            <div className="dref-device-list" role="group" aria-label="本地设备">
              {state.devices.length === 0 ? (
                <div className="dref-empty" data-testid="device-list-empty">
                  服务端未返回已注册的本地执行设备（/api/v1/runtime/devices 为空）。
                </div>
              ) : (
                state.devices.map((device) => {
                  const avail = deviceSelectable(state, device);
                  const selected = device.device_id === r.selectedDeviceId;
                  return (
                    <div className="dref-device-wrap" key={device.device_id}>
                      <button
                        type="button"
                        className={`dref-device${selected ? " is-on" : ""}${!avail.selectable ? " is-disabled" : ""}`}
                        data-testid={`device-option-${device.device_id}`}
                        disabled={!avail.selectable || r.readOnly}
                        aria-pressed={selected}
                        aria-disabled={!avail.selectable}
                        onClick={() => r.selectDevice(device.device_id)}
                      >
                        <span className="dref-radio" aria-hidden="true" />
                        <span className="dref-device-body">
                          <span className="dref-device-title">
                            {device.display_name}
                            {selected && <span className="dref-mini-tag">已选</span>}
                          </span>
                          <span className="dref-device-meta">
                            {device.os} · {device.status === "online" ? "在线" : "离线"} · {device.approved ? "已批准" : "未批准/未启用"} · 最近在线 {device.last_seen_at} ·{" "}
                            {device.capabilities.length ? device.capabilities.join("/") : "—"} · 版本 {device.runtime_version}
                          </span>
                          <span className="dref-device-meta">
                            device_id: {device.device_id} · provider: {device.provider} · mode: {device.mode}
                            {device.busy ? " · 忙碌" : ""}
                          </span>
                        </span>
                      </button>
                      {!avail.selectable && (
                        <div className="dref-reason" data-testid={`device-reason-${device.device_id}`}>
                          {avail.reason} · {avail.reasonText}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            <div className="dref-device-wrap">
              <button
                type="button"
                className="dref-device is-disabled"
                data-testid="device-option-server_reserved"
                disabled
                aria-disabled="true"
              >
                <span className="dref-radio" aria-hidden="true" />
                <span className="dref-device-body">
                  <span className="dref-device-title">
                    {reservedProvider?.label ?? "服务器执行（server_reserved · 预留）"}
                    <span className="dref-mini-tag danger">硬禁用</span>
                  </span>
                  <span className="dref-device-meta">execution_side: control_plane_reserved · implemented: false · Phase 1 不启用 ServerExecutorProvider</span>
                </span>
              </button>
              <div className="dref-reason" data-testid="device-reason-server_reserved">
                {reservedAvail?.reason ?? "reserved_not_implemented"} · {reservedAvail?.reasonText}
              </div>
            </div>

            <p className="dref-policy-note" data-testid="device-policy-note">
              选择规则：仅 device_local + runtime 开关开启 + 已批准 + 在线 + 不忙可选；离线本地节点、server_reserved 均禁用。
              {!r.runtimeEnabled && " 当前 runtime 开关关闭：派发将由服务端返回 409 runtime_disabled。"}
            </p>
          </section>

          {/* 任务详情 */}
          {selectedTask && selectedPhase ? (
            <section
              className="dref-card dref-task-card"
              data-testid="selected-task-card"
              data-task-id={selectedTask.task_id}
              data-phase={selectedPhase}
              data-runtime={selectedTask.runtime}
            >
              <div className="dref-card-head">
                <div>
                  <div className="dref-title-row">
                    <h3>{selectedTask.title}</h3>
                    <span className="dref-pill dref-pill-ghost">真实任务</span>
                  </div>
                  <p className="dref-card-sub">
                    {selectedTask.task_id} · session {selectedTask.session_id} · 发起人 {selectedTask.created_by_name} · 创建 {formatClock(selectedTask.created_at_ms)}
                  </p>
                </div>
                <span
                  className={`dref-status dref-status-lg dref-tone-${selectedTask.runtime === "native" ? "neutral" : phaseTone(selectedPhase)}`}
                  data-testid="task-status-badge"
                >
                  {taskStatusLabel(selectedTask, now)}
                </span>
              </div>

              <div className="dref-kv-grid">
                <div>
                  <span>runtime</span>
                  <b>{selectedTask.runtime === "native" ? "native（旧协议只读）" : "phase1"}</b>
                </div>
                <div>
                  <span>provider</span>
                  <b>{selectedTask.runtime === "native" ? "不适用（旧 native）" : selectedTask.provider ?? "-"}</b>
                </div>
                <div>
                  <span>设备</span>
                  <b>{selectedTask.device_name_snapshot ?? "-"}</b>
                </div>
                <div>
                  <span>connection_state</span>
                  <b>{selectedTask.connection_state}</b>
                </div>
                <div>
                  <span>lease_state</span>
                  <b>{selectedTask.runtime === "native" ? "不适用" : selectedTask.lease_state ?? "未签发"}</b>
                </div>
                <div>
                  <span>lease_id</span>
                  <b>{selectedTask.lease_id ?? "—"}</b>
                </div>
                <div>
                  <span>worker / attempt</span>
                  <b>
                    {selectedTask.worker_id ?? "—"} / {selectedTask.attempt ?? "—"}
                  </b>
                </div>
                <div>
                  <span>error_code</span>
                  <b>{selectedTask.error_code ?? "—"}</b>
                </div>
              </div>

              <div className="dref-instruction">
                <span>指令</span>
                <p>{selectedTask.instruction}</p>
              </div>

              {selectedTask.runtime === "native" ? (
                <div className="dref-alert dref-alert-info" data-testid="native-compat-note">
                  <div className="dref-alert-title">
                    <strong>旧 Native 任务展示兼容</strong>
                    <span className="dref-pill">只读</span>
                  </div>
                  <div>{selectedTask.note}</div>
                </div>
              ) : selectedPhase === "queued" ? (
                <div className="dref-state-box dref-tone-box-warn" data-testid="state-box-queued">
                  <b>排队中 · 队列位置 #{selectedTask.queue_position ?? "-"}</b>
                  <span>尚未签发 lease；此时取消会立即置为 canceled，不进入 canceling 10s 宽限。</span>
                </div>
              ) : selectedPhase === "lease_active" ? (
                <div className="dref-state-box dref-tone-box-ok" data-testid="state-box-lease">
                  <b>lease active · 执行中</b>
                  <span>
                    lease {selectedTask.lease_id ?? "—"} · TTL 30s ·{" "}
                    {selectedTask.lease_expires_at_ms ? (
                      <>
                        剩余 <code data-testid="lease-countdown">{formatCountdown(selectedTask.lease_expires_at_ms - now)}</code>；
                      </>
                    ) : (
                      "等待 lease 续租信息；"
                    )}{" "}
                    执行节点心跳续租，到期未续且连接断开将转 grace。
                  </span>
                </div>
              ) : selectedPhase === "grace" ? (
                <div className="dref-state-box dref-tone-box-warn" data-testid="state-box-grace">
                  <b>grace 宽限期 · 不终态</b>
                  <span>
                    connection_state=disconnected · lease_state=grace ·{" "}
                    {selectedTask.grace_deadline_ms ? (
                      <>
                        剩余 <code data-testid="grace-countdown">{formatCountdown(selectedTask.grace_deadline_ms - now)}</code>；
                      </>
                    ) : (
                      "等待宽限截止时间；"
                    )}{" "}
                    宽限内同 WS 合法迟到帧可恢复 active，到期无恢复则 failed(device_offline)。
                  </span>
                </div>
              ) : selectedPhase === "offline" ? (
                <div className="dref-alert dref-alert-danger" data-testid="state-box-offline">
                  <div className="dref-alert-title">
                    <strong>设备离线 · device_offline（终态）</strong>
                    <span className="dref-pill dref-pill-danger">failed</span>
                  </div>
                  <div>lease=expired · error_code=device_offline；不会静默重试或重放副作用步骤，需要用户重新发起新任务。</div>
                </div>
              ) : selectedPhase === "canceling" ? (
                <div className="dref-state-box dref-tone-box-warn" data-testid="state-box-canceling">
                  <b>canceling · 10s 强制取消</b>
                  <span>
                    取消理由 {selectedTask.cancel_reason ?? "user_canceled"} · 截止倒计时{" "}
                    <code data-testid="cancel-countdown">{formatCountdown((selectedTask.cancel_deadline_ms ?? now + 10_000) - now)}</code>
                    ；即使设备离线也强制置为 canceled，不走 failed(device_offline)。
                  </span>
                </div>
              ) : selectedPhase === "waiting_approval" ? (
                <div className="dref-state-box dref-tone-box-warn" data-testid="state-box-approval">
                  <b>等待审批 · 动作未执行</b>
                  <span>lease 仍有效，但该高风险 action 在 allow 之前不会下发到执行节点；过期后返回 409 approval_expired。</span>
                </div>
              ) : (
                <div className="dref-state-box dref-tone-box-neutral" data-testid={`state-box-${selectedPhase}`}>
                  <b>{taskStatusLabel(selectedTask, now)}</b>
                  <span>
                    {selectedPhase === "canceled"
                      ? `cancel_reason=${selectedTask.cancel_reason ?? "—"} · error_code=${selectedTask.error_code ?? "—"}；终态不可取消。`
                      : selectedPhase === "completed"
                        ? "任务已完成，无可取消动作。"
                        : "任务已终态，不允许取消或重复审批。"}
                  </span>
                </div>
              )}

              <div className="dref-steps" data-testid="task-steps">
                <div className="dref-subhead">时间线（真实 SSE 事件）</div>
                {selectedTask.steps.length === 0 ? (
                  <div className="dref-empty" data-testid="task-steps-empty">
                    尚无事件回报。{selectedTask.runtime === "phase1" ? "已订阅 /events SSE，收到事件后将实时显示。" : "旧 native 任务不提供 Phase1 事件流。"}
                  </div>
                ) : (
                  <ol>
                    {selectedTask.steps.map((s) => (
                      <li key={`${selectedTask.task_id}-${s.seq}`} className={`dref-step dref-tone-${s.tone ?? "neutral"}`}>
                        <span className="dref-step-dot" aria-hidden="true" />
                        <div>
                          <div className="dref-step-head">
                            <b>
                              #{s.seq} · {s.label}
                            </b>
                            <span>{formatClock(s.at_ms)}</span>
                          </div>
                          <div className="dref-step-detail">
                            {s.type} · {s.detail}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ol>
                )}
              </div>

              <div className="dref-action-row">
                {selectedTask.runtime === "native" ? (
                  <span className="dref-muted" data-testid="native-readonly-note">
                    旧 native 只读兼容：不提供 Phase 1 取消 / 审批入口。
                  </span>
                ) : r.readOnly || selectedPhase === "canceling" ? (
                  <button type="button" className="dref-btn dref-btn-danger" disabled data-testid="cancel-task-btn">
                    {selectedPhase === "canceling" ? "取消确认中…" : "只读降级中"}
                  </button>
                ) : isCancelableTask(selectedTask, now) ? (
                  <button
                    type="button"
                    className="dref-btn dref-btn-danger"
                    data-testid="cancel-task-btn"
                    disabled={r.busyAction === "cancel"}
                    onClick={() => setCancelTaskId(selectedTask.task_id)}
                  >
                    取消任务
                  </button>
                ) : (
                  <span className="dref-muted" data-testid="cancel-unavailable">
                    任务已终态，不提供取消。
                  </span>
                )}
                <span className="dref-action-hint">
                  {selectedTask.runtime === "native"
                    ? "历史旧协议数据"
                    : "取消操作需二次确认；确认后发送真实 POST /api/v1/runtime/tasks/{id}/cancel"}
                </span>
              </div>
            </section>
          ) : (
            <section className="dref-card" data-testid="selected-task-empty">
              <div className="dref-empty">尚未选择任务。创建任务或从列表选择一条任务查看运行态、审批与事件流。</div>
            </section>
          )}

          {/* 审批卡片 */}
          {selectedTask && approval && (
            <section
              className="dref-card dref-approval-card"
              data-testid="approval-card"
              data-status={approvalStatus ?? approval.status}
              data-can-decide={canClickApproval ? "true" : "false"}
              aria-label="审批卡片"
            >
              <div className="dref-card-head">
                <div>
                  <div className="dref-title-row">
                    <h3>审批卡片 · {approval.action}</h3>
                    <span className={`dref-pill dref-pill-${approval.risk_level === "high" ? "danger" : "warn"}`}>
                      风险 {approval.risk_level}
                    </span>
                  </div>
                  <p className="dref-card-sub">
                    approval_id {approval.approval_id} · step {approval.step_id} · task {selectedTask.task_id}
                  </p>
                </div>
                <span
                  className={`dref-status dref-status-lg dref-tone-${
                    approvalStatus === "pending"
                      ? "warn"
                      : approvalStatus === "allowed"
                        ? "ok"
                        : approvalStatus === "denied"
                          ? "danger"
                          : "neutral"
                  }`}
                  data-testid="approval-status-badge"
                >
                  {approvalStatus === "pending"
                    ? "待处理"
                    : approvalStatus === "allowed"
                      ? "已允许"
                      : approvalStatus === "denied"
                        ? "已拒绝"
                        : approvalStatus === "expired"
                          ? "已过期"
                          : "已取消"}
                </span>
              </div>

              <div className="dref-approval-top">
                <div className="dref-countdown-box" data-testid="approval-countdown-box">
                  <span>审批有效期倒计时</span>
                  <b data-testid="approval-countdown">{formatCountdown(approvalRemaining)}</b>
                  <small>
                    {approvalStatus === "pending"
                      ? `过期时间 ${formatClock(approval.expires_at_ms)}（到点自动过期，allow 返回 409 approval_expired）`
                      : approvalStatus === "expired"
                        ? "已过期：allow/deny 均返回 409 approval_expired"
                        : approval.decided_at_ms
                          ? `决策时间 ${formatClock(approval.decided_at_ms)}`
                          : "已结束"}
                  </small>
                </div>
                <div className="dref-approval-summary">
                  <div>
                    <span>目标 target</span>
                    <code>{approval.target}</code>
                  </div>
                  <div>
                    <span>动作摘要 action_digest</span>
                    <code data-testid="approval-digest">{approval.action_digest}</code>
                  </div>
                  <div>
                    <span>脱敏摘要</span>
                    <p>{approval.summary}</p>
                  </div>
                  <div>
                    <span>发起人</span>
                    <p>
                      {approval.initiated_by_name}（{approval.initiated_by}）
                    </p>
                  </div>
                </div>
              </div>

              <div className="dref-alert dref-alert-warn" data-testid="self-approval-note">
                <div className="dref-alert-title">
                  <strong>不能自审批（默认职责分离）</strong>
                  <span className="dref-pill dref-pill-warn">服务端策略校验</span>
                </div>
                <div>
                  {viewerIsInitiator ? (
                    <>
                      当前登录用户 <b>{r.viewerName}</b>（{r.viewerId}）是任务发起人。发起人审批仅当服务端策略允许时生效（任务 allow_self_approval 且租户 self_approval_mode 为
                      admin_high/admin_all）；否则服务端返回 403 <code>approval_self_not_allowed</code>，最终结果以服务端校验为准。
                    </>
                  ) : (
                    <>
                      任务发起人 <b>{approval.initiated_by_name}</b>（{approval.initiated_by}）不能审批自己发起的任务，需由另一位有权限成员处理；当前登录用户：
                      <b>{r.viewerName}</b>（{r.viewerId}）。如租户策略允许管理员自批，以服务端校验为准。
                    </>
                  )}
                </div>
              </div>

              {approvalStatus === "pending" && eligibility && !eligibility.ok && (
                <div
                  className="dref-state-box dref-tone-box-danger"
                  data-testid="approval-block-reason"
                >
                  <b>{eligibility.code} · allow / deny 已禁用</b>
                  <span>{eligibility.message}</span>
                </div>
              )}

              {approvalStatus === "expired" && (
                <div className="dref-alert dref-alert-danger" data-testid="approval-expired-notice">
                  <div className="dref-alert-title">
                    <strong>审批已过期 · 409 approval_expired</strong>
                    <span className="dref-pill dref-pill-danger">未执行</span>
                  </div>
                  <div>allow / deny 已失效；该动作不会下发执行，任务已收敛为终态，需要重新发起任务。</div>
                </div>
              )}

              {approvalStatus === "allowed" && (
                <div className="dref-alert dref-alert-ok" data-testid="approval-result">
                  <div className="dref-alert-title">
                    <strong>已允许一次</strong>
                    <span className="dref-pill dref-pill-ok">真实审批结果</span>
                  </div>
                  <div>
                    decided_by {approval.decided_by_name}（{approval.decided_by}）· 仅该 action_digest 一次性生效。
                  </div>
                </div>
              )}

              {approvalStatus === "denied" && (
                <div className="dref-alert dref-alert-danger" data-testid="approval-result">
                  <div className="dref-alert-title">
                    <strong>已拒绝</strong>
                    <span className="dref-pill dref-pill-danger">真实审批结果</span>
                  </div>
                  <div>
                    decided_by {approval.decided_by_name}（{approval.decided_by}）· 任务 canceled，cancel_reason=approval_denied。
                  </div>
                </div>
              )}

              <div className="dref-approval-actions">
                <button
                  type="button"
                  className="dref-btn dref-btn-primary"
                  data-testid="approval-allow"
                  disabled={!canClickApproval}
                  onClick={() => void r.decideApproval("allow")}
                >
                  {r.busyAction === "decide" ? "提交中…" : "允许一次"}
                </button>
                <button
                  type="button"
                  className="dref-btn dref-btn-danger"
                  data-testid="approval-deny"
                  disabled={!canClickApproval}
                  onClick={() => void r.decideApproval("deny")}
                >
                  拒绝
                </button>
                <span className="dref-action-hint">
                  {canClickApproval
                    ? viewerIsInitiator
                      ? "当前账号为发起人：提交后由服务端策略校验（允许自批则生效，否则 403 approval_self_not_allowed）"
                      : "allow/deny 将调用真实 POST /api/v1/runtime/approvals/{id}/decision；仅作用于该 action_digest"
                    : approvalStatus === "expired"
                      ? "已过期，按钮禁用"
                      : "当前不可决策"}
                </span>
              </div>
            </section>
          )}

          {/* 证据（Phase1 控制面未提供证据接口：明确不可用，不造假图） */}
          {selectedTask && (
            <section
              className="dref-card"
              data-testid="evidence-card"
              data-state="unavailable"
              aria-label="执行证据"
            >
              <div className="dref-card-head">
                <div>
                  <h3>执行证据</h3>
                  <p className="dref-card-sub">Phase1 当前控制面未提供证据读取路由；明确显示不可用，不渲染 Mock 占位图。</p>
                </div>
                <span className="dref-pill dref-pill-danger" data-testid="evidence-state-badge">
                  证据不可用
                </span>
              </div>
              {selectedTask.runtime === "native" ? (
                <div className="dref-empty" data-testid="native-evidence-note">
                  旧 native 任务不含 Phase 1 证据；保留历史任务摘要展示，不显示 Phase 1 证据错误。
                </div>
              ) : (
                <div className="dref-alert dref-alert-danger" data-testid="evidence-unavailable">
                  <div className="dref-alert-title">
                    <strong>证据不可用 · evidence_unavailable</strong>
                    <span className="dref-pill dref-pill-danger">降级提示</span>
                  </div>
                  <div>当前后端未暴露证据接口或证据尚未上传；不影响任务时间线、取消与审批状态。</div>
                  <button type="button" className="dref-btn dref-btn-sm" data-testid="evidence-retry" onClick={r.refresh}>
                    重新检查（不伪造证据）
                  </button>
                </div>
              )}
            </section>
          )}

          {/* 事件流 */}
          <section className="dref-card" data-testid="event-log" aria-label="事件流">
            <div className="dref-card-head">
              <div>
                <h3>事件流 & 未知事件</h3>
                <p className="dref-card-sub">来自真实 SSE（task_seq 游标）；未知事件被忽略并记录，不抛异常、不改变任务状态；日志不含敏感审批凭据。</p>
              </div>
              <span className={`dref-pill ${ignoredCount > 0 ? "dref-pill-warn" : ""}`} data-testid="ignored-event-count">
                已忽略未知事件 {ignoredCount}
              </span>
            </div>
            {ignoredCount > 0 && (
              <div className="dref-notice" data-testid="unknown-event-notice">
                已忽略 {ignoredCount} 条未知事件：状态保持不变，页面无报错。
              </div>
            )}
            {state.logs.length === 0 ? (
              <div className="dref-empty" data-testid="event-log-empty">
                尚无事件记录（Actions 或真实 SSE 事件将显示在此）。
              </div>
            ) : (
              <ul className="dref-log-list">
                {[...state.logs].reverse().map((log) => (
                  <li
                    key={log.id}
                    className={`dref-log-item dref-tone-${log.tone}${log.ignored ? " is-ignored" : ""}`}
                    data-testid={log.ignored ? "unknown-event-ignored" : "event-log-item"}
                  >
                    <span className="dref-log-time">{formatClock(log.at_ms)}</span>
                    <span className="dref-log-type">{log.type}</span>
                    {log.ignored && <span className="dref-mini-tag warn">ignored</span>}
                    <span className="dref-log-text">{log.text}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <footer className="dref-footnote">
            WP2 真实接口接入：已替换 WP1 Mock fixture，不接入设备 WS；服务端开关保持默认关闭且本页无开关写入口。兼容旧 native 会话/任务只读展示，不改动聊天与设置页。
          </footer>
        </div>
      </div>

      {cancelTaskId && (
        <div
          className="dref-overlay"
          role="presentation"
          data-testid="cancel-confirm-overlay"
          onClick={(event) => {
            if (event.target === event.currentTarget) setCancelTaskId(null);
          }}
        >
          <div
            className={`dref-modal${isH5 ? " dref-sheet" : ""}`}
            role="dialog"
            aria-modal="true"
            aria-labelledby="dref-cancel-title"
            data-testid="cancel-confirm-dialog"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="dref-modal-head">
              <h3 id="dref-cancel-title">确认取消任务？</h3>
              <button type="button" className="dref-modal-close" aria-label="关闭" onClick={() => setCancelTaskId(null)}>
                ×
              </button>
            </div>
            <p>
              任务 <code>{cancelTaskId}</code> 将进入取消流程：向执行节点下发 <code>runtime_cancel</code>，若 10 秒内没有终态回报，服务端强制置为{" "}
              <code>canceled</code>（即使设备离线，也不会转成 device_offline）。
            </p>
            <p className="dref-muted">确认后将发送真实 POST /api/v1/runtime/tasks/{cancelTaskId}/cancel。</p>
            <div className="dref-modal-actions">
              <button type="button" className="dref-btn" data-testid="cancel-confirm-dismiss" onClick={() => setCancelTaskId(null)}>
                再想想
              </button>
              <button type="button" className="dref-btn dref-btn-danger" data-testid="cancel-confirm-ok" onClick={onConfirmCancel}>
                确认取消
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}


