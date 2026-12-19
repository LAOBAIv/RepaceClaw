import { Link } from "react-router-dom";
import { api } from "../api/client";
import type { DeptMember } from "../api/types";
import { useAuth } from "../store/auth";
import { C, ErrorBanner, ROLE_LABEL, errText, toErrInfo, useResource, type ErrInfo } from "./ui";

interface DeptLookup {
  tenantId: string | null;
  dept: { id: string; name: string; role: string; isPrimary: boolean } | null;
  /** 逐个部门的读取失败（多半是权限不足），用于说明为什么是未知 */
  failures: { deptId: string; err: ErrInfo }[];
}

/**
 * 登录态里没有部门字段，也没有单独的「当前用户」接口。
 * 只能拿部门列表 + 每个部门的成员反查当前账号属于哪个部门；查不到就显示未知，不猜。
 */
async function lookupDept(userId: string | null): Promise<DeptLookup> {
  if (!userId) return { tenantId: null, dept: null, failures: [] };
  const list = await api.listDepartments();
  const tenantId = list.departments[0]?.tenant_id ?? null;
  const failures: { deptId: string; err: ErrInfo }[] = [];
  let found: DeptLookup["dept"] = null;

  for (const d of list.departments) {
    try {
      const res = await api.listDeptMembers(d.id);
      const hit: DeptMember | undefined = (res.members ?? []).find((m) => m.user_id === userId);
      if (hit && !found) {
        found = { id: d.id, name: d.name, role: hit.role, isPrimary: Number(hit.is_primary) === 1 };
      }
    } catch (err) {
      failures.push({ deptId: d.id, err: toErrInfo(err) });
    }
  }
  return { tenantId, dept: found, failures };
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="text-[11.5px] text-[#9A9AA3]">{label}</div>
      <div className="mt-1 text-[13.5px] text-[#111114]">{children}</div>
    </div>
  );
}

export default function SystemPage() {
  const userId = useAuth((s) => s.userId);
  const info = useResource(() => lookupDept(userId));

  const lockedAll = !!info.data && !info.data.dept && info.data.failures.length > 0;

  return (
    <div className={C.stack}>
      <div className="admin-page-head">
        <h1 className={C.h1}>系统</h1>
        <p className={C.sub}>租户、账号与数据保留说明都在这里，只读。</p>
      </div>

      {info.error && (
        <ErrorBanner title="读取租户与账号信息失败" err={info.error} onRetry={() => void info.reload()} />
      )}

      <section className={C.card}>
        <div className={C.cardHead}>
          <h2 className="text-[14px] font-semibold text-[#111114]">租户与账号</h2>
        </div>
        <div className={`${C.cardPad} grid gap-4 sm:grid-cols-2`}>
          <Field label="租户">
            <span data-testid="sys-tenant" className="font-mono text-[13px]">
              {info.data?.tenantId ?? (info.loading ? "…" : "未知")}
            </span>
          </Field>
          <Field label="当前登录账号">
            <span data-testid="sys-user">{userId ?? "未知"}</span>
          </Field>
          <Field label="所属部门">
            <span data-testid="sys-dept">
              {info.data?.dept ? info.data.dept.name : info.loading ? "…" : "未知"}
            </span>
            {info.data?.dept && (
              <div className="mt-1 text-[12px] text-[#6B6B73]">
                {ROLE_LABEL[info.data.dept.role] ?? info.data.dept.role}
                {info.data.dept.isPrimary ? " · 主部门" : ""}
              </div>
            )}
          </Field>
        </div>
      </section>

      {info.data && !info.data.dept && (
        <div
          data-testid="sys-dept-unknown"
          className="rounded-xl border border-[#E7E7EC] bg-white px-3 py-2 text-[12.5px] text-[#6B6B73]"
        >
          部门显示未知的原因：
          {info.data.failures.length > 0
            ? `有 ${info.data.failures.length} 个部门的成员名单读取被拒绝（${errText(info.data.failures[0].err)}）`
            : "在可见部门的成员名单里找不到该账号"}
          。
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        <Link
          to="/admin/system/audit"
          data-testid="sys-audit-link"
          className={`${C.card} ${C.cardPad} block transition-colors hover:bg-[#F7F8FA]`}
        >
          <div className="flex items-center justify-between">
            <h2 className="text-[14px] font-semibold text-[#111114]">审计日志</h2>
            <span className="text-[12px] text-[#9A9AA3]">进入 →</span>
          </div>
          <p className="mt-2 text-[12.5px] leading-5 text-[#6B6B73]">
            平台管理员可读，放行与拒绝逐条可查。
          </p>
        </Link>

        <div data-testid="sys-retention" className={`${C.card} ${C.cardPad}`}>
          <h2 className="text-[14px] font-semibold text-[#111114]">数据保留与清理</h2>
          <p className="mt-2 text-[12.5px] leading-5 text-[#6B6B73]">
            会话、任务事件与数据对象当前长期保留，没有自动过期策略；归档只把会话标记为已归档，不会物理删除任务与事件。
            清理动作统一走运维流程，本页不提供删除、清空与导出按钮。
          </p>
        </div>
      </div>

      {lockedAll && (
        <p className={C.hint}>普通部门账号读不到其它部门的成员名单，这是权限边界，不是页面故障。</p>
      )}
    </div>
  );
}
