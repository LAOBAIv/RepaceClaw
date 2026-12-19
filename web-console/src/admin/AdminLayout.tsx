import { useEffect, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../store/auth";
import "./admin.css";

type NavItem = {
  key: string;
  label: string;
  to: string;
  end?: boolean;
};

type NavGroup = {
  key: string;
  label: string;
  hint: string;
  items: NavItem[];
};

/** 平台后台信息架构：按管理员职责分为 6 个一级分组，组内职责不重复。
 *  旧路由（/admin/overview、/admin/tenants、/admin/login 等）见 App.tsx 的兼容重定向。 */
const GROUPS: NavGroup[] = [
  {
    key: "overview",
    label: "总览大盘",
    hint: "平台关键指标、分布趋势与近期动态",
    items: [
      { key: "dashboard", label: "数据大盘", to: "/admin", end: true },
      { key: "assistant", label: "管理员助理", to: "/admin/assistant", end: true }
    ]
  },
  {
    key: "tenant",
    label: "租户与用户",
    hint: "租户席位、部门与账号",
    items: [
      { key: "users", label: "用户管理", to: "/admin/users" },
      { key: "tenants", label: "租户与部门", to: "/admin/tenants", end: true }
    ]
  },
  {
    key: "device",
    label: "设备与授权",
    hint: "桌面底座、任务与访问授权",
    items: [
      { key: "devices", label: "设备与任务", to: "/admin/devices", end: true },
      { key: "grants", label: "授权管理", to: "/admin/grants", end: true }
    ]
  },
  {
    key: "model",
    label: "模型与资源",
    hint: "模型额度、技能与连接器",
    items: [
      { key: "models", label: "模型与额度", to: "/admin/models", end: true },
      { key: "catalog", label: "能力目录", to: "/admin/catalog", end: true }
    ]
  },
  {
    key: "content",
    label: "内容与数据",
    hint: "资产台账与数据对象",
    items: [
      { key: "assets", label: "数据资产台账", to: "/admin/data", end: true },
      { key: "data-library", label: "数据与知识库", to: "/admin/data-library", end: true }
    ]
  },
  {
    key: "system",
    label: "审计与系统",
    hint: "部署运行、系统策略与审计",
    items: [
      { key: "deploy", label: "部署中心", to: "/admin/deploy", end: true },
      { key: "system", label: "系统", to: "/admin/system", end: true },
      { key: "audit", label: "审计日志", to: "/admin/system/audit", end: true }
    ]
  }
];

const ITEM_INDEX = new Map<string, string>();
let seq = 1;
for (const group of GROUPS) {
  for (const item of group.items) ITEM_INDEX.set(item.key, String(seq++).padStart(2, "0"));
}

type Theme = "light" | "dark";
const THEME_KEY = "admin_theme";

function readTheme(): Theme {
  try {
    return localStorage.getItem(THEME_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

function NavGroups({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <nav className="space-y-0" aria-label="平台后台导航">
      {GROUPS.map((group) => (
        <div key={group.key} className="admin-nav-group" data-nav-group={group.key}>
          <div className="admin-nav-group-title">{group.label}</div>
          <div className="space-y-0.5">
            {group.items.map((item) => (
              <NavLink
                key={item.key}
                to={item.to}
                end={item.end}
                onClick={onNavigate}
                data-nav-key={item.key}
                className={({ isActive }) => `admin-nav-item${isActive ? " is-active" : ""}`}
              >
                <span className="admin-nav-index">{ITEM_INDEX.get(item.key)}</span>
                <span className="truncate">{item.label}</span>
              </NavLink>
            ))}
          </div>
        </div>
      ))}
    </nav>
  );
}

export default function AdminLayout() {
  const userId = useAuth((s) => s.userId);
  const logout = useAuth((s) => s.logout);
  const navigate = useNavigate();
  const location = useLocation();
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [mobileOpen, setMobileOpen] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      /* 忽略隐私模式下的存储失败 */
    }
  }, [theme]);

  useEffect(() => {
    setMobileOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!mobileOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMobileOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mobileOpen]);

  return (
    <div
      className="admin-shell"
      data-admin-theme={theme}
      data-testid="admin-shell"
      style={{ colorScheme: theme }}
    >
      <header className="admin-header" data-testid="admin-header">
        <div className="admin-header-inner mx-auto flex w-full max-w-[1440px] items-center gap-2 sm:gap-4">
          <button
            type="button"
            className="admin-btn-ghost px-2.5 md:hidden"
            aria-label="打开后台导航"
            aria-expanded={mobileOpen}
            data-testid="admin-mobile-menu"
            onClick={() => setMobileOpen((v) => !v)}
          >
            <span className="text-[15px] leading-none">{mobileOpen ? "✕" : "☰"}</span>
            <span className="text-[12px]">菜单</span>
          </button>
          <div className="flex min-w-0 items-baseline gap-3">
            <span className="admin-header-title truncate text-[16px] font-semibold leading-6 sm:text-[17px]">平台管理后台</span>
            <span className="hidden truncate text-[12.5px] lg:inline" style={{ color: "var(--ad-muted)" }}>
              数据大盘 · 租户与用户 · 设备授权 · 模型资源 · 审计系统
            </span>
          </div>
          <div className="ml-auto flex items-center gap-1.5 sm:gap-2.5">
            <a
              href="/"
              data-testid="back-to-chat"
              className="admin-btn-ghost hidden sm:inline-flex"
            >
              返回对话
            </a>
            <span
              className="hidden text-[12.5px] lg:inline"
              style={{ color: "var(--ad-faint)" }}
            >
              账号 <span style={{ color: "var(--ad-text)" }}>{userId ?? "-"}</span>
            </span>
            <button
              type="button"
              className="admin-btn-ghost px-2.5"
              data-testid="admin-theme-toggle"
              aria-label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
              title={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
              onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            >
              <span className="text-[13px] leading-none">{theme === "dark" ? "☀" : "☾"}</span>
              <span className="hidden text-[12px] sm:inline">{theme === "dark" ? "浅色" : "深色"}</span>
            </button>
            <button
              type="button"
              className="admin-btn-ghost px-2.5 sm:px-3"
              onClick={() => {
                logout();
                navigate("/", { replace: true });
              }}
            >
              退出
            </button>
          </div>
        </div>
      </header>

      {mobileOpen && (
        <div className="admin-mobile-overlay fixed inset-x-0 bottom-0 z-20 md:hidden" role="dialog" aria-modal="true" aria-label="后台导航菜单">
          <button
            type="button"
            className="absolute inset-0 h-full w-full bg-black/35"
            aria-label="关闭后台导航"
            onClick={() => setMobileOpen(false)}
          />
          <div className="admin-mobile-panel absolute bottom-0 left-0 top-0 w-[280px] max-w-[84vw] overflow-y-auto p-4">
            <div className="mb-3 px-1 text-[11px] font-medium" style={{ color: "var(--ad-faint)" }}>
              按职责分组 · 共 {GROUPS.length} 组
            </div>
            <NavGroups onNavigate={() => setMobileOpen(false)} />
          </div>
        </div>
      )}

      <div className="mx-auto flex w-full max-w-[1440px] items-start">
        <aside className="admin-sidebar sticky top-14 hidden min-h-[calc(100vh-3.5rem)] w-[236px] shrink-0 self-start px-3 py-4 md:block">
          <NavGroups />
          <div
            className="mt-4 rounded-xl border px-3 py-2.5 text-[11px] leading-[17px]"
            style={{ borderColor: "var(--ad-border-soft)", background: "var(--ad-surface-2)", color: "var(--ad-faint)" }}
          >
            所有页面数据均来自线上真实接口；未接入的聚合指标在大盘内单独标注。
          </div>
        </aside>

        <main className="min-w-0 flex-1" data-testid="admin-main">
          <div className="admin-content mx-auto w-full max-w-[1440px]">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}