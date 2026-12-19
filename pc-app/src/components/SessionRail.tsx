import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconChat, IconClock, IconDoc, IconGrid, IconLayers, IconMore, IconPin, IconRestore } from "./Icons";
import SearchModal from "./SearchModal";
import type { TaskItem } from "./types";
import { buildSidebarGroups, type SidebarGroupKey, type SidebarTreeNode } from "../lib/sessionGroups";

export type NavKind = "工作台" | "定时任务" | "插件 · 技能" | "资料库";

interface Props {
  tasks: TaskItem[];
  /** 与顶部标题共用的唯一标题选择器（服务端 session.title 优先） */
  titleOf: (task: TaskItem) => string;
  activeTaskId: string;
  /** 当前功能页（工作台/定时任务/插件·技能/文件管理），用于左栏导航选中态 */
  activeFeature?: "workbench" | "schedules" | "plugins" | "data" | null;
  /** 全局搜索弹窗取鉴权 token（资料检索要带 Bearer） */
  getToken: () => Promise<string>;
  onNewChat: () => void;
  onSelectTask: (id: string) => void;
  /** 上方导航「随手问」：选中服务端 casual 会话（is_system=1，不删除/不改名/不移动） */
  onSelectCasual: () => void;
  onNav: (kind: NavKind) => void;
  /** 弹窗里「新工作任务」：关弹窗后把焦点交给主输入框 */
  onFocusComposer: () => void;
  /** 已展开子会话的主会话 id 集合（默认收起，状态本地持久化） */
  expanded: string[];
  onToggleCollapse: (parentId: string) => void;
  /** 主会话行尾菜单：新建子会话 */
  onNewSub: (parentId: string) => void;
  /** 子会话行尾菜单：脱离父会话成为主会话 */
  onPromote: (id: string) => void;
  /** 菜单：复制会话 ID（提示文案与 Agent ID 区分） */
  onCopySessionId: (id: string) => void;
  /** 菜单：复制 Agent ID */
  onCopyAgentId: (id: string) => void;
  /** 菜单真实操作：置顶/取消置顶、归档/取消归档、重命名（PATCH 后刷新列表） */
  onPatchSession: (
    id: string,
    payload: { title?: string; pinned?: boolean; archived?: boolean; parent_id?: string | null }
  ) => Promise<boolean>;
  /** 菜单：删除（沿用后端 DELETE 既有语义，随后刷新列表） */
  onDeleteSession: (id: string) => Promise<boolean>;
}

const GROUPS: { key: SidebarGroupKey; label: string; empty: string }[] = [
  { key: "pinned", label: "置顶", empty: "暂无置顶会话" },
  { key: "active", label: "进行中", empty: "暂无进行中的会话" },
  { key: "archived", label: "已归档", empty: "暂无已归档会话" },
];

function childrenOf(tasks: TaskItem[], parentId: string): TaskItem[] {
  return tasks.filter((t) => t.parentId === parentId);
}

function IconArchive({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="4.5" width="17" height="4.5" rx="1.2" />
      <path d="M5.2 9v9.3c0 .7.5 1.2 1.2 1.2h11.2c.7 0 1.2-.5 1.2-1.2V9" />
      <path d="M9.8 13h4.4" />
    </svg>
  );
}

/**
 * 左栏（与 Web/H5 对齐版）：品牌字标 + 搜索按钮 → 常驻功能入口 → 置顶 / 进行中 / 已归档 三分类。
 * 三分类完全由服务端 pinned / archived 真实状态决定，操作后重新拉列表分组，不做本地假状态。
 * 父子会话在各自组内保持缩进层级；运行中行右侧显示小旋转指示。
 */
export default function SessionRail({
  tasks,
  titleOf,
  activeTaskId,
  activeFeature = null,
  getToken,
  onNewChat,
  onSelectTask,
  onSelectCasual,
  onNav,
  onFocusComposer,
  expanded,
  onToggleCollapse,
  onNewSub,
  onPromote,
  onCopySessionId,
  onCopyAgentId,
  onPatchSession,
  onDeleteSession,
}: Props) {
  type MenuAnchor = { top: number; bottom: number; left: number; right: number };
  const [menuState, setMenuState] = useState<{ id: string; anchor: MenuAnchor; fromButton: boolean } | null>(null);
  const menuFor = menuState?.id ?? null;
  const menuElRef = useRef<HTMLDivElement | null>(null);
  const menuAnchorElRef = useRef<HTMLElement | null>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const closeMenu = () => {
    setMenuState(null);
    setMenuPos(null);
    menuAnchorElRef.current = null;
  };
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const renameCancelRef = useRef(false);
  /** 全局搜索弹窗开关：入口是品牌右侧搜索按钮 */
  const [searchOpen, setSearchOpen] = useState(false);

  /** 系统会话（随手问 casual）只在上方导航出现，不进三分类列表 */
  const listable = tasks.filter((t) => !t.isSystem && t.id !== "casual");
  const groups = buildSidebarGroups(listable);

  /** 归档快捷键 Ctrl/Cmd+Shift+H：只作用于当前选中的未归档会话，与行尾归档按钮 tooltip 一致 */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || !(e.ctrlKey || e.metaKey) || !e.shiftKey) return;
      if (e.key.toLowerCase() !== "h") return;
      const target = listable.find((t) => t.id === activeTaskId && !t.archived);
      if (!target) return;
      e.preventDefault();
      void onPatchSession(target.id, { archived: true });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeTaskId, listable, onPatchSession]);

  const finishRename = (id: string) => {
    if (renameCancelRef.current) {
      renameCancelRef.current = false;
      return;
    }
    const next = renameDraft.trim();
    setRenamingId(null);
    const current = listable.find((t) => t.id === id);
    if (!next || !current || next === titleOf(current)) return;
    void onPatchSession(id, { title: next });
  };

  /**
   * 会话菜单统一 portal 到 body，position:fixed 按触发按钮/右键点定位：
   * 不再受 .pane.left / .group 的 overflow、isolation、层叠上下文影响，也不会被 .lnav 等遮挡。
   * 优先向下展开，底部空间不足时自动向上翻转，并把左右/上下夹紧在视口 8px 内。
   */
  useLayoutEffect(() => {
    if (!menuState) return;
    const updatePosition = () => {
      const el = menuElRef.current;
      if (!el) return;
      const vw = window.innerWidth || document.documentElement.clientWidth || 0;
      const vh = window.innerHeight || document.documentElement.clientHeight || 0;
      const margin = 8;
      const gap = 4;
      let anchor = menuState.anchor;
      const anchorEl = menuAnchorElRef.current;
      if (anchorEl && anchorEl.isConnected) {
        const r = anchorEl.getBoundingClientRect();
        anchor = { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
      }
      const rect = el.getBoundingClientRect();
      const menuW = Math.max(rect.width || 0, 150);
      const menuH = Math.max(rect.height || 0, 1);
      let left = menuState.fromButton ? anchor.right - menuW : anchor.left;
      left = Math.min(Math.max(margin, left), Math.max(margin, vw - margin - menuW));
      let top = anchor.bottom + gap;
      if (top + menuH > vh - margin) {
        const flipped = anchor.top - gap - menuH;
        top = flipped >= margin ? flipped : Math.max(margin, vh - margin - menuH);
      }
      const maxTop = Math.max(margin, vh - margin - menuH);
      top = Math.min(Math.max(margin, top), maxTop);
      setMenuPos((prev) =>
        prev && Math.abs(prev.top - top) < 0.5 && Math.abs(prev.left - left) < 0.5
          ? prev
          : { top: Math.round(top), left: Math.round(left) }
      );
    };
    updatePosition();
    const raf = window.requestAnimationFrame(updatePosition);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeMenu();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      window.removeEventListener("keydown", onKeyDown);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menuState]);

  const menu = (t: TaskItem, hasParent: boolean) => {
    const archived = Boolean(t.archived);
    const pinned = Boolean(t.pinned);
    const close = closeMenu;
    return createPortal(
      <>
        <button
          type="button"
          className="sctx-scrim"
          data-testid="session-menu-scrim"
          aria-label="关闭会话菜单"
          onClick={(e) => {
            e.stopPropagation();
            close();
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
        />
        <div
          ref={menuElRef}
          className="sctx"
          role="menu"
          aria-label={`会话菜单 ${titleOf(t)}`}
          style={{ top: menuPos?.top ?? 0, left: menuPos?.left ?? 0, visibility: menuPos ? "visible" : "hidden" }}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          {!archived && (
            <button
              type="button"
              role="menuitem"
              className="sctx-item"
              data-testid="session-menu-pin"
              aria-label={pinned ? "取消置顶" : "置顶"}
              onClick={() => {
                close();
                void onPatchSession(t.id, { pinned: !pinned });
              }}
            >
              {pinned ? "取消置顶" : "置顶"}
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="sctx-item"
            data-testid="session-menu-rename"
            aria-label="重命名"
            onClick={() => {
              close();
              setRenameDraft(titleOf(t));
              setRenamingId(t.id);
            }}
          >
            重命名
          </button>
          {!archived ? (
            <button
              type="button"
              role="menuitem"
              className="sctx-item"
              data-testid="session-menu-archive"
              aria-label="归档"
              onClick={() => {
                close();
                void onPatchSession(t.id, { archived: true });
              }}
            >
              归档
            </button>
          ) : (
            <button
              type="button"
              role="menuitem"
              className="sctx-item"
              data-testid="session-menu-restore"
              aria-label="取消归档"
              onClick={() => {
                close();
                void onPatchSession(t.id, { archived: false });
              }}
            >
              取消归档
            </button>
          )}
          {hasParent ? (
            <button
              type="button"
              role="menuitem"
              className="sctx-item"
              data-testid="session-menu-promote"
              aria-label="提升为主会话"
              onClick={() => {
                close();
                onPromote(t.id);
              }}
            >
              提升为主会话
            </button>
          ) : (
            <button
              type="button"
              role="menuitem"
              className="sctx-item"
              data-testid="session-menu-new-sub"
              aria-label="新建子会话"
              onClick={() => {
                close();
                onNewSub(t.id);
              }}
            >
              新建子会话
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="sctx-item"
            data-testid="session-menu-copy-id"
            aria-label="复制会话 ID"
            onClick={() => {
              close();
              onCopySessionId(t.id);
            }}
          >
            复制会话 ID
          </button>
          <button
            type="button"
            role="menuitem"
            className="sctx-item"
            data-testid="session-menu-copy-agent"
            aria-label="复制 Agent ID"
            onClick={() => {
              close();
              onCopyAgentId(t.id);
            }}
          >
            复制 Agent ID
          </button>
          <button
            type="button"
            role="menuitem"
            className="sctx-item is-danger"
            data-testid="session-menu-delete"
            aria-label="删除会话"
            onClick={() => {
              close();
              if (window.confirm(`删除「${titleOf(t)}」？`)) {
                void onDeleteSession(t.id);
              }
            }}
          >
            删除
          </button>
        </div>
      </>,
      document.body
    );
  };

  /** 行首会话图标位（28×28）：有子会话可折叠；无子会话显示静态会话图标 */
  const lead = (t: TaskItem, hasKids: boolean, open: boolean) => {
    if (!hasKids) {
      return (
        <span className="tlead ghost" aria-hidden="true">
          <span className="tglyph">
            <IconChat size={16} className="ticon" />
          </span>
        </span>
      );
    }
    return (
      <button
        type="button"
        className={`tlead toggle ${open ? "is-open" : ""}`}
        data-testid="session-toggle"
        aria-label={open ? "收起子会话" : "展开子会话"}
        aria-expanded={open}
        title={open ? "收起子会话" : "展开子会话"}
        onClick={(e) => {
          e.stopPropagation();
          onToggleCollapse(t.id);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") e.stopPropagation();
        }}
      >
        <span className="tglyph">
          <IconChat size={16} className="ticon" />
          <svg
            className="tcaret"
            width="9"
            height="9"
            viewBox="0 0 9 9"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M3 1.5l3 3-3 3" />
          </svg>
        </span>
      </button>
    );
  };

  /** 单行会话：图标/折叠 + 单行标题 +（置顶图钉）+（运行中旋转指示）+ 悬停归档与更多菜单
   *  v2 选中态：仅当前 activeTaskId 对应行 `.on` 显示白底（暗色 #30303C），
   *  不依赖焦点/窗口门控，标题保持常规字重与常规色。 */
  const row = (t: TaskItem, opts: { indentSub: boolean; hasParent: boolean; hasKids: boolean; open: boolean }) => {
    const archived = Boolean(t.archived);
    const on = t.id === activeTaskId;
    const ownRunning = t.status === "running";
    const childRunning = !opts.hasParent && childrenOf(tasks, t.id).some((k) => k.status === "running");
    const isRunning = ownRunning || childRunning;
    const label = `${opts.hasParent ? "子会话" : "会话"} ${titleOf(t)}`;
    return (
      <div
        key={t.id}
        className={`trow ${opts.indentSub ? "sub" : "main"} ${on ? "on" : ""} ${archived ? "is-archived" : ""}`}
        data-sid={t.id}
        data-parent={t.parentId ?? ""}
        data-archived={archived ? "1" : "0"}
        data-pinned={t.pinned && !archived ? "1" : "0"}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          menuAnchorElRef.current = null;
          setMenuPos(null);
          setMenuState({
            id: t.id,
            anchor: { top: e.clientY, bottom: e.clientY, left: e.clientX, right: e.clientX },
            fromButton: false,
          });
        }}
      >
        {opts.indentSub ? (
          <span className="tlead ghost subico" aria-hidden="true">
            <span className="tglyph">
              <IconChat size={16} className="ticon" />
            </span>
          </span>
        ) : (
          lead(t, opts.hasKids, opts.open)
        )}

        {renamingId === t.id ? (
          <input
            className="trename"
            autoFocus
            value={renameDraft}
            aria-label="重命名会话"
            onChange={(e) => setRenameDraft(e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={() => finishRename(t.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                finishRename(t.id);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                renameCancelRef.current = true;
                setRenamingId(null);
              }
            }}
          />
        ) : (
          <button type="button" className="tsel" onClick={() => onSelectTask(t.id)} aria-label={label} aria-current={on ? "true" : undefined}>
            <b>{titleOf(t)}</b>
          </button>
        )}

        {t.pinned && !archived && (
          <span className="tpin" aria-label="已置顶">
            <IconPin size={12} />
          </span>
        )}

        {isRunning && (
          <span className="trun" aria-label="运行中" title="运行中">
            <span className="tspinner" />
          </span>
        )}

        <span className="tact">
          <button
            type="button"
            className="tbtn"
            data-testid={archived ? "session-restore" : "session-archive"}
            aria-label={archived ? `取消归档 ${titleOf(t)}` : `归档会话 ${titleOf(t)}`}
            title={archived ? "取消归档" : "归档对话 Ctrl+Shift+H"}
            onClick={(e) => {
              e.stopPropagation();
              void onPatchSession(t.id, { archived: !archived });
            }}
          >
            {archived ? <IconRestore size={14} /> : <IconArchive size={15} />}
          </button>
          <button
            type="button"
            className="tbtn tmore"
            data-testid="session-more"
            aria-label={`更多操作 ${titleOf(t)}`}
            aria-haspopup="menu"
            aria-expanded={menuFor === t.id}
            title="更多操作"
            onClick={(e) => {
              e.stopPropagation();
              if (menuState?.id === t.id) {
                closeMenu();
                return;
              }
              const anchorEl = e.currentTarget;
              const r = anchorEl.getBoundingClientRect();
              menuAnchorElRef.current = anchorEl;
              setMenuPos(null);
              setMenuState({
                id: t.id,
                anchor: { top: r.top, bottom: r.bottom, left: r.left, right: r.right },
                fromButton: true,
              });
            }}
          >
            <IconMore size={15} />
          </button>
        </span>

        {menuFor === t.id && menu(t, opts.hasParent)}
      </div>
    );
  };

  const renderNode = (node: SidebarTreeNode<TaskItem>) => {
    const t = node.session;
    const kids = node.children;
    const hasKids = kids.length > 0;
    const open = hasKids && expanded.includes(t.id);
    return (
      <div key={t.id} className="snode">
        {row(t, { indentSub: false, hasParent: Boolean(t.parentId), hasKids, open })}
        {open &&
          kids.map((k) =>
            row(k, { indentSub: true, hasParent: true, hasKids: false, open: false })
          )}
      </div>
    );
  };

  const casualOn = activeTaskId === "casual" && !activeFeature;

  return (
    <>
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
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="#9A9AA3"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="6.5" />
            <path d="M16 16l4.5 4.5" />
          </svg>
        </button>
      </div>

      <nav className="lnav" aria-label="功能">
        <button
          className={`nv casual ${casualOn ? "on" : ""}`}
          data-testid="nav-casual"
          onClick={onSelectCasual}
          aria-label="随手问"
          aria-current={casualOn ? "page" : undefined}
        >
          <IconPin size={12} />
          <span>随手问</span>
        </button>
        <button
          className={`nv ${activeFeature === "workbench" ? "on" : ""}`}
          data-testid="nav-workbench"
          onClick={() => onNav("工作台")}
          aria-label="工作台"
          aria-current={activeFeature === "workbench" ? "page" : undefined}
        >
          <IconGrid size={17} />
          <span>工作台</span>
        </button>
        <button
          className={`nv ${activeFeature === "schedules" ? "on" : ""}`}
          data-testid="nav-schedules"
          onClick={() => onNav("定时任务")}
          aria-label="定时任务"
          aria-current={activeFeature === "schedules" ? "page" : undefined}
        >
          <IconClock size={17} />
          <span>定时任务</span>
        </button>
        <button
          className={`nv ${activeFeature === "plugins" ? "on" : ""}`}
          data-testid="nav-plugins"
          onClick={() => onNav("插件 · 技能")}
          aria-label="插件 · 技能"
          aria-current={activeFeature === "plugins" ? "page" : undefined}
        >
          <IconLayers size={17} />
          <span>插件 · 技能</span>
        </button>
        <button
          className={`nv ${activeFeature === "data" ? "on" : ""}`}
          data-testid="nav-data"
          onClick={() => onNav("资料库")}
          aria-label="文件管理"
          aria-current={activeFeature === "data" ? "page" : undefined}
        >
          <IconDoc size={17} />
          <span>文件管理</span>
        </button>
      </nav>

      <div className="lbody" aria-label="会话列表">
        {GROUPS.map((g) => (
          <div className="sgroup" key={g.key} data-testid={`session-group-${g.key}`}>
            <div className="glabel">{g.label}</div>
            <div className="group">
              {groups[g.key].length === 0 ? (
                <div className="tempty">{g.empty}</div>
              ) : (
                groups[g.key].map(renderNode)
              )}
            </div>
          </div>
        ))}
      </div>

      {searchOpen && (
        <SearchModal
          tasks={tasks}
          activeTaskId={activeTaskId}
          getToken={getToken}
          onSelectTask={onSelectTask}
          onNewChat={onNewChat}
          onFocusComposer={onFocusComposer}
          onOpenLibrary={() => onNav("资料库")}
          onClose={() => setSearchOpen(false)}
        />
      )}
    </>
  );
}