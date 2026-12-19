import { invoke } from "@tauri-apps/api/core";
import {
  ACK_TIMEOUT_MS,
  CLOSE_WATCHDOG,
  HEARTBEAT_INTERVAL_MS,
  SERVER_WS_BASE,
  WATCHDOG_TICK_MS,
  reconnectDelay,
} from "./config";
import { executeTool, type ToolResult } from "./executor";

export type ConnState =
  | "idle"
  | "connecting"
  | "online"
  | "reconnecting"
  | "token_invalid"
  | "stopped"
  | "error";

export interface ToolCallMessage {
  type: "tool_call";
  msg_id: string;
  tool: string;
  args?: Record<string, unknown>;
  timeout_ms?: number;
}

export interface ToolResultMessage {
  type: "tool_result";
  msg_id: string;
  status: "ok" | "error" | "canceled";
  data: Record<string, unknown>;
  elapsed_ms: number;
}

export interface ChannelCallbacks {
  onState: (state: ConnState, detail?: string) => void;
  onRegistered: (deviceId: string, heartbeatInterval: number) => void;
  /** taskId：客户端任务标识（服务端 tool_call 帧不带 task_id，取队列空闲后第一步的 msg_id） */
  onToolCall: (msg: ToolCallMessage, taskId: string) => void;
  onToolResult: (msg: ToolResultMessage) => void;
  onHeartbeatAck: (ts: string) => void;
  onLog: (level: "info" | "ok" | "warn" | "error", message: string) => void;
}

const CLOSE_TOKEN_INVALID = 4401;

/**
 * 任务归并窗口：服务端是一步执行完才下发下一步，两步之间的静默通常只有几十毫秒。
 * 计时器只在「队列空闲」时生效（收到下一步或某步执行完都会重置），
 * 静默超过这个窗口就认为该任务已结束并清理取消标志，避免取消影响到下一条任务。
 */
const TASK_IDLE_MS = 3_000;

export class AgentChannel {
  private ws: WebSocket | null = null;
  private heartbeatTimer: number | null = null;
  private watchdogTimer: number | null = null;
  private reconnectTimer: number | null = null;
  /** 最近一次收到 heartbeat_ack / registered 的时刻（看门狗输入） */
  private lastAckAt = 0;
  private attempt = 0;
  private stoppedByUser = false;
  private tokenInvalid = false;
  private queue: Promise<void> = Promise.resolve();
  /** 当前客户端任务标识：一段连续下发的第一步的 msg_id，静默超过 TASK_IDLE_MS 后清空 */
  private taskId: string | null = null;
  /** 任务空闲计时器 */
  private taskIdleTimer: number | null = null;
  /** 当前任务的在途/排队步数：>0 时不启动静默计时，避免长步骤跑到一半就把取消标志清掉 */
  private taskInFlight = 0;
  private cb: ChannelCallbacks;
  private token = "";
  /** 连接/任务代际：start/stop 时递增，使旧连接的回调与已入队步骤全部失效 */
  private epoch = 0;

  constructor(cb: ChannelCallbacks) {
    this.cb = cb;
  }

  get isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  /** 彻底销毁当前 socket：摘掉全部回调、关连接、清三类定时器，避免旧连接残留触发重连或重复执行帧 */
  private teardownSocket(reason: string) {
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.stopWatchdog();
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    this.cb.onLog("info", `主动关闭连接：${reason}`);
    try {
      ws.close(1000, "client teardown");
    } catch {
      /* ignore */
    }
  }

  /** 收掉当前任务作用域：作废旧队列，先 cancel_task（置位并杀进程树），稍后再 task_end 清理取消表 */
  private resetTask(reason: string) {
    this.epoch += 1;
    if (this.taskIdleTimer !== null) {
      window.clearTimeout(this.taskIdleTimer);
      this.taskIdleTimer = null;
    }
    const id = this.taskId;
    this.taskId = null;
    this.taskInFlight = 0;
    if (!id) return;
    this.cb.onLog("info", `[task] ${reason}：取消任务 task_id=${id} 并清空排队步骤`);
    void invoke("cancel_task", { taskId: id }).catch(() => undefined);
    // 给在途 run_shell 一个轮询窗口读到取消标志，再删取消表项
    window.setTimeout(() => {
      void invoke("task_end", { taskId: id }).catch(() => undefined);
    }, 800);
  }

  /** 手动连接 / 手动重连共用入口：若已有连接/任务先彻底销毁，绝不并存两条 socket */
  start(deviceToken: string) {
    this.token = deviceToken;
    this.stoppedByUser = false;
    this.tokenInvalid = false;
    this.attempt = 0;
    this.lastAckAt = Date.now();
    this.clearReconnectTimer();
    if (this.ws) this.cb.onLog("info", "[ws] 重新连接：先销毁旧连接");
    this.teardownSocket("重新连接");
    this.resetTask("重新连接");
    this.open("manual");
  }

  stop(reason = "用户主动断开") {
    this.stoppedByUser = true;
    // 先取消当前任务（cancel_task 会在 Rust 侧置位并杀进程树），再作废旧队列、销毁连接
    this.resetTask(reason);
    this.teardownSocket(reason);
    this.setState("stopped", reason);
  }

  private setState(state: ConnState, detail?: string) {
    this.cb.onState(state, detail);
  }

  private open(kind: "manual" | "auto") {
    if (this.tokenInvalid) return;
    this.setState(kind === "manual" ? "connecting" : "reconnecting", kind === "manual" ? "正在连接" : `第 ${this.attempt} 次重连`);
    const url = `${SERVER_WS_BASE}?token=${encodeURIComponent(this.token)}`;
    this.cb.onLog("info", `[ws] 连接 ${SERVER_WS_BASE}?token=*** (${kind === "manual" ? "手动" : "自动重连"})`);

    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      this.cb.onLog("error", `[ws] 创建连接失败：${String(err)}`);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.cb.onLog("ok", "[ws] 连接已打开，等待 registered");
      // 以打开时刻作为看门狗基线，避免刚连上就误判
      this.lastAckAt = Date.now();
      this.startHeartbeat();
      this.startWatchdog();
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      void this.handleFrame(String(ev.data));
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      // 浏览器不暴露错误细节，onclose 会带着 code 到来
      this.cb.onLog("warn", "[ws] 连接出错（onerror）");
    };

    ws.onclose = (ev) => {
      // 只有当前 socket 的关闭才允许触发清理/重连；被 start/stop 替换掉的旧 socket 一律忽略
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopHeartbeat();
      this.stopWatchdog();

      this.cb.onLog(
        ev.code === CLOSE_TOKEN_INVALID ? "error" : "warn",
        `[ws] 连接关闭 code=${ev.code} reason=${ev.reason || "(空)"} wasClean=${ev.wasClean}`
      );

      if (ev.code === CLOSE_TOKEN_INVALID) {
        this.tokenInvalid = true;
        this.setState("token_invalid", "device_token 无效（4401），已停止重连");
        return;
      }
      if (this.stoppedByUser) {
        this.setState("stopped");
        return;
      }
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect() {
    if (this.stoppedByUser || this.tokenInvalid) return;
    const delay = reconnectDelay(this.attempt);
    const next = this.attempt + 1;
    this.cb.onLog("warn", `[ws] ${delay / 1000}s 后重连（第 ${next} 次）`);
    this.setState("reconnecting", `${delay / 1000}s 后重连`);
    this.attempt = next;
    this.clearReconnectTimer();
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stoppedByUser || this.tokenInvalid) return;
      this.open("auto");
    }, delay);
  }

  private clearReconnectTimer() {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = window.setInterval(() => {
      if (!this.isOpen) return;
      const ts = Date.now() / 1000;
      this.send({ type: "heartbeat", ts });
      this.cb.onLog("info", `[hb] heartbeat ts=${ts.toFixed(3)} 距上次 ack ${this.ackIdleSeconds()}s`);
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat() {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /**
   * 心跳看门狗（对齐 python 停靠客户端的三任务架构）：
   * 浏览器端无法像 asyncio 那样并行跑 receiver/heartbeat/watchdog 三个协程，
   * 但接收回调 onmessage 与定时器天然并发，这里把它们当作 receiver + watchdog 两个独立执行流。
   * 连续 ACK_TIMEOUT_MS 收不到 heartbeat_ack 即判定「连接已死但 socket 没关」，
   * 主动 close(4000)，由 onclose 走退避重连。
   */
  private startWatchdog() {
    this.stopWatchdog();
    this.watchdogTimer = window.setInterval(() => {
      if (this.tokenInvalid || this.stoppedByUser) return;
      const idleMs = Date.now() - this.lastAckAt;
      if (idleMs <= ACK_TIMEOUT_MS) return;
      const idleSec = Math.round(idleMs / 1000);
      this.cb.onLog(
        "warn",
        `[watchdog] 已 ${idleSec}s 未收到 heartbeat_ack（阈值 ${ACK_TIMEOUT_MS / 1000}s），强制断开并重连`
      );
      this.cb.onState("reconnecting", `看门狗：${idleSec}s 无 ack`);
      const ws = this.ws;
      this.ws = null;
      this.stopWatchdog();
      if (ws) {
        try {
          ws.close(CLOSE_WATCHDOG, "heartbeat timeout");
        } catch {
          /* 关不掉也让 onclose/重连兜底 */
        }
      }
      this.scheduleReconnect();
    }, WATCHDOG_TICK_MS);
  }

  private stopWatchdog() {
    if (this.watchdogTimer !== null) {
      window.clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private ackIdleSeconds(): number {
    if (!this.lastAckAt) return 0;
    return Math.round((Date.now() - this.lastAckAt) / 1000);
  }

  private send(payload: unknown) {
    if (!this.isOpen || !this.ws) {
      this.cb.onLog("warn", `[ws] 发送失败，连接未就绪：${JSON.stringify(payload).slice(0, 120)}`);
      return false;
    }
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch (err) {
      this.cb.onLog("warn", `[ws] 发送异常：${String(err)}`);
      return false;
    }
  }

  private async handleFrame(raw: string) {
    this.cb.onLog("info", `[recv] ${raw.length > 600 ? `${raw.slice(0, 600)}…` : raw}`);
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      this.cb.onLog("warn", "[recv] 非 JSON 帧，已忽略");
      return;
    }

    switch (msg.type) {
      case "registered": {
        const deviceId = String(msg.device_id ?? "");
        const hb = Number(msg.heartbeat_interval ?? 15);
        // 握手成功才清零退避计数
        this.attempt = 0;
        this.lastAckAt = Date.now();
        this.setState("online");
        this.cb.onRegistered(deviceId, hb);
        this.cb.onLog("ok", `[ws] 已注册 device_id=${deviceId} heartbeat_interval=${hb}s`);
        return;
      }
      case "heartbeat_ack": {
        this.lastAckAt = Date.now();
        this.cb.onHeartbeatAck(String(msg.ts ?? ""));
        return;
      }
      case "tool_call": {
        const call = msg as unknown as ToolCallMessage;
        // 服务端是「一步执行完才下发下一步」，所以不能按队列排空来判任务结束；
        // 用「连续下发」来归并：距上一步超过 TASK_IDLE_MS 才算新任务，任务标识取该任务第一步的 msg_id。
        if (this.taskId === null) {
          this.taskId = call.msg_id;
          invoke("task_begin", { taskId: this.taskId }).catch((err) =>
            this.cb.onLog("warn", `[task_begin] 登记取消标志失败：${String(err)}`)
          );
          this.cb.onLog("info", `[task] 新任务 task_id=${this.taskId}（客户端任务标识）`);
        }
        const taskId = this.taskId;
        this.taskInFlight += 1;
        this.clearTaskIdleTimer();
        this.cb.onToolCall(call, taskId);
        this.cb.onLog("ok", `[tool_call] msg_id=${call.msg_id} tool=${call.tool} args=${JSON.stringify(call.args ?? {})}`);
        // 串行执行，避免多条 shell 相互干扰；入队时记住代际，stop/start 后排队步骤直接作废
        const epoch = this.epoch;
        this.queue = this.queue
          .then(() => {
            if (this.stoppedByUser || epoch !== this.epoch) {
              this.reportSkipped(call, taskId, "stopped", epoch);
              return;
            }
            return this.runToolCall(call, taskId, epoch);
          })
          .catch((err) => {
            if (epoch === this.epoch) this.taskInFlight = Math.max(0, this.taskInFlight - 1);
            this.cb.onLog("error", `[queue] 执行队列出错：${String(err)}`);
          });
        return;
      }
      default:
        this.cb.onLog("info", `[recv] 未处理的类型 ${String(msg.type)}`);
    }
  }

  /** stop/start 作废的排队步骤：不再调 Rust 命令，只回一条 canceled 结果并释放计数 */
  private reportSkipped(call: ToolCallMessage, taskId: string, reason: string, epoch: number) {
    const payload: ToolResultMessage = {
      type: "tool_result",
      msg_id: call.msg_id,
      status: "canceled",
      data: { canceled: true, reason, skipped_tool: call.tool },
      elapsed_ms: 0,
    };
    this.cb.onLog("warn", `[cancel] msg_id=${call.msg_id} tool=${call.tool} 排队步骤已作废（${reason}），不执行`);
    // 已被 stop/start 作废的代际不再发送结果，只释放对应代际的在途计数
    if (epoch === this.epoch) {
      this.cb.onToolResult(payload);
      this.taskInFlight = Math.max(0, this.taskInFlight - 1);
      if (this.taskInFlight === 0 && !this.stoppedByUser && this.taskId === taskId) {
        this.touchTaskIdle(taskId);
      }
    }
  }

  private async runToolCall(call: ToolCallMessage, taskId: string, epoch: number) {
    let result: ToolResult;
    let canceled = false;
    try {
      // 执行前先查该任务有没有被叫停：已取消/已断开就跳过这一步，不再调 Rust 命令
      if (this.stoppedByUser || epoch !== this.epoch) {
        canceled = true;
      } else {
        try {
          canceled = await invoke<boolean>("task_canceled", { taskId });
        } catch (err) {
          this.cb.onLog("warn", `[task_canceled] 读取取消标志失败，按未取消处理：${String(err)}`);
        }
      }
      if (canceled || this.stoppedByUser || epoch !== this.epoch) {
        result = {
          status: "canceled",
          data: { canceled: true, reason: this.stoppedByUser ? "stopped" : "task_canceled", skipped_tool: call.tool },
          elapsed_ms: 0,
        };
        this.cb.onLog("warn", `[cancel] msg_id=${call.msg_id} tool=${call.tool} 已被取消，跳过执行`);
      } else {
        try {
          result = await executeTool(call.tool, call.args, taskId);
        } catch (err) {
          result = { status: "error", data: { error: String(err) }, elapsed_ms: 0 };
        }
      }
      const payload: ToolResultMessage = {
        type: "tool_result",
        msg_id: call.msg_id,
        status: result.status,
        data: result.data,
        elapsed_ms: result.elapsed_ms,
      };
      const ok = this.send(payload);
      this.cb.onToolResult(payload);
      this.cb.onLog(
        ok ? "ok" : "error",
        `[tool_result] msg_id=${payload.msg_id} status=${payload.status} elapsed_ms=${payload.elapsed_ms} sent=${ok}${
          payload.status === "canceled" ? ` data=${JSON.stringify(payload.data)}` : ""
        }`
      );
    } finally {
      // try/finally 保证任何异常/取消路径都会释放计数；已被 stop/start 作废的代际不碰新任务的计数
      if (epoch === this.epoch) {
        this.taskInFlight = Math.max(0, this.taskInFlight - 1);
        if (this.taskInFlight === 0 && !this.stoppedByUser && this.taskId === taskId) {
          this.touchTaskIdle(taskId);
        }
      }
    }
  }

  private clearTaskIdleTimer() {
    if (this.taskIdleTimer !== null) {
      window.clearTimeout(this.taskIdleTimer);
      this.taskIdleTimer = null;
    }
  }

  /** 队列真空时起「静默计时」；超过 TASK_IDLE_MS 没有新步骤就清理取消标志 */
  private touchTaskIdle(taskId: string) {
    this.clearTaskIdleTimer();
    this.taskIdleTimer = window.setTimeout(() => {
      this.taskIdleTimer = null;
      void this.endTask(taskId);
    }, TASK_IDLE_MS);
  }

  private async endTask(taskId: string) {
    if (this.taskId !== taskId) return;
    this.taskId = null;
    this.taskInFlight = 0;
    try {
      const wasCanceled = await invoke<boolean>("task_end", { taskId });
      this.cb.onLog("info", `[task] 任务结束 task_id=${taskId} canceled=${wasCanceled}`);
    } catch (err) {
      this.cb.onLog("warn", `[task_end] 清理取消标志失败：${String(err)}`);
    }
  }
}
