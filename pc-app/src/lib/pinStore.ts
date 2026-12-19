/**
 * 置顶会话的本地持久化（按当前登录用户隔离）。
 *
 * 服务端 sessions 行有 pinned 字段时以服务端为优先来源；同时把置顶 id 列表写入
 * `repaceclaw.sessions.pinned.v1:<userId>`，用于：
 * 1) 刷新 / 重启窗口后，即使会话列表接口暂时失败或某端字段滞后，也能恢复置顶分组；
 * 2) 切换登录用户时按 userId 分开存储，互不影响；
 * 3) 已删除 / 已归档会话的 id 在下一次成功拉取列表后被清理，不误删其它会话。
 */

export const PIN_STORE_PREFIX = "repaceclaw.sessions.pinned.v1";

export function pinStoreKey(userKey: string): string {
  const safe = (userKey || "").trim() || "default";
  return `${PIN_STORE_PREFIX}:${encodeURIComponent(safe)}`;
}

function normalizeIds(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of input) {
    if (typeof v !== "string") continue;
    const id = v.trim();
    if (!id || id === "casual" || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** 读取指定用户的置顶 id 列表；key 不存在或内容损坏时返回 null（用于首次迁移判断） */
export function readPinnedIds(userKey: string): string[] | null {
  try {
    const raw = window.localStorage.getItem(pinStoreKey(userKey));
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return normalizeIds(parsed);
    if (parsed && typeof parsed === "object") {
      const ids = (parsed as { ids?: unknown }).ids;
      if (Array.isArray(ids)) return normalizeIds(ids);
    }
    return [];
  } catch {
    return null;
  }
}

/** 写入指定用户的置顶 id 列表（去重、清洗非法值） */
export function writePinnedIds(userKey: string, ids: Iterable<string>): void {
  try {
    const list = normalizeIds(Array.from(ids));
    window.localStorage.setItem(
      pinStoreKey(userKey),
      JSON.stringify({ version: 1, ids: list, updatedAt: new Date().toISOString() })
    );
  } catch {
    /* localStorage 不可用 / 配额满时忽略，不能影响置顶点击本身 */
  }
}

/**
 * 以服务端会话列表 + 本用户本地置顶集合，计算并清理最终要保留的置顶 id：
 * - 保留服务端 pinned=true 且未归档的非系统会话；
 * - 保留本地已有、且在服务端列表中存在、未归档的非系统会话（避免被滞后字段覆盖）；
 * - 丢弃服务端已不存在的 id（已删除）以及已归档会话的 id；
 * - 不误删任何仍存在且未归档的其它置顶会话。
 */
export function reconcilePinnedIds(
  localIds: Iterable<string>,
  rows: Array<{
    id?: string;
    pinned?: boolean | number | string | null;
    archived?: boolean | number | string | null;
    status?: string | null;
    is_system?: boolean | number | null;
  }>
): Set<string> {
  const map = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (row && typeof row.id === "string" && row.id) map.set(row.id, row);
  }
  const isArchived = (row: (typeof rows)[number]) =>
    row.archived === true || row.archived === 1 || row.archived === "1" || row.status === "archived";
  const isSystem = (row: (typeof rows)[number]) => row.is_system === true || row.is_system === 1;
  const isPinned = (row: (typeof rows)[number]) =>
    row.pinned === true || row.pinned === 1 || row.pinned === "1";

  const out = new Set<string>();
  for (const rawId of localIds) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id || id === "casual") continue;
    const row = map.get(id);
    if (!row) continue; // 已删除
    if (isArchived(row) || isSystem(row)) continue; // 归档/系统会话清理
    out.add(id);
  }
  for (const row of rows) {
    if (!row || typeof row.id !== "string" || !row.id || row.id === "casual") continue;
    if (isArchived(row) || isSystem(row)) continue;
    if (isPinned(row)) out.add(row.id);
  }
  return out;
}