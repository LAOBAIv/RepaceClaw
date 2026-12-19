/**
 * 会话消息去重与稳定排序（纯函数，无副作用）。
 *
 * 为什么需要它：「一条消息出现两条回复」来自三条互相独立的写入路径 ——
 *   1. 本端乐观气泡 + 流式增量（App.handleSendChat）；
 *   2. 服务端回放（App 的 5s `pull`）；
 *   3. ws 任务结果帧（App.onToolResult）。
 * 三条路径都往 `messagesBySession` 里 append，谁也不知道对方写了什么，于是同一条
 * 回复可能在数组里出现两次，先后顺序还取决于谁先落地。这里把「怎么算同一条」
 * 收敛成一套规则，App 在写入时归并、Conversation 在渲染前再兜一次。
 *
 * 规则（按优先级）：
 *   A. message_id 相同 → 同一条（保留 at 最早的那条）；
 *   B. 都没有 mid（或只有一侧有）+ role 相同 + 规范化文本相同 + 在时间窗内 → 同一条
 *      （服务端回放要归并进本地的乐观消息，本地消息在归并时补上 message_id）；
 *   C. 两侧各自都有 mid 且不相等 → 是两条不同的消息，即使文本一模一样也不合并。
 */

export interface DedupMsg {
  id: number;
  role: "user" | "ai";
  text: string;
  at: number;
  /** 服务端 message_id */
  mid?: string;
  /** 本端自己发的 */
  self?: boolean;
  /** 本端乐观消息的客户端 id（服务端回放归并后仍保留，便于取证） */
  clientId?: string;
}

/** 服务端回放行（已转成前端口径） */
export interface IncomingRow {
  role: "user" | "ai";
  text: string;
  mid?: string;
  at: number;
}

export interface DedupOptions {
  /** 同 role + 同文本的去重窗口，默认 5 秒（渲染前整表去重） */
  windowMs?: number;
  /** 没有 mid 的 assistant 回复去重窗口，默认 60 秒 */
  assistantWindowMs?: number;
}

/** 规范化文本：去首尾空白、连续空白压成一个空格 */
export function normalizeText(text: string): string {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function atOf(m: { at?: number }): number {
  return Number.isFinite(m?.at) ? Number(m.at) : 0;
}

/** 按 at 升序稳定排序：at 相同保持原始插入顺序（不依赖引擎 sort 的稳定性假设） */
export function stableSortByAt<T extends DedupMsg>(list: readonly T[]): T[] {
  return list
    .map((m, i) => ({ m, i }))
    .sort((a, b) => atOf(a.m) - atOf(b.m) || a.i - b.i)
    .map((x) => x.m);
}

/** 按 message_id 去重：同 mid 只留 at 最早的一条（at 相同留先出现的） */
export function dedupeByMid<T extends DedupMsg>(list: readonly T[]): T[] {
  const out: T[] = [];
  const slot = new Map<string, number>();
  for (const m of list) {
    const mid = (m.mid ?? "").trim();
    if (!mid) {
      out.push(m);
      continue;
    }
    const seen = slot.get(mid);
    if (seen === undefined) {
      slot.set(mid, out.length);
      out.push(m);
      continue;
    }
    const prev = out[seen];
    if (!prev) continue;
    // 同一条消息的两份：保留时间更早的，另一份丢掉；本地补到的 mid 也带过去
    const keep = atOf(m) < atOf(prev) ? m : prev;
    const drop = keep === m ? prev : m;
    out[seen] = Object.assign({}, keep, {
      mid: keep.mid || drop.mid,
      clientId: keep.clientId || drop.clientId,
    }) as T;
  }
  return out;
}

/**
 * 按 role + 规范化文本 + 时间窗去重，保留 at 最早的一条。
 * 两侧各自都有 mid 且不相等时不算重复（那是两条不同的消息）。
 */
export function dedupeByText<T extends DedupMsg>(
  list: readonly T[],
  windowMs: number,
  roles: ReadonlyArray<DedupMsg["role"]> = ["user", "ai"]
): T[] {
  const ordered = stableSortByAt(list);
  const out: T[] = [];
  const kept: Array<{ role: DedupMsg["role"]; norm: string; at: number; mid: string; outIdx: number }> = [];
  for (const m of ordered) {
    if (!roles.includes(m.role)) {
      out.push(m);
      continue;
    }
    const norm = normalizeText(m.text);
    const mid = (m.mid ?? "").trim();
    if (norm === "") {
      out.push(m);
      continue;
    }
    const dupIdx = kept.findIndex(
      (k) =>
        k.role === m.role &&
        k.norm === norm &&
        Math.abs(k.at - atOf(m)) <= windowMs &&
        !(k.mid && mid && k.mid !== mid)
    );
    if (dupIdx >= 0) {
      // 同一条的两份：保留最早那条，但把另一份的 message_id / clientId 补过来（本地乐观气泡不能把服务端 mid 弄丢）
      const k = kept[dupIdx];
      const prev = out[k.outIdx];
      if (prev && !(prev.mid ?? "").trim() && mid) {
        k.mid = mid;
        out[k.outIdx] = Object.assign({}, prev, {
          mid,
          clientId: prev.clientId || m.clientId,
        }) as T;
      }
      continue;
    }
    kept.push({ role: m.role, norm, at: atOf(m), mid, outIdx: out.length });
    out.push(m);
  }
  return out;
}

/** 流式半截文本与完整文本的最大时差：超过这个差就不认为是同一条（默认 120s） */
export const PREFIX_WINDOW_MS = 120_000;

/** 半截文本至少这么长才按前缀判同一条，避免「好」「ok」这类极短回复把不相关的两条并掉 */
export const PREFIX_MIN_LEN = 4;

/**
 * 两条 ai：at 相差不超过 windowMs，且规范化文本互为前缀 → 视为同一条。
 *
 * 关于「含相等」：相等文本只有在**其中一侧没有 message_id**时才合并 —— 那正是
 * 「本地流式气泡（还没有 mid）刚写完 / 服务端回放同一句」的情形。
 * 两条都带 mid 且文本相同，说明服务端本身就是两条独立回复（用户连发两句、模型答了同一句），
 * 各留一个气泡才对得上「一条 DB 行一个气泡」，否则界面会比服务端少一条、验收口径互相打架。
 */
export function isPrefixPair(
  a: { role: DedupMsg["role"]; text: string; at: number; mid?: string },
  b: { role: DedupMsg["role"]; text: string; at: number; mid?: string },
  windowMs: number = PREFIX_WINDOW_MS
): boolean {
  if (a.role !== "ai" || b.role !== "ai") return false;
  if (Math.abs(atOf(a) - atOf(b)) > windowMs) return false;
  const na = normalizeText(a.text);
  const nb = normalizeText(b.text);
  if (na === "" || nb === "") return false;
  if (na === nb) {
    const ma = (a.mid ?? "").trim();
    const mb = (b.mid ?? "").trim();
    return !(ma && mb);
  }
  if (Math.min(na.length, nb.length) < PREFIX_MIN_LEN) return false;
  return na.startsWith(nb) || nb.startsWith(na);
}

/** 合并一对前缀关系的气泡：文本取更长，at 取更早，mid 取有值的那个，id 保留 a（本地那条） */
export function mergePrefixPair<T extends DedupMsg>(a: T, b: T): T {
  const na = normalizeText(a.text);
  const nb = normalizeText(b.text);
  const longer = nb.length > na.length ? b : a;
  return Object.assign({}, a, {
    text: longer.text,
    at: atOf(a) && atOf(b) ? Math.min(atOf(a), atOf(b)) : atOf(a) || atOf(b),
    mid: (a.mid ?? "").trim() || (b.mid ?? "").trim() || undefined,
    clientId: a.clientId || b.clientId,
  }) as T;
}

/**
 * 前缀合并：把「半截的流式气泡」和「服务端完整文本的回放行」并成一条。
 * 只处理 ai（用户的半截没有语义），窗口 120s，按 at 升序扫，合并后保留先出现那条的 id。
 */
export function dedupeByPrefix<T extends DedupMsg>(list: readonly T[], windowMs: number = PREFIX_WINDOW_MS): T[] {
  const ordered = stableSortByAt(list);
  const out: T[] = [];
  for (const m of ordered) {
    if (m.role !== "ai" || normalizeText(m.text) === "") {
      out.push(m);
      continue;
    }
    const idx = out.findIndex((k) => k.role === "ai" && isPrefixPair(k, m, windowMs));
    if (idx >= 0) {
      out[idx] = mergePrefixPair(out[idx], m);
      continue;
    }
    out.push(m);
  }
  return out;
}

/**
 * 整表去重：先按 mid，再按前缀合并，再按 role + 文本 + 窗口。
 * 没有 mid 的 assistant 回复用更大的窗口（60s），避免流式没收完时被拉取回放再写一遍。
 */
export function dedupeMessages<T extends DedupMsg>(list: readonly T[], opts: DedupOptions = {}): T[] {
  const windowMs = opts.windowMs ?? 5_000;
  const assistantWindowMs = opts.assistantWindowMs ?? 60_000;
  const byMid = dedupeByMid(list);
  // 半截 vs 完整：必须在按 mid 去重之后、按文本去重之前做，否则两条 mid 不同（一条空一条有值）永远合不到一起
  const byPrefix = dedupeByPrefix(byMid, PREFIX_WINDOW_MS);
  // 合并后可能出现同一个 mid 两条，再按 mid 收一次（保留 earliest）
  const byMidAgain = dedupeByMid(byPrefix);
  const noDupAssistant = dedupeByText(byMidAgain, assistantWindowMs, ["ai"]);
  return dedupeByText(noDupAssistant, windowMs);
}

/** 渲染前用：整表去重 + 按 at 稳定排序（保证同一条回复不会一上一下） */
export function normalizeForRender<T extends DedupMsg>(list: readonly T[], opts: DedupOptions = {}): T[] {
  return stableSortByAt(dedupeMessages(list, opts));
}

export interface MergeResult<T> {
  list: T[];
  /** 新增了几条 */
  added: number;
  /** 归并进已有气泡几条 */
  merged: number;
}

/**
 * 把服务端回放行并进本地数组：
 *   A. mid 相同 → 归并（本地那条补上 mid）；
 *   B. 同期只有一侧有 mid，且 role/文本相同、at 在 windowMs 内 → 归并（同样补 mid）；
 *   C. 都没有 → 按 at 插入，交给下一次渲染排序。
 * 归并时保留本地 id（React 不重挂载、气泡不闪），at 取更早的一侧。
 */
export function mergeServerRows<T extends DedupMsg>(
  list: readonly T[],
  incoming: readonly IncomingRow[],
  opts: { windowMs?: number; nextId: () => number }
): MergeResult<T> {
  const windowMs = opts.windowMs ?? 60_000;
  const next = list.slice();
  let added = 0;
  let merged = 0;

  for (const row of incoming) {
    const norm = normalizeText(row.text);
    if (norm === "") continue;
    const mid = (row.mid ?? "").trim();

    // A. mid 优先
    let idx = mid ? next.findIndex((m) => (m.mid ?? "").trim() === mid) : -1;
    // B. 其次：role + 规范化文本 + 时间窗（双向：本地乐观消息能认领回放，已有 mid 的回声也认领本地那条）
    if (idx < 0) {
      idx = next.findIndex(
        (m) =>
          m.role === row.role &&
          normalizeText(m.text) === norm &&
          Math.abs(atOf(m) - atOf(row)) <= windowMs &&
          !((m.mid ?? "").trim() && mid && (m.mid ?? "").trim() !== mid)
      );
    }
    // C. 再其次：ai 的「半截 vs 完整」前缀关系 —— 流式中途服务端回放先到，本地那口气泡只有前几十字，
    //    精确文本比对必然不成立，这里按前缀认领，文本取更长的、mid 补服务端的
    if (idx < 0) {
      idx = next.findIndex((m) =>
        isPrefixPair(m, { role: row.role, text: row.text, at: row.at, mid: row.mid }, PREFIX_WINDOW_MS)
      );
    }

    if (idx >= 0) {
      const cur = next[idx];
      const longText = normalizeText(row.text).length > normalizeText(cur.text).length ? row.text : cur.text;
      const patched = Object.assign({}, cur, {
        text: longText,
        mid: (cur.mid ?? "").trim() || mid || undefined,
        at: atOf(cur) && atOf(row) ? Math.min(atOf(cur), atOf(row)) : atOf(cur) || atOf(row),
      }) as T;
      next[idx] = patched;
      merged += 1;
      continue;
    }

    next.push({
      id: opts.nextId(),
      role: row.role,
      text: row.text,
      at: atOf(row) || Date.now(),
      mid: mid || undefined,
    } as T);
    added += 1;
  }

  return { list: dedupeMessages(next, { windowMs: 5_000, assistantWindowMs: windowMs }), added, merged };
}

/** 本端乐观消息的客户端 id（只用于标识与取证，不上服务端） */
export function newClientMsgId(): string {
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 8);
  return `c_${t}${r}`;
}
