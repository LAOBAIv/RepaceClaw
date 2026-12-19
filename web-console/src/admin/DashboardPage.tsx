import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import type { AdminDashboardData, AdminDashboardDistRow } from "../api/client";
import { fmtTime } from "./ui";

const ROLE_TEXT: Record<string, string> = {
  platform_admin: "平台管理员",
  platform_ops: "平台运维",
  tenant_admin: "企业管理员",
  enterprise_admin: "企业管理员",
  dept_admin: "部门管理员",
  manager: "管理员",
  member: "成员",
  viewer: "只读访客"
};

const STATUS_TEXT: Record<string, string> = {
  active: "活跃",
  archived: "已归档",
  suspended: "已停用",
  disabled: "已禁用",
  invited: "待激活",
  pending: "待执行",
  working: "执行中",
  running: "执行中",
  completed: "已完成",
  failed: "失败",
  error: "异常",
  timeout: "超时",
  canceled: "已取消",
  online: "在线",
  offline: "离线"
};

const ACTION_TEXT: Record<string, string> = {
  read: "读取",
  create: "创建",
  update: "更新",
  delete: "删除",
  rename: "重命名",
  login: "登录",
  grant: "创建授权",
  revoke_grant: "撤销授权",
  manage_dept: "管理部门",
  create_dept: "创建部门"
};

const KIND_TEXT: Record<string, string> = {
  platform: "平台账号",
  enterprise: "企业成员",
  personal: "个人用户",
  enterprise_tenant: "企业",
  personal_tenant: "个人"
};

function fmtNum(value: number | null | undefined): string {
  if (value == null || Number.isNaN(Number(value))) return "暂缺";
  return Number(value).toLocaleString("zh-CN");
}

function pct(part: number | null | undefined, total: number | null | undefined): number {
  if (part == null || total == null || total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((part / total) * 100)));
}

function shortTime(value: unknown): string {
  if (value == null || value === "") return "-";
  const full = fmtTime(String(value));
  return full.length >= 16 ? full.slice(5, 16) : full;
}

function labelOf(map: Record<string, string>, key: string): string {
  return map[key] ?? key ?? "-";
}

function textCell(value: unknown): string {
  if (value == null || value === "") return "-";
  return String(value);
}

function DistList({
  rows,
  total,
  emptyText = "暂无数据",
  unit = "条",
  labelMap
}: {
  rows: AdminDashboardDistRow[];
  total: number;
  emptyText?: string;
  unit?: string;
  labelMap?: Record<string, string>;
}) {
  if (rows.length === 0) {
    return <div className="text-[12px]" style={{ color: "var(--ad-muted)" }}>{emptyText}</div>;
  }
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <div className="space-y-2">
      {rows.map((row) => (
        <div key={row.key} className="ad-dist-row">
          <span className="ad-dist-label" title={labelMap?.[row.key] ?? row.key}>
            {labelMap?.[row.key] ?? row.key}
          </span>
          <div className="ad-dist-track">
            <div className="ad-dist-fill" style={{ width: `${pct(row.count, Math.max(max, total || max))}%` }} />
          </div>
          <span className="ad-dist-value">{fmtNum(row.count)} {unit}</span>
        </div>
      ))}
    </div>
  );
}

function ToneTag({ text, tone }: { text: string; tone: "good" | "warn" | "danger" | "info" | "" }) {
  return <span className={`ad-tag${tone ? ` ${tone}` : ""}`}>{text}</span>;
}

export default function DashboardPage() {
  const [days, setDays] = useState(7);
  const [data, setData] = useState<AdminDashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (nextDays: number) => {
    setLoading(true);
    setError(null);
    try {
      const d = await api.adminDashboard(nextDays);
      setData(d);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(days);
  }, [days, load]);

  const k = data?.kpis;
  const dist = data?.distributions;
  const trends = data?.trends ?? [];
  const tokenMax = Math.max(1, ...trends.map((t) => t.tokens_total));
  const sessionTotal = k?.sessions_total ?? 0;
  const taskTotal = k?.tasks_total ?? 0;
  const trendSessions = trends.reduce((sum, t) => sum + t.sessions, 0);
  const trendTasks = trends.reduce((sum, t) => sum + t.tasks, 0);
  const trendTokens = trends.reduce((sum, t) => sum + t.tokens_total, 0);
  const trendMax = Math.max(1, ...trends.map((t) => Math.max(t.sessions, t.tasks)));

  const kpiCards = k
    ? [
        {
          label: "租户总数",
          icon: "企",
          value: fmtNum(k.tenants_total),
          hint: `企业 ${fmtNum(k.tenants_enterprise)} · 个人 ${fmtNum(k.tenants_personal)} · 席位 ${fmtNum(k.seats_used)}/${fmtNum(k.seats_total)}`
        },
        {
          label: "用户总数",
          icon: "户",
          value: fmtNum(k.users_total),
          hint: `启用 ${fmtNum(k.users_active)} · 停用 ${fmtNum(k.users_disabled)} · 未激活 ${fmtNum(k.users_inactive)}`
        },
        {
          label: "设备在线",
          icon: "机",
          value: `${fmtNum(k.devices_online)} / ${fmtNum(k.devices_total)}`,
          hint: `离线 ${fmtNum(k.devices_offline)} 台 · 在线率 ${pct(k.devices_online, k.devices_total)}%`
        },
        {
          label: "会话总数",
          icon: "话",
          value: fmtNum(k.sessions_total),
          hint: `活跃 ${fmtNum(k.sessions_active)} · 已归档 ${fmtNum(k.sessions_archived)} · 今日新增 ${fmtNum(k.sessions_today)}`
        },
        {
          label: "任务总数",
          icon: "任",
          value: fmtNum(k.tasks_total),
          hint: `今日 ${fmtNum(k.tasks_today)} · 近 ${days} 天 ${fmtNum(k.tasks_week)} · 失败 ${fmtNum(k.tasks_failed_week)}`
        },
        {
          label: "本月 Token 用量",
          icon: "T",
          value: fmtNum(k.month_tokens),
          hint: `累计 ${fmtNum(k.tokens_total)}（输入 ${fmtNum(k.tokens_in_total)} / 输出 ${fmtNum(k.tokens_out_total)}）`
        },
        {
          label: `近 ${days} 天 Token`,
          icon: "Σ",
          value: fmtNum(trendTokens),
          hint: `日均 ${fmtNum(Math.round(trendTokens / Math.max(1, trends.length)))} · 消息 ${fmtNum(k.chat_messages_total)} 条`
        },
        {
          label: "数据资产",
          icon: "资",
          value: fmtNum(k.data_assets_total),
          hint: `占用 ${k.data_assets_bytes_human} · 平台级资产台账`
        },
        {
          label: "能力资源",
          icon: "能",
          value: `${fmtNum(k.skills_enabled)} / ${fmtNum(k.skills_total)}`,
          hint: `技能启用/总数 · 连接器 ${fmtNum(k.connectors_total)}（系统级 ${fmtNum(k.connectors_system)}）`
        },
        {
          label: "审计日志",
          icon: "审",
          value: fmtNum(k.audit_total),
          hint: `近 24 小时越权拦截 ${fmtNum(k.audit_denied_24h)} 次`
        }
      ]
    : [];

  return (
    <div className="space-y-5" data-testid="admin-dashboard">
      <div className="admin-page-head flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="ad-h1">整体数据大盘</h1>
            <span className="ad-tag accent">后台默认首页</span>
            <span className="ad-tag">真实接口聚合</span>
          </div>
          <p className="ad-sub">
            平台级总览：租户与用户、设备在线、会话与任务、Token 消耗、能力资源与近期动态；全部来自
            <code className="ad-code"> GET /api/v1/admin/dashboard?days={days}</code> 实时聚合，不展示假数据。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1 rounded-lg border p-0.5" style={{ borderColor: "var(--ad-border-strong)", background: "var(--ad-surface)" }}>
            {[7, 14, 30].map((n) => (
              <button
                key={n}
                type="button"
                className={`admin-btn-ghost${days === n ? " is-active" : ""}`}
                data-range={n}
                style={days === n ? { background: "var(--ad-active)", borderColor: "var(--ad-accent)" } : { borderColor: "transparent" }}
                onClick={() => setDays(n)}
                disabled={loading && days === n}
              >
                近 {n} 天
              </button>
            ))}
          </div>
          <button type="button" className="admin-btn-ghost" onClick={() => void load(days)} disabled={loading}>
            {loading ? "刷新中…" : "刷新数据"}
          </button>
          <Link to="/admin/assistant" className="admin-btn-ghost">
            管理员助理 →
          </Link>
        </div>
      </div>

      {error && (
        <div className="ad-notice" data-testid="dashboard-error">
          <span className="ad-tag danger">大盘接口读取失败</span>
          <div className="min-w-0 flex-1">
            <div style={{ color: "var(--ad-text)" }}>读取 /api/v1/admin/dashboard 失败，未用假数据填充。</div>
            <div className="mt-1 break-all text-[11.5px]">{error}</div>
          </div>
          <button type="button" className="admin-btn-ghost" onClick={() => void load(days)}>
            重试
          </button>
        </div>
      )}

      {!data && loading ? (
        <div className="ad-card ad-card-body text-[13px]" style={{ color: "var(--ad-muted)" }}>
          正在加载平台整体数据大盘…
        </div>
      ) : null}

      {k && (
        <>
          <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]" style={{ color: "var(--ad-faint)" }}>
            <span>数据时间：{data?.generated_at ? fmtTime(data.generated_at) : "—"}</span>
            <span>·</span>
            <span>统计自然日：北京时间（Asia/Shanghai）</span>
            <span>·</span>
            <span>今日：{data?.today ?? "—"}</span>
          </div>

          <section aria-label="平台关键指标" className="ad-kpi-grid">
            {kpiCards.map((card) => (
              <div key={card.label} className="ad-kpi" data-kpi={card.label}>
                <div className="ad-kpi-top">
                  <span className="ad-kpi-label">{card.label}</span>
                  <span className="ad-kpi-icon" aria-hidden="true">{card.icon}</span>
                </div>
                <div className="ad-kpi-value">{card.value}</div>
                <div className="ad-kpi-hint">{card.hint}</div>
              </div>
            ))}
          </section>

          <section className="space-y-3">
            <div>
              <h2 className="ad-section-title">关键分布</h2>
              <p className="ad-section-sub">按平台全量数据聚合，未截断列表；角色、状态与模型分布均来自数据库实时统计。</p>
            </div>
            <div className="ad-grid-3">
              <div className="ad-card" data-testid="dashboard-users-dist">
                <div className="ad-card-head">
                  <div>
                    <h3 className="ad-section-title">用户与租户构成</h3>
                    <p className="ad-section-sub">共 {fmtNum(k.users_total)} 个用户 · {fmtNum(k.tenants_total)} 个租户</p>
                  </div>
                  <Link to="/admin/users" className="ad-tag accent">用户管理 →</Link>
                </div>
                <div className="ad-card-body space-y-3">
                  <DistList rows={dist?.users_by_role ?? []} total={k.users_total} unit="人" labelMap={ROLE_TEXT} />
                  <div className="flex flex-wrap gap-1.5 border-t pt-3" style={{ borderColor: "var(--ad-border-soft)" }}>
                    {(dist?.users_by_kind ?? []).map((row) => (
                      <span key={row.key} className="ad-tag">
                        {KIND_TEXT[row.key] ?? row.key} {fmtNum(row.count)}
                      </span>
                    ))}
                    <span className="ad-tag">席位占用 {fmtNum(k.seats_used)}/{fmtNum(k.seats_total)}</span>
                  </div>
                </div>
              </div>

              <div className="ad-card" data-testid="dashboard-session-task-dist">
                <div className="ad-card-head">
                  <div>
                    <h3 className="ad-section-title">会话与任务状态</h3>
                    <p className="ad-section-sub">全平台 {fmtNum(k.sessions_total)} 个会话 · {fmtNum(k.tasks_total)} 个任务</p>
                  </div>
                  <Link to="/admin/devices" className="ad-tag accent">设备与任务 →</Link>
                </div>
                <div className="ad-card-body space-y-4">
                  <div>
                    <div className="mb-1.5 text-[12px] font-medium" style={{ color: "var(--ad-text-2)" }}>会话状态</div>
                    <DistList rows={dist?.sessions_by_status ?? []} total={sessionTotal} unit="条" labelMap={STATUS_TEXT} emptyText="暂无会话" />
                  </div>
                  <div className="border-t pt-3" style={{ borderColor: "var(--ad-border-soft)" }}>
                    <div className="mb-1.5 text-[12px] font-medium" style={{ color: "var(--ad-text-2)" }}>任务状态</div>
                    <DistList rows={dist?.tasks_by_status ?? []} total={taskTotal} unit="条" labelMap={STATUS_TEXT} emptyText="暂无任务" />
                  </div>
                </div>
              </div>

              <div className="ad-card" data-testid="dashboard-token-model">
                <div className="ad-card-head">
                  <div>
                    <h3 className="ad-section-title">Token 消耗与模型分布</h3>
                    <p className="ad-section-sub">累计 {fmtNum(k.tokens_total)} Token · {fmtNum(k.chat_messages_total)} 条消息</p>
                  </div>
                  <Link to="/admin/models" className="ad-tag accent">模型与额度 →</Link>
                </div>
                <div className="ad-card-body space-y-3">
                  {(data?.token_by_model ?? []).length === 0 ? (
                    <div className="text-[12px]" style={{ color: "var(--ad-muted)" }}>暂无 Token 消耗记录</div>
                  ) : (
                    (data?.token_by_model ?? []).map((row) => {
                      const max = Math.max(1, ...(data?.token_by_model ?? []).map((x) => x.tokens_total));
                      return (
                        <div key={row.model} className="ad-dist-row">
                          <span className="ad-dist-label" title={row.model}>{row.model}</span>
                          <div className="ad-dist-track">
                            <div className="ad-dist-fill" style={{ width: `${pct(row.tokens_total, max)}%` }} />
                          </div>
                          <span className="ad-dist-value" title={`输入 ${fmtNum(row.tokens_in)} / 输出 ${fmtNum(row.tokens_out)}`}>
                            {fmtNum(row.tokens_total)}
                          </span>
                        </div>
                      );
                    })
                  )}
                  <div className="flex flex-wrap gap-1.5 border-t pt-3" style={{ borderColor: "var(--ad-border-soft)" }}>
                    <span className="ad-tag">输入 {fmtNum(k.tokens_in_total)}</span>
                    <span className="ad-tag">输出 {fmtNum(k.tokens_out_total)}</span>
                    <span className="ad-tag">近 {days} 天 {fmtNum(trendTokens)}</span>
                    <span className="ad-tag">连接器 {fmtNum(k.connectors_total)}</span>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <section className="ad-card" data-testid="dashboard-trend">
            <div className="ad-card-head">
              <div>
                <h3 className="ad-section-title">近 {days} 天会话 / 任务 / Token 趋势</h3>
                <p className="ad-section-sub">按北京时间自然日聚合 sessions、tasks 与 chat_messages 表；柱状图为当日新增，Token 为当日输入+输出总量。</p>
              </div>
              <div className="flex items-center gap-3 text-[11.5px]" style={{ color: "var(--ad-muted)" }}>
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: "var(--ad-chart-a)" }} />
                  会话新增
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: "var(--ad-chart-b)" }} />
                  任务新增
                </span>
              </div>
            </div>
            <div className="ad-card-body space-y-4">
              <div className="ad-chart" role="img" aria-label={`近 ${days} 天会话新增与任务新增柱状趋势图`}>
                {trends.map((day) => {
                  const sh = day.sessions > 0 ? Math.max(8, Math.round((day.sessions / trendMax) * 100)) : 0;
                  const th = day.tasks > 0 ? Math.max(8, Math.round((day.tasks / trendMax) * 100)) : 0;
                  return (
                    <div key={day.date} className="ad-chart-col" title={`${day.date} 会话 ${day.sessions} · 任务 ${day.tasks}`}>
                      <div className="ad-chart-bars">
                        <div className={`ad-chart-bar a${day.sessions === 0 ? " empty" : ""}`} style={{ height: `${sh}%` }} />
                        <div className={`ad-chart-bar b${day.tasks === 0 ? " empty" : ""}`} style={{ height: `${th}%` }} />
                      </div>
                      <div className="ad-chart-x">{day.label}</div>
                      <div className="ad-chart-v">{day.sessions}/{day.tasks}</div>
                    </div>
                  );
                })}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]" style={{ color: "var(--ad-muted)" }}>
                <span>
                  近 {days} 天合计：会话新增 <b style={{ color: "var(--ad-text)" }}>{fmtNum(trendSessions)}</b> · 任务新增{" "}
                  <b style={{ color: "var(--ad-text)" }}>{fmtNum(trendTasks)}</b> · Token{" "}
                  <b style={{ color: "var(--ad-text)" }}>{fmtNum(trendTokens)}</b>
                </span>
                <span className="ad-tag">输入 {fmtNum(k.tokens_in_total)} / 输出 {fmtNum(k.tokens_out_total)}（全周期）</span>
              </div>
              <div className="border-t pt-3" style={{ borderColor: "var(--ad-border-soft)" }}>
                <div className="mb-2 text-[12px] font-medium" style={{ color: "var(--ad-text-2)" }}>每日 Token 用量</div>
                <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2 xl:grid-cols-3">
                  {trends.map((day) => (
                    <div key={day.date} className="ad-dist-row">
                      <span className="ad-dist-label">{day.label}</span>
                      <div className="ad-dist-track">
                        <div className="ad-dist-fill" style={{ width: `${pct(day.tokens_total, tokenMax)}%`, background: "var(--ad-chart-b)" }} />
                      </div>
                      <span className="ad-dist-value" title={`输入 ${day.tokens_in} / 输出 ${day.tokens_out}`}>
                        {fmtNum(day.tokens_total)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </section>

          <section className="ad-grid-main">
            <div className="ad-card" data-testid="dashboard-devices">
              <div className="ad-card-head">
                <div>
                  <h3 className="ad-section-title">设备在线状态</h3>
                  <p className="ad-section-sub">
                    在线 {fmtNum(k.devices_online)} / 共 {fmtNum(k.devices_total)} 台 · 离线 {fmtNum(k.devices_offline)} 台（/api/v1/devices 与在线通道实时状态）
                  </p>
                </div>
                <Link to="/admin/devices" className="ad-tag accent">设备与任务 →</Link>
              </div>
              <div className="ad-card-body">
                {(data?.devices ?? []).length === 0 ? (
                  <div className="text-[12.5px]" style={{ color: "var(--ad-muted)" }}>暂无已登记设备</div>
                ) : (
                  (data?.devices ?? []).map((d) => (
                    <div key={d.device_id} className="ad-list-row">
                      <span className={`ad-dot ${d.status === "online" ? "good" : "warn"}`} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12.5px]">{d.display_name}</div>
                        <div className="mt-0.5 truncate text-[11px]" style={{ color: "var(--ad-faint)" }}>
                          {d.owner_name ?? d.owner_id ?? "-"} · {d.os || d.platform || "未知系统"} · 最近在线 {d.last_seen_at ? shortTime(d.last_seen_at) : "从未"}
                        </div>
                      </div>
                      <ToneTag text={labelOf(STATUS_TEXT, d.status)} tone={d.status === "online" ? "good" : "warn"} />
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="ad-card" data-testid="dashboard-alerts">
              <div className="ad-card-head">
                <div>
                  <h3 className="ad-section-title">待关注提醒</h3>
                  <p className="ad-section-sub">按真实指标自动汇总，计数为 0 的项目也会展示以便确认</p>
                </div>
                <Link to="/admin/assistant" className="ad-tag accent">管理员助理 →</Link>
              </div>
              <div className="ad-card-body">
                {(data?.alerts ?? []).map((alert) => {
                  const tone = alert.severity === "danger" ? "danger" : alert.severity === "warn" ? "warn" : alert.count > 0 ? "info" : "good";
                  return (
                    <div key={alert.key} className="ad-list-row">
                      <span className={`ad-dot ${alert.severity === "danger" ? "danger" : alert.severity === "warn" ? "warn" : alert.count > 0 ? "warn" : "good"}`} />
                      <span className="min-w-0 flex-1 text-[12.5px]">{alert.title}</span>
                      <ToneTag text={`${fmtNum(alert.count)} 项`} tone={tone} />
                      <Link to={alert.to} className="text-[11.5px] underline-offset-2 hover:underline" style={{ color: "var(--ad-accent-text)" }}>
                        查看
                      </Link>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>

          <section className="ad-grid-main">
            <div className="ad-card" data-testid="dashboard-audit-recent">
              <div className="ad-card-head">
                <div>
                  <h3 className="ad-section-title">近期审计动态</h3>
                  <p className="ad-section-sub">最新 8 条记录 · 累计 {fmtNum(k.audit_total)} 条</p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {k.audit_denied_24h > 0 ? <span className="ad-tag warn">24h 越权拦截 {fmtNum(k.audit_denied_24h)}</span> : null}
                  <Link to="/admin/system/audit" className="ad-tag accent">全部审计 →</Link>
                </div>
              </div>
              <div className="ad-card-body pt-3">
                {(data?.recent.audit ?? []).length === 0 ? (
                  <div className="text-[12.5px]" style={{ color: "var(--ad-muted)" }}>暂无审计记录</div>
                ) : (
                  <div className="ad-table-wrap">
                    <table className="ad-table">
                      <thead>
                        <tr>
                          <th>时间</th>
                          <th>操作人</th>
                          <th>动作</th>
                          <th>对象</th>
                          <th>结果</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(data?.recent.audit ?? []).map((row, idx) => {
                          const result = textCell(row.result);
                          return (
                            <tr key={row.id ?? idx}>
                              <td className="whitespace-nowrap">{shortTime(row.ts)}</td>
                              <td className="whitespace-nowrap">{textCell(row.actor)}</td>
                              <td className="whitespace-nowrap">{ACTION_TEXT[row.action] ?? textCell(row.action)}</td>
                              <td className="max-w-[160px] truncate">
                                {row.object_type ? `${textCell(row.object_type)} · ` : ""}
                                {textCell(row.object_id)}
                              </td>
                              <td className="whitespace-nowrap">
                                <span className={`ad-tag ${result === "denied" || result === "rejected" ? "danger" : result === "allowed" || result === "ok" ? "good" : ""}`}>
                                  {result === "allowed" ? "放行" : result === "denied" ? "拒绝" : result}
                                </span>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>

            <div className="ad-card" data-testid="dashboard-tasks-recent">
              <div className="ad-card-head">
                <div>
                  <h3 className="ad-section-title">近期任务与会话</h3>
                  <p className="ad-section-sub">最新任务 {fmtNum((data?.recent.tasks ?? []).length)} 条 · 最新会话 {fmtNum((data?.recent.sessions ?? []).length)} 条</p>
                </div>
                <Link to="/admin/devices" className="ad-tag accent">任务列表 →</Link>
              </div>
              <div className="ad-card-body space-y-3 pt-3">
                <div>
                  {(data?.recent.tasks ?? []).length === 0 ? (
                    <div className="text-[12.5px]" style={{ color: "var(--ad-muted)" }}>暂无任务记录</div>
                  ) : (
                    (data?.recent.tasks ?? []).slice(0, 5).map((t) => {
                      const tone = t.status === "failed" || t.status === "error" || t.status === "timeout" ? "danger" : t.status === "completed" ? "good" : t.status === "working" || t.status === "running" ? "info" : "";
                      return (
                        <div key={t.task_id} className="ad-list-row">
                          <span className={`ad-dot ${t.status === "failed" || t.status === "error" || t.status === "timeout" ? "danger" : t.status === "completed" ? "good" : "warn"}`} />
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-[12.5px]" title={t.instruction}>{t.instruction || t.task_id}</div>
                            <div className="mt-0.5 truncate text-[11px]" style={{ color: "var(--ad-faint)" }}>
                              {shortTime(t.created_at)} · {t.device_name}
                            </div>
                          </div>
                          <ToneTag text={labelOf(STATUS_TEXT, t.status)} tone={tone} />
                        </div>
                      );
                    })
                  )}
                </div>
                <div className="border-t pt-3" style={{ borderColor: "var(--ad-border-soft)" }}>
                  <div className="mb-1.5 text-[12px] font-medium" style={{ color: "var(--ad-text-2)" }}>近期会话</div>
                  {(data?.recent.sessions ?? []).length === 0 ? (
                    <div className="text-[12.5px]" style={{ color: "var(--ad-muted)" }}>暂无会话记录</div>
                  ) : (
                    (data?.recent.sessions ?? []).slice(0, 5).map((s) => (
                      <div key={s.id} className="ad-list-row">
                        <span className={`ad-dot ${s.status === "archived" ? "" : "good"}`} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[12.5px]" title={s.title}>{s.title || "（未命名会话）"}</div>
                          <div className="mt-0.5 truncate text-[11px]" style={{ color: "var(--ad-faint)" }}>
                            {s.owner_name || s.owner_user_id || "-"} · {shortTime(s.updated_at ?? s.created_at)}
                          </div>
                        </div>
                        <ToneTag text={labelOf(STATUS_TEXT, s.status)} tone={s.status === "archived" ? "" : "good"} />
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </section>

          <div className="ad-notice" data-testid="dashboard-data-source">
            <span className="ad-tag accent">数据口径</span>
            <div className="min-w-0 flex-1 space-y-1">
              <div>
                本页仅调用 <code className="ad-code">GET /api/v1/admin/dashboard?days={days}</code> 一个只读聚合接口（platform_admin / platform_ops 可访问）；
                统计口径：租户与用户统计自 tenants/users（排除软删用户），设备在线状态取自 agent-channel 实时状态，
                会话与任务按状态分组统计，Token 按 chat_messages.tokens_in + tokens_out 汇总，自然日按北京时间 substr(created_at,1,10)。
              </div>
              <div style={{ color: "var(--ad-faint)" }}>
                页面所有数值均来自接口返回；接口失败时直接显示错误，不用假数据或估算填充。其它管理页面入口见左侧分组菜单。
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}