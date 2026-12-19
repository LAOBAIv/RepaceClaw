import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { Device, Task } from "../api/types";
import {
  C,
  DEVICE_STATUS,
  ErrorBanner,
  Pill,
  TASK_STATUS,
  errText,
  fmtAgo,
  fmtDuration,
  fmtTime,
  toErrInfo,
  useResource,
  type ErrInfo
} from "./ui";

const TERMINAL = new Set(["completed", "failed", "canceled"]);

/** 结果摘要是 JSON 字符串：取 stdout / stderr 做预览 */
function resultDigest(raw: string | null): { text: string; truncated: boolean; total: number } {
  if (!raw) return { text: "", truncated: false, total: 0 };
  let text = raw;
  try {
    const parsed = JSON.parse(raw) as { data?: { stdout?: string; stderr?: string }; status?: string };
    const out = parsed?.data?.stdout ?? "";
    const err = parsed?.data?.stderr ?? "";
    text = [out, err].filter((s) => s && s.trim()).join("\n--- 错误输出 ---\n") || raw;
  } catch {
    /* 非 JSON，原样当文本 */
  }
  const trimmed = text.trim();
  const total = trimmed.length;
  return { text: trimmed.slice(0, 500), truncated: total > 500, total };
}

export default function DevicesPage() {
  const devices = useResource(() => api.listDevices());

  const [deviceId, setDeviceId] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [tasksTotal, setTasksTotal] = useState<number | null>(null);
  const [tasksErr, setTasksErr] = useState<ErrInfo | null>(null);
  const [tasksLoading, setTasksLoading] = useState(false);

  const [openTask, setOpenTask] = useState<Task | null>(null);
  const [eventInfo, setEventInfo] = useState<{ count: number; stoppedBy: string; timeLimitMs: number } | null>(null);
  const [eventErr, setEventErr] = useState<ErrInfo | null>(null);
  const [eventLoading, setEventLoading] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [actionErr, setActionErr] = useState<ErrInfo | null>(null);
  const [actionOk, setActionOk] = useState<string | null>(null);
  /** 任务归属会话的 Agent：会话列表未就绪时统一回落「默认助手」，不显示未知 */
  const [agentBySession, setAgentBySession] = useState<Map<string, string>>(new Map());

  useEffect(() => {
    let alive = true;
    api
      .listSessions()
      .then((res) => {
        if (!alive) return;
        const map = new Map<string, string>();
        for (const s of res.sessions ?? []) map.set(s.id, s.agent_name || "默认助手");
        setAgentBySession(map);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const sortedDevices = useMemo(() => {
    const list = devices.data?.devices ?? [];
    return [...list].sort((a, b) => {
      if (a.status === b.status) return a.display_name.localeCompare(b.display_name);
      return a.status === "online" ? -1 : 1;
    });
  }, [devices.data]);

  const loadTasks = useCallback(async () => {
    setTasksLoading(true);
    try {
      const res = await api.listTasks(50, deviceId || undefined);
      setTasks(res.tasks ?? []);
      setTasksTotal(res.total ?? 0);
      setTasksErr(null);
    } catch (e) {
      setTasks(null);
      setTasksTotal(null);
      setTasksErr(toErrInfo(e));
    } finally {
      setTasksLoading(false);
    }
  }, [deviceId]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks]);

  const shownTasks = useMemo(
    () => (tasks ?? []).filter((t) => !statusFilter || t.status === statusFilter),
    [tasks, statusFilter]
  );

  const deviceName = useCallback(
    (id: string | null) => {
      if (!id) return "-";
      const hit = (devices.data?.devices ?? []).find((d) => d.device_id === id);
      return hit ? hit.display_name : `${id.slice(0, 8)}…`;
    },
    [devices.data]
  );

  useEffect(() => {
    if (!openTask) {
      setEventInfo(null);
      setEventErr(null);
      return;
    }
    let cancelled = false;
    setEventLoading(true);
    setEventInfo(null);
    setEventErr(null);
    void api
      .countTaskEvents(openTask.task_id, { timeLimitMs: 3000 })
      .then((res) => {
        if (!cancelled)
          setEventInfo({ count: res.count, stoppedBy: res.stoppedBy, timeLimitMs: res.timeLimitMs });
      })
      .catch((e) => {
        if (!cancelled) setEventErr(toErrInfo(e));
      })
      .finally(() => {
        if (!cancelled) setEventLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [openTask]);

  async function onCancel(task: Task) {
    setCanceling(true);
    setActionErr(null);
    setActionOk(null);
    try {
      const res = await api.cancelTask(task.task_id);
      setActionOk(`已取消，任务状态：${TASK_STATUS[res.status] ?? res.status}`);
      setOpenTask((prev) => (prev && prev.task_id === task.task_id ? { ...prev, status: res.status } : prev));
      await loadTasks();
    } catch (e) {
      setActionErr(toErrInfo(e));
    } finally {
      setCanceling(false);
    }
  }

  const digest = openTask ? resultDigest(openTask.result) : null;

  return (
    <div className={C.stack}>
      <div className="admin-page-head flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className={C.h1}>设备与任务</h1>
          <p className={C.sub}>设备在线情况与任务执行记录，点任务行看详情。</p>
        </div>
        <button
          type="button"
          onClick={() => {
            void devices.reload();
            void loadTasks();
          }}
          className={C.btnGhost}
        >
          刷新
        </button>
      </div>

      {devices.error && (
        <ErrorBanner title="读取设备列表失败" err={devices.error} onRetry={() => void devices.reload()} />
      )}

      <section className={C.card}>
        <div className={C.cardHead}>
          <h2 className="text-[14px] font-semibold text-[#111114]">设备</h2>
          <span className="text-[12px] text-[#9A9AA3]">共 {sortedDevices.length} 台 · 在线优先</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full" data-testid="device-table">
            <thead>
              <tr className="border-b border-[#EDEDF1]">
                <th className={C.th}>设备</th>
                <th className={C.th}>平台</th>
                <th className={C.th}>架构</th>
                <th className={C.th}>终端</th>
                <th className={C.th}>状态</th>
                <th className={C.th}>最近在线</th>
              </tr>
            </thead>
            <tbody>
              {sortedDevices.map((d: Device) => (
                <tr
                  key={d.device_id}
                  data-device-id={d.device_id}
                  data-device-status={d.status}
                  className={C.row}
                >
                  <td className={C.td}>
                    <div>{d.display_name}</div>
                    <div className="font-mono text-[11px] text-[#9A9AA3]">{d.device_id}</div>
                  </td>
                  <td className={`${C.td} font-mono text-[12px]`}>{d.platform ?? d.os ?? "-"}</td>
                  <td className={`${C.td} font-mono text-[12px]`}>{d.arch ?? "-"}</td>
                  <td className={`${C.td} font-mono text-[12px]`}>{d.shell ?? "-"}</td>
                  <td className={C.td}>
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        className={[
                          "h-1.5 w-1.5 rounded-full",
                          d.status === "online" ? "bg-[#22C55E]" : "bg-[#C7C7CE]"
                        ].join(" ")}
                      />
                      {DEVICE_STATUS[d.status] ?? d.status}
                    </span>
                  </td>
                  <td className={C.td} title={fmtTime(d.last_seen_at)}>
                    {fmtAgo(d.last_seen_at)}
                  </td>
                </tr>
              ))}
              {!devices.loading && sortedDevices.length === 0 && !devices.error && (
                <tr>
                  <td colSpan={6} className={C.empty}>
                    当前没有注册设备
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className={C.card}>
        <div className={C.cardHead}>
          <div>
            <h2 className="text-[14px] font-semibold text-[#111114]">任务</h2>
            <p className="mt-0.5 text-[12px] text-[#6B6B73]">
              全部任务共 {tasksTotal ?? "-"} 条
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              data-testid="task-device-filter"
              value={deviceId}
              onChange={(e) => setDeviceId(e.target.value)}
              className="h-9 rounded-lg border border-[#D6D6E0] bg-white px-2 text-[12.5px] text-[#111114]"
            >
              <option value="">全部设备</option>
              {sortedDevices.map((d) => (
                <option key={d.device_id} value={d.device_id}>
                  {d.display_name}
                </option>
              ))}
            </select>
            <select
              data-testid="task-status-filter"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="h-9 rounded-lg border border-[#D6D6E0] bg-white px-2 text-[12.5px] text-[#111114]"
            >
              <option value="">全部状态</option>
              <option value="completed">已完成</option>
              <option value="failed">失败</option>
              <option value="canceled">已取消</option>
              <option value="working">运行中</option>
              <option value="pending">排队中</option>
            </select>
            <span className="text-[12px] text-[#6B6B73]" data-testid="task-shown-count">
              当前列表 {shownTasks.length} 条
            </span>
          </div>
        </div>

        {tasksErr && (
          <div className="px-4 pt-3">
            <ErrorBanner title="读取任务列表失败" err={tasksErr} onRetry={() => void loadTasks()} />
          </div>
        )}
        {actionErr && (
          <div className="px-4 pt-3">
            <ErrorBanner title="操作失败" err={actionErr} />
          </div>
        )}
        {actionOk && (
          <div
            data-testid="task-action-ok"
            className="mx-4 mt-3 rounded-lg border border-[#E7E7EC] bg-[#F5F5F7] px-3 py-2 text-[13px] text-[#111114]"
          >
            {actionOk}
          </div>
        )}

        <div className="overflow-x-auto">
          <table className="w-full" data-testid="task-table">
            <thead>
              <tr className="border-b border-[#EDEDF1]">
                <th className={C.th}>任务</th>
                <th className={C.th}>归属会话</th>
                <th className={C.th}>Agent</th>
                <th className={C.th}>设备</th>
                <th className={C.th}>指令</th>
                <th className={C.th}>状态</th>
                <th className={C.th}>创建时间</th>
                <th className={C.th}>耗时</th>
              </tr>
            </thead>
            <tbody>
              {shownTasks.map((t) => (
                <tr
                  key={t.task_id}
                  data-task-id={t.task_id}
                  onClick={() => setOpenTask(t)}
                  className={`${C.row} cursor-pointer`}
                >
                  <td className={`${C.td} font-mono text-[12px]`} title={t.task_id}>
                    {t.task_id.slice(-8)}
                  </td>
                  <td className={`${C.td} font-mono text-[11px] text-[#6B6B73]`}>{t.session_id}</td>
                  <td className={C.td} data-agent>
                    {agentBySession.get(t.session_id) ?? "默认助手"}
                  </td>
                  <td className={C.td}>{deviceName(t.device_id)}</td>
                  <td className={`${C.td} max-w-[380px]`}>
                    <div
                      data-testid="task-instruction-cell"
                      className="w-[380px] max-w-full truncate whitespace-nowrap text-[12.5px]"
                      title={t.instruction}
                    >
                      {t.instruction}
                    </div>
                  </td>
                  <td className={C.td}>
                    <Pill
                      text={TASK_STATUS[t.status] ?? t.status}
                      tone={t.status === "failed" || t.status === "timeout" ? "danger" : "neutral"}
                    />
                  </td>
                  <td className={C.td}>{fmtTime(t.created_at)}</td>
                  <td className={C.td}>{fmtDuration(t.started_at, t.ended_at)}</td>
                </tr>
              ))}
              {!tasksLoading && !tasksErr && shownTasks.length === 0 && (
                <tr>
                  <td colSpan={8} className={C.empty}>
                    {(tasks ?? []).length === 0 ? "当前设备暂无任务" : "状态筛选后没有匹配任务"}
                  </td>
                </tr>
              )}
              {tasksLoading && shownTasks.length === 0 && (
                <tr>
                  <td colSpan={8} className={C.empty}>
                    加载中…
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {openTask && (
        <div className="fixed inset-0 z-30 flex justify-end" data-testid="task-drawer">
          <div className="flex-1 bg-black/25" onClick={() => setOpenTask(null)} aria-hidden />
          <aside className="flex h-full w-[460px] flex-col border-l border-[#E7E7EC] bg-white shadow-xl">
            <div className="flex items-start justify-between gap-3 border-b border-[#EDEDF1] px-4 py-3">
              <div className="min-w-0">
                <div className="text-[14px] font-semibold text-[#111114]">任务详情</div>
                <div className="truncate font-mono text-[11px] text-[#9A9AA3]">{openTask.task_id}</div>
              </div>
              <button
                type="button"
                data-testid="task-drawer-close"
                onClick={() => setOpenTask(null)}
                className="shrink-0 rounded-md border border-[#D6D6E0] px-2 py-0.5 text-[12px] text-[#6B6B73] hover:text-[#111114]"
              >
                关闭
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
              <div>
                <div className="text-[11.5px] text-[#9A9AA3]">完整指令</div>
                <pre
                  data-testid="task-instruction"
                  className="mt-1 whitespace-pre-wrap break-words rounded-lg bg-[#F5F5F7] p-2 font-mono text-[12px] text-[#111114]"
                >
                  {openTask.instruction}
                </pre>
              </div>

              <dl className="grid grid-cols-[84px_1fr] gap-x-2 gap-y-2 text-[13px]">
                <dt className="text-[#6B6B73]">状态</dt>
                <dd>
                  <Pill text={TASK_STATUS[openTask.status] ?? openTask.status} />
                </dd>
                <dt className="text-[#6B6B73]">归属会话</dt>
                <dd className="break-all font-mono text-[12px]">{openTask.session_id}</dd>
                <dt className="text-[#6B6B73]">Agent</dt>
                <dd data-agent>{agentBySession.get(openTask.session_id) ?? "默认助手"}</dd>
                <dt className="text-[#6B6B73]">设备</dt>
                <dd>
                  {deviceName(openTask.device_id)}
                  <span className="ml-2 font-mono text-[11px] text-[#9A9AA3]">{openTask.device_id ?? "-"}</span>
                </dd>
                <dt className="text-[#6B6B73]">创建 / 结束</dt>
                <dd>
                  {fmtTime(openTask.created_at)} → {fmtTime(openTask.ended_at)}
                </dd>
                <dt className="text-[#6B6B73]">耗时</dt>
                <dd>{fmtDuration(openTask.started_at, openTask.ended_at)}</dd>
                <dt className="text-[#6B6B73]">事件条数</dt>
                <dd data-testid="task-event-count">
                  {eventLoading
                    ? "读取事件流…"
                    : eventInfo
                      ? `${eventInfo.count} 条（${
                          eventInfo.stoppedBy === "done"
                            ? "读到结束帧即停"
                            : eventInfo.stoppedBy === "timeout"
                              ? `${Math.round(eventInfo.timeLimitMs / 1000)} 秒上限截断，任务未结束`
                              : "流已结束"
                        }）`
                      : eventErr
                        ? errText(eventErr)
                        : "-"}
                </dd>
              </dl>

              <div>
                <div className="text-[11.5px] text-[#9A9AA3]">结果预览（前 500 字）</div>
                {digest && digest.text ? (
                  <>
                    <pre
                      data-testid="task-result"
                      className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-[#F5F5F7] p-2 font-mono text-[12px] text-[#111114]"
                    >
                      {digest.text}
                    </pre>
                    {digest.truncated && (
                      <p data-testid="task-result-truncated" className="mt-1 text-[11.5px] text-[#B42318]">
                        已截断：完整内容共 {digest.total} 字，这里只显示前 500 字。
                      </p>
                    )}
                  </>
                ) : (
                  <p className="mt-1 text-[12.5px] text-[#6B6B73]">
                    {openTask.result ? "（输出为空）" : "暂无结果（任务尚未结束）"}
                  </p>
                )}
              </div>
            </div>

            <div className="border-t border-[#EDEDF1] px-4 py-3">
              {!TERMINAL.has(openTask.status) ? (
                <button
                  type="button"
                  data-testid="task-cancel"
                  disabled={canceling}
                  onClick={() => void onCancel(openTask)}
                  className={`${C.btnDanger} w-full text-center`}
                >
                  {canceling ? "取消中…" : "取消任务"}
                </button>
              ) : (
                <p className="text-center text-[11.5px] text-[#9A9AA3]">
                  任务已结束，不可取消
                </p>
              )}
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
