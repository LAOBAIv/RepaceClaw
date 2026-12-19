import { useEffect, useState } from "react";
import type { ReactElement } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { ApiError, api } from "./api/client";
import AdminLayout from "./admin/AdminLayout";
import AuditPage from "./admin/AuditPage";
import AssetsPage from "./admin/AssetsPage";
import CatalogPage from "./admin/CatalogPage";
import DashboardPage from "./admin/DashboardPage";
import DataPage from "./admin/DataPage";
import DeployPage from "./admin/DeployPage";
import AdminDevicesPage from "./admin/DevicesPage";
import AdminGrantsPage from "./admin/GrantsPage";
import ModelsPage from "./admin/ModelsPage";
import OverviewPage from "./admin/OverviewPage";
import SystemPage from "./admin/SystemPage";
import TenantsPage from "./admin/TenantsPage";
import UserDetailPage from "./admin/UserDetailPage";
import UsersPage from "./admin/UsersPage";
import { useAuth } from "./store/auth";
import { PLATFORM_ROLES, isPlatformRole, roleFromToken } from "./shared/util";

export { PLATFORM_ROLES, isPlatformRole };

const ROLE_TEXT: Record<string, string> = {
  platform_admin: "平台管理员",
  platform_ops: "平台运维",
  tenant_admin: "企业管理员",
  dept_admin: "部门管理员",
  member: "成员",
  viewer: "只读访客"
};

function CenteredCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-[#F5F5F7] px-6 text-[#111114]">
      <div className="w-full max-w-[420px] rounded-xl border border-[#E7E7EC] bg-white p-6">
        <h1 className="text-[17px] font-semibold leading-6">{title}</h1>
        <div className="mt-2 text-[13px] leading-6 text-[#4B4B55]">{children}</div>
      </div>
    </div>
  );
}

type GatePhase = "checking" | "anonymous" | "forbidden" | "error" | "ok";

/** 平台后台唯一入口守卫：
 *  没有 token → 「无法打开管理后台」，不渲染任何表单 / 侧栏；
 *  有 token 但不是平台角色 → 「无平台管理权限」；
 *  只有平台角色才渲染 AdminLayout，校验完成前不渲染任何后台骨架。 */
function RequirePlatformAdmin({ children }: { children: ReactElement }) {
  const token = useAuth((s) => s.token);
  const [phase, setPhase] = useState<GatePhase>(token ? "checking" : "anonymous");
  const [role, setRole] = useState<string | null>(() => roleFromToken(token));
  const [detail, setDetail] = useState<string>("");

  useEffect(() => {
    if (!token) {
      setPhase("anonymous");
      return;
    }
    let alive = true;
    setPhase("checking");
    api
      .me()
      .then((me) => {
        if (!alive) return;
        const resolved = me.role ?? roleFromToken(token);
        setRole(resolved);
        setPhase(isPlatformRole(resolved) ? "ok" : "forbidden");
      })
      .catch((err) => {
        if (!alive) return;
        if (err instanceof ApiError && err.status === 401) {
          useAuth.getState().logout();
          setPhase("anonymous");
          return;
        }
        // /auth/me 不可用时不放行，但也别白屏：给出可重试的错误页
        setDetail((err as Error)?.message ?? String(err));
        setPhase("error");
      });
    return () => {
      alive = false;
    };
  }, [token]);

  if (phase === "anonymous") {
    return (
      <CenteredCard title="无法打开管理后台">
        <p>请先在前台登录平台管理员账号，再进入后台。</p>
        <a
          href="/"
          className="mt-4 inline-flex h-9 items-center justify-center rounded-lg bg-[#111114] px-4 text-[13.5px] font-medium text-white"
        >
          返回前台登录
        </a>
      </CenteredCard>
    );
  }

  if (phase === "forbidden") {
    return (
      <CenteredCard title="无平台管理权限">
        <p data-testid="forbidden-role">
          当前角色：{ROLE_TEXT[role ?? ""] ?? role ?? "未知角色"}。平台管理后台只对平台管理员与平台运维开放。
        </p>
        <a
          href="/"
          className="mt-4 inline-flex h-9 items-center justify-center rounded-lg border border-[#D6D6E0] px-4 text-[13.5px] text-[#111114]"
        >
          返回对话
        </a>
      </CenteredCard>
    );
  }

  if (phase === "error") {
    return (
      <CenteredCard title="无法校验平台权限">
        <p data-testid="gate-error">/api/v1/auth/me 读取失败：{detail}</p>
        <button
          type="button"
          className="mt-4 inline-flex h-9 items-center justify-center rounded-lg border border-[#D6D6E0] px-4 text-[13.5px]"
          onClick={() => window.location.reload()}
        >
          重试
        </button>
      </CenteredCard>
    );
  }

  if (phase === "checking") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F5F5F7] text-[13px] text-[#6B6B73]">
        正在校验平台权限…
      </div>
    );
  }

  return children;
}

export default function App() {
  return (
    <Routes>
      {/* 后台不设独立登录页：没在前台登录平台管理员，这里只会看到「无法打开管理后台」 */}
      <Route
        path="/"
        element={
          <RequirePlatformAdmin>
            <Navigate to="/admin" replace />
          </RequirePlatformAdmin>
        }
      />

      <Route
        path="/admin"
        element={
          <RequirePlatformAdmin>
            <AdminLayout />
          </RequirePlatformAdmin>
        }
      >
        {/* 默认首页：整体数据大盘（真实接口） */}
        <Route index element={<DashboardPage />} />
        <Route path="overview" element={<Navigate to="/admin" replace />} />
        {/* 原概览页的 AI 管理员助理与待办保留为独立入口 */}
        <Route path="assistant" element={<OverviewPage />} />
        <Route path="users" element={<UsersPage />} />
        <Route path="users/:id" element={<UserDetailPage />} />
        <Route path="tenants" element={<TenantsPage />} />
        <Route path="enterprises" element={<Navigate to="/admin/tenants" replace />} />
        <Route path="grants" element={<AdminGrantsPage />} />
        <Route path="devices" element={<AdminDevicesPage />} />
        <Route path="data" element={<AssetsPage />} />
        <Route path="data-library" element={<DataPage />} />
        <Route path="catalog" element={<CatalogPage />} />
        <Route path="models" element={<ModelsPage />} />
        <Route path="deploy" element={<DeployPage />} />
        <Route path="system" element={<SystemPage />} />
        <Route path="system/audit" element={<AuditPage />} />
        <Route path="system/retention" element={<Navigate to="/admin/system" replace />} />
        <Route path="login" element={<Navigate to="/admin" replace />} />
      </Route>

      <Route path="*" element={<Navigate to="/admin" replace />} />
    </Routes>
  );
}
