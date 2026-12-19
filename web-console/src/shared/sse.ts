import { getToken, taskEventsPath } from "./api";
import type { SseFrame } from "./types";

/**
 * 读任务事件流。
 * 用 fetch + ReadableStream（不是 EventSource，可以带 Authorization 头）手工解析 text/event-stream。
 * 收到 done 立即取消读取并返回（服务端会继续 keepalive，不主动关）。
 */
export async function streamTaskEvents(
  taskId: string,
  opts: {
    signal?: AbortSignal;
    onFrame: (frame: SseFrame) => void;
  }
): Promise<void> {
  const token = getToken();
  const headers: Record<string, string> = { Accept: "text/event-stream" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(taskEventsPath(taskId), {
    method: "GET",
    headers,
    signal: opts.signal,
    cache: "no-store"
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`事件流打不开：HTTP ${res.status}${text ? ` · ${text.slice(0, 200)}` : ""}`);
  }
  if (!res.body) throw new Error("事件流无响应体（浏览器不支持 ReadableStream？）");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = findBoundary(buffer);
      while (boundary >= 0) {
        const chunk = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + (buffer.startsWith("\r\n\r\n", boundary) ? 4 : 2));
        const frame = parseFrame(chunk);
        if (frame) {
          opts.onFrame(frame);
          if (frame.event === "done") {
            await reader.cancel().catch(() => undefined);
            return;
          }
        }
        boundary = findBoundary(buffer);
      }
    }
    // 流自然结束，把残留的最后一段也尝试解析
    const tail = parseFrame(buffer);
    if (tail) opts.onFrame(tail);
  } finally {
    reader.releaseLock();
  }
}

function findBoundary(buf: string): number {
  const a = buf.indexOf("\n\n");
  const b = buf.indexOf("\r\n\r\n");
  if (a < 0) return b;
  if (b < 0) return a;
  return Math.min(a, b);
}

function parseFrame(chunk: string): SseFrame | null {
  let id: number | null = null;
  let event = "message";
  const dataLines: string[] = [];

  for (const rawLine of chunk.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(":")) continue;
    const colon = rawLine.indexOf(":");
    const field = colon < 0 ? rawLine : rawLine.slice(0, colon);
    let value = colon < 0 ? "" : rawLine.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "id") {
      const n = Number(value);
      id = Number.isFinite(n) ? n : null;
    } else if (field === "event") {
      event = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }

  if (!dataLines.length && event === "message") return null;
  return { id, event, data: dataLines.join("\n") };
}
