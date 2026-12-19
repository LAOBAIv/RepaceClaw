import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api/client";
import type { Task } from "../api/types";
import Timeline from "../components/Timeline";
import { useTaskEvents, type SsePhase } from "../hooks/useTaskEvents";
import { useAuth } from "../store/auth";

const PHASE_TEXT: Record<SsePhase, { text: string; cls: string }> = {
  idle: { text: "未连接", cls: "bg-slate-700/40 text-slate-400" },
  connecting: { text: "连接中", cls: "bg-amber-500/15 text-amber-300" },
  open: { text: "事件流已连接", cls: "bg-emerald-500/15 text-emerald-300" },
  ended: { text: "已完成并断开", cls: "bg-teal-500/15 text-teal-300" },
  disconnected: { text: "已断开", cls: "bg-rose-500/15 text-rose-300" },
  fatal: { text: "鉴权失败", cls: "bg-rose-500/15 text-rose-300" }
};

const TERMINAL: Task["status"][] = ["completed", "failed", "canceled"];

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, string> = {
    pending: "bg-slate-700/40 text-slate-300",
    submitted: "bg-slate-700/40 text-slate-300",
    working: "bg-sky-500/15 text-sky-300",
    completed: "bg-emerald-500/15 text-emerald-300",
    failed: "bg-rose-500/15 text-rose-300",
    canceled: "bg-amber-500/15 text-amber-300"
  };
  return (
    <span className={["rounded px-2 py-0.5 font-mono text-xs", map[status] ?? "bg-slate-700/40 text-slate-300"].join(" ")}>
      {status}
    </span>
  );
}

export default function TaskDetailPage() {
  const { id = "" } = useParams<{ id: string }>();
  const token = useAuth((s) => s.token);
  const [task, setTask] = useState<Task | null>(null);
  const [taskError, setTaskError] = useState<string | null>(null);
  const [canceling, setCanceling] = useState(false);
  const { events, phase, lastSeq, error, reconnect, reconnectCount } = useTaskEvents(id || null, token);

  const loadTask = useCallback(async () => {
    try {
      const res = await api.getTask(id);
      setTask(res);
      setTaskError(null);
    } catch (err) {
      setTaskError((err as Error).message);
    }
  }, [id]);

  useEffect(() => {
    void loadTask();
  }, [loadTask]);

  // 收到 done 后回查一次任务详情，拿到最终 result / status
  useEffect(() => {
    if (phase === "ended") void loadTask();
  }, [phase, loadTask]);

  async function onCancel() {
    if (!id) return;
    setCanceling(true);
    try {
      await api.cancelTask(id);
      await loadTask();
    } catch (err) {
      setTaskError(`取消失败：${(err as Error).message}`);
    } finally {
      setCanceling(false);
    }
  }

  const status = task?.status ?? "unknown";
  const canCancel = !TERMINAL.includes(status as Task["status"]);
  const doneEvent = events.find((e) => e.type === "done");
  const phaseInfo = PHASE_TEXT[phase];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Link to="/devices" className="text-xs text-slate-500 hover:text-slate-300">
              ← 设备
            </Link>
            <span className="text-xs text-slate-700">/</span>
            <Link to="/tasks/new" className="text-xs text-slate-500 hover:text-slate-300">
              新建任务
            </Link>
          </div>
          <h1 className="mt-2 flex items-center gap-2 text-lg font-semibold">
            任务详情
            <StatusBadge status={status} />
          </h1>
          <div className="mt-1 font-mono text-xs text-slate-500">{id}</div>
        </div>

        <div className="flex items-center gap-2">
          <span className={["inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs", phaseInfo.cls].join(" ")}>
            <span className="h-1.5 w-1.5 rounded-full bg-current" />
            {phaseInfo.text}
          </span>
          <button
            type="button"
            onClick={() => void onCancel()}
            disabled={!canCancel || canceling}
            className="rounded-lg border border-rose-500/40 px-3 py-1.5 text-sm text-rose-300 hover:bg-rose-500/10 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {canceling ? "取消中…" : "取消任务"}
          </button>
        </div>
      </div>

      <div className="rounded-2xl border border-slate-800 bg-slate-900/50 p-4">
        <div className="text-xs text-slate-500">指令</div>
        <div className="mt-1 whitespace-pre-wrap font-mono text-sm text-slate-200">
          {task?.instruction ?? "…"}
        </div>
        <dl className="mt-4 grid gap-x-6 gap-y-1.5 text-xs sm:grid-cols-2">
          <div className="flex gap-2">
            <dt className="w-20 shrink-0 text-slate-500">设备</dt>
            <dd className="truncate font-mono text-slate-300">{task?.device_id ?? "（服务端选择）"}</dd>
          </div>
          <div className="flex gap-2">
            <dt className="w-20 shrink-0 text-slate-500">会话</dt>
            <dd className="font-mono text-slate-300">{task?.session_id ?? "-"}</dd>
          </div>
          <div className="flex gap-2">
            <dt className="w-20 shrink-0 text-slate-500">创建时间</dt>
            <dd className="text-slate-300">{task?.created_at ?? "-"}</dd>
          </div>
          <div className="flex gap-2">
            <dt className="w-20 shrink-0 text-slate-500">结束时间</dt>
            <dd className="text-slate-300">{task?.ended_at ?? "-"}</dd>
          </div>
        </dl>
      </div>

      {taskError && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-300">
          任务查询失败：{taskError}
        </div>
      )}

      {(phase === "disconnected" || phase === "fatal") && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
          <div className="flex-1">
            <div className="font-medium">事件流已断开</div>
            <div className="mt-0.5 text-xs text-amber-200/80">
              {error ?? "连接中断"}
              {lastSeq != null && (
                <>
                  {" "}· 重连将携带 <span className="font-mono">Last-Event-ID: {lastSeq}</span>
                </>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={reconnect}
            className="rounded-lg bg-amber-400 px-3 py-1.5 text-sm font-medium text-slate-950 hover:bg-amber-300"
          >
            重连
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500">
        <span>
          已收事件 <span className="text-slate-300">{events.length}</span> 条
        </span>
        <span>
          最后 seq <span className="font-mono text-slate-300">{lastSeq ?? "-"}</span>
        </span>
        {reconnectCount > 0 && <span>重连次数 <span className="text-slate-300">{reconnectCount}</span></span>}
        {doneEvent && <span className="text-teal-300">done 已到达，事件流已自动关闭</span>}
      </div>

      <Timeline events={events} />
    </div>
  );
}
