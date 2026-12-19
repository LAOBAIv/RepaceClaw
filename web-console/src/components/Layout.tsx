import { NavLink, Outlet, useNavigate } from "react-router-dom";
import { useAuth } from "../store/auth";

const navItem = ({ isActive }: { isActive: boolean }) =>
  [
    "px-3 py-1.5 rounded-md text-sm transition-colors",
    isActive ? "bg-slate-800 text-white" : "text-slate-400 hover:text-slate-100 hover:bg-slate-900"
  ].join(" ");

export default function Layout() {
  const userId = useAuth((s) => s.userId);
  const logout = useAuth((s) => s.logout);
  const navigate = useNavigate();

  return (
    <div className="min-h-full flex flex-col">
      <header className="border-b border-slate-800 bg-slate-950/80 backdrop-blur sticky top-0 z-10">
        <div className="mx-auto max-w-6xl px-4 h-14 flex items-center gap-6">
          <div className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 rounded-full bg-emerald-400 shadow-[0_0_8px_2px_rgba(52,211,153,0.6)]" />
            <span className="font-semibold tracking-wide">中控控制台</span>
            <span className="text-xs text-slate-500">M1</span>
          </div>
          <nav className="flex items-center gap-1">
            <NavLink to="/devices" className={navItem}>
              设备
            </NavLink>
            <NavLink to="/tasks/new" className={navItem}>
              新建任务
            </NavLink>
          </nav>
          <div className="ml-auto flex items-center gap-3 text-sm text-slate-400">
            <span>
              <span className="text-slate-500">账号</span> {userId ?? "-"}
            </span>
            <button
              type="button"
              className="px-3 py-1.5 rounded-md border border-slate-700 text-slate-300 hover:bg-slate-900 hover:text-white"
              onClick={() => {
                logout();
                navigate("/login", { replace: true });
              }}
            >
              退出
            </button>
          </div>
        </div>
      </header>
      <main className="mx-auto w-full max-w-6xl px-4 py-8 flex-1">
        <Outlet />
      </main>
    </div>
  );
}
