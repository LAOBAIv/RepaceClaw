// 多端同步：打开会话期间 5 秒增量拉消息、15 秒拉会话列表，focus / 可见时立即拉
import { useEffect } from "react";
import { useApp } from "./store";

export function useSessionSync(sessionId: string | null): void {
  const syncMessages = useApp((s) => s.syncMessages);
  const syncSessions = useApp((s) => s.syncSessions);
  const pollSession = useApp((s) => s.pollSession);

  useEffect(() => {
    const pull = () => {
      if (!sessionId) return;
      void syncMessages(sessionId);
      void pollSession(sessionId);
    };

    pull();
    const msgTimer = window.setInterval(pull, 5000);
    const listTimer = window.setInterval(() => void syncSessions(), 15000);

    const onFocus = () => {
      pull();
      void syncSessions();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") onFocus();
    };

    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      window.clearInterval(msgTimer);
      window.clearInterval(listTimer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [sessionId, syncMessages, syncSessions, pollSession]);
}
