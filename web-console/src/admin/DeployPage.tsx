import { api } from "../api/client";
import { C, ErrorBanner, Pill, fmtTime, useResource } from "./ui";

const MONTHS: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11
};

/** 证书到期：OpenSSL 风格 "Mar 14 22:35:40 2027 GMT"，也兼容 ISO */
function parseNotAfter(raw: string | undefined): Date | null {
  if (!raw) return null;
  const m = /^([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s+GMT$/.exec(raw.trim());
  if (m) {
    const month = MONTHS[m[1]];
    if (month == null) return null;
    return new Date(Date.UTC(Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])));
  }
  const iso = Date.parse(raw);
  return Number.isNaN(iso) ? null : new Date(iso);
}

function fmtUptime(seconds: number | undefined): string {
  if (seconds == null) return "-";
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const mi = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d} 天 ${h} 小时 ${mi} 分`;
  if (h > 0) return `${h} 小时 ${mi} 分`;
  return `${mi} 分 ${s % 60} 秒`;
}

function fmtBytes(bytes: number | undefined): string {
  if (bytes == null) return "-";
  const gb = bytes / 1024 / 1024 / 1024;
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="text-[11.5px] text-[#9A9AA3]">{label}</div>
      <div className="mt-1 text-[13.5px] text-[#111114]">{children}</div>
    </div>
  );
}

export default function DeployPage() {
  const info = useResource(() => api.systemInfo());
  const data = info.data;
  /* 端口状态一律取自后端探测接口，不再写死「未探测 / 按部署环境而定」 */
  const portRes = useResource(() => api.systemPorts());
  const portRows = portRes.data?.ports ?? [];
  const portNotReady = portRes.error?.status === 404 || portRes.error?.status === 501;

  const notAfter = parseNotAfter(data?.tls?.not_after);
  const daysLeft = notAfter ? Math.floor((notAfter.getTime() - Date.now()) / 86400000) : null;
  const expiring = daysLeft != null && daysLeft < 30;
  const diskUsedPct = data?.disk ? (data.disk.used / data.disk.total) * 100 : 0;

  const statusText: Record<string, string> = { up: "运行中", down: "未运行", unknown: "未探测" };

  return (
    <div className={C.stack}>
      <div className="admin-page-head flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className={C.h1}>部署中心</h1>
          <p className={C.sub}>平台运行状态与端口一览，端口未探测时如实标注。</p>
        </div>
        <button type="button" onClick={() => void info.reload()} className={C.btnGhost}>
          刷新
        </button>
      </div>

      {info.error && (
        <ErrorBanner title="读取系统信息失败" err={info.error} onRetry={() => void info.reload()} />
      )}

      <section className={C.card}>
        <div className={C.cardHead}>
          <h2 className="text-[14px] font-semibold text-[#111114]">运行信息</h2>
        </div>
        <div className={`${C.cardPad} grid gap-4 sm:grid-cols-2 xl:grid-cols-4`}>
          <Field label="平台版本">
            <span data-testid="deploy-version" className="font-mono text-[13px]">
              {data?.version ?? (info.loading ? "…" : "-")}
            </span>
          </Field>
          <Field label="启动时间">{fmtTime(data?.started_at)}</Field>
          <Field label="运行时长">
            <span data-testid="deploy-uptime">{fmtUptime(data?.uptime_seconds)}</span>
          </Field>
          <Field label="证书域名">
            <span className="font-mono text-[12.5px]">{data?.tls.domain ?? "-"}</span>
          </Field>
        </div>
      </section>

      <section className={C.card}>
        <div className={C.cardHead}>
          <h2 className="text-[14px] font-semibold text-[#111114]">磁盘占用</h2>
          <span className="text-[12px] text-[#6B6B73]">
            {data ? `已用 ${diskUsedPct.toFixed(1)}%` : "-"}
          </span>
        </div>
        <div className={C.cardPad}>
          <div className="h-2 w-full overflow-hidden rounded-full bg-[#EFEFF3]">
            <div
              className={diskUsedPct >= 90 ? "h-full bg-[#B42318]" : "h-full bg-[#111114]"}
              style={{ width: `${Math.min(100, Math.max(0, diskUsedPct))}%` }}
            />
          </div>
          <div className="mt-3 grid gap-2 text-[12.5px] sm:grid-cols-2">
            <div>
              <span className="text-[#6B6B73]">总量 </span>
              <span data-testid="disk-total" className="font-mono text-[#111114]">
                {fmtBytes(data?.disk.total)}
              </span>
            </div>
            <div>
              <span className="text-[#6B6B73]">已用 </span>
              <span data-testid="disk-used" className="font-mono text-[#111114]">
                {fmtBytes(data?.disk.used)}
              </span>
            </div>
            <div>
              <span className="text-[#6B6B73]">可用 </span>
              <span data-testid="disk-free" className="font-mono text-[#111114]">
                {fmtBytes(data?.disk.free)}
              </span>
            </div>
          </div>
        </div>
      </section>

      <div className="grid gap-4 md:grid-cols-2">
        <section className={C.card}>
          <div className={C.cardHead}>
            <h2 className="text-[14px] font-semibold text-[#111114]">数据库</h2>
          </div>
          <table className="w-full" data-testid="deploy-db">
            <tbody>
              {[
                ["任务", data?.db.tasks],
                ["会话", data?.db.sessions],
                ["设备", data?.db.devices],
                ["数据对象", data?.db.data_objects]
              ].map(([label, value]) => (
                <tr key={String(label)} className={C.row}>
                  <td className={`${C.td} text-[#6B6B73]`}>{label}</td>
                  <td className={`${C.td} text-right font-mono`}>{value ?? "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className={C.card}>
          <div className={C.cardHead}>
            <h2 className="text-[14px] font-semibold text-[#111114]">证书到期</h2>
          </div>
          <div className={`${C.cardPad} space-y-3`}>
            <Field label="证书域名">
              <span data-testid="tls-domain" className="font-mono text-[12.5px]">
                {data?.tls.domain ?? "-"}
              </span>
            </Field>
            <Field label="证书到期">
              <span data-testid="tls-not-after" className={expiring ? "text-[#B42318]" : ""}>
                {notAfter ? fmtTime(notAfter.toISOString()) : "-"}
              </span>
            </Field>
            <Field label="剩余">
              <span data-testid="tls-days-left" className={expiring ? "text-[#B42318]" : ""}>
                {daysLeft == null ? "-" : `${daysLeft} 天`}
              </span>
              {expiring && (
                <span className="ml-2 align-middle">
                  <Pill text="不足 30 天" tone="danger" />
                </span>
              )}
            </Field>
          </div>
        </section>
      </div>

      <section className={C.card}>
        <div className={C.cardHead}>
          <h2 className="text-[14px] font-semibold text-[#111114]">服务与端口</h2>
          <span className="text-[12px] text-[#9A9AA3]">
            {portRes.loading ? "探测中…" : portRows.length ? `共 ${portRows.length} 项 · 每次刷新重新探测` : "状态取自后端探测接口"}
          </span>
        </div>
        {portRes.error && (
          <div className="px-4 py-3">
            <div data-testid="ports-error">
              <ErrorBanner
                title={portNotReady ? "接口未就绪：/api/v1/system/ports" : "端口探测接口读取失败"}
                err={portRes.error}
                onRetry={() => void portRes.reload()}
              />
            </div>
          </div>
        )}
        <div className="overflow-x-auto">
          <table className="w-full" data-testid="port-table">
            <thead>
              <tr className="border-b border-[#EDEDF1]">
                <th className={C.th}>服务</th>
                <th className={C.th}>端口</th>
                <th className={C.th}>状态</th>
                <th className={C.th}>延迟</th>
                <th className={C.th}>探测时间</th>
              </tr>
            </thead>
            <tbody>
              {portRows.map((p) => (
                <tr key={`${p.service}-${p.port}`} className={C.row} data-testid="port-row">
                  <td className={C.td}>{p.service}</td>
                  <td className={`${C.td} font-mono`}>{p.port}</td>
                  <td className={C.td}>
                    <Pill text={statusText[p.status] ?? p.status} tone={p.status === "up" ? "strong" : p.status === "down" ? "danger" : "neutral"} />
                  </td>
                  <td className={C.td}>{p.latency_ms == null ? "—" : `${p.latency_ms} ms`}</td>
                  <td className={C.td} data-checked-at={p.checked_at ?? ""}>
                    {fmtTime(p.checked_at)}
                  </td>
                </tr>
              ))}
              {!portRes.loading && !portRes.error && portRows.length === 0 && (
                <tr>
                  <td className={C.empty} colSpan={5}>
                    接口已通但未返回端口，稍后重试。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
