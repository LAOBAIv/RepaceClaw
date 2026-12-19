import { useState } from "react";
import { useApp } from "../store";
import { buildSessionGroups, isSessionArchived } from "../util";

/** 会话树：两级（主会话 + 子会话），按 置顶 / 进行中 / 已归档 分组 */
export function SessionTree({
  compact = false,
  onNavigate
}: {
  compact?: boolean;
  onNavigate?: () => void;
}) {
  const sessions = useApp((s) => s.sessions);
  const loading = useApp((s) => s.sessionsLoading);
  const error = useApp((s) => s.sessionsError);
  const activeId = useApp((s) => s.activeId);
  const collapsed = useApp((s) => s.collapsed);
  const search = useApp((s) => s.search);

  const setSearch = useApp((s) => s.setSearch);
  const toggleCollapse = useApp((s) => s.toggleCollapse);
  const selectSession = useApp((s) => s.selectSession);
  const createSession = useApp((s) => s.createSession);
  const archiveSession = useApp((s) => s.archiveSession);
  const promoteSession = useApp((s) => s.promoteSession);

  const [busyId, setBusyId] = useState<string | null>(null);

  const groups = buildSessionGroups(sessions, search);

  async function open(id: string) {
    await selectSession(id);
    onNavigate?.();
  }

  function renderGroup(label: string, nodes: ReturnType<typeof buildSessionGroups>["pinned"]) {
    if (!nodes.length) return null;
    return (
      <div className="tree-group">
        <div className="tree-group-label">
          {label}
          <span className="tree-count">{nodes.length}</span>
        </div>
        {nodes.map((node) => {
          const parent = node.session;
          const isActive = parent.id === activeId;
          const isCollapsed = !!collapsed[parent.id];
          return (
            <div key={parent.id} className="tree-node">
              <div
                className={`tree-row${isActive ? " is-active" : ""}`}
                data-session-id={parent.id}
                data-session-status={parent.status}
                onClick={() => void open(parent.id)}
              >
                {node.children.length > 0 ? (
                  <button
                    type="button"
                    className="tree-caret"
                    aria-label={isCollapsed ? "展开子会话" : "收起子会话"}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleCollapse(parent.id);
                    }}
                  >
                    {isCollapsed ? "▸" : "▾"}
                  </button>
                ) : (
                  <span className="tree-caret tree-caret-empty" />
                )}
                <span className={`tree-dot${isSessionArchived(parent) ? " is-done" : ""}`} />
                <span className="tree-title" title={parent.title}>
                  {parent.title || "未命名会话"}
                </span>
                {node.children.length > 0 && <span className="tree-badge">{node.children.length}</span>}

                <span className="tree-actions">
                  <button
                    type="button"
                    className="icon-btn"
                    title="新建子会话"
                    aria-label="新建子会话"
                    onClick={(e) => {
                      e.stopPropagation();
                      void createSession(parent.id);
                    }}
                  >
                    ＋
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title="归档"
                    aria-label="归档会话"
                    disabled={busyId === parent.id}
                    onClick={(e) => {
                      e.stopPropagation();
                      setBusyId(parent.id);
                      void archiveSession(parent.id).finally(() => setBusyId(null));
                    }}
                  >
                    ⌫
                  </button>
                </span>
              </div>

              {!isCollapsed && node.children.length > 0 && (
                <div className="tree-children">
                  {node.children.map((child) => {
                    const childActive = child.id === activeId;
                    return (
                      <div
                        key={child.id}
                        className={`tree-row tree-row-child${childActive ? " is-active" : ""}`}
                        data-session-id={child.id}
                        data-session-status={child.status}
                        data-child-of={parent.id}
                        onClick={() => void open(child.id)}
                      >
                        <span className="tree-branch">└</span>
                        <span className={`tree-dot${isSessionArchived(child) ? " is-done" : ""}`} />
                        <span className="tree-title" title={child.title}>
                          {child.title || "未命名子会话"}
                        </span>
                        <span className="tree-actions">
                          <button
                            type="button"
                            className="icon-btn"
                            title="提升为独立会话"
                            aria-label="提升为独立会话"
                            onClick={(e) => {
                              e.stopPropagation();
                              void promoteSession(child.id);
                            }}
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            className="icon-btn"
                            title="归档"
                            aria-label="归档子会话"
                            disabled={busyId === child.id}
                            onClick={(e) => {
                              e.stopPropagation();
                              setBusyId(child.id);
                              void archiveSession(child.id).finally(() => setBusyId(null));
                            }}
                          >
                            ⌫
                          </button>
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className={`tree${compact ? " tree-compact" : ""}`}>
      <div className="tree-top">
        <div className="tree-search">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="搜索会话标题或 ID"
          aria-label="搜索会话"
        />
      </div>
      </div>

      <div className="tree-scroll">
        {error && <div className="tree-error">{error}</div>}
        {loading && !sessions.length && <div className="tree-hint">加载中…</div>}
        {!loading && !sessions.length && !error && <div className="tree-hint">还没有会话</div>}
        {renderGroup("置顶", groups.pinned)}
        {renderGroup("进行中", groups.active)}
        {renderGroup("已归档", groups.archived)}
        {sessions.length > 0 && !groups.pinned.length && !groups.active.length && !groups.archived.length && (
          <div className="tree-hint">没有匹配的会话</div>
        )}
      </div>
    </div>
  );
}
