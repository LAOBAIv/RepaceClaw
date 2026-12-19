import { useEffect, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { useApp } from "../shared/store";
import type { Session } from "../shared/types";
import { buildSessionGroups, CASUAL_SESSION_ID, isSessionArchived, isSessionPinned, isSystemSession, sessionAgent, sessionDisplayTitle } from "../shared/util";
import { SearchModal } from "./SearchModal";
import type { FeatureKey } from "../shared/features/FeatureHub";
import {
  IcArchive,
  IcChat,
  IcChevRight,
  IcClock,
  IcDeploy,
  IcDoc,
  IcGrid,
  IcLayers,
  IcMoreDots,
  IcPencil,
  IcPin,
  IcSearch,
  IcShare,
  IcShield
} from "./icons";

/** 展开的父会话 id 存 localStorage：刷新 / 切端 / 重新登录都保持 */
const EXPANDED_KEY = "session_collapsed_v1";

function readExpanded(): Set<string> {
  try {
    const raw = JSON.parse(window.localStorage.getItem(EXPANDED_KEY) ?? "[]");
    return new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

interface MenuState {
  x: number;
  y: number;
  session: Session;
  /** true = 上方「随手问」导航项的菜单（只有「复制会话 ID」一项） */
  casualOnly?: boolean;
}

export function LeftRail({
  open,
  platform = false,
  activeFeature = null,
  onOpenFeature,
  onShowChat
}: {
  open: boolean;
  platform?: boolean;
  activeFeature?: FeatureKey | null;
  onOpenFeature?: (view: FeatureKey) => void;
  onShowChat?: () => void;
}) {
  const sessions = useApp((s) => s.sessions);
  const activeId = useApp((s) => s.activeId);
  const selectSession = useApp((s) => s.selectSession);
  const createSession = useApp((s) => s.createSession);
  const setSessionArchived = useApp((s) => s.setSessionArchived);
  const promoteSession = useApp((s) => s.promoteSession);
  const renameSession = useApp((s) => s.renameSession);
  const pinSession = useApp((s) => s.pinSession);
  const live = useApp((s) => s.live);
  const [filter, setFilter] = useState("");
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [menuMore, setMenuMore] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);

  const flash = (text: string) => {
    setToast(text);
    window.setTimeout(() => setToast((cur) => (cur === text ? null : cur)), 1800);
  };

  const copyText = async (text: string, okText: string) => {
    try {
      await navigator.clipboard.writeText(text);
      flash(okText);
    } catch {
      flash("复制失败，请手动复制");
    }
  };

  const submitRename = () => {
    if (!renaming) return;
    const next = renaming.value.trim();
    const target = renaming.id;
    setRenaming(null);
    if (!next) {
      flash("标题不能为空");
      return;
    }
    void renameSession(target, next).then((ok) => flash(ok ? "已重命名" : "重命名失败"));
  };

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("click", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [menu]);

  /** 随手问 = 服务端的系统固定会话（id=casual / is_system=1），只做上方导航入口 */
  const casual = sessions.find((s) => s.id === CASUAL_SESSION_ID || s.is_system === 1) ?? null;

  // 系统会话绝不进下面的列表：置顶 / 进行中 / 已归档 / 搜索都过滤掉
  const groups = buildSessionGroups(sessions.filter((s) => !isSystemSession(s)), filter);
  const groupTotal = groups.pinned.length + groups.active.length + groups.archived.length;
  const isRunningSession = (session: Session) =>
    session.status === "running" ||
    (live?.sessionId === session.id && (live.phase === "running" || live.phase === "connecting"));

  /** 折叠集合：存的是「展开的父会话」 */
  const [expanded, setExpanded] = useState<Set<string>>(readExpanded);
  useEffect(() => {
    try {
      window.localStorage.setItem(EXPANDED_KEY, JSON.stringify([...expanded]));
    } catch {
      /* 隐私模式下写不进去就退化成内存态 */
    }
  }, [expanded]);

  // 当前会话是子会话时自动展开其父会话，避免右侧栏新建子会话后当前行不可见
  useEffect(() => {
    const active = sessions.find((s) => s.id === activeId);
    const parentId = active?.parent_id;
    if (!parentId) return;
    setExpanded((prev) => (prev.has(parentId) ? prev : new Set(prev).add(parentId)));
  }, [activeId, sessions]);

  // Web 端 Ctrl/Cmd+Shift+H：归档当前选中的真实会话（随手问/系统会话不处理）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.altKey) return;
      if (!(event.ctrlKey || event.metaKey) || !event.shiftKey) return;
      if (String(event.key).toLowerCase() !== "h") return;
      const active = sessions.find((s) => s.id === activeId);
      if (!active || active.id === CASUAL_SESSION_ID || isSystemSession(active)) return;
      event.preventDefault();
      if (isSessionArchived(active)) {
        flash("当前会话已在「已归档」");
        return;
      }
      void setSessionArchived(active.id, true).then((ok) => {
        if (ok) flash("已归档，可在「已归档」中恢复");
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeId, sessions, setSessionArchived]);

  const toggleExpanded = (id: string, event: ReactMouseEvent) => {
    // 点图标按钮只切折叠，不动当前会话；阻止冒泡避免触发整行/标题切换
    event.stopPropagation();
    event.preventDefault();
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openMenu = (event: ReactMouseEvent, session: Session) => {
    event.preventDefault();
    event.stopPropagation();
    setMenu({ x: event.clientX, y: event.clientY, session });
  };

  const createChild = (parent: Session) => {
    // 最多两级：子会话下不再往下建
    if (parent.parent_id) {
      flash("最多两级会话");
      return;
    }
    setExpanded((prev) => new Set(prev).add(parent.id));
    void createSession(parent.id);
  };

  const renderRow = (session: Session, opts: { child?: boolean; children?: Session[] } = {}) => {
    const kids = opts.children ?? [];
    const hasKids = !opts.child && kids.length > 0;
    const isOpen = hasKids && expanded.has(session.id);
    const archived = isSessionArchived(session);
    const pinned = isSessionPinned(session);
    const running = isRunningSession(session);
    const displayTitle = sessionDisplayTitle(session);
    const isSelected = session.id === activeId;
    // 激活态=当前选中行（白底/暗色 #30303C），不依赖焦点或窗口门控；aria-current 保留给读屏/自动化
    return (
      <div
        key={session.id}
        className={`trow${isSelected ? " on" : ""}${opts.child ? " trow-child" : ""}${archived ? " trow-archived" : ""}`}
        data-session-id={session.id}
        data-pinned={pinned ? "1" : "0"}
        data-archived={archived ? "1" : "0"}
        data-running={running ? "1" : "0"}
        aria-current={isSelected ? "true" : undefined}
        onContextMenu={(event) => openMenu(event, session)}
        title={displayTitle}
      >
        {hasKids ? (
          <button
            type="button"
            className="row-toggle"
            data-testid="collapse-toggle"
            aria-expanded={isOpen}
            aria-label={isOpen ? "收起子会话" : "展开子会话"}
            onClick={(event) => toggleExpanded(session.id, event)}
          >
            <span className={`row-toggle-face${isOpen ? " open" : ""}`} aria-hidden="true">
              <IcChat />
              <span className="row-toggle-arrow">
                <IcChevRight size={8} color="currentColor" />
              </span>
            </span>
          </button>
        ) : (
          // 无子会话 / 子会话：静态图标占住 18px，保证所有标题左边缘对齐
          <span className="row-ico" aria-hidden="true">
            <IcChat />
          </span>
        )}
        <button type="button" className="ti row-title" onClick={() => { onShowChat?.(); void selectSession(session.id); }}>
          <b>{displayTitle}</b>
        </button>
        {pinned && (
          <span className="pinflag" aria-label="已置顶">
            <IcPin />
          </span>
        )}
        {running && <span className="row-spin" data-testid="session-running-spin" aria-label="运行中" title="运行中" />}
        <div className="row-actions" data-testid="row-actions">
          <button
            type="button"
            className="row-archive"
            data-testid={archived ? "row-restore" : "row-archive"}
            aria-label={archived ? `恢复 ${displayTitle}` : `归档 ${displayTitle}`}
            title={archived ? "恢复会话" : "归档对话 Ctrl+Shift+H"}
            onClick={(event) => {
              event.stopPropagation();
              void setSessionArchived(session.id, !archived).then((ok) => {
                if (ok) flash(archived ? "已恢复" : "已归档");
              });
            }}
          >
            <IcArchive />
          </button>
          <button
            type="button"
            className="row-more"
            data-testid="row-more"
            aria-label={`${displayTitle} 的操作菜单`}
            onClick={(event) => {
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              setMenu({ x: rect.right - 230, y: rect.bottom + 4, session });
              setMenuMore(false);
            }}
          >
            <IcMoreDots />
          </button>
        </div>
      </div>
    );
  };

  const menuArchived = menu ? isSessionArchived(menu.session) : false;
  const menuPinned = menu ? isSessionPinned(menu.session) : false;

  const groupDefs = [
    { key: "pinned", label: "置顶", testid: "session-group-pinned", empty: "暂无置顶会话", nodes: groups.pinned },
    { key: "active", label: "进行中", testid: "session-group-active", empty: "暂无进行中的会话", nodes: groups.active },
    { key: "archived", label: "已归档", testid: "session-group-archived", empty: "暂无已归档会话", nodes: groups.archived }
  ] as const;

  return (
    <section className={`pane left${open ? "" : " off"}`} aria-label="侧栏">
      <div className="pane-h lhead">
        <div className="brand">
          <span>RepaceClaw</span>
        </div>
        <button
          type="button"
          className="searchbtn"
          data-testid="nav-search"
          aria-label="搜索"
          title="搜索"
          onClick={() => setSearchOpen(true)}
        >
          <IcSearch />
        </button>
      </div>

      <nav className="lnav">
        {/* 随手问：真实的系统会话（casual），只在这一列，不进下面的列表 */}
        <button
          type="button"
          className={`nv nv-casual${casual && casual.id === activeId ? " is-on" : ""}`}
          data-testid="nav-casual"
          data-session-id={casual?.id ?? ""}
          aria-current={casual && casual.id === activeId ? "page" : undefined}
          disabled={!casual}
          title={casual ? "随手问（系统会话，不可删除）" : "随手问（未连接）"}
          onClick={() => {
            if (casual) {
              onShowChat?.();
              void selectSession(casual.id);
            }
          }}
          onContextMenu={(event) => {
            if (!casual) return;
            event.preventDefault();
            event.stopPropagation();
            setMenu({ x: event.clientX, y: event.clientY, session: casual, casualOnly: true });
            setMenuMore(false);
          }}
        >
          <span className="nvpin" aria-hidden="true">
            <IcPin />
          </span>
          <span>{casual ? "随手问" : "随手问（未连接）"}</span>
        </button>
        <button
          type="button"
          className={`nv${activeFeature === "workbench" ? " is-on" : ""}`}
          data-testid="nav-workbench"
          aria-current={activeFeature === "workbench" ? "page" : undefined}
          onClick={() => onOpenFeature?.("workbench")}
        >
          <IcGrid />
          <span>工作台</span>
        </button>
        <button
          type="button"
          className={`nv${activeFeature === "deploy" ? " is-on" : ""}`}
          data-testid="nav-deploy"
          aria-current={activeFeature === "deploy" ? "page" : undefined}
          title="BU Phase 1 执行控制（真实控制面接入，默认关闭）"
          onClick={() => onOpenFeature?.("deploy")}
        >
          <IcDeploy />
          <span>执行控制</span>
        </button>
        <button
          type="button"
          className={`nv${activeFeature === "schedules" ? " is-on" : ""}`}
          data-testid="nav-schedules"
          aria-current={activeFeature === "schedules" ? "page" : undefined}
          onClick={() => onOpenFeature?.("schedules")}
        >
          <IcClock />
          <span>定时任务</span>
        </button>
        <button
          type="button"
          className={`nv${activeFeature === "plugins" ? " is-on" : ""}`}
          data-testid="nav-plugins"
          aria-current={activeFeature === "plugins" ? "page" : undefined}
          onClick={() => onOpenFeature?.("plugins")}
        >
          <IcLayers />
          <span>插件 · 技能</span>
        </button>
        <button
          type="button"
          className={`nv${activeFeature === "data" ? " is-on" : ""}`}
          data-testid="nav-data"
          aria-current={activeFeature === "data" ? "page" : undefined}
          onClick={() => onOpenFeature?.("data")}
        >
          <IcDoc />
          <span>文件管理</span>
        </button>
        {/* 平台管理：唯一的后台入口，点了才离开聊天主页（不再自动跳 /console/admin） */}
        {platform && (
          <a className="nv nv-admin" href="/console/admin" data-testid="nav-admin" title="平台管理后台：账号、设备、模型与部署">
            <IcShield />
            <span>平台管理</span>
          </a>
        )}
      </nav>

      <div className="lbody">
        <div className="lsearch">
          <IcSearch />
          <input
            type="text"
            value={filter}
            data-testid="session-filter"
            aria-label="搜索会话"
            placeholder="搜索会话"
            onChange={(event) => setFilter(event.target.value)}
          />
          {filter && (
            <button
              type="button"
              className="lsearch-x"
              data-testid="session-filter-clear"
              aria-label="清空会话搜索"
              onClick={() => setFilter("")}
            >
              ×
            </button>
          )}
        </div>

        {filter.trim() && groupTotal === 0 ? (
          <div className="pchint session-search-empty" data-testid="session-search-empty">
            没有匹配的会话
          </div>
        ) : (
          groupDefs.map((group) => (
            <div key={group.key} className="session-group" data-testid={group.testid} data-group={group.key}>
              <div className="glabel">{group.label}</div>
              {group.nodes.length === 0 ? (
                <div className="pchint">{group.empty}</div>
              ) : (
                group.nodes.map((node) => (
                  <div key={node.session.id} className="sgroup">
                    {renderRow(node.session, { children: node.children })}
                    {expanded.has(node.session.id) && node.children.map((child) => renderRow(child, { child: true }))}
                  </div>
                ))
              )}
            </div>
          ))
        )}
      </div>

      {/* 随手问的右键菜单：只允许「复制会话 ID」——系统会话不可删/不可改/不可建子 */}
      {menu && menu.casualOnly && (
        <>
          <div className="ctx-scrim" onClick={() => setMenu(null)} />
          <div
            className="ctxmenu"
            role="menu"
            aria-label="随手问操作"
            style={{
              left: Math.max(8, Math.min(menu.x, window.innerWidth - 240)),
              top: Math.max(8, Math.min(menu.y, window.innerHeight - 120))
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const target = menu.session;
                setMenu(null);
                void copyText(target.id, "会话 ID 已复制");
              }}
            >
              <span>复制会话 ID</span>
            </button>
          </div>
        </>
      )}

      {menu && !menu.casualOnly && (
        <>
          <div className="ctx-scrim" onClick={() => { setMenu(null); setMenuMore(false); }} />
          <div
            className="ctxmenu"
            role="menu"
            aria-label="会话操作"
            style={{
              left: Math.max(8, Math.min(menu.x, window.innerWidth - 240)),
              top: Math.max(8, Math.min(menu.y, window.innerHeight - (menuMore ? 460 : (menuArchived ? 320 : 400))))
            }}
            onClick={(event) => event.stopPropagation()}
          >
            {!menuArchived && (
              <button
                type="button"
                role="menuitem"
                data-testid="session-menu-pin"
                onClick={() => {
                  const target = menu.session;
                  const wasPinned = isSessionPinned(target);
                  setMenu(null);
                  void pinSession(target.id, !wasPinned).then((ok) => {
                    if (ok) flash(wasPinned ? "已取消置顶" : "已置顶");
                  });
                }}
              >
                <IcPin />
                <span>{menuPinned ? "取消置顶" : "置顶"}</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              data-testid="session-menu-rename"
              onClick={() => {
                const target = menu.session;
                setMenu(null);
                setRenaming({ id: target.id, value: target.title });
              }}
            >
              <IcPencil />
              <span>重命名</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const target = menu.session;
                setMenu(null);
                void copyText(`${window.location.origin}/h5/?s=${encodeURIComponent(target.id)}`, "会话链接已复制");
              }}
            >
              <IcShare />
              <span>分享链接</span>
            </button>
            <div className="ctx-sep" />
            {/* 后端 DELETE 实际语义为归档，菜单不再提供误导性的「删除」；归档后可随时在「已归档」恢复 */}
            {!menuArchived ? (
              <button
                type="button"
                role="menuitem"
                data-testid="session-menu-archive"
                onClick={() => {
                  const target = menu.session;
                  setMenu(null);
                  if (!window.confirm(`归档「${target.title}」？归档后进入「已归档」，可随时恢复。`)) return;
                  void setSessionArchived(target.id, true).then((ok) => {
                    if (ok) flash("已归档");
                  });
                }}
              >
                <IcArchive />
                <span>归档</span>
              </button>
            ) : (
              <button
                type="button"
                role="menuitem"
                data-testid="session-menu-restore"
                onClick={() => {
                  const target = menu.session;
                  setMenu(null);
                  void setSessionArchived(target.id, false).then((ok) => {
                    if (ok) flash("已恢复");
                  });
                }}
              >
                <IcArchive />
                <span>恢复会话</span>
              </button>
            )}
            <div className="ctx-sep" />
            <button
              type="button"
              role="menuitem"
              className={`ctx-more${menuMore ? " is-open" : ""}`}
              aria-expanded={menuMore}
              onClick={() => setMenuMore((v) => !v)}
            >
              <IcMoreDots />
              <span>更多</span>
              <i className="chev">
                <IcChevRight />
              </i>
            </button>
            {menuMore && (
              <div className="ctx-sub">
                {!menuArchived && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const target = menu.session;
                      setMenu(null);
                      setMenuMore(false);
                      createChild(target);
                    }}
                  >
                    新建子会话
                  </button>
                )}
                {menu.session.parent_id && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const target = menu.session;
                      setMenu(null);
                      setMenuMore(false);
                      void promoteSession(target.id);
                      flash("已提升为独立会话");
                    }}
                  >
                    提升为独立会话
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const target = menu.session;
                    setMenu(null);
                    setMenuMore(false);
                    void copyText(target.id, "会话 ID 已复制");
                  }}
                >
                  复制会话 ID
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const target = menu.session;
                    setMenu(null);
                    setMenuMore(false);
                    void copyText(sessionAgent(target).id, "Agent ID 已复制");
                  }}
                >
                  复制 Agent ID
                </button>
              </div>
            )}
          </div>
        </>
      )}

      {renaming && (
        <>
          <div className="ctx-scrim" onClick={() => setRenaming(null)} />
          <div className="renamedlg" role="dialog" aria-label="重命名会话">
            <div className="rd-title">重命名会话</div>
            <input
              className="rd-input"
              value={renaming.value}
              autoFocus
              maxLength={80}
              aria-label="会话标题"
              onChange={(event) => setRenaming({ ...renaming, value: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === "Enter") submitRename();
                if (event.key === "Escape") setRenaming(null);
              }}
            />
            <div className="rd-actions">
              <button type="button" className="rd-cancel" onClick={() => setRenaming(null)}>
                取消
              </button>
              <button type="button" className="rd-ok" onClick={submitRename}>
                保存
              </button>
            </div>
          </div>
        </>
      )}

      {toast && <div className="toast">{toast}</div>}

      <SearchModal open={searchOpen} onClose={() => setSearchOpen(false)} onOpenFeature={onOpenFeature} onOpenChat={onShowChat} />
    </section>
  );
}

