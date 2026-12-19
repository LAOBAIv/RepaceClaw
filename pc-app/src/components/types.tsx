/**
 * 共享类型。界面与数据口径都从这里出，避免各组件各写一套字段。
 * DeviceInfo 直接复用 lib/api.ts 的返回结构，不另造设备模型。
 */
import type { DeviceInfo } from "../lib/api";

export type { DeviceInfo };

export type LogLevel = "info" | "ok" | "warn" | "error";

export interface LogEntry {
  id: number;
  at: string;
  level: LogLevel;
  message: string;
}

export type StepState = "done" | "running" | "fail";

export interface TaskStep {
  label: string;
  state: StepState;
  note?: string;
}

/** running = 进行中；ok/error/canceled/done 都归「已完成」（done 用于没有任务记录的本地会话） */
export type TaskStatus = "running" | "ok" | "error" | "canceled" | "done";

export interface TaskItem {
  id: string;
  /** 客户端任务标识（同一条任务的多步共用；服务端帧里没有 task_id，取该任务第一步的 msg_id） */
  runId: string;
  tool: string;
  title: string;
  /** 会话状态（对应需求基线 status）：running = 进行中，其余 = 已完成 */
  status: TaskStatus;
  /** 父会话 id：null 表示主会话；否则指向主会话，最多两级（对应后端 parent_id） */
  parentId: string | null;
  /** 会话绑定的资料目录 id（对应后端 workspace_id）；子会话不单独持有，读取时继承父会话 */
  workspaceId: string;
  startedAt: number;
  elapsedMs?: number;
  args: string;
  output: string;
  steps: TaskStep[];
  /** 最近一次下发给本会话的任务 id（客户端记录，重试时按会话重发，不串到别的会话） */
  lastTaskId?: string;
  /** 最近一次下发给本会话的原始 instruction（重试时原样重发） */
  lastInstruction?: string;
  /** Agent 身份：服务端暂未下发，界面按「默认助手」兜底（四端对齐清单 §二） */
  agentId?: string;
  agentName?: string;
  /** 服务端 is_system=1 的系统会话（如 casual 随手问）：只在上方导航出现，不进会话列表 */
  isSystem?: boolean;
  /** 服务端 pinned：置顶分类（pinned=true 且未归档） */
  pinned?: boolean;
  /** 服务端 archived：归档优先于置顶与进行中 */
  archived?: boolean;
  /** 服务端 updated_at：三分类组内按此倒序（缺失时回落到 startedAt） */
  updatedAt?: string;
}

/** 会话气泡（主区只渲染对话，不再渲染任务时间线） */
export interface ChatMsg {
  id: number;
  role: "user" | "ai";
  text: string;
  at: number;
  /** 服务端 message_id：多端同步按它去重，重复轮询不会产生重复气泡 */
  mid?: string;
  /** 本端自己发的：只有它才强制回底，另一端发来的消息不抢滚动位置 */
  self?: boolean;
}

export interface ArtifactItem {
  id: string;
  name: string;
  size: number;
  at: number;
  /** 所属会话：产物卡片只在该会话正文展示 */
  sessionId?: string;
  /** 本地真实文件路径（仅用于设备直传/手动上传，绝不渲染进正文或消息体） */
  path?: string;
  /** 生成并持有该产物的设备（默认文件留在该设备上，服务器不存内容） */
  deviceId?: string;
  deviceName?: string;
  /** 用户手动上传云端成功后的资料库对象 id；有它即「已存云端」，任意端可取 */
  cloudId?: string;
  cloudAt?: number;
  /** 最近一次探测确认本地文件已不存在 */
  missing?: boolean;
}

export type ArtifactVisualState = "online" | "offline" | "missing" | "cloud";

export interface ArtifactView extends ArtifactItem {
  state: ArtifactVisualState;
  deviceLabel: string;
  uploading: boolean;
}

/**
 * 连接态的单一视图模型：App 里一次算好，右栏设备卡 / 底栏 chip / 状态文案三处共用，
 * 避免各字段各写各的（「通道已连接 · 已连接」就是这么来的）。
 */
export interface ConnView {
  online: boolean;
  name: string;
  os: string;
  caps: string[];
  sub: string;
  reason: string;
}
