import type { Session } from "./types";
import { isSessionArchived } from "./util";
import { tenantFromToken } from "./pinned";

/**
 * Web 端当前选中会话的本地持久化。
 *
 * - 仅 Web 入口显式启用（H5 保持既有 h5_last_session_v1 行为，不写本 key）；
 * - key 按「登录用户 + 租户」隔离：repace_active_session_v1:<userId>:<tenant>；
 * - value 为 activeSessionId 原始字符串；
 * - 刷新/重载恢复时只接受「未归档 + 归属当前用户/租户」的会话，否则回退首个可用会话或空白新会话。
 */
export const ACTIVE_SESSION_STORAGE_PREFIX = "repace_active_session_v1";

export interface ActiveSessionScope {
  userId: string;
  tenantId: string;
}

let persistenceEnabled = false;

/** Web main.tsx 启动时调用；H5 入口不调用，保持 H5 既有行为 */
export function enableActiveSessionPersistence(): void {
  persistenceEnabled = true;
}

export function isActiveSessionPersistenceEnabled(): boolean {
  return persistenceEnabled;
}

/** 从登录 JWT 的 payload 读取用户 id（仅作 ai_user 缺失时的命名空间兜底，不参与鉴权） */
function userFromToken(token: string | null | undefined): string {
  if (!token) return "";
  try {
    const part = token.split(".")[1];
    if (!part) return "";
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded)) as { sub?: unknown; user_id?: unknown };
    for (const value of [payload.sub, payload.user_id]) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
  } catch {
    return "";
  }
}

export function resolveActiveSessionScope(
  userId: string | null | undefined,
  token: string | null | undefined,
  sessions: Pick<Session, "tenant_id">[] = []
): ActiveSessionScope {
  const user = (userId ?? "").trim() || userFromToken(token);
  const tenant =
    tenantFromToken(token) ||
    sessions.find((item) => Boolean(item.tenant_id?.trim()))?.tenant_id?.trim() ||
    "";
  return { userId: user, tenantId: tenant };
}

/** 未登录用户不落盘；用户/租户做 encodeURIComponent 隔离，避免拼接碰撞 */
export function activeSessionStorageKey(scope: ActiveSessionScope): string | null {
  if (!scope.userId) return null;
  return `${ACTIVE_SESSION_STORAGE_PREFIX}:${encodeURIComponent(scope.userId)}:${encodeURIComponent(scope.tenantId || "default")}`;
}

export function readActiveSessionId(scope: ActiveSessionScope): string | null {
  const key = activeSessionStorageKey(scope);
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    const id = (raw ?? "").trim();
    return id || null;
  } catch {
    return null;
  }
}

/** 仅 Web 持久化开启时写入；隐私模式写失败忽略 */
export function writeActiveSessionId(scope: ActiveSessionScope, sessionId: string): void {
  if (!persistenceEnabled) return;
  const key = activeSessionStorageKey(scope);
  const id = (sessionId ?? "").trim();
  if (!key || !id) return;
  try {
    localStorage.setItem(key, id);
  } catch {
    /* 隐私模式 / 配额不足时退化成内存态 */
  }
}

/** 登出清理与归档/删除同步清理共用；不受 Web 开关限制，H5 同源登出也能清掉当前用户的 Web 记录 */
export function clearActiveSessionId(scope: ActiveSessionScope): void {
  const key = activeSessionStorageKey(scope);
  if (!key) return;
  try {
    localStorage.removeItem(key);
  } catch {
    /* 隐私模式忽略 */
  }
}

/** 归属校验：服务端带 owner_user_id / tenant_id 时必须与当前登录范围一致；历史缺失字段视为可见即允许 */
export function belongsToActiveScope(session: Session, scope: ActiveSessionScope): boolean {
  if (scope.userId && session.owner_user_id && session.owner_user_id !== scope.userId) return false;
  if (scope.tenantId && session.tenant_id && session.tenant_id !== scope.tenantId) return false;
  return true;
}

/** 可恢复/可视为当前有效选中的会话：未归档 + 归属当前用户 */
export function isRestorableSession(session: Session, scope: ActiveSessionScope): boolean {
  return belongsToActiveScope(session, scope) && !isSessionArchived(session);
}

export function pickFallbackSession(sessions: Session[], scope: ActiveSessionScope): Session | null {
  return sessions.find((session) => isRestorableSession(session, scope)) ?? null;
}

export interface RestoreSessionResult {
  session: Session | null;
  source: "saved" | "fallback" | "empty";
}

/** 启动恢复：优先已保存且可用的会话；已归档/删除/不属于当前用户时回退首个可用会话；否则空 */
export function resolveRestoreSession(
  sessions: Session[],
  savedId: string | null,
  scope: ActiveSessionScope
): RestoreSessionResult {
  if (savedId) {
    const saved = sessions.find((session) => session.id === savedId);
    if (saved && isRestorableSession(saved, scope)) {
      return { session: saved, source: "saved" };
    }
  }
  const fallback = pickFallbackSession(sessions, scope);
  return { session: fallback, source: fallback ? "fallback" : "empty" };
}