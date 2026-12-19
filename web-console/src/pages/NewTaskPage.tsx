import { useEffect, useState, type FormEvent } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { api } from "../api/client";
import type { Device } from "../api/types";

const SESSION_ID = "default";

export default function NewTaskPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const presetDevice = params.get("device_id") ?? "";

  const [devices, setDevices] = useState<Device[]>([]);
  const [deviceId, setDeviceId] = useState(presetDevice);
  const [instruction, setInstruction] = useState("echo hello-m1");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api
      .listDevices()
      .then((res) => {
        if (!alive) return;
        const list = res.devices ?? [];
        setDevices(list);
        setDeviceId((current) => {
          if (current && list.some((d) => d.device_id === current)) return current;
          return list.find((d) => d.status === "online")?.device_id ?? "";
        });
      })
      .catch((err: unknown) => {
        if (alive) setError(`加载设备失败：${(err as Error).message}`);
      });
    return () => {
      alive = false;
    };
  }, []);

  const selected = devices.find((d) => d.device_id === deviceId);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!instruction.trim()) {
      setError("请填写任务指令");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.createTask({
        instruction: instruction.trim(),
        session_id: SESSION_ID,
        ...(deviceId ? { device_id: deviceId } : {})
      });
      navigate(`/tasks/${res.task_id}`, { replace: true });
    } catch (err) {
      setError(`下发失败：${(err as Error).message}`);
      setSubmitting(false);
    }
  }

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div>
        <h1 className="text-lg font-semibold">新建任务</h1>
        <p className="mt-1 text-sm text-slate-500">
          指令会下发给目标设备执行，提交后自动跳转任务详情并订阅事件流。
        </p>
      </div>

      <form onSubmit={onSubmit} className="space-y-5 rounded-2xl border border-slate-800 bg-slate-900/50 p-6">
        <label className="block">
          <span className="mb-1.5 block text-xs text-slate-400">任务指令</span>
          <textarea
            className="h-28 w-full resize-y rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm outline-none focus:border-emerald-500"
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder="例如：echo hello  或  查看这台机器的主机名"
          />
          <span className="mt-1 block text-[11px] text-slate-600">
            支持 echo / shell.exec / browser.* 等工具，具体由服务端规划。
          </span>
        </label>

        <label className="block">
          <span className="mb-1.5 block text-xs text-slate-400">目标设备</span>
          <select
            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm outline-none focus:border-emerald-500"
            value={deviceId}
            onChange={(e) => setDeviceId(e.target.value)}
          >
            <option value="">自动选择（由服务端决定）</option>
            {devices.map((d) => (
              <option key={d.device_id} value={d.device_id}>
                {d.display_name} · {d.os} · {d.status === "online" ? "在线" : "离线"}
              </option>
            ))}
          </select>
          {selected && (
            <span className="mt-1 block text-[11px] text-slate-600">
              已选设备当前状态：
              <span className={selected.status === "online" ? "text-emerald-400" : "text-amber-400"}>
                {selected.status === "online" ? "在线" : "离线（任务可能直接 failed）"}
              </span>
            </span>
          )}
          {devices.length === 0 && (
            <span className="mt-1 block text-[11px] text-amber-400/80">
              当前没有已注册设备；不选设备提交，服务端会返回 no_device 并令任务 failed。
            </span>
          )}
        </label>

        <div className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-xs text-slate-500">
          <span>
            session_id：<span className="font-mono text-slate-300">{SESSION_ID}</span>
          </span>
          <span>M1 固定默认会话</span>
        </div>

        {error && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-300">
            {error}
          </div>
        )}

        <button
          type="submit"
          disabled={submitting}
          className="w-full rounded-lg bg-emerald-500 py-2 text-sm font-medium text-slate-950 hover:bg-emerald-400 disabled:opacity-60"
        >
          {submitting ? "下发中…" : "下发任务"}
        </button>
      </form>
    </div>
  );
}
