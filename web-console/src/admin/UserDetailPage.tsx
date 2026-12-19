import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ApiError, api, type AdminAuditRow, type AdminUser, type AdminUserDevice, type AdminUserSession } from "../api/client";
import { C, fmtTime } from "./ui";
import { RedBlock } from "./NotImplemented";

const KIND_TEXT: Record<string, string> = {
  enterprise: "企业成员",
  personal: "个人用户",
  platform: "平台账号"
};
const ROLE_TEXT: Record<string, string> = {
  platform_admin: "平台管理员",
  platform_ops: "平台运维",
  enterprise_admin: "企业管理员",
  tenant_admin: "企业管理员",
  dept_admin: "部门管理员",
  member: "成员",
  viewer: "只读访客"
};
const STATUS_TEXT: Record<string, string> = { active: "正常", disabled: "已停用", invited: "待接受邀请" };

interface Loaded<T> {
  data: T | null;
  status: number | null;
  detail: string;
  loading: boolean;
}

function useOne<T>(loader: () => Promise<T>, deps: unknown[]) {
  const [state, setState] = useState<Loaded<T>>({ data: null, status: null, detail: "", loading: true });
  const [tick, setTick] = useState(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(loader, deps);
  useEffect(() => {
    let alive = true;
    setState((prev) => ({ ...prev, loading: true }));
    run()
      .then((data) => alive && setState({ data, status: null, detail: "", loading: false }))
      .catch((err) => {
        if (!alive) return;
        if (err instanceof ApiError) setState({ data: null, status: err.status, detail: err.body?.slice(0, 160) ?? "", loading: false });
        else setState({ data: null, status: null, detail: (err as Error)?.message ?? String(err), loading: false });
      });
    return () => {
      alive = false;
    };
  }, [run, tick]);
  return { ...state, reload: () => setTick((n) => n + 1) };
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="text-[11.5px] text-[#9A9AA3]">{label}</div>
      <div className="mt-1 text-[13.5px] text-[#111114]">{children}</div>
    </div>
  );
}

export default function UserDetailPage() {
  const { id = "" } = useParams();
  const user = useOne(() => api.adminUser(id), [id]);
  const devices = useOne(() => api.adminUserDevices(id), [id]);
  const sessions = useOne(() => api.adminUserSessions(id), [id]);
  const audit = useOne(() => api.adminUserAudit(id), [id]);

  const u: AdminUser | null = user.data;
  const isNotFound = (status: number | null) => status === 404 || status === 501;
  const isBlocked = (status: number | null) => status === 403;

  return (
    <div className={C.stack}>
      <div className="admin-page-head admin-detail-head">
        <div className="admin-detail-head-main">
          <Link to="/admin/users" className="admin-back-link text-[12.5px] text-[#3538CD]">
            ← 返回用户管理
          </Link>
          <h1 className={`${C.h1} admin-detail-title mt-2`}>用户详情</h1>
          <p className={C.sub}>账号 {u?.account ?? id}</p>
        </div>
      </div>

      <section className={C.card} data-testid="user-basic">
        <div className={C.cardHead}>
          <h2 className="text-[14px] font-semibold text-[#111114]">基本信息</h2>
        </div>
        {user.status != null && (isNotFound(user.status) || isBlocked(user.status)) ? (
          <div className="px-4 py-3">
            <RedBlock
              endpoint={`/api/v1/admin/users/${id}`}
              status={user.status}
              detail={user.detail}
              reason={isBlocked(user.status) ? "无平台管理权限（服务端 403）" : "账号详情接口尚未提供"}
              onRetry={user.reload}
            />
          </div>
        ) : (
          <div className={`${C.cardPad} grid gap-4 sm:grid-cols-2`}>
            <Field label="账号">{u?.account ?? "-"}</Field>
            <Field label="姓名">{u?.name || "—"}</Field>
            <Field label="类型">{u ? KIND_TEXT[u.kind] ?? u.kind : "-"}</Field>
            <Field label="所属企业">
              {u ? (u.kind === "personal" ? "—" : u.kind === "platform" ? "平台" : u.enterprise || "—") : "-"}
            </Field>
            <Field label="角色">{u ? ROLE_TEXT[u.role] ?? u.role : "-"}</Field>
            <Field label="状态">{u ? STATUS_TEXT[u.status] ?? u.status : "-"}</Field>
            <Field label="创建时间">{u?.created_at ?? "-"}</Field>
            <Field label="最后登录">{u?.last_login_at ?? "-"}</Field>
          </div>
        )}
      </section>

      <section className={C.card} data-testid="user-devices">
        <div className={C.cardHead}>
          <h2 className="text-[14px] font-semibold text-[#111114]">设备清单</h2>
          <span className="text-[12px] text-[#9A9AA3]">{devices.data?.devices?.length ?? 0} 台</span>
        </div>
        {devices.status != null && (isNotFound(devices.status) || isBlocked(devices.status)) ? (
          <div className="px-4 py-3">
            <RedBlock
              endpoint={`/api/v1/admin/users/${id}/devices`}
              status={devices.status}
              detail={devices.detail}
              onRetry={devices.reload}
            />
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-[#EDEDF1]">
                  <th className={C.th}>设备</th>
                <th className={C.th}>平台</th>
                <th className={C.th}>OS</th>
                <th className={C.th}>状态</th>
                <th className={C.th}>心跳</th>
              </tr>
            </thead>
            <tbody>
              {(devices.data?.devices ?? []).map((d: AdminUserDevice) => (
                <tr key={d.device_id} className={C.row}>
                  <td className={C.td}>{d.display_name}</td>
                  <td className={C.td}>{d.platform ?? "—"}</td>
                  <td className={C.td}>{d.os ?? "—"}</td>
                  <td className={C.td}>{d.status === "online" ? "在线" : "离线"}</td>
                  <td className={C.td}>{fmtTime(d.last_seen_at)}</td>
                </tr>
              ))}
              {!devices.loading && (devices.data?.devices ?? []).length === 0 && (
                <tr>
                  <td colSpan={5} className={C.empty}>
                    该账号暂无设备
                  </td>
                </tr>
              )}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className={C.card} data-testid="user-sessions">
        <div className={C.cardHead}>
          <h2 className="text-[14px] font-semibold text-[#111114]">最近会话</h2>
          <span className="text-[12px] text-[#9A9AA3]">只显示标题与时间，不展示对话正文</span>
        </div>
        {sessions.status != null && (isNotFound(sessions.status) || isBlocked(sessions.status)) ? (
          <div className="px-4 py-3">
            <RedBlock
              endpoint={`/api/v1/admin/users/${id}/sessions`}
              status={sessions.status}
              detail={sessions.detail}
              onRetry={sessions.reload}
            />
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-[#EDEDF1]">
                  <th className={C.th}>标题</th>
                <th className={C.th}>会话 ID</th>
                <th className={C.th}>Agent</th>
                <th className={C.th}>状态</th>
                <th className={C.th}>更新时间</th>
              </tr>
            </thead>
            <tbody>
              {(sessions.data?.sessions ?? []).map((s: AdminUserSession) => (
                <tr key={s.id} className={C.row}>
                  <td className={C.td}>{s.title}</td>
                  <td className={`${C.td} ${C.mono}`} title={s.id}>
                    #{s.id.slice(-6)}
                  </td>
                  <td className={C.td} data-agent={s.agent_id ?? "default"}>
                    {s.agent_name || "默认助手"}
                  </td>
                  <td className={C.td}>{s.status}</td>
                  <td className={C.td}>{fmtTime(s.updated_at)}</td>
                </tr>
              ))}
              {!sessions.loading && (sessions.data?.sessions ?? []).length === 0 && (
                <tr>
                  <td colSpan={5} className={C.empty}>
                    该账号暂无会话
                  </td>
                </tr>
              )}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className={C.card} data-testid="user-audit">
        <div className={C.cardHead}>
          <h2 className="text-[14px] font-semibold text-[#111114]">操作记录</h2>
          <span className="text-[12px] text-[#9A9AA3]">按 actor = 该账号过滤审计日志</span>
        </div>
        {audit.status != null && (isNotFound(audit.status) || isBlocked(audit.status)) ? (
          <div className="px-4 py-3">
            <RedBlock
              endpoint={`/api/v1/admin/users/${id}/audit`}
              status={audit.status}
              detail={audit.detail}
              onRetry={audit.reload}
            />
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-[#EDEDF1]">
                  <th className={C.th}>时间</th>
                <th className={C.th}>操作</th>
                <th className={C.th}>对象</th>
                <th className={C.th}>结果</th>
              </tr>
            </thead>
            <tbody>
              {(audit.data?.logs ?? []).map((row: AdminAuditRow) => (
                <tr key={row.id} className={C.row}>
                  <td className={C.td}>{fmtTime(row.created_at)}</td>
                  <td className={C.td}>{row.action}</td>
                  <td className={`${C.td} ${C.mono}`}>
                    {row.object_type ?? "-"}/{row.object_id ?? "-"}
                  </td>
                  <td className={C.td}>{row.result ?? "-"}</td>
                </tr>
              ))}
              {!audit.loading && (audit.data?.logs ?? []).length === 0 && (
                <tr>
                  <td colSpan={4} className={C.empty}>
                    暂无操作记录
                  </td>
                </tr>
              )}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
