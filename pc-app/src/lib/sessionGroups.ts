/**
 * 侧栏会话三分类：置顶 / 进行中 / 已归档。
 * 规则与 Web/H5 对齐：
 * - 已归档优先于置顶与进行中（归档优先于两者）；
 * - 置顶：pinned=true 且 archived=false；
 * - 进行中：pinned=false 且 archived=false；
 * - 每组按 updated_at 倒序（缺失时回落到 startedAt）；
 * - 父子会话始终归拢到同一分组：子会话跟随最顶层父会话的分组（置顶/进行中/归档），
 *   即使新子会话自身默认 pinned=false，也必须挂在置顶/归档主会话节点下，不能平铺到其它分组或顶层。
 * - 找不到父会话（孤儿数据）时才按子会话自身分类作为根节点展示。
 */
export type SidebarGroupKey = "pinned" | "active" | "archived";

export interface SidebarSessionLike {
  id: string;
  title?: string;
  parentId?: string | null;
  pinned?: boolean;
  archived?: boolean;
  updatedAt?: string;
  startedAt?: number;
}

export interface SidebarTreeNode<T extends SidebarSessionLike> {
  session: T;
  children: T[];
}

export interface SidebarGroups<T extends SidebarSessionLike> {
  pinned: SidebarTreeNode<T>[];
  active: SidebarTreeNode<T>[];
  archived: SidebarTreeNode<T>[];
}

export function isPinnedSessionValue(value: unknown): boolean {
  return value === true || value === 1 || value === "1";
}

export function isSessionArchivedValue(row: { archived?: unknown; status?: unknown }): boolean {
  const value = row.archived;
  return value === true || value === 1 || value === "1" || row.status === "archived";
}

function sessionTime(s: SidebarSessionLike): number {
  const parsed = s.updatedAt ? Date.parse(s.updatedAt) : NaN;
  return Number.isFinite(parsed) ? parsed : s.startedAt ?? 0;
}

export function classifySession(s: Pick<SidebarSessionLike, "pinned" | "archived">): SidebarGroupKey {
  if (s.archived) return "archived";
  if (s.pinned) return "pinned";
  return "active";
}

export function buildSidebarGroups<T extends SidebarSessionLike>(
  sessions: T[],
  query = ""
): SidebarGroups<T> {
  const q = query.trim().toLowerCase();
  const match = (s: T) =>
    !q || (s.title ?? "").toLowerCase().includes(q) || (s.id ?? "").toLowerCase().includes(q);
  const byNewest = (a: T, b: T) => sessionTime(b) - sessionTime(a);
  const byId = new Map(sessions.map((s) => [s.id, s]));
  // 沿 parentId 找到最顶层主会话；父会话缺失或遇到环时把当前节点视为根，避免数据异常导致整组消失
  const rootOf = (s: T): T => {
    let cur = s;
    const seen = new Set<string>([s.id]);
    while (cur.parentId && cur.parentId !== cur.id) {
      const parent = byId.get(cur.parentId);
      if (!parent) break;
      if (seen.has(parent.id)) return s;
      seen.add(parent.id);
      cur = parent;
    }
    return cur;
  };

  const buckets: Record<SidebarGroupKey, T[]> = { pinned: [], active: [], archived: [] };
  for (const s of sessions) {
    // 分组以最顶层主会话归属为准（归档 > 置顶 > 进行中），子会话跟随父会话所在分组
    buckets[classifySession(rootOf(s))].push(s);
  }

  const result: SidebarGroups<T> = { pinned: [], active: [], archived: [] };
  for (const key of ["pinned", "active", "archived"] as const) {
    const list = buckets[key].slice().sort(byNewest);
    const inGroup = new Set(list.map((s) => s.id));
    const childrenByParent = new Map<string, T[]>();
    const roots: T[] = [];
    for (const s of list) {
      if (s.parentId && s.parentId !== s.id && inGroup.has(s.parentId)) {
        const arr = childrenByParent.get(s.parentId) ?? [];
        arr.push(s);
        childrenByParent.set(s.parentId, arr);
      } else {
        roots.push(s);
      }
    }
    for (const arr of childrenByParent.values()) arr.sort(byNewest);

    const nodes: SidebarTreeNode<T>[] = [];
    for (const root of roots) {
      const children = childrenByParent.get(root.id) ?? [];
      if (!q) {
        nodes.push({ session: root, children });
        continue;
      }
      const rootMatch = match(root);
      const keptChildren = rootMatch ? children : children.filter(match);
      if (!rootMatch && keptChildren.length === 0) continue;
      nodes.push({ session: root, children: keptChildren });
    }
    result[key] = nodes;
  }
  return result;
}