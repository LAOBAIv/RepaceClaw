// AI 会话链路：对话走模型流式回答，执行才派设备任务
// 只依赖 fetch + ReadableStream，不用 EventSource（要带 Authorization 头）

import { ApiError, API_PREFIX, getToken } from "./api";
import { timeValue } from "./util";
import type { ReasoningEffort } from "./types";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "task";
  content: string;
  model?: string | null;
  agent_id?: string | null;
  created_at: string;
  /** role=task 时指向设备任务 */
  taskId?: string | null;
  status?: string | null;
}

export interface ChatMeta {
  session_id?: string;
  message_id?: string;
  agent_id?: string;
  model?: string;
}

export interface ChatDone {
  finish_reason?: string;
  tokens_out?: number;
}

export interface ChatErrorFrame {
  code?: string;
  message?: string;
}

export interface ChatHandlers {
  onMeta?: (meta: ChatMeta) => void;
  onDelta?: (text: string) => void;
  onDone?: (done: ChatDone) => void;
  onError?: (err: ChatErrorFrame) => void;
}

export interface ChatPayload {
  session_id: string;
  content: string;
  model?: string;
  agent_id?: string;
  /** 选中的目标设备；直连对话或空值时不传 */
  device_id?: string;
  /** 推理强度：low / medium / high（待服务端支持，前端先按规范携带） */
  reasoning_effort?: ReasoningEffort;
  /** 关联文件 data id（服务器校验会话归属后注入文件内容，跨会话返回 409） */
  file_ids?: string[];
  /** 会话选中的插件（当前仅 wecom） */
  plugin_ids?: string[];
}

function authHeaders(json: boolean): Headers {
  const headers = new Headers();
  headers.set("Accept", "text/event-stream");
  if (json) headers.set("Content-Type", "application/json");
  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return headers;
}

async function detailOf(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  if (!text) return res.statusText || "请求失败";
  try {
    const body = JSON.parse(text) as {
      detail?: unknown;
      message?: unknown;
      error?: { message?: unknown; detail?: unknown };
    };
    const cand =
      body.detail ??
      (typeof body.error?.message === "string" ? body.error.message : undefined) ??
      (typeof body.error?.detail === "string" ? body.error.detail : undefined) ??
      body.message;
    if (typeof cand === "string") return cand;
    if (cand != null) return JSON.stringify(cand);
  } catch {
    /* 非 JSON 原样截断 */
  }
  return text.slice(0, 200);
}

/** 把一段 SSE 文本切成帧（event + data） */
function parseBlock(block: string): { event: string; data: string } | null {
  let event = "message";
  const dataLines: string[] = [];
  for (const rawLine of block.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
  }
  if (!dataLines.length) return null;
  return { event, data: dataLines.join("\n") };
}

function dispatch(frame: { event: string; data: string }, handlers: ChatHandlers): void {
  if (frame.data === "[DONE]") {
    handlers.onDone?.({});
    return;
  }
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(frame.data) as Record<string, unknown>;
  } catch {
    // 纯文本 data 也当增量用，避免服务端简写时丢字
    if (frame.event === "delta" || frame.event === "message") handlers.onDelta?.(frame.data);
    return;
  }

  const type = String(payload.type ?? frame.event);
  switch (type) {
    case "meta":
      handlers.onMeta?.(payload as ChatMeta);
      break;
    case "delta": {
      const text = payload.delta ?? payload.text ?? payload.content;
      if (typeof text === "string" && text) handlers.onDelta?.(text);
      break;
    }
    case "done":
      handlers.onDone?.(payload as ChatDone);
      break;
    case "error":
      handlers.onError?.({
        code: typeof payload.code === "string" ? payload.code : undefined,
        message: typeof payload.message === "string" ? payload.message : frame.data.slice(0, 200)
      });
      break;
    default:
      // 兼容 OpenAI 风格：choices[0].delta.content
      {
        const choices = payload.choices as { delta?: { content?: string } }[] | undefined;
        const piece = choices?.[0]?.delta?.content;
        if (typeof piece === "string" && piece) handlers.onDelta?.(piece);
      }
      break;
  }
}

/** 判断异常是否来自主动 abort（兼容浏览器差异：AbortError / signal.aborted / 常见英文文案） */
export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown };
  if (e.name === "AbortError" || e.code === 20) return true;
  const msg = typeof e.message === "string" ? e.message.toLowerCase() : "";
  return msg.includes("fetch is aborted") || msg.includes("the user aborted") || msg.includes("signal is aborted");
}

/** POST /api/v1/chat，按 meta / delta / done / error 四种帧回调 */
export async function streamChat(
  payload: ChatPayload,
  handlers: ChatHandlers,
  signal?: AbortSignal
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${API_PREFIX}/chat`, {
      method: "POST",
      headers: authHeaders(true),
      body: JSON.stringify(payload),
      signal
    });
  } catch (err) {
    if (isAbortError(err, signal)) return;
    throw new ApiError(0, `网络请求失败：${(err as Error).message}`);
  }

  if (!res.ok) throw new ApiError(res.status, await detailOf(res));
  if (!res.body) throw new ApiError(res.status, "响应没有可读流");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut = buffer.search(/\n\n|\r\n\r\n/);
      while (cut !== -1) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + (buffer.startsWith("\r\n\r\n", cut) ? 4 : 2));
        const frame = parseBlock(block);
        if (frame) dispatch(frame, handlers);
        cut = buffer.search(/\n\n|\r\n\r\n/);
      }
    }
    const tail = parseBlock(buffer);
    if (tail) dispatch(tail, handlers);
  } catch (err) {
    // 读流阶段被 AbortController 中断：不把英文底层错误抛给上层，直接按中断正常收尾
    if (isAbortError(err, signal)) return;
    throw err;
  } finally {
    reader.releaseLock();
  }
}

interface MessageListResponse {
  messages: ChatMessage[];
}

/** GET /api/v1/chat/messages?session_id=，按 created_at 升序
 *  since 为增量游标（最后一条 message_id）；服务端不支持 since 时自动退回全量，
 *  去重统一按 message_id（禁止按文本去重）。 */
export async function listMessages(
  sessionId: string,
  signal?: AbortSignal,
  since?: string
): Promise<ChatMessage[]> {
  const qs = new URLSearchParams({ session_id: sessionId });
  if (since) qs.set("since", since);
  const headers = authHeaders(false);
  headers.set("Accept", "application/json");
  let res: Response;
  try {
    res = await fetch(`${API_PREFIX}/chat/messages?${qs.toString()}`, { headers, signal });
  } catch (err) {
    throw new ApiError(0, `网络请求失败：${(err as Error).message}`);
  }
  if (!res.ok) {
    // since 参数未上线（400/404/501）时退回全量拉取
    if (since && [400, 404, 501].includes(res.status)) return listMessages(sessionId, signal);
    throw new ApiError(res.status, await detailOf(res));
  }
  const body = (await res.json()) as MessageListResponse | ChatMessage[];
  const list = Array.isArray(body) ? body : body.messages ?? [];
  return list
    // 服务端字段为 message_id，统一归一成 id（去重键）
    .map((m) => {
      const raw = m as ChatMessage & { message_id?: string };
      return { ...raw, id: raw.id || raw.message_id || "" };
    })
    .filter((m) => m && m.id && m.role)
    .slice()
    // created_at 有 +0800 / Z 两种写法，按真实时间排，不按字符串排
    .sort((a, b) => timeValue(a.created_at) - timeValue(b.created_at));
}

/** 接口没就绪（404/501/500/403）统一判定，用于红色标注 */
export function chatNotReady(err: unknown): { endpoint: string; status: number; message: string } | null {
  if (err instanceof ApiError && [403, 404, 500, 501].includes(err.status)) {
    return { endpoint: `${API_PREFIX}/chat`, status: err.status, message: err.detail || err.message };
  }
  return null;
}

export const CHAT_ENDPOINT = `${API_PREFIX}/chat`;
export const MESSAGES_ENDPOINT = `${API_PREFIX}/chat/messages`;
