import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import type { Device } from "../api/types";

const POLL_MS = 10_000;

function StatusPill({ status }: { status: Device["status"] }) {
  const online = status === "online";
  return (
    <span
      className={[
        "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs",
        online ? "bg-emerald-500/15 text-emerald-300" : "bg-slate-700/40 text-slate-400"
      ].join(" ")}
    >
      <span
        className={[
          "h-1.5 w-1.5 rounded-full",
          online ? "bg-emerald-400 shadow-[0_0_6px_1px_rgba(52,211,153,0.7)]" : "bg-slate-500"
        ].join(" ")}
      />
      {online ? "在线" : "离线"}
    </span>
  );
}

function formatSeen(value: string): string {
  if (!value) return "-";
  const normalized = value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const ts = Date.parse(normalized);
  if (Number.isNaN(ts)) return value;
  return new Date(ts).toLocaleString("zh-CN", { hour12: false });
}

export default function DevicesPage() {
  const [devices, setDevices] = useState<Device[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [tick, setTick] = useState(0);
  const inFlight = useRef(false);

  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const res = await api.listDevices();
      setDevices(res.devices ?? []);
      setUpdatedAt(Date.now());
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, []);

  // 首次加载 + 每 10 秒轮询
  useEffect(() => {
    void load();
    const id = window.setInterval(() => void load(), POLL_MS);
    const tickId = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => {
      window.clearInterval(id);
      window.clearInterval(tickId);
    };
  }, [load]);

  const onlineCount = devices.filter((d) => d.status === "online").length;
  const secondsAgo = updatedAt == null ? null : Math.max(0, Math.floor((Date.now() - updatedAt) / 1000));
  const nextPoll = secondsAgo == null ? null : Math.max(0, Math.round(POLL_MS / 1000 - secondsAgo));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">设备</h1>
          <p className="mt-1 text-sm text-slate-500">
            共 {devices.length} 台，在线 {onlineCount} 台 · 每 10 秒自动刷新
            {nextPoll != null && <span className="ml-2 text-slate-600">{nextPoll}s 后刷新</span>}
            <span className="hidden">{tick}</span>
          </p>
        </div>
        <div className="flex items-center gap-3">
          {updatedAt && (
            <span className="text-xs text-slate-500">
              上次刷新 {new Date(updatedAt).toLocaleTimeString("zh-CN", { hour12: false })}
            </span>
          )}
          <button
            type="button"
            onClick={() => void load()}
            className="rounded-lg border border-slate-700 px-3 py-1.5 text-sm text-slate-300 hover:bg-slate-900 hover:text-white"
          >
            立即刷新
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-300">
          加载设备失败：{error}
        </div>
      )}

      {loading && devices.length === 0 && <div className="text-sm text-slate-500">加载中…</div>}

      {!loading && devices.length === 0 && (
        <div className="rounded-xl border border-dashed border-slate-800 p-10 text-center text-sm text-slate-500">
          还没有任何设备。请先在目标机器上启动 PC 客户端完成注册。
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {devices.map((device) => (
          <div
            key={device.device_id}
            className="rounded-2xl border border-slate-800 bg-slate-900/50 p-4 transition-colors hover:border-slate-700"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="font-medium text-slate-100">{device.display_name}</div>
                <div className="mt-0.5 font-mono text-[11px] text-slate-500">{device.device_id}</div>
              </div>
              <StatusPill status={device.status} />
            </div>

            <dl className="mt-4 space-y-1.5 text-xs">
              <div className="flex justify-between">
                <dt className="text-slate-500">系统</dt>
                <dd className="text-slate-300">{device.os || "-"}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-slate-500">类型</dt>
                <dd className="text-slate-300">{device.kind || "-"}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-slate-500">最近心跳</dt>
                <dd className="text-slate-300">{formatSeen(device.last_seen_at)}</dd>
              </div>
            </dl>

            {device.capabilities?.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1">
                {device.capabilities.map((cap) => (
                  <span key={cap} className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-400">
                    {cap}
                  </span>
                ))}
              </div>
            )}

            <Link
              to={`/tasks/new?device_id=${encodeURIComponent(device.device_id)}`}
              className="mt-4 inline-block text-xs text-emerald-400 hover:text-emerald-300"
            >
              用这台设备下发任务 →
            </Link>
          </div>
        ))}
      </div>
    </div>
  );
}
