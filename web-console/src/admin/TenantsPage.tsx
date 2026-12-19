import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client";
import type { DeptMember } from "../api/types";
import {
  C,
  ErrorBanner,
  Pill,
  ROLE_LABEL,
  fmtTime,
  toErrInfo,
  useResource,
  type ErrInfo
} from "./ui";

type TenantRow = {
  id: string;
  name: string;
  type: string;
  status: string;
  seats: number;
  used_seats: number;
  plan_id?: string;
  member_count?: number;
  device_count?: number;
  usage?: { tasks?: number; failed?: number; tokens?: number };
};

export default function TenantsPage() {
  const depts = useResource(() => api.listDepartments());
  const tenants = useResource(async () => (await api.adminTenants()) as TenantRow[]);
  const [selected, setSelected] = useState<string | null>(null);

  const [members, setMembers] = useState<DeptMember[] | null>(null);
  const [mErr, setMErr] = useState<ErrInfo | null>(null);
  const [mLoading, setMLoading] = useState(false);
  /** 快速连点时只认最后一次请求，避免旧响应盖掉新部门的成员 */
  const reqSeq = useRef(0);

  const [counts, setCounts] = useState<Record<string, number>>({});

  const [userId, setUserId] = useState("");
  const [role, setRole] = useState("member");
  const [isPrimary, setIsPrimary] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [mutErr, setMutErr] = useState<{ title: string; err: ErrInfo } | null>(null);
  const [mutOk, setMutOk] = useState<string | null>(null);

  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  const departments = useMemo(() => depts.data?.departments ?? [], [depts.data]);

  // 默认选中第一个部门（admin 视角是根部门）
  useEffect(() => {
    if (selected) return;
    if (departments[0]) setSelected(departments[0].id);
  }, [departments, selected]);

  const loadMembers = useCallback(async (deptId: string) => {
    const seq = ++reqSeq.current;
    setMLoading(true);
    setConfirmRemove(null);
    try {
      const res = await api.listDeptMembers(deptId);
      if (seq !== reqSeq.current) return;
      setMembers(res.members ?? []);
      setMErr(null);
    } catch (err) {
      if (seq !== reqSeq.current) return;
      setMembers(null);
      setMErr(toErrInfo(err));
    } finally {
      if (seq === reqSeq.current) setMLoading(false);
    }
  }, []);

  // 每个部门的成员数：单独拉一遍，失败就显示「-」，不猜数字
  const loadCounts = useCallback(async (list: { id: string }[]) => {
    const entries = await Promise.all(
      list.map(async (d) => {
        try {
          const res = await api.listDeptMembers(d.id);
          return [d.id, (res.members ?? []).length] as const;
        } catch {
          return [d.id, -1] as const;
        }
      })
    );
    setCounts(Object.fromEntries(entries));
  }, []);

  useEffect(() => {
    if (departments.length > 0) void loadCounts(departments);
  }, [departments, loadCounts]);

  useEffect(() => {
    setMutOk(null);
    setMutErr(null);
    setConfirmRemove(null);
    if (selected) void loadMembers(selected);
    else {
      setMembers(null);
      setMErr(null);
    }
  }, [selected, loadMembers]);

  const current = departments.find((d) => d.id === selected) ?? null;

  async function onAdd() {
    if (!selected || !userId.trim()) return;
    setSubmitting(true);
    setMutErr(null);
    setMutOk(null);
    try {
      const res = await api.addDeptMember(selected, {
        user_id: userId.trim(),
        role,
        is_primary: isPrimary
      });
      setMutOk(`已添加 ${res.user_id}（${ROLE_LABEL[res.role] ?? res.role}）`);
      setUserId("");
      await loadMembers(selected);
      void loadCounts(departments);
    } catch (err) {
      setMutErr({ title: "新增成员失败", err: toErrInfo(err) });
    } finally {
      setSubmitting(false);
    }
  }

  async function onRemove(target: string) {
    if (!selected) return;
    setMutErr(null);
    setMutOk(null);
    try {
      await api.removeDeptMember(selected, target);
      setMutOk(`已移除 ${target}`);
      await loadMembers(selected);
      void loadCounts(departments);
    } catch (err) {
      setMutErr({ title: `移除 ${target} 失败`, err: toErrInfo(err) });
    } finally {
      setConfirmRemove(null);
    }
  }

  return (
    <div className={C.stack}>
      <div className="admin-page-head flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className={C.h1}>租户与部门</h1>
          <p className={C.sub}>先看租户席位与用量，再按部门管理成员名单；全部来自真实接口，只读展示租户汇总。</p>
        </div>
        <button
          type="button"
          className={C.btnGhost}
          onClick={() => {
            void tenants.reload();
            void depts.reload();
            void loadCounts(departments);
            if (selected) void loadMembers(selected);
          }}
        >
          刷新
        </button>
      </div>

      <section className={C.card} data-testid="tenant-overview">
        <div className={C.cardHead}>
          <h2 className="text-[14px] font-semibold text-[#111114]">租户（企业）</h2>
          <span className="text-[12px] text-[#9A9AA3]">
            {tenants.data ? `共 ${tenants.data.length} 个` : tenants.loading ? "加载中…" : "暂缺"}
          </span>
        </div>
        {tenants.error ? (
          <div className="p-4">
            <ErrorBanner title="读取租户列表失败" err={tenants.error} onRetry={() => void tenants.reload()} />
          </div>
        ) : tenants.data && tenants.data.length > 0 ? (
          <div className="grid gap-3 p-4 sm:grid-cols-2 xl:grid-cols-3">
            {tenants.data.map((t) => (
              <div key={t.id} className="rounded-xl border border-[#E7E7EC] bg-[#FAFAFC] p-3.5" data-tenant-id={t.id}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-[13.5px] font-semibold text-[#111114]">{t.name}</div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-[#9A9AA3]">{t.id}</div>
                  </div>
                  <Pill text={t.status === "active" ? "启用" : t.status} tone={t.status === "active" ? "neutral" : "danger"} />
                </div>
                <div className="mt-3 flex flex-wrap gap-1.5 text-[11.5px] text-[#4B4B55]">
                  <span className="rounded-md border border-[#E7E7EC] bg-white px-1.5 py-0.5">套餐 {t.plan_id ?? "-"}</span>
                  <span className="rounded-md border border-[#E7E7EC] bg-white px-1.5 py-0.5">
                    席位 {t.used_seats}/{t.seats}
                  </span>
                  <span className="rounded-md border border-[#E7E7EC] bg-white px-1.5 py-0.5">
                    成员 {t.member_count ?? "-"}
                  </span>
                  <span className="rounded-md border border-[#E7E7EC] bg-white px-1.5 py-0.5">
                    设备 {t.device_count ?? "-"}
                  </span>
                </div>
                <div className="mt-2 text-[11.5px] text-[#6B6B73]">
                  用量：任务 {t.usage?.tasks ?? "-"} · 失败 {t.usage?.failed ?? "-"} · Token {t.usage?.tokens == null ? "-" : Number(t.usage.tokens).toLocaleString("zh-CN")}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className={C.empty}>{tenants.data ? "暂无租户" : "加载中…"}</div>
        )}
      </section>

      {depts.error && (
        <ErrorBanner title="读取部门列表失败" err={depts.error} onRetry={() => void depts.reload()} />
      )}

      <div className="grid gap-4 lg:grid-cols-[280px_1fr]">
        <section className={`${C.card} self-start`}>
          <div className={C.cardHead}>
            <h2 className="text-[14px] font-semibold text-[#111114]">部门</h2>
            <span className="text-[12px] text-[#9A9AA3]">共 {departments.length} 个</span>
          </div>
          <ul className="p-2">
            {departments.map((dept) => {
              const active = dept.id === selected;
              const count = counts[dept.id];
              return (
                <li key={dept.id}>
                  <button
                    type="button"
                    data-dept-id={dept.id}
                    data-dept-active={active ? "1" : "0"}
                    onClick={() => setSelected(dept.id)}
                    className={[
                      "w-full rounded-lg px-3 py-2 text-left transition-colors",
                      active ? "bg-[#EFEFF3]" : "hover:bg-[#F7F8FA]"
                    ].join(" ")}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={[
                          "truncate text-[13.5px]",
                          active ? "font-semibold text-[#111114]" : "text-[#111114]"
                        ].join(" ")}
                      >
                        {dept.name}
                      </span>
                      <span className="shrink-0 text-[11.5px] text-[#9A9AA3]">
                        {count == null ? "" : count < 0 ? "成员 -" : `成员 ${count}`}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-[#9A9AA3]">
                      {dept.id}
                    </div>
                  </button>
                </li>
              );
            })}
            {depts.loading && departments.length === 0 && (
              <li className="px-3 py-4 text-[13px] text-[#6B6B73]">加载中…</li>
            )}
          </ul>
        </section>

        <section className="min-w-0 space-y-4">
          <div className={C.card}>
            <div className={C.cardHead}>
              <div className="min-w-0">
                <div className="flex items-baseline gap-2">
                  <h2 data-testid="dept-title" className="text-[15px] font-semibold text-[#111114]">
                    {current?.name ?? "未选择部门"}
                  </h2>
                  {current && (
                    <span className="font-mono text-[11.5px] text-[#9A9AA3]">{current.id}</span>
                  )}
                </div>
                <p className="mt-1 text-[12px] text-[#6B6B73]">
                  路径 {current?.path ?? "-"} · 创建于 {fmtTime(current?.created_at)}
                </p>
              </div>
              <div className="text-[12px] text-[#6B6B73]">
                成员 {mLoading ? "…" : (members?.length ?? "-")} 人
              </div>
            </div>

            {mErr && (
              <div className="space-y-1 px-4 pt-3">
                <ErrorBanner
                  title="读取成员名单失败"
                  err={mErr}
                  onRetry={selected ? () => void loadMembers(selected) : undefined}
                />
                {mErr.status === 403 && (
                  <p className={C.hint}>当前账号没有该部门的成员读取权限，界面按后端返回如实提示。</p>
                )}
              </div>
            )}

            <div className="overflow-x-auto">
              <table className="w-full" data-testid="member-table">
                <thead>
                  <tr className="border-b border-[#EDEDF1]">
                    <th className={C.th}>成员</th>
                    <th className={C.th}>角色</th>
                    <th className={C.th}>主部门</th>
                    <th className={C.th}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {(members ?? []).map((m) => (
                    <tr key={m.user_id} data-member-id={m.user_id} className={C.row}>
                      <td className={`${C.td} font-medium`}>{m.user_id}</td>
                      <td className={C.td}>{ROLE_LABEL[m.role] ?? m.role}</td>
                      <td className={C.td}>
                        {m.is_primary ? <Pill text="主部门" /> : <span className="text-[#9A9AA3]">-</span>}
                      </td>
                      <td className={C.td}>
                        {confirmRemove === m.user_id ? (
                          <span className="flex items-center gap-3">
                            <button
                              type="button"
                              onClick={() => void onRemove(m.user_id)}
                              className={C.btnDanger}
                            >
                              确认移除
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmRemove(null)}
                              className="text-[13px] text-[#6B6B73] hover:text-[#111114]"
                            >
                              取消
                            </button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmRemove(m.user_id)}
                            className={C.btnDanger}
                          >
                            移除
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                  {mLoading && (members?.length ?? 0) === 0 && (
                    <tr>
                      <td colSpan={4} className={C.empty}>
                        加载中…
                      </td>
                    </tr>
                  )}
                  {!mLoading && !mErr && (members?.length ?? 0) === 0 && (
                    <tr>
                      <td colSpan={4} className={C.empty}>
                        该部门暂无成员
                      </td>
                    </tr>
                  )}
                  {!mLoading && mErr && (
                    <tr>
                      <td colSpan={4} className={C.empty}>
                        成员表不可用，原因见上方提示
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className={`${C.card} ${C.cardPad}`}>
            <h2 className="text-[14px] font-semibold text-[#111114]">新增成员</h2>
            <div className="mt-3 flex flex-wrap items-end gap-3">
              <label className="block w-52">
                <span className="mb-1 block text-[12px] text-[#6B6B73]">成员</span>
                <input
                  data-testid="member-input"
                  value={userId}
                  onChange={(e) => setUserId(e.target.value)}
                  placeholder="填写成员账号"
                  className={C.input}
                />
              </label>
              <label className="block w-36">
                <span className="mb-1 block text-[12px] text-[#6B6B73]">角色</span>
                <select
                  data-testid="member-role"
                  value={role}
                  onChange={(e) => setRole(e.target.value)}
                  className={C.select}
                >
                  <option value="member">成员</option>
                  <option value="manager">管理员</option>
                </select>
              </label>
              <label className="flex h-9 items-center gap-2 text-[13px] text-[#111114]">
                <input
                  type="checkbox"
                  checked={isPrimary}
                  onChange={(e) => setIsPrimary(e.target.checked)}
                  className="h-3.5 w-3.5 accent-[#111114]"
                />
                设为主部门
              </label>
              <button
                type="button"
                disabled={!selected || !userId.trim() || submitting}
                onClick={() => void onAdd()}
                className={C.btnPrimary}
              >
                {submitting ? "提交中…" : "添加"}
              </button>
            </div>

            {mutErr && (
              <div className="mt-3">
                <ErrorBanner title={mutErr.title} err={mutErr.err} />
              </div>
            )}
            {mutOk && (
              <div className="mt-3 rounded-lg border border-[#E7E7EC] bg-[#F5F5F7] px-3 py-2 text-[13px] text-[#111114]">
                {mutOk}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
