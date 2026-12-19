import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, type AdminAuditPageResponse } from "../api/client";
import { AUDIT_ACTION, AUDIT_RESULT, C, OBJECT_TYPE, Pill, fmtTime } from "./ui";

const FILTERS: { key: string; label: string }[] = [
  { key: "", label: "全部" },
  { key: "allowed", label: "放行" },
  { key: "denied", label: "拒绝" }
];
const PAGE_SIZE = 20;

export default function AuditPage() {
  const [params, setParams] = useSearchParams();
  const [data, setData] = useState<AdminAuditPageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const result = params.get("result") ?? "";
  const actor = params.get("actor") ?? "";
  const action = params.get("action") ?? "";
  const page = Math.max(1, Number(params.get("page") ?? "1") || 1);
  const [actorInput, setActorInput] = useState(actor);
  const [actionInput, setActionInput] = useState(action);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    api
      .adminAudit({ result: result || undefined, actor: actor || undefined, action: action || undefined, page, size: PAGE_SIZE })
      .then((res) => {
        if (alive) setData(res);
      })
      .catch((e) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [result, actor, action, page, reloadTick]);

  const patch = (updates: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    Object.entries(updates).forEach(([k, v]) => {
      if (v === null || v === "") next.delete(k);
      else next.set(k, v);
    });
    setParams(next, { replace: true });
  };

  const rows = data?.items ?? [];
  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className={C.stack}>
      <div className="admin-page-head flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className={C.h1}>审计日志</h1>
          <p className={C.sub}>
            服务端分页（每页 {PAGE_SIZE} 条），共 {total} 条；支持按结果、操作账号、动作筛选与深链跳转，不再一次渲染上千行。
          </p>
        </div>
        <button type="button" onClick={() => setReloadTick((n) => n + 1)} className={C.btnGhost}>
          刷新
        </button>
      </div>

      {error ? <div className="rounded-xl border border-[#F3C4C4] bg-[#FFF7F7] px-4 py-3 text-[13px] text-[#B42318]">{error}</div> : null}

      <section className={C.card}>
        <div className="flex flex-wrap items-center gap-2 border-b border-[#EDEDF1] px-4 py-3">
          {FILTERS.map((item) => (
            <button
              key={item.key || "all"}
              type="button"
              data-filter={item.key || "all"}
              onClick={() => patch({ result: item.key || null, page: "1" })}
              className={[
                "h-8 rounded-full border px-3 text-[12.5px] transition-colors",
                result === item.key
                  ? "border-[#111114] bg-[#111114] text-white"
                  : "border-[#D6D6E0] bg-white text-[#4B4B55] hover:bg-[#F7F8FA]"
              ].join(" ")}
            >
              {item.label}
            </button>
          ))}
          <form
            className="ml-auto flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              patch({ actor: actorInput.trim() || null, action: actionInput.trim() || null, page: "1" });
            }}
          >
            <input
              value={actorInput}
              onChange={(e) => setActorInput(e.target.value)}
              placeholder="操作账号 ID"
              className="h-8 w-[140px] rounded-md border border-[#D6D6E0] px-2 text-[12.5px]"
            />
            <input
              value={actionInput}
              onChange={(e) => setActionInput(e.target.value)}
              placeholder="动作（如 disable_user）"
              className="h-8 w-[170px] rounded-md border border-[#D6D6E0] px-2 text-[12.5px]"
            />
            <button type="submit" className={C.btnPrimary}>筛选</button>
          </form>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="border-b border-[#EDEDF1]">
                <th className={C.th}>时间</th>
                <th className={C.th}>账号</th>
                <th className={C.th}>部门</th>
                <th className={C.th}>动作</th>
                <th className={C.th}>对象</th>
                <th className={C.th}>结果</th>
                <th className={C.th}>详情</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const denied = row.result === "denied";
                return (
                  <tr key={String(row.id)} data-result={String(row.result ?? "")} className={C.row}>
                    <td className={`${C.td} whitespace-nowrap`}>{fmtTime(String(row.ts ?? ""))}</td>
                    <td className={C.td}>{String(row.user_id ?? "-")}</td>
                    <td className={`${C.td} font-mono text-[11.5px] text-[#6B6B73]`}>{String(row.dept_id ?? "-")}</td>
                    <td className={`${C.td} whitespace-nowrap`}>{AUDIT_ACTION[String(row.action ?? "")] ?? String(row.action ?? "")}</td>
                    <td className={C.td}>
                      {row.object_type ? (
                        <span className="inline-flex items-center gap-2">
                          <Pill text={OBJECT_TYPE[String(row.object_type)] ?? String(row.object_type)} />
                          <span className="font-mono text-[11.5px] text-[#6B6B73]">{String(row.object_id ?? "-")}</span>
                        </span>
                      ) : (
                        <span className="text-[#9A9AA3]">-</span>
                      )}
                    </td>
                    <td className={C.td}>
                      <Pill text={AUDIT_RESULT[String(row.result ?? "")] ?? String(row.result ?? "")} tone={denied ? "danger" : "neutral"} />
                    </td>
                    <td className={`${C.td} max-w-[320px] truncate text-[#6B6B73]`} title={String(row.detail ?? "")}>
                      {String(row.detail ?? "-")}
                    </td>
                  </tr>
                );
              })}
              {!loading && rows.length === 0 ? (
                <tr>
                  <td colSpan={7} className={C.empty}>无符合条件的记录</td>
                </tr>
              ) : null}
              {loading && rows.length === 0 ? (
                <tr>
                  <td colSpan={7} className={C.empty}>加载中…</td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#EDEDF1] px-4 py-3 text-[12.5px] text-[#6B6B73]">
          <span>
            共 {total} 条 · 第 {page} / {pages} 页{loading ? " · 加载中…" : ""}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => patch({ page: String(page - 1) })}
              className="h-8 rounded-lg border border-[#D6D6E0] bg-white px-3 disabled:opacity-40"
            >
              上一页
            </button>
            <button
              type="button"
              disabled={page >= pages}
              onClick={() => patch({ page: String(page + 1) })}
              className="h-8 rounded-lg border border-[#D6D6E0] bg-white px-3 disabled:opacity-40"
            >
              下一页
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}