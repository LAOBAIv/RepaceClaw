/**
 * 轻量 SSE 客户端：fetch + ReadableStream 手动解析 text/event-stream。
 *
 * 为什么不用浏览器原生 EventSource：
 * 1) 契约要求 `Authorization: Bearer <token>`，EventSource 无法设置自定义请求头；
 *    `?token=` 这种方式契约未定义（服务端实际也不校验），把 JWT 放进 URL 会落进
 *    浏览器历史、代理日志、Referer，安全上不可接受。
 * 2) 断线续传要求发 `Last-Event-ID` 请求头，EventSource 只能在浏览器内部自动续传，
 *    无法用我们记录的 seq 显式指定。
 * 因此这里用 fetch 流式读取，自己按 SSE 帧格式解析 `id:` / `event:` / `data:`，
 * 并把最后一条 `id` 交给调用方，重连时作为 Last-Event-ID 头带上。
 *
 * 帧格式细节遵循 W3C EventSource 规范：空行分发、`:` 开头为注释（keepalive）、
 * 多行 data 以 \n 拼接、字段值前允许一个空格。
 */

export interface SseFrame {
  id: string | null;
  event: string;
  data: string;
}

export interface SseStreamOptions {
  url: string;
  token: string | null;
  /** 断线续传用的 seq；有值时以 Last-Event-ID 头发送 */
  lastEventId?: string | null;
  signal?: AbortSignal;
  onOpen?: () => void;
  onFrame: (frame: SseFrame) => void;
}

export class SseHttpError extends Error {
  readonly status: number;
  constructor(status: number, body: string) {
    super(`SSE 连接失败：HTTP ${status}${body ? ` ${body.slice(0, 200)}` : ""}`);
    this.name = "SseHttpError";
    this.status = status;
  }
}

/** 读取直到流结束或被 abort；正常结束 resolve，网络/HTTP 异常 reject */
export async function streamSse(options: SseStreamOptions): Promise<void> {
  const headers: Record<string, string> = {
    Accept: "text/event-stream",
    "Cache-Control": "no-cache"
  };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.lastEventId != null && options.lastEventId !== "") {
    headers["Last-Event-ID"] = options.lastEventId;
  }

  const res = await fetch(options.url, {
    method: "GET",
    headers,
    signal: options.signal,
    cache: "no-store"
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new SseHttpError(res.status, body);
  }
  if (!res.body) {
    throw new Error("当前浏览器不支持 ReadableStream，无法读取事件流");
  }

  options.onOpen?.();

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let pendingId: string | null = null;
  let eventName = "";
  let dataLines: string[] = [];

  const dispatch = () => {
    if (dataLines.length === 0 && eventName === "") {
      pendingId = null;
      return;
    }
    const frame: SseFrame = {
      id: pendingId,
      event: eventName || "message",
      data: dataLines.join("\n")
    };
    eventName = "";
    dataLines = [];
    options.onFrame(frame);
  };

  const handleLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      dispatch();
      return;
    }
    if (line.startsWith(":")) return; // keepalive 注释帧

    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    switch (field) {
      case "id":
        pendingId = value;
        break;
      case "event":
        eventName = value;
        break;
      case "data":
        dataLines.push(value);
        break;
      default:
        break; // retry 等字段 M1 不使用
    }
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        handleLine(line);
        idx = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      handleLine(buffer);
      dispatch();
    }
  } finally {
    reader.releaseLock();
    try {
      await res.body?.cancel();
    } catch {
      /* 已关闭则忽略 */
    }
  }
}
