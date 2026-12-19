import { useCallback, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type AdminTenant, type AdminUser, type AdminUserKind } from "../api/client";
import { C, errText, toErrInfo, type ErrInfo } from "./ui";
import { RedBlock } from "./NotImplemented";

const KIND_TEXT: Record<AdminUserKind, string> = {
  enterprise: "企业成员",
  personal: "个人用户",
  platform: "平台账号"
};

/** 三态徽标三色三形：企业成员=蓝底方角、个人用户=灰底圆角、平台账号=深色描边胶囊 */
function KindBadge({ kind }: { kind: AdminUserKind }) {
  const style =
    kind === "enterprise"
      ? "rounded-[4px] border-[#C7D7FE] bg-[#EFF4FF] text-[#3538CD]"
      : kind === "personal"
        ? "rounded-full border-[#E7E7EC] bg-[#F5F5F7] text-[#4B4B55]"
        : "rounded-[8px] border-[#111114] bg-white text-[#111114] font-medium";
  return (
    <span
      data-kind={kind}
      className={`inline-flex items-center whitespace-nowrap border px-1.5 py-0.5 text-[11.5px] leading-4 ${style}`}
    >
      {KIND_TEXT[kind]}
    </span>
  );
}

const ROLE_TEXT: Record<string, string> = {
  platform_admin: "平台管理员",
  tenant_admin: "企业管理员",
  member: "成员"
};

const STATUS_TEXT: Record<string, string> = {
  active: "正常",
  disabled: "已停用"
};

const ROLE_OPTIONS = [
  { value: "platform_admin", label: "平台管理员" },
  { value: "tenant_admin", label: "企业管理员" },
  { value: "member", label: "成员" }
];

interface Filters {
  q: string;
  type: string;
  tenant_id: string;
  role: string;
  status: string;
  inactive: boolean;
}

const EMPTY: Filters = { q: "", type: "", tenant_id: "", role: "", status: "", inactive: false };
const PAGE_SIZE = 20;

export default function UsersPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const initial = (): Filters => ({
    q: searchParams.get("q") || "",
    type: searchParams.get("type") || "",
    tenant_id: searchParams.get("tenant_id") || "",
    role: searchParams.get("role") || "",
    status: searchParams.get("status") || "",
    inactive: searchParams.get("inactive") === "1" || searchParams.get("inactive") === "true"
  });
  const [draft, setDraft] = useState<Filters>(initial);
  const [filters, setFilters] = useState<Filters>(initial);
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<AdminUser[]>([]);
  const [total, setTotal] = useState(0);
  const [tenants, setTenants] = useState<AdminTenant[]>([]);
  const [error, setError] = useState<ErrInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const queryKey = searchParams.toString();
  useEffect(() => {
    const p = new URLSearchParams(queryKey);
    const next: Filters = {
      q: p.get("q") || "",
      type: p.get("type") || "",
      tenant_id: p.get("tenant_id") || "",
      role: p.get("role") || "",
      status: p.get("status") || "",
      inactive: p.get("inactive") === "1" || p.get("inactive") === "true"
    };
    setDraft(next);
    setFilters(next);
    setPage(1);
  }, [queryKey]);

  const [showCreate, setShowCreate] = useState(false);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({
    account: "",
    display_name: "",
    password: "",
    role: "member",
    tenant_id: ""
  });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.adminUsers({
        q: filters.q.trim() || undefined,
        type: filters.type || undefined,
        tenant_id: filters.tenant_id || undefined,
        role: filters.role || undefined,
        status: filters.status || undefined,
        inactive: filters.inactive || undefined,
        page,
        size: PAGE_SIZE
      });
      setRows(res.users ?? []);
      setTotal(res.total ?? (res.users ?? []).length);
      setError(null);
    } catch (err) {
      setRows([]);
      setTotal(0);
      setError(toErrInfo(err));
    } finally {
      setLoading(false);
    }
  }, [filters, page]);

  useEffect(() => {
    void load();
  }, [load, attempt]);

  useEffect(() => {
    void api
      .adminTenants()
      .then((items) => setTenants(items))
      .catch(() => setTenants([]));
  }, []);

  const syncUrl = (f: Filters) => {
    const next = new URLSearchParams();
    if (f.q.trim()) next.set("q", f.q.trim());
    if (f.type) next.set("type", f.type);
    if (f.tenant_id) next.set("tenant_id", f.tenant_id);
    if (f.role) next.set("role", f.role);
    if (f.status) next.set("status", f.status);
    if (f.inactive) next.set("inactive", "1");
    setSearchParams(next, { replace: true });
  };

  const applyFilters = () => {
    setPage(1);
    setFilters({ ...draft });
    syncUrl(draft);
    setAttempt((n) => n + 1);
  };

  const clearFilters = () => {
    setDraft(EMPTY);
    setFilters(EMPTY);
    setPage(1);
    syncUrl(EMPTY);
    setAttempt((n) => n + 1);
  };

  const runAction = async (
    action: () => Promise<unknown>,
    okText: string | ((res: unknown) => string)
  ) => {
    setNotice(null);
    try {
      const res = await action();
      setNotice(typeof okText === "function" ? okText(res) : okText);
      setAttempt((n) => n + 1);
    } catch (err) {
      setNotice(`操作失败：${errText(toErrInfo(err))}`);
    }
  };

  const createUser = async () => {
    setNotice(null);
    const account = form.account.trim();
    if (!account) {
      setNotice("请填写账号");
      return;
    }
    if (form.role !== "platform_admin" && !form.tenant_id) {
      setNotice("非平台账号必须选择所属企业");
      return;
    }
    setCreating(true);
    try {
      await api.createAdminUser({
        account,
        display_name: form.display_name.trim() || account,
        password: form.password,
        role: form.role,
        tenant_id: form.role === "platform_admin" ? null : form.tenant_id
      });
      setNotice(`已创建账号 ${account}`);
      setForm({ account: "", display_name: "", password: "", role: "member", tenant_id: "" });
      setShowCreate(false);
      setPage(1);
      setAttempt((n) => n + 1);
    } catch (err) {
      setNotice(`创建失败：${errText(toErrInfo(err))}`);
    } finally {
      setCreating(false);
    }
  };

  const changeRole = (u: AdminUser, role: string) => {
    if (role === u.role) return;
    const extra =
      role === "platform_admin" && u.tenant_id
        ? "\n注意：平台管理员不归属企业，将解除该账号与企业「" + (u.enterprise ?? u.tenant_id) + "」的归属。"
        : "";
    if (!window.confirm(`把 ${u.account} 的角色从「${ROLE_TEXT[u.role] ?? u.role}」改为「${ROLE_TEXT[role] ?? role}」？${extra}`)) {
      setAttempt((n) => n + 1);
      return;
    }
    void runAction(
      () => api.updateAdminUser(u.id, { role }),
      `已将 ${u.account} 的角色改为「${ROLE_TEXT[role] ?? role}」`
    );
  };

  const copyText = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice(`${label}已复制`);
    } catch {
      setNotice(`复制失败，请手动复制：${text}`);
    }
  };

  const notReady =
    error?.status === 404 || error?.status === 501 || error?.status === 403 || error?.status === 500;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const activeTenants = tenants.filter((t) => t.status === "active");

  return (
    <div className={C.stack}>
      <div className="admin-page-head flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className={C.h1}>用户管理</h1>
          <p className={C.sub}>全平台账号，含企业成员、个人用户与平台账号。</p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" className={C.btnPrimary} onClick={() => setShowCreate((v) => !v)}>
            {showCreate ? "收起新建" : "新建用户"}
          </button>
          <button type="button" className={C.btnGhost} onClick={() => setAttempt((n) => n + 1)}>
            {loading ? "刷新中…" : "刷新"}
          </button>
        </div>
      </div>

      {showCreate && (
        <section className={C.card} data-testid="user-create-form">
          <div className={C.cardHead}>
            <h2 className="text-[14px] font-semibold text-[#111114]">新建用户</h2>
            <span className="text-[12px] text-[#9A9AA3]">密码需 8-64 位且同时包含字母和数字</span>
          </div>
          <div className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-5">
            <input
              className={C.input}
              placeholder="账号（登录名）"
              aria-label="新账号"
              value={form.account}
              onChange={(e) => setForm({ ...form, account: e.target.value })}
            />
            <input
              className={C.input}
              placeholder="姓名（默认同账号）"
              aria-label="新姓名"
              value={form.display_name}
              onChange={(e) => setForm({ ...form, display_name: e.target.value })}
            />
            <input
              className={C.input}
              type="password"
              placeholder="初始密码"
              aria-label="初始密码"
              value={form.password}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
            />
            <select
              className={C.select}
              aria-label="新角色"
              value={form.role}
              onChange={(e) => {
                const role = e.target.value;
                setForm({ ...form, role, tenant_id: role === "platform_admin" ? "" : form.tenant_id });
              }}
            >
              {ROLE_OPTIONS.map((r) => (
                <option key={r.value} value={r.value}>
                  {r.label}
                </option>
              ))}
            </select>
            <select
              className={C.select}
              aria-label="新所属企业"
              value={form.tenant_id}
              disabled={form.role === "platform_admin"}
              onChange={(e) => setForm({ ...form, tenant_id: e.target.value })}
            >
              <option value="">{form.role === "platform_admin" ? "平台管理员不归属企业" : "选择所属企业"}</option>
              {activeTenants.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>
          <div className="flex items-center gap-2 border-t border-[#EDEDF1] px-4 py-3">
            <button type="button" className={C.btnPrimary} disabled={creating} onClick={() => void createUser()}>
              {creating ? "创建中…" : "创建账号"}
            </button>
            <button type="button" className={C.btnGhost} onClick={() => setShowCreate(false)}>
              取消
            </button>
          </div>
        </section>
      )}

      {/* 筛选条：一行横排，不另起一栏 */}
      <div className={C.card}>
        <div className="flex flex-wrap items-center gap-2 px-4 py-3" data-testid="user-filters">
          <input
            className={`${C.input} !h-8 !w-[200px] shrink-0`}
            placeholder="账号或姓名"
            aria-label="关键字"
            value={draft.q}
            onChange={(e) => setDraft({ ...draft, q: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter") applyFilters();
            }}
          />
          <select
            className={`${C.select} !h-8 !w-[132px] shrink-0`}
            aria-label="类型"
            value={draft.type}
            onChange={(e) => setDraft({ ...draft, type: e.target.value })}
          >
            <option value="">全部类型</option>
            <option value="enterprise">企业成员</option>
            <option value="personal">个人用户</option>
            <option value="platform">平台账号</option>
          </select>
          <select
            className={`${C.select} !h-8 !w-[152px] shrink-0`}
            aria-label="所属企业"
            value={draft.tenant_id}
            onChange={(e) => setDraft({ ...draft, tenant_id: e.target.value })}
          >
            <option value="">全部企业</option>
            {tenants.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
          <select
            className={`${C.select} !h-8 !w-[142px] shrink-0`}
            aria-label="角色"
            value={draft.role}
            onChange={(e) => setDraft({ ...draft, role: e.target.value })}
          >
            <option value="">全部角色</option>
            {ROLE_OPTIONS.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </select>
          <select
            className={`${C.select} !h-8 !w-[132px] shrink-0`}
            aria-label="状态"
            value={draft.status}
            onChange={(e) => setDraft({ ...draft, status: e.target.value })}
          >
            <option value="">全部状态</option>
            <option value="active">正常</option>
            <option value="disabled">已停用</option>
          </select>
          <label className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-[#E7E7EC] bg-white px-2.5 text-[12.5px] text-[#3A3A42]">
            <input
              type="checkbox"
              checked={draft.inactive}
              onChange={(e) => setDraft({ ...draft, inactive: e.target.checked })}
            />
            仅未激活
          </label>
          <button type="button" className={C.btnPrimary} onClick={applyFilters}>
            查询
          </button>
          <button type="button" className={C.btnGhost} onClick={clearFilters}>
            清除筛选
          </button>
          <span className="ml-auto text-[12px] text-[#9A9AA3]">
            {loading ? "加载中…" : `共 ${total} 个账号`}
          </span>
        </div>
      </div>

      {notice && (
        <div className="rounded-xl border border-[#E7E7EC] bg-white px-4 py-2 text-[12.5px] text-[#4B4B55]" role="status">
          {notice}
        </div>
      )}

      <section className={C.card} data-testid="users-card">
        <div className={C.cardHead}>
          <h2 className="text-[14px] font-semibold text-[#111114]">账号列表</h2>
          <span className="text-[12px] text-[#9A9AA3]">平台方只处理账号本身；成员/部门/席位在企业管理员后台</span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full" data-testid="users-table">
            <thead>
              <tr className="border-b border-[#EDEDF1]">
                <th className={C.th}>账号</th>
                <th className={C.th}>姓名</th>
                <th className={C.th}>类型</th>
                <th className={C.th}>所属企业</th>
                <th className={C.th}>角色</th>
                <th className={C.th}>状态</th>
                <th className={C.th}>设备数</th>
                <th className={C.th}>最后登录</th>
                <th className={C.th}>操作</th>
              </tr>
            </thead>
            <tbody>
              {notReady ? (
                <tr>
                  <td colSpan={9} className="px-4 py-3">
                    <RedBlock
                      endpoint="/api/v1/admin/users"
                      status={error?.status}
                      detail={error?.detail}
                      reason={
                        error?.status === 403
                          ? "当前账号没有平台管理员权限（服务端 403）"
                          : "账号接口暂不可用，请稍后重试"
                      }
                      onRetry={() => setAttempt((n) => n + 1)}
                    />
                  </td>
                </tr>
              ) : (
                rows.map((u) => (
                  <tr key={u.id} className={C.row} data-user-row={u.id}>
                    <td className={`${C.td} font-mono`}>{u.account}</td>
                    <td className={C.td}>{u.name || "—"}</td>
                    <td className={C.td}>
                      <KindBadge kind={u.kind} />
                    </td>
                    <td className={C.td}>{u.kind === "personal" ? "—" : u.kind === "platform" ? "平台" : u.enterprise || "—"}</td>
                    <td className={C.td}>
                      <select
                        className="h-7 rounded-md border border-[#D6D6E0] bg-white px-1.5 text-[12.5px] text-[#111114]"
                        aria-label={`角色-${u.account}`}
                        value={u.role}
                        onChange={(e) => changeRole(u, e.target.value)}
                      >
                        {!ROLE_OPTIONS.some((r) => r.value === u.role) && <option value={u.role}>{ROLE_TEXT[u.role] ?? u.role}</option>}
                        {ROLE_OPTIONS.map((r) => (
                          <option key={r.value} value={r.value}>
                            {r.label}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className={C.td}>{STATUS_TEXT[u.status] ?? u.status}</td>
                    <td className={C.td}>{u.device_count ?? "-"}</td>
                    <td className={C.td}>{u.last_login_at || "—"}</td>
                    <td className={C.td}>
                      <div className="flex flex-wrap items-center gap-2">
                        <Link to={`/admin/users/${encodeURIComponent(u.id)}`} className="text-[12.5px] text-[#3538CD]">
                          查看详情
                        </Link>
                        <button
                          type="button"
                          className="text-[12.5px] text-[#4B4B55]"
                          onClick={() => {
                            if (u.status !== "disabled" && !window.confirm(`停用 ${u.account} 后其所有登录会话立即失效，确认停用？`)) return;
                            void runAction(
                              () => (u.status === "disabled" ? api.enableAdminUser(u.id) : api.disableAdminUser(u.id)),
                              u.status === "disabled" ? `已启用 ${u.account}` : `已停用 ${u.account}，登录会话已失效`
                            );
                          }}
                        >
                          {u.status === "disabled" ? "启用" : "停用"}
                        </button>
                        <button
                          type="button"
                          className="text-[12.5px] text-[#4B4B55]"
                          onClick={() => {
                            if (!window.confirm(`重置 ${u.account} 的密码？旧登录会话将立即失效。`)) return;
                            void runAction(
                              () => api.resetAdminUserPassword(u.id),
                              (res) => {
                                const r = res as { temp_password?: string; revoked_sessions?: number };
                                return r?.temp_password
                                  ? `已重置 ${u.account} 的密码，临时密码：${r.temp_password}（仅显示一次，请转交用户）`
                                  : `已重置 ${u.account} 的密码`;
                              }
                            );
                          }}
                        >
                          重置密码
                        </button>
                        <button type="button" className="text-[12.5px] text-[#4B4B55]" onClick={() => void copyText("账号", u.account)}>
                          复制账号
                        </button>
                        <button
                          type="button"
                          className={`text-[12.5px] ${C.btnDanger}`}
                          onClick={() => {
                            if (!window.confirm(`删除 ${u.account}？将执行软删除（保留历史与审计），并立即吊销其全部登录会话。`)) return;
                            void runAction(
                              () => api.deleteAdminUser(u.id),
                              `已删除 ${u.account}（软删除，保留审计）`
                            );
                          }}
                        >
                          删除
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
              {!notReady && !loading && rows.length === 0 && (
                <tr>
                  <td colSpan={9} className={C.empty} data-testid="users-empty">
                    暂无匹配账号 ·{" "}
                    <button type="button" className="text-[#3538CD]" onClick={clearFilters}>
                      清除筛选
                    </button>
                  </td>
                </tr>
              )}
              {!notReady && loading && rows.length === 0 && (
                <tr>
                  <td colSpan={9} className={C.empty}>
                    加载中…
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {!notReady && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#EDEDF1] px-4 py-3 text-[12.5px] text-[#6B6B73]">
            <span>
              第 {page} / {totalPages} 页 · 每页 {PAGE_SIZE} 条 · 共 {total} 条
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className={C.btnGhost}
                disabled={loading || page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                上一页
              </button>
              <button
                type="button"
                className={C.btnGhost}
                disabled={loading || page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                下一页
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}