import { useCallback, useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { useApp } from "../shared/store";
import { api } from "../api/client";
import { isPlatformRole, roleFromToken } from "../shared/util";
import { LoginView } from "../shared/ui/LoginView";
import { ChatPane } from "./ChatPane";
import { LeftRail } from "./LeftRail";
import { LibraryRail } from "./LibraryRail";
import { FeatureHub, type FeatureKey } from "../shared/features/FeatureHub";

const LEFT_OPEN_KEY = "web_left_rail_open_v1";

function readLeftOpen(): boolean {
  try {
    const raw = window.localStorage.getItem(LEFT_OPEN_KEY);
    return raw == null ? true : raw !== "0";
  } catch {
    return true;
  }
}

function writeLeftOpen(open: boolean): void {
  try {
    window.localStorage.setItem(LEFT_OPEN_KEY, open ? "1" : "0");
  } catch {
    /* 隐私模式写不进去时退化成内存态 */
  }
}

function Workbench({ platform }: { platform: boolean }) {
  const [leftOpen, setLeftOpen] = useState(readLeftOpen);
  useEffect(() => {
    writeLeftOpen(leftOpen);
  }, [leftOpen]);
  const [rightOpen, setRightOpen] = useState(true);
  const [rightWidth, setRightWidth] = useState(322);
  const [featureView, setFeatureView] = useState<FeatureKey | null>(null);
  const [dataFocusSearch, setDataFocusSearch] = useState(false);
  const [rightFilesOpen, setRightFilesOpen] = useState(false);
  const openFeature = (view: FeatureKey, opts?: { focusSearch?: boolean }) => {
    setDataFocusSearch(Boolean(opts?.focusSearch && view === "data"));
    setFeatureView(view);
  };
  const closeFeature = () => {
    setDataFocusSearch(false);
    setFeatureView(null);
  };
  const openRightFiles = () => {
    setRightOpen(true);
    setRightFilesOpen(true);
  };
  const shellRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startX: number; startWidth: number; width: number } | null>(null);

  const onDragStart = useCallback(
    (event: ReactPointerEvent) => {
      if (!rightOpen) return;
      const shell = shellRef.current;
      if (!shell) return;
      dragRef.current = { startX: event.clientX, startWidth: rightWidth, width: shell.getBoundingClientRect().width };
      document.body.classList.add("col-resizing");
      (event.target as HTMLElement).setPointerCapture?.(event.pointerId);
    },
    [rightOpen, rightWidth]
  );

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      const next = drag.startWidth - (event.clientX - drag.startX);
      const max = Math.max(320, Math.round(drag.width * 0.66));
      setRightWidth(Math.min(max, Math.max(240, Math.round(next))));
    };
    const onUp = () => {
      if (!dragRef.current) return;
      dragRef.current = null;
      document.body.classList.remove("col-resizing");
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, []);

  return (
    <div className="page">
      <div className="pcapp" ref={shellRef}>
        <LeftRail
          open={leftOpen}
          platform={platform}
          activeFeature={featureView}
          onOpenFeature={(view) => openFeature(view)}
          onShowChat={closeFeature}
        />
        {featureView ? (
          <FeatureHub view={featureView} onBack={closeFeature} focusDataSearch={dataFocusSearch} platform="web" />
        ) : (
          <>
            <ChatPane
              leftOpen={leftOpen}
              rightOpen={rightOpen}
              onToggleLeft={() => setLeftOpen((v) => !v)}
              onToggleRight={() => setRightOpen((v) => !v)}
              onOpenFeature={(view) => openFeature(view)}
            />
            <div
              className={`splitter${rightOpen ? "" : " hide"}`}
              onPointerDown={onDragStart}
              onDoubleClick={() => setRightWidth(322)}
              title="拖动调整文件管理宽度（双击复位 322）"
            />
            <LibraryRail
              open={rightOpen}
              width={rightWidth}
              onOpenFeature={openFeature}
              filesOpen={rightFilesOpen}
              onOpenFiles={openRightFiles}
              onCloseFiles={() => setRightFilesOpen(false)}
            />
          </>
        )}
      </div>
    </div>
  );
}

export default function App() {
  const token = useApp((s) => s.token);
  /** JWT 里的 role 只是兜底（现网 admin 的 JWT 写的是 manager），真正角色以 /auth/me 为准 */
  const [role, setRole] = useState<string | null>(() => roleFromToken(token));

  useEffect(() => {
    if (!token) {
      setRole(null);
      return;
    }
    void useApp.getState().boot();
    let alive = true;
    api
      .getMe()
      .then((me) => {
        if (alive) setRole(me.role ?? roleFromToken(token));
      })
      .catch(() => {
        if (alive) setRole(roleFromToken(token));
      });
    return () => {
      alive = false;
    };
  }, [token]);

  /** 登录后一律留在聊天主页：后台入口是左栏「平台管理」，点了才进 /console/admin。
   *  这里不再做任何按角色的自动跳转（曾经用 sessionStorage 只跳一次的写法，
   *  结果平台账号每次新会话第一眼都是后台登录页）。 */
  if (!token) {
    return <LoginView title="登录 RepaceClaw" subtitle="用你的账号登录，开始与设备对话。" />;
  }
  return <Workbench platform={isPlatformRole(role)} />;
}
