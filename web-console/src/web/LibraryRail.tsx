import { useEffect, useRef, useState } from "react";
import { useApp } from "../shared/store";
import type { FeatureKey } from "../shared/features/FeatureHub";
import { CASUAL_SESSION_ID, isSessionArchived, isSystemSession } from "../shared/util";
import { SessionFilesPanel } from "../shared/SessionFilesPanel";
import { IcFilter, IcFolder, IcLayers20, IcPlusSquare, IcSubSession } from "./icons";

interface Props {
  open: boolean;
  width: number;
  onOpenFeature?: (view: FeatureKey, opts?: { focusSearch?: boolean }) => void;
  /** 右侧栏切到「查看文件」：展示当前会话全部文件并支持完整管理 */
  filesOpen?: boolean;
  onOpenFiles?: () => void;
  onCloseFiles?: () => void;
}

/** 右栏：文件管理快捷入口 / 当前会话「查看文件」面板 */
export function LibraryRail({
  open,
  width,
  onOpenFeature,
  filesOpen = false,
  onOpenFiles,
  onCloseFiles
}: Props) {
  const activeId = useApp((s) => s.activeId);
  const sessions = useApp((s) => s.sessions);
  const createSession = useApp((s) => s.createSession);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<number | null>(null);

  const showNotice = (text: string) => {
    setNotice(text);
    if (noticeTimer.current != null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => {
      setNotice((cur) => (cur === text ? null : cur));
      noticeTimer.current = null;
    }, 2600);
  };
  useEffect(
    () => () => {
      if (noticeTimer.current != null) window.clearTimeout(noticeTimer.current);
    },
    []
  );

  /** 右栏「新建子会话」：只对当前选中的真实主会话生效；随手问/无会话/子会话明确提示，不误建顶层普通会话 */
  const handleCreateChild = async () => {
    const active = sessions.find((s) => s.id === activeId) ?? null;
    if (!active || active.id === CASUAL_SESSION_ID || isSystemSession(active)) {
      showNotice("请先在「进行中」选择一个真实主会话，再新建子会话");
      return;
    }
    if (active.parent_id) {
      showNotice("当前是子会话，最多两级，不能在子会话下再新建");
      return;
    }
    if (isSessionArchived(active)) {
      showNotice("已归档会话不可新建子会话，请先恢复会话");
      return;
    }
    const created = await createSession(active.id);
    if (!created) {
      showNotice(useApp.getState().actionError || "新建子会话失败");
      return;
    }
    showNotice("已新建子会话");
  };

  if (filesOpen) {
    return (
      <aside
        className={`pane right${open ? "" : " off"}`}
        style={open ? { flexBasis: `${width}px` } : undefined}
        aria-label="当前会话文件"
        data-testid="library-view-files-panel"
      >
        <div className="rhead">
          <div className="rt">查看文件</div>
          <button
            type="button"
            className="rb"
            aria-label="关闭查看文件"
            title="关闭查看文件"
            data-testid="library-view-files-close"
            onClick={() => onCloseFiles?.()}
          >
            ×
          </button>
        </div>
        <div className="rlist rlist-files">
          <SessionFilesPanel sessionId={activeId} />
        </div>
      </aside>
    );
  }

  return (
    <aside
      className={`pane right${open ? "" : " off"}`}
      style={open ? { flexBasis: `${width}px` } : undefined}
      aria-label="文件管理"
      data-testid="library-rail"
    >
      <div className="rhead">
        <div className="rt" data-testid="library-rail-title">
          文件管理
        </div>
        <button
          type="button"
          className="rb gray"
          aria-label="筛选文件"
          title="筛选文件"
          onClick={() => onOpenFeature?.("data", { focusSearch: true })}
        >
          <IcFilter />
        </button>
        <button
          type="button"
          className="rb"
          aria-label="新建会话"
          data-testid="library-new-session"
          onClick={() =>
            void createSession(null).then((created) => {
              if (!created) return;
              document.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入指令"]')?.focus();
            })
          }
        >
          <IcPlusSquare />
        </button>
      </div>
      <div className="rlist">
        <button
          type="button"
          className="ritem"
          data-testid="library-view-files"
          onClick={() => onOpenFiles?.()}
        >
          <IcFolder />
          <span>查看文件</span>
        </button>
        <button type="button" className="ritem" onClick={() => onOpenFeature?.("plugins")}>
          <IcLayers20 />
          <span>技能插件</span>
        </button>
        <button
          type="button"
          className="ritem"
          data-testid="library-new-child"
          onClick={() => void handleCreateChild()}
        >
          <IcSubSession />
          <span>新建子会话</span>
        </button>
      </div>
      {notice && (
        <div className="toast" role="status" aria-live="polite" data-testid="library-child-notice">
          {notice}
        </div>
      )}
    </aside>
  );
}