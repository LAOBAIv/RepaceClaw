import { useCallback, useEffect, useRef, useState } from "react";
import { taskEventsUrl } from "../api/client";
import type { TaskEvent } from "../api/types";
import { SseHttpError, streamSse, type SseFrame } from "../sse/sseClient";

export type SsePhase =
  | "idle" // 未开始
  | "connecting" // 建立连接中
  | "open" // 正常接收
  | "ended" // 收到 done，已主动断开
  | "disconnected" // 自动重连耗尽，等待用户点重连
  | "fatal"; // 4xx 且无法恢复（如 401）

const MAX_AUTO_RETRY = 3;
const BACKOFF_MS = [1000, 2000, 4000];
/** 连接稳定存活超过该时长才重置自动重连计数（服务端 keepalive 是 15s 一次） */
const STABLE_CONNECTION_MS = 10_000;

/**
 * 调试用：把每条 SSE 帧记录到 window.__WC_SSE_LOG，
 * 便于验收时在控制台直接核对（不参与渲染逻辑）。
 */
declare global {
  interface Window {
    __WC_SSE_LOG?: Array<{ taskId: string; seq: number | null; event: string; data: string; at: string }>;
  }
}

function logFrame(taskId: string, frame: SseFrame) {
  const entry = {
    taskId,
    seq: frame.id == null || frame.id === "" ? null : Number(frame.id),
    event: frame.event,
    data: frame.data,
    at: new Date().toISOString()
  };
  // eslint-disable-next-line no-console
  console.info(`[sse] seq=${entry.seq} event=${entry.event} data=${entry.data}`);
  window.__WC_SSE_LOG = window.__WC_SSE_LOG ?? [];
  window.__WC_SSE_LOG.push(entry);
}

export interface UseTaskEventsResult {
  events: TaskEvent[];
  phase: SsePhase;
  lastSeq: number | null;
  error: string | null;
  reconnect: () => void;
  reconnectCount: number;
}

export function useTaskEvents(taskId: string | null, token: string | null): UseTaskEventsResult {
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [phase, setPhase] = useState<SsePhase>("idle");
  const [lastSeq, setLastSeq] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reconnectCount, setReconnectCount] = useState(0);

  const abortRef = useRef<AbortController | null>(null);
  const lastSeqRef = useRef<number | null>(null);
  const endedRef = useRef(false);
  const autoRetryRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const openAtRef = useRef<number | null>(null);
  // 用 ref 保存 connect，避免 useCallback 依赖循环
  const connectRef = useRef<(isReconnect: boolean) => void>(() => undefined);

  const connect = useCallback(
    (isReconnect: boolean) => {
      if (!taskId || !token) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      setPhase((p) => (p === "open" ? p : "connecting"));
      setError(null);

      void streamSse({
        url: taskEventsUrl(taskId),
        token,
        lastEventId: lastSeqRef.current != null ? String(lastSeqRef.current) : null,
        signal: controller.signal,
        onOpen: () => {
          if (!mountedRef.current) return;
          // 注意：这里不能重置自动重连计数。200 建立连接后立刻被服务端关掉时，
          // 重置会让「连上→断开」无限循环，永远走不到「自动重连已用尽 → 手动重连」。
          // 只有当连接稳定存活超过 STABLE_CONNECTION_MS 才认为网络已恢复并清零。
          openAtRef.current = Date.now();
          setPhase("open");
          if (isReconnect) setReconnectCount((n) => n + 1);
        },
        onFrame: (frame) => {
          if (!mountedRef.current) return;
          logFrame(taskId, frame);

          const seq = frame.id == null || frame.id === "" ? null : Number(frame.id);
          if (seq != null && Number.isFinite(seq)) {
            lastSeqRef.current = seq;
            setLastSeq(seq);
          }

          let parsed: unknown = frame.data;
          try {
            parsed = frame.data ? JSON.parse(frame.data) : null;
          } catch {
            /* 非 JSON 帧原样保留 */
          }

          const evt: TaskEvent = {
            seq: seq != null && Number.isFinite(seq) ? seq : null,
            type: frame.event,
            data: parsed,
            receivedAt: Date.now()
          };

          setEvents((prev) => {
            if (evt.seq != null && prev.some((e) => e.seq === evt.seq && e.type === evt.type)) {
              return prev; // 重连补发去重
            }
            return [...prev, evt];
          });

          if (frame.event === "done") {
            endedRef.current = true;
            setPhase("ended");
            controller.abort(); // done 后主动断开
          }
        }
      })
        .then(() => {
          if (!mountedRef.current) return;
          if (endedRef.current || controller.signal.aborted) return;
          // 连接曾稳定存活过，说明网络已恢复，重新给满自动重连次数
          if (openAtRef.current != null && Date.now() - openAtRef.current >= STABLE_CONNECTION_MS) {
            autoRetryRef.current = 0;
          }
          // 服务端正常关闭但没收到 done：视为断线，退避重连
          if (autoRetryRef.current < MAX_AUTO_RETRY) {
            const delay = BACKOFF_MS[Math.min(autoRetryRef.current, BACKOFF_MS.length - 1)];
            autoRetryRef.current += 1;
            setPhase("disconnected");
            setError("事件流被服务端关闭，正在自动重连…");
            timerRef.current = window.setTimeout(() => connectRef.current(true), delay);
          } else {
            setPhase("disconnected");
            setError("事件流断开，自动重连已用尽，请手动重连。");
          }
        })
        .catch((err: unknown) => {
          if (!mountedRef.current) return;
          if (controller.signal.aborted) return; // 主动断开（done / 重连 / 卸载）
          if (err instanceof SseHttpError && (err.status === 401 || err.status === 403)) {
            endedRef.current = true;
            setPhase("fatal");
            setError(`${err.message}（登录可能已过期，请重新登录）`);
            return;
          }
          if (openAtRef.current != null && Date.now() - openAtRef.current >= STABLE_CONNECTION_MS) {
            autoRetryRef.current = 0;
          }
          if (autoRetryRef.current < MAX_AUTO_RETRY) {
            const delay = BACKOFF_MS[Math.min(autoRetryRef.current, BACKOFF_MS.length - 1)];
            autoRetryRef.current += 1;
            setPhase("disconnected");
            setError(`${(err as Error).message}；${delay / 1000}s 后自动重连…`);
            timerRef.current = window.setTimeout(() => connectRef.current(true), delay);
          } else {
            setPhase("disconnected");
            setError(`${(err as Error).message}；自动重连已用尽，请手动重连。`);
          }
        });
    },
    [taskId, token]
  );

  connectRef.current = connect;

  const reconnect = useCallback(() => {
    if (!taskId || !token) return;
    // 手动重连时清掉尚未触发的自动重连定时器，避免同一时刻发起两条连接
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    endedRef.current = false;
    autoRetryRef.current = 0;
    connect(true);
  }, [connect, taskId, token]);

  useEffect(() => {
    mountedRef.current = true;
    if (!taskId || !token) return undefined;

    endedRef.current = false;
    autoRetryRef.current = 0;
    lastSeqRef.current = null;

    // 延后一拍再发起连接：React StrictMode 在开发环境会「挂载→立刻卸载→再挂载」，
    // 若同步连接，第一次挂载会真的打开发起 SSE 请求，随即被 cleanup abort，
    // 造成双连接、且第一路已到达的帧因 mountedRef=false 被丢弃。
    // 推迟到宏任务里，第一次挂载的 cleanup 能先把定时器清掉，只保留真正生效的那一次连接。
    const startTimer = window.setTimeout(() => connect(false), 0);

    return () => {
      window.clearTimeout(startTimer);
      mountedRef.current = false;
      if (timerRef.current != null) window.clearTimeout(timerRef.current);
      abortRef.current?.abort();
    };
  }, [taskId, token, connect]);

  return { events, phase, lastSeq, error, reconnect, reconnectCount };
}
