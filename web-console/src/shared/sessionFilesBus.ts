/** 会话文件变更广播：输入区 hook、右侧「查看文件」面板与 H5 底部弹层共用同一套真实状态刷新 */
export const SESSION_FILES_CHANGED_EVENT = "repace:session-files-changed";

export function notifySessionFilesChanged(sessionId?: string | null) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(SESSION_FILES_CHANGED_EVENT, { detail: { sessionId: sessionId ?? null } })
  );
}

export function onSessionFilesChanged(handler: (sessionId: string | null) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<{ sessionId?: string | null }>).detail;
    handler(detail?.sessionId ?? null);
  };
  window.addEventListener(SESSION_FILES_CHANGED_EVENT, listener);
  return () => window.removeEventListener(SESSION_FILES_CHANGED_EVENT, listener);
}