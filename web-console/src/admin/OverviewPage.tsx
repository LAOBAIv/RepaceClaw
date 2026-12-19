import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api, type AdminAssistantResult, type AdminWorkbench } from "../api/client";
import { C } from "./ui";

type ChatTurn = {
  id: string;
  role: "user" | "assistant";
  text?: string;
  result?: AdminAssistantResult;
  confirmed?: Record<string, unknown>;
  error?: string;
};

const QUICK_ASKS = [
  "生成周报",
  "有哪些用户上周注册没激活",
  "谁占了最大空间",
  "哪些电脑离线了",
  "导出未激活用户",
  "把 dept_b 禁用"
];

function severityStyle(sev: string): string {
  if (sev === "danger") return "border-[#F3C4C4] bg-[#FFF7F7]";
  if (sev === "warn") return "border-[#F1D9A8] bg-[#FFFBF2]";
  if (sev === "info") return "border-[#C9DAF5] bg-[#F6FAFF]";
  return "border-[#DDE7DA] bg-[#F8FCF6]";
}

function severityBadge(sev: string): string {
  if (sev === "danger") return "bg-[#FDE7E7] text-[#B42318]";
  if (sev === "warn") return "bg-[#FDF0D5] text-[#9A6700]";
  if (sev === "info") return "bg-[#E6F0FE] text-[#1D4ED8]";
  return "bg-[#E6F4E5] text-[#2F6B2F]";
}

function valueText(v: unknown): string {
  if (v == null) return "-";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

export default function OverviewPage() {
  const [wb, setWb] = useState<AdminWorkbench | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [asking, setAsking] = useState(false);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      setWb(await api.adminWorkbench());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const k = wb?.kpis ?? {};
  const kpis = useMemo(
    () => [
      { label: "用户总数", value: k.users_total ?? "-", hint: `启用 ${k.users_active ?? "-"} · 禁用 ${k.users_disabled ?? "-"} · 未激活 ${k.inactive_users ?? "-"}` },
      { label: "在线设备", value: `${k.devices_online ?? "-"} / ${k.devices_total ?? "-"}`, hint: `离线 ${k.devices_offline ?? "-"} 台` },
      { label: "今日任务", value: k.tasks_today ?? "-", hint: `本周失败 ${k.failed_tasks_week ?? 0} 次` },
      { label: "数据资产", value: k.data_assets_total ?? "-", hint: `占用 ${k.data_assets_size_human ?? k.data_assets_size ?? "-"}` },
      { label: "会话 / 技能", value: `${k.sessions_total ?? "-"} / ${k.skills_total ?? "-"}`, hint: `插件 ${k.connectors_total ?? "-"}（系统级 ${k.connectors_system ?? "-"}）` },
      { label: "24h 越权拦截", value: k.audit_denied_24h ?? "-", hint: `审计记录 ${k.audit_total ?? "-"} 条` },
    ],
    [k]
  );

  const ask = async (text?: string) => {
    const msg = (text ?? input).trim();
    if (!msg || asking) return;
    setInput("");
    const uid = `u_${Date.now()}`;
    const aid = `a_${Date.now() + 1}`;
    setTurns((prev) => [...prev, { id: uid, role: "user", text: msg }]);
    setAsking(true);
    try {
      const result = await api.adminAssistantQuery(msg);
      setTurns((prev) => [...prev, { id: aid, role: "assistant", result }]);
    } catch (e) {
      setTurns((prev) => [...prev, { id: aid, role: "assistant", error: e instanceof Error ? e.message : String(e) }]);
    } finally {
      setAsking(false);
    }
  };

  const confirmProposal = async (turnId: string, proposalId: string) => {
    setBusyId(proposalId);
    try {
      const res = await api.adminAssistantConfirm(proposalId);
      setTurns((prev) => prev.map((t) => (t.id === turnId ? { ...t, confirmed: res } : t)));
      void load();
    } catch (e) {
      setTurns((prev) =>
        prev.map((t) => (t.id === turnId ? { ...t, error: e instanceof Error ? e.message : String(e) } : t))
      );
    } finally {
      setBusyId(null);
    }
  };

  const cancelProposal = async (turnId: string, proposalId: string) => {
    setBusyId(proposalId);
    try {
      const res = await api.adminAssistantCancel(proposalId);
      setTurns((prev) => prev.map((t) => (t.id === turnId ? { ...t, confirmed: { canceled: true, ...res } } : t)));
    } catch (e) {
      setTurns((prev) =>
        prev.map((t) => (t.id === turnId ? { ...t, error: e instanceof Error ? e.message : String(e) } : t))
      );
    } finally {
      setBusyId(null);
    }
  };

  const downloadExport = async (report: string) => {
    try {
      const { blob, filename } = await api.adminAssistantExport(report);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="space-y-5">
      <div className="admin-page-head flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className={C.h1}>管理员助理</h1>
          <p className={C.sub}>
            待处理事项、自然语言查询与受控写操作都在这里；整体指标趋势请回到数据大盘。
            {wb?.generated_at ? ` 数据生成于 ${wb.generated_at}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Link to="/admin" className="inline-flex h-8 items-center rounded-lg border border-[#D6D6E0] bg-white px-3 text-[12.5px]">
            返回数据大盘
          </Link>
          <button type="button" onClick={() => void load()} className="inline-flex h-8 items-center rounded-lg bg-[#111114] px-3 text-[12.5px] text-white">
            {loading ? "刷新中…" : "刷新概览"}
          </button>
        </div>
      </div>

      {error ? (
        <div className="rounded-xl border border-[#F3C4C4] bg-[#FFF7F7] px-4 py-3 text-[13px] text-[#B42318]">
          {error}
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
        {kpis.map((item) => (
          <div key={item.label} className="rounded-xl border border-[#E7E7EC] bg-white p-3.5" data-kpi={item.label}>
            <div className="text-[12px] text-[#6B6B73]">{item.label}</div>
            <div className="mt-1 text-[22px] font-semibold leading-7 text-[#111114]">{item.value}</div>
            <div className="mt-1 text-[11.5px] text-[#9A9AA3]">{item.hint}</div>
          </div>
        ))}
      </div>

      {/* AI 管理员助理 */}
      <section className="rounded-2xl border border-[#D9D9E3] bg-white p-4 shadow-[0_1px_2px_rgba(0,0,0,0.03)]" data-testid="admin-ai-assistant">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="text-[15px] font-semibold text-[#111114]">AI 管理员助理</h2>
            <p className="mt-0.5 text-[12.5px] text-[#6B6B73]">
              自然语言查询后台（只读白名单），写操作必须点「确认执行」并写入审计日志；仅管理员可用。
            </p>
          </div>
          <span className="rounded-full bg-[#EEF2FF] px-2.5 py-1 text-[11px] font-medium text-[#3730A3]">仅管理员 · 受控 API</span>
        </div>

        <div className="mt-3 flex flex-wrap gap-1.5">
          {QUICK_ASKS.map((q) => (
            <button
              key={q}
              type="button"
              onClick={() => void ask(q)}
              className="rounded-full border border-[#E2E2EA] bg-[#FAFAFC] px-3 py-1.5 text-[12px] text-[#3F3F48] hover:border-[#C9C9D6] hover:bg-white"
            >
              {q}
            </button>
          ))}
        </div>

        {turns.length > 0 ? (
          <div className="mt-3 max-h-[460px] space-y-3 overflow-y-auto rounded-xl border border-[#F0F0F4] bg-[#FAFAFC] p-3">
            {turns.map((turn) => (
              <div key={turn.id} className={turn.role === "user" ? "flex justify-end" : "flex justify-start"}>
                {turn.role === "user" ? (
                  <div className="max-w-[85%] rounded-2xl rounded-br-md bg-[#111114] px-3.5 py-2 text-[13px] text-white">{turn.text}</div>
                ) : (
                  <div className="w-full max-w-[92%] rounded-2xl rounded-bl-md border border-[#E7E7EC] bg-white px-3.5 py-3 text-[13px]">
                    {turn.error ? <div className="text-[#B42318]">{turn.error}</div> : null}
                    {turn.result ? (
                      <div className="space-y-2.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-[#111114]">{turn.result.title || "查询结果"}</span>
                          <span className="rounded-full bg-[#F1F1F5] px-2 py-0.5 text-[11px] text-[#6B6B73]">{turn.result.intent}</span>
                          {typeof turn.result.total === "number" ? (
                            <span className="text-[11.5px] text-[#9A9AA3]">共 {turn.result.total} 条</span>
                          ) : null}
                        </div>
                        {turn.result.answer ? <div className="text-[#3F3F48]">{turn.result.answer}</div> : null}

                        {turn.result.rows?.length > 0 ? (
                          <div className="overflow-x-auto rounded-lg border border-[#ECECF1]">
                            <table className="w-full text-left text-[12.5px]">
                              <thead className="bg-[#F7F7FA] text-[#6B6B73]">
                                <tr>
                                  {turn.result.columns.map((col) => (
                                    <th key={col.key} className="whitespace-nowrap px-2.5 py-2 font-medium">{col.label}</th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {turn.result.rows.slice(0, 20).map((row, idx) => (
                                  <tr key={idx} className="border-t border-[#F0F0F4]">
                                    {turn.result!.columns.map((col) => (
                                      <td key={col.key} className="whitespace-nowrap px-2.5 py-1.5 text-[#22222A]">
                                        {valueText(row[col.key])}
                                      </td>
                                    ))}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        ) : null}

                        {turn.result.actions?.length > 0 ? (
                          <div className="flex flex-wrap gap-2">
                            {turn.result.actions.map((a) => (
                              <Link key={a.to + a.label} to={a.to} className="rounded-lg border border-[#D6D6E0] bg-white px-2.5 py-1.5 text-[12px] text-[#111114] hover:bg-[#F7F7FA]">
                                {a.label} →
                              </Link>
                            ))}
                          </div>
                        ) : null}

                        {turn.result.export ? (
                          <button
                            type="button"
                            onClick={() => void downloadExport(turn.result!.export!.report)}
                            className="rounded-lg bg-[#111114] px-3 py-1.5 text-[12px] text-white"
                          >
                            下载 {turn.result.export.filename}
                          </button>
                        ) : null}

                        {turn.result.proposal ? (
                          <div className="rounded-xl border border-[#F1D9A8] bg-[#FFFBF2] p-3">
                            <div className="text-[12px] font-semibold text-[#9A6700]">需要管理员二次确认</div>
                            <div className="mt-1 text-[13px] text-[#3F3F48]">{turn.result.proposal.summary}</div>
                            <div className="mt-1 text-[11.5px] text-[#8A6A1F]">
                              影响对象：{turn.result.proposal.target_name} · 对应 admin API：{turn.result.proposal.maps_to} · 有效期至 {turn.result.proposal.expires_at}
                            </div>
                            {turn.confirmed ? (
                              <div className="mt-2 rounded-lg border border-[#DDE7DA] bg-[#F8FCF6] px-2.5 py-2 text-[12px] text-[#2F6B2F]">
                                {JSON.stringify(turn.confirmed)}
                              </div>
                            ) : (
                              <div className="mt-2 flex gap-2">
                                <button
                                  type="button"
                                  disabled={busyId === turn.result.proposal.id}
                                  onClick={() => void confirmProposal(turn.id, turn.result!.proposal!.id)}
                                  className="rounded-lg bg-[#B42318] px-3 py-1.5 text-[12px] font-medium text-white disabled:opacity-50"
                                >
                                  {busyId === turn.result.proposal.id ? "执行中…" : "确认执行"}
                                </button>
                                <button
                                  type="button"
                                  disabled={busyId === turn.result.proposal.id}
                                  onClick={() => void cancelProposal(turn.id, turn.result!.proposal!.id)}
                                  className="rounded-lg border border-[#D6D6E0] bg-white px-3 py-1.5 text-[12px] text-[#3F3F48] disabled:opacity-50"
                                >
                                  取消
                                </button>
                              </div>
                            )}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : (
          <div className="mt-3 rounded-xl border border-dashed border-[#E2E2EA] bg-[#FAFAFC] px-4 py-4 text-[12.5px] text-[#6B6B73]">
            点上面的快捷问题，或直接输入，例如「生成周报」「有哪些用户上周注册没激活」「把 dept_b 禁用」。
          </div>
        )}

        <form
          className="mt-3 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void ask();
          }}
        >
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="问管理员助理：按用户名找、看活跃度、批量启停、生成周报……"
            className="h-10 min-w-0 flex-1 rounded-xl border border-[#D6D6E0] bg-white px-3 text-[13px] outline-none focus:border-[#111114]"
          />
          <button
            type="submit"
            disabled={asking || !input.trim()}
            className="h-10 shrink-0 rounded-xl bg-[#111114] px-4 text-[13px] font-medium text-white disabled:opacity-40"
          >
            {asking ? "思考中…" : "发送"}
          </button>
        </form>
      </section>

      {/* 待办卡片 */}
      <section>
        <div className="mb-2 flex items-end justify-between">
          <div>
            <h2 className="text-[15px] font-semibold text-[#111114]">待处理事项</h2>
            <p className="text-[12.5px] text-[#6B6B73]">按严重程度优先展示，非零项置顶并带一键跳转；不再把全量数据堆成一张长表。</p>
          </div>
        </div>
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {(wb?.todos ?? []).map((todo) => (
            <div key={todo.key} className={`flex min-w-0 flex-col rounded-2xl border p-4 ${severityStyle(todo.severity)}`} data-todo={todo.key}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold text-[#111114]">{todo.title}</div>
                  <div className="mt-1 text-[12px] text-[#6B6B73]">{todo.description}</div>
                </div>
                <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${severityBadge(todo.severity)}`}>
                  {todo.count}
                </span>
              </div>
              {todo.items?.length > 0 ? (
                <ul className="mt-2.5 space-y-1 text-[12px] text-[#3F3F48]">
                  {todo.items.map((it) => (
                    <li key={it.id} className="truncate">
                      · {it.label}{it.sub ? <span className="text-[#9A9AA3]">（{it.sub}）</span> : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="mt-2.5 text-[12px] text-[#6B8A6B]">当前无待处理</div>
              )}
              <div className="mt-auto pt-3">
                <Link
                  to={todo.action.to}
                  className="inline-flex h-8 items-center rounded-lg border border-[#D6D6E0] bg-white px-3 text-[12px] text-[#111114] hover:bg-[#F7F7FA]"
                >
                  {todo.action.label} →
                </Link>
              </div>
            </div>
          ))}
          {!wb && !loading ? <div className="text-[13px] text-[#6B6B73]">暂未获取到概览数据</div> : null}
        </div>
      </section>

      {wb && wb.top_owners?.length > 0 ? (
        <section className="rounded-2xl border border-[#E7E7EC] bg-white p-4">
          <h2 className="text-[14px] font-semibold text-[#111114]">空间占用 Top 用户</h2>
          <div className="mt-2 space-y-1.5">
            {wb.top_owners.map((o) => (
              <div key={String(o.owner_user_id ?? o.owner_name)} className="flex items-center justify-between rounded-lg bg-[#FAFAFC] px-3 py-2 text-[12.5px]">
                <span className="truncate text-[#22222A]">{o.owner_name || o.owner_user_id || "未知"}</span>
                <span className="shrink-0 text-[#6B6B73]">{o.bytes_human} · {o.file_count} 个文件</span>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}