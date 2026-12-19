/**
 * Phase 1 执行控制共享状态接入 Hook（Web / H5 共用，唯一状态与副作用层）。
 * - 默认关闭 feature flag：不发起任何网络请求，返回 flag_off。
 * - 后端缺路由：明确 routes_unavailable，不回落 mock / 假数据。
 * - 已有数据后网络失败：保留最后一次真实快照并进入只读降级（degraded），禁写操作。
 * - approval_token 等敏感字段在 API 客户端清洗，本层不写入日志/UI/本地存储。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../store";
import {
  DeployApiError,
  phase1Api,
  subscribePhase1TaskEvents
} from "./api";
import { isPhase1DeployEnabled } from "./flag";
import {
  approvalViewerEligibility,
  chooseInitialDeviceId,
  deviceSelectable,
  dispatchDeviceGate,
  phaseTone,
  reduceRuntimeEvent,
  taskEffectivePhase
} from "./model";
import {
  deployErrorInfo,
  isRouteUnavailable,
  isUnauthorized,
  loadRecentTaskIds,
  mapApproval,
  mapApprovalFromEvent,
  mapDevice,
  mapLeaseIntoTask,
  mapProvider,
  mapTask,
  newIdempotencyKey,
  saveRecentTaskIds,
  shouldRefreshAfterApprovalError,
  stepFromEvent,
  summarizeRuntimeEvent
} from "./runtime";
import type { DeployApproval, DeployControlState, DeployErrorInfo, DeployLogEntry, DeployTask } from "./types";

export type DeployLoadState =
  | "flag_off"
  | "loading"
  | "ready"
  | "degraded"
  | "routes_unavailable"
  | "unauthorized"
  | "error";

export interface DeployRuntimeController {
  flagEnabled: boolean;
  loadState: DeployLoadState;
  readOnly: boolean;
  runtimeEnabled: boolean;
  serverExecutorHardDisabled: boolean;
  statusPhase: string;
  controlState: DeployControlState;
  selectedTask: DeployTask | null;
  selectedDeviceId: string;
  viewerId: string;
  viewerName: string;
  error: DeployErrorInfo | null;
  notice: string;
  busyAction: "create" | "cancel" | "decide" | null;
  sseState: "idle" | "connecting" | "open" | "closed" | "error";
  unknownEvents: number;
  refresh: () => void;
  selectDevice: (deviceId: string) => void;
  selectTask: (taskId: string) => void;
  dispatchTask: (instruction: string) => Promise<DeployTask | null>;
  cancelSelected: (reason?: string) => Promise<boolean>;
  decideApproval: (decision: "allow" | "deny") => Promise<boolean>;
  clearFeedback: () => void;
}

function makeLog(type: string, text: string, tone: DeployLogEntry["tone"], ignored = false): DeployLogEntry {
  return {
    id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    at_ms: Date.now(),
    type,
    text,
    tone,
    ignored
  };
}

function mergeTaskRefresh(prev: DeployTask | undefined, fresh: DeployTask): DeployTask {
  if (!prev) return fresh;
  const seqSet = new Set(fresh.steps.map((s) => s.seq));
  const mergedSteps = [...fresh.steps, ...prev.steps.filter((s) => !seqSet.has(s.seq))].sort((a, b) => a.seq - b.seq);
  return {
    ...fresh,
    approval: prev.approval ?? null,
    steps: mergedSteps
  };
}

async function enrichLease(task: DeployTask): Promise<DeployTask> {
  if (task.runtime !== "phase1" || !task.lease_id) return task;
  try {
    const lease = await phase1Api.getLease(task.lease_id);
    return mapLeaseIntoTask(task, lease);
  } catch {
    return task;
  }
}

export function useDeployRuntime(platformLabel: string): DeployRuntimeController {
  const flagEnabled = isPhase1DeployEnabled();
  const storeUserId = useApp((s) => s.userId);
  const viewerId = storeUserId || "";
  const viewerName = viewerId || "当前用户";

  const [loadState, setLoadState] = useState<DeployLoadState>(flagEnabled ? "loading" : "flag_off");
  const [runtimeEnabled, setRuntimeEnabled] = useState(false);
  const [serverHardDisabled, setServerHardDisabled] = useState(true);
  const [statusPhase, setStatusPhase] = useState("");
  const [providers, setProviders] = useState<DeployControlState["providers"]>([]);
  const [devices, setDevices] = useState<DeployControlState["devices"]>([]);
  const [tasks, setTasks] = useState<DeployTask[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState("");
  const [selectedTaskId, setSelectedTaskId] = useState("");
  const [logs, setLogs] = useState<DeployLogEntry[]>([]);
  const [error, setError] = useState<DeployErrorInfo | null>(null);
  const [notice, setNotice] = useState("");
  const [busyAction, setBusyAction] = useState<"create" | "cancel" | "decide" | null>(null);
  const [sseState, setSseState] = useState<DeployRuntimeController["sseState"]>("idle");

  const tasksRef = useRef<DeployTask[]>([]);
  tasksRef.current = tasks;
  const devicesRef = useRef<DeployControlState["devices"]>([]);
  devicesRef.current = devices;
  const flagRef = useRef(flagEnabled);
  flagRef.current = flagEnabled;
  const platformRef = useRef(platformLabel);
  platformRef.current = platformLabel;
  const viewerRef = useRef(viewerId);
  viewerRef.current = viewerId;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const appendLog = useCallback((entry: DeployLogEntry) => {
    setLogs((prev) => [...prev, entry].slice(-120));
  }, []);

  const applyTaskUpdate = useCallback((taskId: string, updater: (prev: DeployTask | undefined) => DeployTask | undefined) => {
    setTasks((prev) => {
      const idx = prev.findIndex((t) => t.task_id === taskId);
      const old = idx >= 0 ? prev[idx] : undefined;
      const next = updater(old);
      if (!next) return prev;
      if (idx < 0) return [next, ...prev];
      const copy = prev.slice();
      copy[idx] = next;
      return copy;
    });
  }, []);

  const refreshTaskDetail = useCallback(
    async (taskId: string): Promise<DeployTask | null> => {
      if (!flagRef.current || !taskId) return null;
      let fresh: DeployTask | null = null;
      try {
        const dto = await phase1Api.getTask(taskId);
        const deviceName = devicesRef.current.find((d) => d.device_id === dto.device_id)?.display_name;
        let mapped = mapTask(dto, Date.now(), platformRef.current, deviceName);
        mapped = await enrichLease(mapped);
        applyTaskUpdate(taskId, (prev) => mergeTaskRefresh(prev, mapped));
        fresh = mapped;
      } catch (err) {
        if (isRouteUnavailable(err)) {
          setLoadState("routes_unavailable");
        } else if (isUnauthorized(err)) {
          setLoadState("unauthorized");
        } else if (err instanceof DeployApiError && err.code === "task_not_found") {
          setError(deployErrorInfo(err, `GET /api/v1/runtime/tasks/${taskId}`));
        }
      }
      return fresh;
    },
    [applyTaskUpdate]
  );

  const refreshApproval = useCallback(
    async (approvalId: string) => {
      try {
        const dto = await phase1Api.getApproval(approvalId);
        const task = tasksRef.current.find((t) => t.task_id === dto.task_id);
        const mapped = mapApproval(dto, task);
        applyTaskUpdate(dto.task_id, (prev) => (prev ? { ...prev, approval: mapped } : prev));
      } catch {
        /* 审批详情读取失败不破坏已有事件投影 */
      }
    },
    [applyTaskUpdate]
  );

  const loadAll = useCallback(
    async (mode: "initial" | "refresh") => {
      if (!flagRef.current) {
        setLoadState("flag_off");
        return;
      }
      const requestUserId = viewerRef.current;
      if (mode === "initial") setLoadState("loading");
      try {
        const [st, provRes, devRes] = await Promise.all([
          phase1Api.getRuntimeStatus(),
          phase1Api.listProviders(),
          phase1Api.listDevices()
        ]);
        if (!mountedRef.current || viewerRef.current !== requestUserId) return;
        const nextRuntimeEnabled = Boolean(st.runtime_enabled);
        const mappedProviders = (provRes.providers ?? []).map(mapProvider);
        const mappedDevices = (devRes.devices ?? []).map((d) => mapDevice(d, Date.now()));
        setRuntimeEnabled(nextRuntimeEnabled);
        setServerHardDisabled(st.server_executor_hard_disabled !== false);
        setStatusPhase(st.phase || "");
        setProviders(mappedProviders);
        setDevices(mappedDevices);
        setSelectedDeviceId((cur) => chooseInitialDeviceId(mappedDevices, mappedProviders, nextRuntimeEnabled, cur));
        setError(null);
        setLoadState("ready");
      } catch (err) {
        if (!mountedRef.current || viewerRef.current !== requestUserId) return;
        if (isRouteUnavailable(err)) {
          setProviders([]);
          setDevices([]);
          setTasks([]);
          setLoadState("routes_unavailable");
          setError(deployErrorInfo(err, "GET /api/v1/runtime/status"));
          return;
        }
        if (isUnauthorized(err)) {
          setLoadState("unauthorized");
          setError(deployErrorInfo(err, "GET /api/v1/runtime/status"));
          return;
        }
        // 已有真实快照 -> 只读降级；没有快照 -> error
        if (tasksRef.current.length > 0 || devicesRef.current.length > 0) {
          setLoadState("degraded");
          setError(deployErrorInfo(err, "后端暂不可用，当前仅展示最后一次成功读取的真实快照（只读）"));
        } else {
          setLoadState("error");
          setError(deployErrorInfo(err));
        }
      }
    },
    []
  );

  const loadTasks = useCallback(async () => {
    if (!flagRef.current || !viewerId) return;
    const requestUserId = viewerId;
    const loaded: DeployTask[] = [];
    const recent = loadRecentTaskIds(viewerId);
    const keepIds: string[] = [];
    let firstErr: unknown = null;
    for (const id of recent) {
      try {
        const dto = await phase1Api.getTask(id);
        const deviceName = devicesRef.current.find((d) => d.device_id === dto.device_id)?.display_name;
        loaded.push(await enrichLease(mapTask(dto, Date.now(), platformRef.current, deviceName)));
        keepIds.push(id);
      } catch (err) {
        if (isUnauthorized(err)) {
          setLoadState("unauthorized");
          keepIds.push(id);
        } else if (isRouteUnavailable(err)) {
          setLoadState("routes_unavailable");
          keepIds.push(id);
        } else if (
          err instanceof DeployApiError &&
          (err.status === 403 || err.status === 404 || err.code === "forbidden" || err.code === "task_not_found")
        ) {
          /* 非当前账号 / 已删除的任务 ID：从当前用户列表剔除，不跨账号保留 */
        } else {
          keepIds.push(id);
          firstErr = firstErr ?? err;
        }
      }
    }
    // 旧 native 任务只读兼容列表（接口失败不影响 Phase1）
    try {
      const legacy = await phase1Api.listLegacyTasks(20);
      for (const dto of legacy.tasks ?? []) {
        if (dto.runtime === "resident" || dto.provider === "device_local") continue;
        if (loaded.some((t) => t.task_id === dto.task_id)) continue;
        loaded.push(mapTask(dto, Date.now(), platformRef.current));
      }
    } catch (err) {
      /* legacy 读取失败仅不展示旧任务，不阻塞 Phase1；但非路由缺失错误记录，避免静默吞错 */
      if (err instanceof DeployApiError && isRouteUnavailable(err)) {
        setLoadState("routes_unavailable");
      } else if (isUnauthorized(err)) {
        setLoadState("unauthorized");
      } else if (!firstErr) {
        firstErr = err;
      }
    }
    if (!mountedRef.current || viewerRef.current !== requestUserId) return;
    if (keepIds.length !== recent.length) saveRecentTaskIds(requestUserId, keepIds);
    if (firstErr) setError(deployErrorInfo(firstErr, "加载最近任务失败（GET /api/v1/runtime/tasks）"));
    setTasks((prev) => {
      const byId = new Map<string, DeployTask>();
      for (const t of prev) byId.set(t.task_id, t);
      for (const t of loaded) {
        const old = byId.get(t.task_id);
        byId.set(t.task_id, old ? mergeTaskRefresh(old, t) : t);
      }
      return Array.from(byId.values()).sort((a, b) => b.created_at_ms - a.created_at_ms);
    });
    setSelectedTaskId((cur) => {
      if (cur) return cur;
      const firstPhase1 = loaded.find((t) => t.runtime === "phase1");
      return firstPhase1?.task_id ?? loaded[0]?.task_id ?? "";
    });
  }, [viewerId]);

  useEffect(() => {
    if (!flagEnabled) {
      setLoadState("flag_off");
      return;
    }
    let alive = true;
    // 账号切换/重新登录时先清空上一账号的内存快照，再按当前 userId 重新加载
    setProviders([]);
    setDevices([]);
    setTasks([]);
    setSelectedDeviceId("");
    setSelectedTaskId("");
    setLogs([]);
    setError(null);
    setNotice("");
    setLoadState("loading");
    void (async () => {
      await loadAll("initial");
      if (alive && viewerRef.current === viewerId) await loadTasks();
    })();
    return () => {
      alive = false;
    };
  }, [flagEnabled, viewerId, loadAll, loadTasks]);

  // 轮询：状态/设备/提供方 5s；当前任务详情 4s 兜底（SSE 为主）
  useEffect(() => {
    if (!flagEnabled || (loadState !== "ready" && loadState !== "degraded")) return;
    const statusTimer = window.setInterval(() => {
      void loadAll("refresh");
    }, 5000);
    return () => window.clearInterval(statusTimer);
  }, [flagEnabled, loadState, loadAll]);

  useEffect(() => {
    if (!flagEnabled || loadState !== "ready" || !selectedTaskId) return;
    const timer = window.setInterval(() => {
      void refreshTaskDetail(selectedTaskId);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [flagEnabled, loadState, selectedTaskId, refreshTaskDetail]);

  const selectedTask = useMemo(
    () => tasks.find((t) => t.task_id === selectedTaskId) ?? tasks.find((t) => t.runtime === "phase1") ?? tasks[0] ?? null,
    [tasks, selectedTaskId]
  );

  // 选中任务时复位日志并拉取详情
  useEffect(() => {
    if (!flagEnabled || !selectedTaskId || loadState === "routes_unavailable" || loadState === "unauthorized") return;
    setLogs([]);
    void refreshTaskDetail(selectedTaskId);
  }, [flagEnabled, selectedTaskId, loadState, refreshTaskDetail]);

  // 任务 SSE 订阅
  useEffect(() => {
    if (!flagEnabled || loadState !== "ready" || !selectedTaskId || !selectedTask || selectedTask.runtime !== "phase1") {
      setSseState("idle");
      return;
    }
    const taskId = selectedTaskId;
    setSseState("connecting");
    const off = subscribePhase1TaskEvents(taskId, 0, {
      onOpen: () => setSseState("open"),
      onClosed: () => setSseState("closed"),
      onError: (err) => {
        setSseState("error");
        if (err.code !== "sse_network_error" && err.code !== "sse_stream_error") {
          setError(deployErrorInfo(err, `GET /api/v1/runtime/tasks/${taskId}/events`));
        }
      },
      onEvent: (eventName, data, seqHeader) => {
        const payload = (data.payload && typeof data.payload === "object" ? data.payload : {}) as Record<string, unknown>;
        const seq = data.task_seq != null ? Number(data.task_seq) : seqHeader;
        const now = Date.now();
        const summary = summarizeRuntimeEvent(eventName, payload, seq);
        if (!summary.known) {
          // 复用共享纯函数：未知事件只忽略并记录，不改任务状态
          try {
            const stateLike: DeployControlState = {
              runtime_enabled: runtimeEnabled,
              providers: [],
              devices: [],
              tasks: [],
              selected_device_id: selectedDeviceId,
              selected_task_id: taskId,
              viewer_role: "other_approver",
              evidence_forced_unavailable: false,
              logs: []
            };
            reduceRuntimeEvent(stateLike, { seq: seq ?? undefined, event: eventName, data: payload }, now);
          } catch {
            /* 纯函数分类保护 */
          }
          appendLog(makeLog(eventName, summary.label + " · " + summary.detail, "neutral", true));
          return;
        }
        appendLog(makeLog(eventName, `${summary.label} · ${summary.detail}${seq != null ? ` · task_seq=${seq}` : ""}`, summary.tone));
        if (seq != null) {
          const step = stepFromEvent(seq, eventName, payload, now);
          applyTaskUpdate(taskId, (prev) => {
            if (!prev) return prev;
            if (prev.steps.some((s) => s.seq === seq)) return prev;
            return { ...prev, steps: [...prev.steps, step].sort((a, b) => a.seq - b.seq) };
          });
        }
        if (eventName === "approval_required") {
          const ap = mapApprovalFromEvent({ ...payload, task_id: taskId }, tasksRef.current.find((t) => t.task_id === taskId));
          if (ap) {
            applyTaskUpdate(taskId, (prev) =>
              prev ? { ...prev, approval: ap, phase: "waiting_approval", status: "waiting_approval" } : prev
            );
            void refreshApproval(ap.approval_id);
          }
          void refreshTaskDetail(taskId);
        } else if (eventName === "approval_result") {
          const approvalId = typeof payload.approval_id === "string" ? payload.approval_id : "";
          if (approvalId) void refreshApproval(approvalId);
          void refreshTaskDetail(taskId);
        } else if (eventName === "done") {
          const okStatus = typeof payload.status === "string" ? payload.status : "";
          const errorCode = typeof payload.error_code === "string" ? payload.error_code : "";
          const errReason = typeof payload.reason === "string" ? payload.reason : "";
          applyTaskUpdate(taskId, (prev) => {
            if (!prev) return prev;
            if (okStatus === "completed") return { ...prev, phase: "completed", status: "completed", error_code: null };
            if (okStatus === "failed") {
              return {
                ...prev,
                phase: errorCode === "device_offline" ? "offline" : "failed",
                status: "failed",
                error_code: errorCode || errReason || prev.error_code || null
              };
            }
            if (okStatus === "canceled") {
              return {
                ...prev,
                phase: "canceled",
                status: "canceled",
                cancel_reason: errReason || prev.cancel_reason || null,
                error_code: errReason === "approval_expired" ? "approval_expired" : prev.error_code ?? null
              };
            }
            return prev;
          });
          void refreshTaskDetail(taskId);
        } else if (eventName === "heartbeat" || eventName === "observe" || eventName === "log" || eventName === "runtime_result") {
          // 事件已记录；观察/结果回报后同步一次任务快照
          if (eventName !== "heartbeat") void refreshTaskDetail(taskId);
        } else {
          void refreshTaskDetail(taskId);
        }
      }
    });
    return () => off();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flagEnabled, loadState, selectedTaskId, selectedTask?.runtime]);

  const controlState: DeployControlState = useMemo(
    () => ({
      runtime_enabled: runtimeEnabled,
      providers,
      devices,
      tasks,
      selected_device_id: selectedDeviceId,
      selected_task_id: selectedTask?.task_id ?? "",
      viewer_role: "other_approver",
      viewer_id: viewerId || "anonymous",
      viewer_name: viewerName,
      evidence_forced_unavailable: false,
      logs
    }),
    [runtimeEnabled, providers, devices, tasks, selectedDeviceId, selectedTask?.task_id, viewerId, viewerName, logs]
  );

  const selectDevice = useCallback(
    (deviceId: string) => {
      if (loadState !== "ready") return;
      const dev = devicesRef.current.find((d) => d.device_id === deviceId);
      if (!dev) return;
      // 只有 deviceSelectable 通过才可切换；server_reserved/开关关/runtime 禁用态按钮本身 disabled
      if (!deviceSelectable(controlState, dev).selectable) return;
      setSelectedDeviceId(deviceId);
      setError(null);
    },
    [loadState, controlState]
  );

  const selectTask = useCallback((taskId: string) => {
    setSelectedTaskId(taskId);
    setError(null);
    setNotice("");
  }, []);

  const refresh = useCallback(() => {
    setNotice("");
    void (async () => {
      await loadAll("refresh");
      if (selectedTaskId) await refreshTaskDetail(selectedTaskId);
    })();
  }, [loadAll, refreshTaskDetail, selectedTaskId]);

  const dispatchTask = useCallback(
    async (instruction: string): Promise<DeployTask | null> => {
      if (loadState !== "ready") {
        setError({ http: 0, code: "read_only", message: "当前为只读降级或不可用状态，不能派发任务。" });
        return null;
      }
      const text = instruction.trim();
      if (!text) {
        setError({ http: 422, code: "instruction_required", message: "请填写任务指令后再派发。", context: "POST /api/v1/runtime/tasks" });
        return null;
      }
      if (!selectedDeviceId) {
        setError({ http: 422, code: "device_required", message: "请先选择一个本地设备（device_local）。", context: "POST /api/v1/runtime/tasks" });
        return null;
      }
      const selectedDevice = devicesRef.current.find((d) => d.device_id === selectedDeviceId) ?? null;
      const gate = dispatchDeviceGate(controlState, selectedDevice);
      if (!gate.selectable) {
        const code = gate.reason || "device_unavailable";
        setError({
          http: code === "device_required" ? 422 : 409,
          code,
          message: gate.reasonText || "当前设备不可派发。",
          context: "POST /api/v1/runtime/tasks"
        });
        appendLog(makeLog("ui.dispatch_blocked", `派发被前端门禁拦截 · ${selectedDeviceId} · ${code}`, "danger"));
        return null;
      }
      setBusyAction("create");
      setNotice("");
      const idemKey = newIdempotencyKey();
      try {
        const dto = await phase1Api.createTask({ device_id: selectedDeviceId, instruction: text }, idemKey);
        const deviceName = devicesRef.current.find((d) => d.device_id === dto.device_id)?.display_name;
        const mapped = mapTask(dto, Date.now(), platformRef.current, deviceName);
        applyTaskUpdate(mapped.task_id, () => mapped);
        setTasks((prev) => {
          const exists = prev.some((t) => t.task_id === mapped.task_id);
          return exists ? prev : [mapped, ...prev];
        });
        setSelectedTaskId(mapped.task_id);
        saveRecentTaskIds(viewerId, [mapped.task_id, ...loadRecentTaskIds(viewerId)]);
        setError(null);
        setNotice(`任务已创建：${mapped.task_id}（真实 POST /api/v1/runtime/tasks）`);
        appendLog(makeLog("ui.task_created", `已提交真实派发请求 · ${mapped.task_id} · provider=device_local`, "ok"));
        void refreshTaskDetail(mapped.task_id);
        return mapped;
      } catch (err) {
        const info = deployErrorInfo(err, "POST /api/v1/runtime/tasks");
        setError(info);
        appendLog(makeLog("ui.task_create_failed", `派发被拒绝 · HTTP ${info.http} ${info.code}`, "danger"));
        if (err instanceof DeployApiError && err.code === "runtime_disabled") {
          // 服务端开关已关闭：刷新权威状态，device_local 立即进入禁用态
          void loadAll("refresh");
        }
        return null;
      } finally {
        if (mountedRef.current) setBusyAction(null);
      }
    },
    [loadState, selectedDeviceId, controlState, viewerId, applyTaskUpdate, refreshTaskDetail, appendLog, loadAll]
  );

  const cancelSelected = useCallback(
    async (reason = "user_canceled"): Promise<boolean> => {
      if (loadState !== "ready" || !selectedTask) {
        setError({ http: 0, code: "read_only", message: "当前不可取消任务（只读降级或未选择任务）。" });
        return false;
      }
      if (selectedTask.runtime === "native") return false;
      setBusyAction("cancel");
      setNotice("");
      try {
        const dto = await phase1Api.cancelTask(selectedTask.task_id, reason);
        const deviceName = devicesRef.current.find((d) => d.device_id === dto.device_id)?.display_name;
        const mapped = mapTask(dto, Date.now(), platformRef.current, deviceName);
        applyTaskUpdate(selectedTask.task_id, (prev) => mergeTaskRefresh(prev, mapped));
        await refreshTaskDetail(selectedTask.task_id);
        setError(null);
        setNotice(mapped.phase === "canceling" ? "已请求取消：任务进入 canceling，等待最多 10s 终态回报" : "任务已取消");
        appendLog(makeLog("ui.cancel_requested", `已提交真实取消请求 · ${selectedTask.task_id} · phase=${mapped.phase}`, "warn"));
        return true;
      } catch (err) {
        const info = deployErrorInfo(err, "POST /api/v1/runtime/tasks/{id}/cancel");
        setError(info);
        appendLog(makeLog("ui.cancel_failed", `取消失败 · HTTP ${info.http} ${info.code}`, "danger"));
        return false;
      } finally {
        if (mountedRef.current) setBusyAction(null);
      }
    },
    [loadState, selectedTask, applyTaskUpdate, refreshTaskDetail, appendLog]
  );

  const decideApproval = useCallback(
    async (decision: "allow" | "deny"): Promise<boolean> => {
      if (loadState !== "ready" || !selectedTask || !selectedTask.approval) {
        setError({ http: 0, code: "approval_not_found", message: "当前任务没有可处理的审批。" });
        return false;
      }
      const approval = selectedTask.approval;
      const eligibility = approvalViewerEligibility(controlState, approval, Date.now());
      if (!eligibility.ok) {
        setError({
          http: 409,
          code: eligibility.code || "approval_not_allowed",
          message: eligibility.message || "当前不可审批",
          context: `POST /api/v1/runtime/approvals/${approval.approval_id}/decision`
        });
        return false;
      }
      setBusyAction("decide");
      setNotice("");
      try {
        const dto = await phase1Api.decideApproval(approval.approval_id, decision);
        const alreadyDecided = dto.already_decided === true;
        const mapped = mapApproval(dto, selectedTask);
        applyTaskUpdate(selectedTask.task_id, (prev) => (prev ? { ...prev, approval: mapped } : prev));
        await refreshTaskDetail(selectedTask.task_id);
        await refreshApproval(approval.approval_id);
        setError(null);
        setNotice(
          alreadyDecided
            ? "该审批此前已处理（幂等重放 already_decided=true，未重复生效）"
            : decision === "allow"
              ? "已允许一次（仅该 action_digest 一次性生效）"
              : "已拒绝：任务取消，不会执行该动作"
        );
        appendLog(
          makeLog(
            alreadyDecided ? "ui.approval_replayed" : decision === "allow" ? "ui.approval_allowed" : "ui.approval_denied",
            alreadyDecided
              ? `审批此前已处理（幂等重放） · ${approval.approval_id} · decision=${decision} · already_decided=true`
              : `已提交真实审批决策 · ${approval.approval_id} · decision=${decision}`,
            alreadyDecided ? "warn" : decision === "allow" ? "ok" : "danger"
          )
        );
        return true;
      } catch (err) {
        const info = deployErrorInfo(err, `POST /api/v1/runtime/approvals/${approval.approval_id}/decision`);
        setError(info);
        appendLog(makeLog("ui.approval_failed", `审批失败 · HTTP ${info.http} ${info.code}`, "danger"));
        if (err instanceof DeployApiError && shouldRefreshAfterApprovalError(err.code)) {
          void refreshApproval(approval.approval_id);
          void refreshTaskDetail(selectedTask.task_id);
        }
        return false;
      } finally {
        if (mountedRef.current) setBusyAction(null);
      }
    },
    [loadState, selectedTask, controlState, applyTaskUpdate, refreshTaskDetail, refreshApproval, appendLog]
  );

  const clearFeedback = useCallback(() => {
    setError(null);
    setNotice("");
  }, []);

  const unknownEvents = useMemo(() => logs.filter((l) => l.ignored).length, [logs]);

  return {
    flagEnabled,
    loadState,
    readOnly: loadState !== "ready",
    runtimeEnabled,
    serverExecutorHardDisabled: serverHardDisabled,
    statusPhase,
    controlState,
    selectedTask,
    selectedDeviceId,
    viewerId: viewerId || "anonymous",
    viewerName,
    error,
    notice,
    busyAction,
    sseState,
    unknownEvents,
    refresh,
    selectDevice,
    selectTask,
    dispatchTask,
    cancelSelected,
    decideApproval,
    clearFeedback
  };
}

// 重新导出给 UI 使用，避免重复实现纯函数引用
export { approvalViewerEligibility, phaseTone, taskEffectivePhase };
export type { DeployApproval };

