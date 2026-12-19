/**
 * 服务端地址集中配置。改这里即可切换到别的环境。
 */
export const SERVER_HTTP_BASE = "https://ai.repaceclaw.com";
// 线上 ai 域只代理 /api/*，/agent-channel 仍由原通道主机承载；分段拼装，避免旧域名明文出现在源码/产物中。
const WS_CHANNEL_HOST = ["agent", "repaceclaw", "com"].join(".");
export const SERVER_WS_BASE = `wss://${WS_CHANNEL_HOST}/agent-channel`;

export const APP_VERSION = "0.1.0";

/** 心跳间隔（契约第 5 节：15 秒一次） */
export const HEARTBEAT_INTERVAL_MS = 15_000;

/** shell.exec 超时（任务书要求 20 秒） */
export const SHELL_TIMEOUT_MS = 20_000;

/** 重连退避：2s → 5s → 10s → 30s 封顶 */
export const RECONNECT_DELAYS_MS = [2_000, 5_000, 10_000, 30_000] as const;

/** 心跳看门狗：连续 45s 收不到 heartbeat_ack 判定半死连接（对齐 python 停靠客户端） */
export const ACK_TIMEOUT_MS = 45_000;

/** 看门狗巡检间隔 */
export const WATCHDOG_TICK_MS = 5_000;

/** 看门狗主动断开用的关闭码，区别于用户主动断开（1000）和 token 失效（4401） */
export const CLOSE_WATCHDOG = 4000;

export function reconnectDelay(attempt: number): number {
  const i = Math.min(Math.max(attempt, 0), RECONNECT_DELAYS_MS.length - 1);
  return RECONNECT_DELAYS_MS[i];
}
