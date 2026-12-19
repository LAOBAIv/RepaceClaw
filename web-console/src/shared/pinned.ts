import type { Session } from "./types";
import { isSessionArchived, isSessionPinned } from "./util";

/**
 * 置顶会话的本地持久化缓存。
 *
 * 后端 PATCH /api/v1/sessions/{id} { pinned } 仍是首选写入通道；本模块只做两件事：
 * 1. 按「登录用户 + 租户」隔离保存一份置顶 id 备份（localStorage）；
 * 2. 每次会话列表重新拉取时把后端 pinned 与本地备份合并，避免服务端刷新丢失置顶，
 *    同时清理已删除 / 已归档会话的残留 id。
 */
export const PINNED_STORAGE_PREFIX = "repace_pinned_sessions_v1";

export interface PinnedScope {
  userId: string;
  tenantId: string;
}

/** 从登录 JWT 的 payload 读取 tenant_id（仅用于本地缓存分区，不参与鉴权） */
export function tenantFromToken(token: string | null | undefined): string {
  if (!token) return "";
  try {
    const part = token.split(".")[1];
    if (!part) return "";
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded)) as { tenant_id?: unknown };
    return typeof payload.tenant_id === "string" ? payload.tenant_id.trim() : "";
  } catch {
    return "";
  }
}

export function resolvePinnedScope(
  userId: string | null | undefined,
  token: string | null | undefined,
  sessions: Pick<Session, "tenant_id">[] = []
): PinnedScope {
  const user = (userId ?? "").trim();
  const tenant =
    tenantFromToken(token) ||
    sessions.find((item) => Boolean(item.tenant_id?.trim()))?.tenant_id?.trim() ||
    "";
  return { userId: user, tenantId: tenant };
}

/** 稳定 key：用户 + 租户双重隔离；未登录用户不落盘 */
export function pinnedStorageKey(scope: PinnedScope): string | null {
  if (!scope.userId) return null;
  const tenant = scope.tenantId || "default";
  return `${PINNED_STORAGE_PREFIX}:${encodeURIComponent(scope.userId)}:${encodeURIComponent(tenant)}`;
}

export function readPinnedIds(scope: PinnedScope): string[] {
  const key = pinnedStorageKey(scope);
  if (!key) return [];
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { ids?: unknown }).ids)
        ? ((parsed as { ids: unknown[] }).ids ?? [])
        : [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const value of list) {
      if (typeof value !== "string") continue;
      const id = value.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  } catch {
    return [];
  }
}

export function writePinnedIds(scope: PinnedScope, ids: Iterable<string>): void {
  const key = pinnedStorageKey(scope);
  if (!key) return;
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const value of ids) {
    const id = value.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  try {
    if (!unique.length) {
      // 清空后移除 key，避免留下空壳记录
      localStorage.removeItem(key);
      return;
    }
    localStorage.setItem(
      key,
      JSON.stringify({
        version: 1,
        user_id: scope.userId,
        tenant_id: scope.tenantId || "default",
        ids: unique,
        updated_at: new Date().toISOString()
      })
    );
  } catch {
    /* 隐私模式 / 配额不足时忽略，后端字段仍然生效 */
  }
}

export function updateStoredPinnedId(scope: PinnedScope, sessionId: string, pinned: boolean): void {
  const ids = new Set(readPinnedIds(scope));
  if (pinned) ids.add(sessionId);
  else ids.delete(sessionId);
  writePinnedIds(scope, ids);
}

/**
 * 合并服务端会话列表与本地置顶备份：
 * - 服务端 pinned=true 或本地备份包含该 id → 合并为 pinned=true；
 * - 已归档会话强制 pinned=false 并从备份移除；
 * - 不在当前列表（已删除 / 无权限）的本地 id → 从备份清理；
 * - 服务端 pinned=true 的会话同步写入备份，保证刷新后即使列表字段回退也能恢复。
 */
export function reconcilePinnedSessions(sessions: Session[], scope: PinnedScope): Session[] {
  const stored = new Set(readPinnedIds(scope));
  const nextStored = new Set<string>();
  const merged = sessions.map((session) => {
    const archived = isSessionArchived(session);
    const serverPinned = isSessionPinned(session);
    const pinned = archived ? false : serverPinned || stored.has(session.id);
    if (pinned) nextStored.add(session.id);
    if (session.pinned === pinned) return session;
    return { ...session, pinned };
  });
  writePinnedIds(scope, nextStored);
  return merged;
}