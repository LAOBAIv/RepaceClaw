import type {
  DonePayload,
  ErrorPayload,
  ObservationPayload,
  PlanPayload,
  RetryPayload,
  StatusPayload,
  TaskEvent,
  ToolCallPayload
} from "../api/types";

const DOT: Record<string, string> = {
  plan: "bg-sky-400 shadow-[0_0_10px_2px_rgba(56,189,248,0.45)]",
  tool_call: "bg-violet-400",
  observation: "bg-emerald-400",
  retry: "bg-amber-400",
  error: "bg-rose-500",
  done: "bg-teal-300 shadow-[0_0_10px_2px_rgba(45,212,191,0.45)]",
  status: "bg-slate-500"
};

const LABEL: Record<string, string> = {
  plan: "计划",
  tool_call: "工具调用",
  observation: "观察结果",
  retry: "重试",
  error: "错误",
  done: "结束",
  status: "状态"
};

function pretty(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function clock(ts: number): string {
  return new Date(ts).toLocaleTimeString("zh-CN", { hour12: false });
}

function PlanBody({ data }: { data: PlanPayload }) {
  const steps = data.steps ?? [];
  return (
    <div className="space-y-2">
      <div className="text-xs text-slate-400">
        设备 <span className="font-mono text-slate-300">{data.device_id ?? "-"}</span> · 共{" "}
        <span className="text-slate-200">{data.total ?? steps.length}</span> 步
      </div>
      <ol className="space-y-1.5">
        {steps.map((s) => (
          <li key={s.step} className="flex gap-2 text-sm">
            <span className="mt-0.5 h-5 w-5 shrink-0 rounded bg-slate-800 text-center text-xs leading-5 text-slate-300">
              {s.step}
            </span>
            <span className="font-mono text-violet-300">{s.tool}</span>
            <span className="truncate font-mono text-xs text-slate-400">{pretty(s.args)}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function ObservationBody({ data }: { data: ObservationPayload }) {
  const ok = data.status === "ok";
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2 text-xs">
        <span className="text-slate-400">step {data.step}</span>
        <span
          className={[
            "rounded px-1.5 py-0.5 font-mono",
            ok ? "bg-emerald-500/15 text-emerald-300" : "bg-rose-500/15 text-rose-300"
          ].join(" ")}
        >
          {data.status}
        </span>
        {data.elapsed_ms != null && <span className="text-slate-500">{data.elapsed_ms} ms</span>}
      </div>
      <pre className="max-h-56 overflow-auto rounded-lg bg-slate-950/80 border border-slate-800 p-2 text-xs text-slate-300">
        {pretty(data.data)}
      </pre>
    </div>
  );
}

function DoneBody({ data }: { data: DonePayload }) {
  const failed = data.status !== "completed";
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2 text-xs">
        <span
          className={[
            "rounded px-2 py-0.5 font-mono",
            failed ? "bg-rose-500/15 text-rose-300" : "bg-emerald-500/15 text-emerald-300"
          ].join(" ")}
        >
          {data.status}
        </span>
        {data.steps_total != null && (
          <span className="text-slate-400">
            步骤 {data.steps_done ?? "-"}/{data.steps_total}
          </span>
        )}
        {data.ended_at && <span className="text-slate-500">{data.ended_at}</span>}
      </div>
      {data.result != null && (
        <pre className="max-h-56 overflow-auto rounded-lg bg-slate-950/80 border border-slate-800 p-2 text-xs text-slate-300">
          {pretty(data.result)}
        </pre>
      )}
      <div className="text-xs text-slate-500">已收到 done 事件，客户端主动关闭事件流。</div>
    </div>
  );
}

function EventBody({ event }: { event: TaskEvent }) {
  switch (event.type) {
    case "plan":
      return <PlanBody data={event.data as PlanPayload} />;
    case "tool_call": {
      const d = event.data as ToolCallPayload;
      return (
        <div className="space-y-1">
          <div className="text-xs text-slate-400">
            step {d.step}
            {d.attempt != null && d.attempt > 1 && (
              <span className="ml-2 text-amber-300">attempt {d.attempt}</span>
            )}
          </div>
          <div className="font-mono text-sm text-violet-300">{d.tool}</div>
          <pre className="max-h-40 overflow-auto rounded-lg bg-slate-950/80 border border-slate-800 p-2 text-xs text-slate-300">
            {pretty(d.args)}
          </pre>
        </div>
      );
    }
    case "observation":
      return <ObservationBody data={event.data as ObservationPayload} />;
    case "retry": {
      const d = event.data as RetryPayload;
      return (
        <div className="text-sm text-amber-200">
          step {d.step} 第 {d.attempt}/{d.max} 次重试
        </div>
      );
    }
    case "error":
      return <div className="text-sm text-rose-300">{(event.data as ErrorPayload)?.message ?? pretty(event.data)}</div>;
    case "status":
      return <div className="text-sm text-slate-300">任务状态：{(event.data as StatusPayload)?.status ?? "-"}</div>;
    case "done":
      return <DoneBody data={event.data as DonePayload} />;
    default:
      return <pre className="text-xs text-slate-400">{pretty(event.data)}</pre>;
  }
}

export default function Timeline({ events }: { events: TaskEvent[] }) {
  if (events.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-slate-800 p-8 text-center text-sm text-slate-500">
        还没有收到事件，正在等待服务端推送…
      </div>
    );
  }

  return (
    <ol className="relative space-y-4 border-l border-slate-800 pl-6">
      {events.map((event, index) => (
        <li key={`${event.seq ?? "x"}-${event.type}-${index}`} className="relative">
          <span
            className={[
              "absolute -left-[31px] top-1.5 h-2.5 w-2.5 rounded-full ring-4 ring-slate-950",
              DOT[event.type] ?? "bg-slate-600"
            ].join(" ")}
          />
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
            <div className="mb-2 flex items-center gap-2">
              <span className="text-sm font-medium text-slate-200">
                {LABEL[event.type] ?? event.type}
              </span>
              <span className="font-mono text-[11px] text-slate-500">{event.type}</span>
              {event.seq != null && (
                <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[11px] text-slate-400">
                  seq {event.seq}
                </span>
              )}
              <span className="ml-auto font-mono text-[11px] text-slate-500">{clock(event.receivedAt)}</span>
            </div>
            <EventBody event={event} />
          </div>
        </li>
      ))}
    </ol>
  );
}
