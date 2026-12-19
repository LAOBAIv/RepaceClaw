// 会话滚动：进入会话贴底、流式跟随、用户上滑后停止跟随并给「回到底部」
// Web 与 H5 共用同一套判定（容器由各自页面传入 ref）
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/** 距底部小于该像素视为「在底部」 */
export const BOTTOM_THRESHOLD = 80;

export interface ChatScrollState {
  ref: React.RefObject<HTMLDivElement>;
  /** 是否处于跟随状态 */
  follow: boolean;
  /** 离开底部后新增的消息条数（角标用） */
  unseen: number;
  /** 回到底部并恢复跟随 */
  toBottom: () => void;
}

export interface ChatScrollOptions {
  sessionId: string | null;
  /** 当前消息条数（含流式占位），用于统计离开期间新增 */
  count: number;
  /** 尾部内容指纹：流式文本长度或最后一条消息 id，变化即视为有新内容 */
  tail: string | number;
}

export function useChatScroll({ sessionId, count, tail }: ChatScrollOptions): ChatScrollState {
  const ref = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  const [unseen, setUnseen] = useState(0);
  const followRef = useRef(true);
  const prevCount = useRef(count);
  const prevSession = useRef<string | null>(sessionId);

  const setFollowBoth = useCallback((next: boolean) => {
    followRef.current = next;
    setFollow(next);
  }, []);

  /** 立即贴底（不做平滑动画） */
  const jump = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, []);

  /** 进入/切换会话：先重置为跟随，再立刻贴底，异步内容撑高时补一次 */
  useLayoutEffect(() => {
    if (prevSession.current !== sessionId) {
      prevSession.current = sessionId;
      setFollowBoth(true);
      setUnseen(0);
      prevCount.current = count;
      jump();
    }
  }, [sessionId, count, jump, setFollowBoth]);

  useEffect(() => {
    jump();
    const raf = requestAnimationFrame(jump);
    const timer = window.setTimeout(jump, 80);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [sessionId, jump]);

  /** 用户滚动：在底部恢复跟随，离开底部停止跟随 */
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onScroll = () => {
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (dist <= BOTTOM_THRESHOLD) {
        if (!followRef.current) setFollowBoth(true);
        setUnseen(0);
      } else if (followRef.current) {
        setFollowBoth(false);
      }
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [setFollowBoth, sessionId]);

  /** 新内容：跟随则贴底，否则累加未读角标 */
  useEffect(() => {
    const delta = count - prevCount.current;
    prevCount.current = count;
    if (followRef.current) {
      jump();
      setUnseen(0);
    } else if (delta > 0) {
      setUnseen((n) => n + delta);
    }
  }, [count, tail, jump]);

  /** 图片/代码块异步撑高：仍跟随就再贴一次 */
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (followRef.current) jump();
    });
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, [sessionId, jump]);

  const toBottom = useCallback(() => {
    setFollowBoth(true);
    setUnseen(0);
    jump();
  }, [jump, setFollowBoth]);

  return { ref, follow, unseen, toBottom };
}
