import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { API_BASE, getToken } from "../api/client";
import type { DataObject } from "../api/types";
import { api } from "../shared/api";
import type { ConnectorInfo, SkillInfo } from "../shared/types";
import { isSystemConnector } from "../shared/types";
import { extractList, normalizeSkill, type FeatureKey } from "../shared/features/FeatureHub";
import { useApp } from "../shared/store";
import { isSystemSession } from "../shared/util";
import { IcDoc, IcPencil, IcPlus, IcPlusSquare, IcSearch } from "./icons";

/** 搜索历史：本地存 8 条，去重，最近一次在最前 */
const HISTORY_KEY = "search_history_v1";
const HISTORY_MAX = 8;

/** 资料检索防抖：连打不逐字请求（250ms 内只发最后一次） */
const DATA_DEBOUNCE_MS = 250;


const TABS = [
  { key: "all", label: "全部", tid: "search-tab-all" },
  { key: "session", label: "会话", tid: "search-tab-session" },
  { key: "data", label: "资料", tid: "search-tab-data" },
  { key: "skill", label: "技能", tid: "search-tab-skill" },
  { key: "plugin", label: "插件", tid: "search-tab-plugin" }
] as const;

type TabKey = (typeof TABS)[number]["key"];
type Row = { key: string; run: () => void };

/** 会话行首的气泡图标：只在本文件用，不往 icons.tsx 里加导出 */
function IcMsg() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 12a7.5 7.5 0 0 1-7.5 7.5H8l-4 3v-6.2A7.5 7.5 0 0 1 11.5 4.5h1A7.5 7.5 0 0 1 20 12Z" />
    </svg>
  );
}


function readHistory(): string[] {
  try {
    const raw = JSON.parse(window.localStorage.getItem(HISTORY_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string" && x.trim() !== "").slice(0, HISTORY_MAX) : [];
  } catch {
    return [];
  }
}

function fmtClock(value: string | null | undefined): string {
  if (!value) return "";
  const ts = Date.parse(value);
  if (Number.isNaN(ts)) return "";
  return new Date(ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

const DATA_KIND_TEXT: Record<string, string> = {
  file: "文件",
  knowledge: "知识库",
  tool_output: "工具产物"
};

export function SearchModal({
  open,
  onClose,
  onOpenFeature,
  onOpenChat
}: {
  open: boolean;
  onClose: () => void;
  onOpenFeature?: (view: FeatureKey) => void;
  onOpenChat?: () => void;
}) {
  const sessions = useApp((s) => s.sessions);
  const selectSession = useApp((s) => s.selectSession);
  const createSession = useApp((s) => s.createSession);

  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<TabKey>("all");
  const [history, setHistory] = useState<string[]>(() => readHistory());
  const [dataRows, setDataRows] = useState<DataObject[]>([]);
  const [dataErr, setDataErr] = useState("");
  const [dataLoading, setDataLoading] = useState(false);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [plugins, setPlugins] = useState<ConnectorInfo[]>([]);
  const [libLoading, setLibLoading] = useState(false);
  const [libErr, setLibErr] = useState("");
  const [notice, setNotice] = useState("");
  const [active, setActive] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  /** ↑↓ / Enter 用的扁平行表：只在 effect 里同步，渲染期不写 ref */
  const rowsRef = useRef<Row[]>([]);
  const wasOpenRef = useRef(false);
  const q = query.trim();
  const lower = q.toLowerCase();

  /** 打开：清高亮与通知、焦点进输入框；关闭：焦点还给触发它的 nav-search 按钮 */
  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      setActive(0);
      setNotice("");
      const id = window.setTimeout(() => inputRef.current?.focus(), 20);
      return () => window.clearTimeout(id);
    }
    if (!wasOpenRef.current) return;
    wasOpenRef.current = false;
    const trigger = document.querySelector<HTMLElement>('[data-testid="nav-search"]');
    const id = window.setTimeout(() => trigger?.focus(), 0);
    return () => window.clearTimeout(id);
  }, [open]);

  /** Tab / Shift+Tab 在弹窗内循环；焦点万一被甩到 body 也拉回第一条 */
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const box = modalRef.current;
      if (!box) return;
      const list = Array.from(
        box.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')
      ).filter((el) => el.offsetParent !== null);
      if (!list.length) return;
      const first = list[0];
      const last = list[list.length - 1];
      const current = document.activeElement as HTMLElement | null;
      if (!current || !box.contains(current)) {
        event.preventDefault();
        first.focus();
        return;
      }
      if (!event.shiftKey && current === last) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && current === first) {
        event.preventDefault();
        last.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open]);

  /** 资料：服务端已支持 q；250ms 防抖 + AbortController 取消在途请求 */
  useEffect(() => {
    if (!open) {
      setDataRows([]);
      setDataErr("");
      setDataLoading(false);
      return;
    }
    if (!q || (tab !== "all" && tab !== "data")) return;
    const controller = new AbortController();
    setDataLoading(true);
    setDataErr("");
    const timer = window.setTimeout(() => {
      const qs = new URLSearchParams({ limit: "50", q });
      const token = getToken();
      fetch(`${API_BASE}/api/v1/data?${qs.toString()}`, {
        signal: controller.signal,
        headers: {
          Accept: "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        }
      })
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return (await res.json()) as { items?: DataObject[] };
        })
        .then((body) => {
          setDataRows(Array.isArray(body.items) ? body.items : []);
          setDataErr("");
        })
        .catch((err) => {
          if ((err as Error)?.name === "AbortError") return;
          setDataRows([]);
          setDataErr((err as Error)?.message ?? String(err));
        })
        .finally(() => {
          if (!controller.signal.aborted) setDataLoading(false);
        });
    }, DATA_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, q, tab]);

  /** 技能 / 插件：打开时读取真实接口，失败只显示错误，不放假数据 */
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLibLoading(true);
    setLibErr("");
    void Promise.allSettled([api.listSkills(), api.listConnectors()]).then(([sRes, pRes]) => {
      if (!alive) return;
      const errs: string[] = [];
      if (sRes.status === "fulfilled") {
        setSkills(
          extractList(sRes.value, ["skills", "items", "data"])
            .map(normalizeSkill)
            .filter((x): x is SkillInfo => Boolean(x))
        );
      } else {
        setSkills([]);
        errs.push("技能读取失败");
      }
      if (pRes.status === "fulfilled") {
        setPlugins((extractList(pRes.value, ["connectors", "items"]) as ConnectorInfo[]).filter((c) => !isSystemConnector(c)));
      } else {
        setPlugins([]);
        errs.push("插件读取失败");
      }
      setLibErr(errs.join("；"));
      setLibLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [open]);

  const skillHits = useMemo(() => {
    if (!lower) return [];
    return skills.filter((s) => `${s.name} ${s.description ?? ""} ${s.id}`.toLowerCase().includes(lower));
  }, [skills, lower]);

  const pluginHits = useMemo(() => {
    if (!lower) return [];
    return plugins.filter((p) => `${p.name} ${p.desc ?? ""} ${p.id}`.toLowerCase().includes(lower));
  }, [plugins, lower]);

  const remember = useCallback((word: string) => {
    const w = word.trim();
    if (!w) return;
    const next = [w, ...readHistory().filter((x) => x !== w)].slice(0, HISTORY_MAX);
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
    setHistory(next);
  }, []);

  const clearHistory = () => {
    window.localStorage.removeItem(HISTORY_KEY);
    setHistory([]);
  };

  /** 唯一的关闭入口：Esc / X / 点遮罩 都走这里，保证 query、notice、高亮一致清空 */
  const closeAndClear = useCallback(() => {
    setQuery("");
    setNotice("");
    setActive(0);
    setTab("all");
    onClose();
  }, [onClose]);

  const openSession = useCallback(
    (id: string) => {
      remember(q);
      closeAndClear();
      onOpenChat?.();
      void selectSession(id);
    },
    [closeAndClear, onOpenChat, q, remember, selectSession]
  );

  /** 资料行：关闭搜索并打开真实资料库页面 */
  const openDataPage = useCallback(() => {
    remember(q);
    closeAndClear();
    onOpenFeature?.("data");
  }, [closeAndClear, onOpenFeature, q, remember]);

  /** 会话：前端按标题过滤（大小写不敏感），系统会话（随手问）不进结果 */
  const sessionHits = useMemo(() => {
    if (!lower) return [];
    return sessions
      .filter((s) => !isSystemSession(s))
      .filter((s) => (s.title ?? "").toLowerCase().includes(lower))
      .sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
  }, [lower, sessions]);

  const recent = useMemo(
    () =>
      [...sessions]
        .filter((s) => !isSystemSession(s))
        .sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""))
        .slice(0, 10),
    [sessions]
  );

  const allRows: Row[] = [];
  const push = (key: string, run: () => void) => {
    allRows.push({ key, run });
  };

  const sessionGroup = (limit: number) => {
    const shown = sessionHits.slice(0, limit);
    return {
      total: sessionHits.length,
      nodes: shown.map((s) => (
        <button key={s.id} type="button" className="sm-row" data-sm-key={`sess-${s.id}`} onClick={() => openSession(s.id)}>
          <span className="sm-ico" aria-hidden="true">
            <IcMsg />
          </span>
          <span className="sm-title">{s.title}</span>
        </button>
      )),
      register: () => shown.forEach((s) => push(`sess-${s.id}`, () => openSession(s.id))),
      more: sessionHits.length > limit
    };
  };

  const dataGroup = (limit: number) => {
    const shown = dataRows.slice(0, limit);
    return {
      total: dataRows.length,
      nodes: shown.map((d) => (
        <button
          key={d.id}
          type="button"
          className="sm-row sm-row-tall"
          data-sm-key={`data-${d.id}`}
          aria-label={`${d.title}（资料）`}
          onClick={openDataPage}
        >
          <span className="sm-ico" aria-hidden="true">
            <IcDoc />
          </span>
          <span className="sm-col">
            <span className="sm-title">{d.title}</span>
            <span className="sm-sub">
              {DATA_KIND_TEXT[d.kind] ?? d.kind ?? "资料"}
              {(d.owner_dept_id || d.mime) && ` · ${d.owner_dept_id || d.mime}`}
            </span>
          </span>
        </button>
      )),
      register: () => shown.forEach((d) => push(`data-${d.id}`, openDataPage)),
      more: dataRows.length > limit
    };
  };

  const skillGroup = (limit: number) => {
    const shown = skillHits.slice(0, limit);
    return {
      total: skillHits.length,
      nodes: shown.map((s) => (
        <button
          key={s.id}
          type="button"
          className="sm-row sm-row-tall"
          data-sm-key={`skill-${s.id}`}
          onClick={() => {
            closeAndClear();
            onOpenFeature?.("plugins");
          }}
        >
          <span className="sm-ico" aria-hidden="true">
            <IcPlusSquare />
          </span>
          <span className="sm-col">
            <span className="sm-title">{s.name}</span>
            <span className="sm-sub">{s.description || s.status || s.id}</span>
          </span>
        </button>
      )),
      register: () =>
        shown.forEach((s) =>
          push(`skill-${s.id}`, () => {
            closeAndClear();
            onOpenFeature?.("plugins");
          })
        ),
      more: skillHits.length > limit
    };
  };

  const pluginGroup = (limit: number) => {
    const shown = pluginHits.slice(0, limit);
    return {
      total: pluginHits.length,
      nodes: shown.map((p) => (
        <button
          key={p.id}
          type="button"
          className="sm-row sm-row-tall"
          data-sm-key={`plugin-${p.id}`}
          onClick={() => {
            closeAndClear();
            onOpenFeature?.("plugins");
          }}
        >
          <span className="sm-ico" aria-hidden="true">
            <IcPlusSquare />
          </span>
          <span className="sm-col">
            <span className="sm-title">{p.name}</span>
            <span className="sm-sub">{p.desc || p.id}</span>
          </span>
        </button>
      )),
      register: () =>
        shown.forEach((p) =>
          push(`plugin-${p.id}`, () => {
            closeAndClear();
            onOpenFeature?.("plugins");
          })
        ),
      more: pluginHits.length > limit
    };
  };

  const renderGroup = (title: string, count: number | string, nodes: React.ReactNode, more: { total: number; onMore: () => void } | null) => (
    <section className="sm-group">
      <div className="sm-gh">
        <span>{title}</span>
        <span className="sm-count">{count}</span>
      </div>
      <div className="sm-rows">{nodes}</div>
      {more && more.total > 0 && (
        <button type="button" className="sm-more" onClick={more.onMore}>
          查看全部 {more.total} 条
        </button>
      )}
    </section>
  );

  const startNewSession = () => {
    onClose();
    onOpenChat?.();
    void createSession(null).then((created) => {
      if (!created) return;
      window.requestAnimationFrame(() => {
        document
          .querySelector<HTMLTextAreaElement | HTMLInputElement>('textarea[aria-label="输入指令"], input[aria-label="输入指令"]')
          ?.focus();
      });
    });
  };

  let body: React.ReactNode = null;

  if (!q) {
    // ---------- 空输入：搜索历史（胶囊）/ 快捷创建 / 最近对话 ----------
    // 行尾不再显示任何没实现的快捷键：这里只有鼠标 / ↑↓ + Enter
    const quick: { key: string; label: string; icon: React.ReactNode; run: () => void }[] = [
      {
        key: "quick-task",
        label: "新工作任务",
        icon: <IcPencil />,
        run: startNewSession
      },
      {
        key: "quick-session",
        label: "新对话",
        icon: <IcPlus />,
        run: startNewSession
      },
      { key: "quick-doc", label: "创建新文档", icon: <IcDoc />, run: () => setNotice("创建新文档能力暂不可用") },
      { key: "quick-canvas", label: "创建画布", icon: <IcPlusSquare />, run: () => setNotice("创建画布能力暂不可用") }
    ];

    quick.forEach((item) => push(item.key, item.run));
    recent.forEach((s) => push(`recent-${s.id}`, () => openSession(s.id)));

    body = (
      <>
        <section className="sm-group">
          <div className="sm-gh">
            <span>搜索历史</span>
            {history.length > 0 && (
              <button type="button" className="sm-link" onClick={clearHistory}>
                管理
              </button>
            )}
          </div>
          {history.length === 0 ? (
            <div className="sm-empty">暂无搜索历史</div>
          ) : (
            <div className="sm-chips">
              {history.map((h) => (
                <button
                  key={h}
                  type="button"
                  className="sm-hchip"
                  onClick={() => {
                    setQuery(h);
                    inputRef.current?.focus();
                  }}
                >
                  {h}
                </button>
              ))}
            </div>
          )}
        </section>

        <section className="sm-group">
          <div className="sm-gh">
            <span>快捷创建</span>
          </div>
          <div className="sm-rows">
            {quick.map((item) => (
              <button key={item.key} type="button" className="sm-row" data-sm-key={item.key} onClick={item.run}>
                <span className="sm-ico" aria-hidden="true">
                  {item.icon}
                </span>
                <span className="sm-title">{item.label}</span>
              </button>
            ))}
          </div>
        </section>

        <section className="sm-group">
          <div className="sm-gh">
            <span>最近对话</span>
          </div>
          {recent.length === 0 ? (
            <div className="sm-empty">暂无会话</div>
          ) : (
            <div className="sm-rows">
              {recent.map((s) => (
                <button key={s.id} type="button" className="sm-row" data-sm-key={`recent-${s.id}`} onClick={() => openSession(s.id)}>
                  <span className="sm-ico" aria-hidden="true">
                    <IcMsg />
                  </span>
                  <span className="sm-title">{s.title}</span>
                  <span className="sm-time">{fmtClock(s.updated_at)}</span>
                </button>
              ))}
            </div>
          )}
        </section>
      </>
    );
  } else if (tab === "session") {
    const g = sessionGroup(50);
    g.register();
    body =
      sessionHits.length === 0 ? (
        <div className="sm-empty">没有匹配的内容</div>
      ) : (
        <section className="sm-group">
          <div className="sm-rows">{g.nodes}</div>
        </section>
      );
  } else if (tab === "data") {
    const g = dataGroup(50);
    g.register();
    body = dataLoading ? (
      <div className="sm-empty">检索中…</div>
    ) : dataErr ? (
      <div className="sm-empty">资料检索失败：{dataErr}</div>
    ) : dataRows.length === 0 ? (
      <div className="sm-empty">没有匹配的内容</div>
    ) : (
      <section className="sm-group">
        <div className="sm-rows">{g.nodes}</div>
      </section>
    );
  } else if (tab === "skill") {
    const g = skillGroup(50);
    g.register();
    body = libLoading ? (
      <div className="sm-empty">读取中…</div>
    ) : libErr ? (
      <div className="sm-empty">{libErr}</div>
    ) : skillHits.length === 0 ? (
      <div className="sm-empty">没有匹配的内容</div>
    ) : (
      <section className="sm-group">
        <div className="sm-rows">{g.nodes}</div>
      </section>
    );
  } else if (tab === "plugin") {
    const g = pluginGroup(50);
    g.register();
    body = libLoading ? (
      <div className="sm-empty">读取中…</div>
    ) : libErr ? (
      <div className="sm-empty">{libErr}</div>
    ) : pluginHits.length === 0 ? (
      <div className="sm-empty">没有匹配的内容</div>
    ) : (
      <section className="sm-group">
        <div className="sm-rows">{g.nodes}</div>
      </section>
    );
  } else {
    // ---------- 全部：会话 / 资料 / 技能 / 插件 ----------
    const sg = sessionGroup(5);
    const dg = dataGroup(5);
    const skg = skillGroup(5);
    const pg = pluginGroup(5);
    sg.register();
    dg.register();
    skg.register();
    pg.register();
    const empty =
      sessionHits.length === 0 &&
      !dataLoading &&
      dataRows.length === 0 &&
      skillHits.length === 0 &&
      pluginHits.length === 0;
    body = (
      <>
        {/* 会话 / 资料 命中为 0 时不占位，只留技能与插件两行红字 */}
        {sg.total > 0 &&
          renderGroup("会话", sg.total, sg.nodes, {
            total: sg.more ? sg.total : 0,
            onMore: () => {
              setTab("session");
              setActive(0);
            }
          })}
        {dg.total > 0 &&
          renderGroup("资料", dg.total, dg.nodes, {
            total: dg.more ? dg.total : 0,
            onMore: () => {
              setTab("data");
              setActive(0);
            }
          })}
        {/* 技能 / 插件：只有真实命中时才显示分组 */}
        {skg.total > 0 &&
          renderGroup("技能", skg.total, skg.nodes, {
            total: skg.more ? skg.total : 0,
            onMore: () => {
              setTab("skill");
              setActive(0);
            }
          })}
        {pg.total > 0 &&
          renderGroup("插件", pg.total, pg.nodes, {
            total: pg.more ? pg.total : 0,
            onMore: () => {
              setTab("plugin");
              setActive(0);
            }
          })}
        {libErr && <div className="sm-empty">{libErr}</div>}
        {empty && <div className="sm-empty">没有匹配的内容</div>}
      </>
    );
  }

  /** 行表在 effect 里同步，渲染期只读不写 */
  useEffect(() => {
    rowsRef.current = allRows;
  });

  /** ↑↓ 高亮：只按 DOM 索引给行加类，不做任何坐标定位 */
  useEffect(() => {
    if (!open) return;
    const root = modalRef.current;
    if (!root) return;
    const key = allRows[active]?.key;
    root.querySelectorAll<HTMLElement>("[data-sm-key]").forEach((el) => {
      el.classList.toggle("is-act", key !== undefined && el.getAttribute("data-sm-key") === key);
    });
  }, [open, active, query, tab, dataRows, sessionHits, history, recent]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeAndClear();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const total = rowsRef.current.length;
      if (total === 0) return;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const next = (active + delta + total) % total;
      setActive(next);
      const el = document.querySelector<HTMLElement>(`[data-sm-key="${rowsRef.current[next].key}"]`);
      el?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (event.key === "Enter") {
      const row = rowsRef.current[active];
      if (row) {
        event.preventDefault();
        row.run();
      } else if (q) {
        remember(q);
      }
    }
  };

  if (!open) return null;

  return (
    <div className="smask on" data-testid="search-mask" onClick={closeAndClear}>
      <div
        ref={modalRef}
        className="smodal"
        data-testid="search-modal"
        role="dialog"
        aria-modal="true"
        aria-label="全局搜索"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <div className="sm-top">
          <div className="sm-field">
            <IcSearch />
            <input
              ref={inputRef}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActive(0);
                setNotice("");
              }}
              placeholder="搜索"
              aria-label="全局搜索"
              autoFocus
            />
          </div>
          <button type="button" className="sm-x" aria-label="关闭搜索" onClick={closeAndClear}>
            ×
          </button>
        </div>

        <div className="sm-tabs" role="tablist" aria-label="搜索范围">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={tab === t.key}
              data-testid={t.tid}
              className={`sm-chip${tab === t.key ? " on" : ""}`}
              onClick={() => {
                setTab(t.key);
                setActive(0);
              }}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="sm-body">{body}</div>

        {notice && (
          <div className="sm-miss sm-notice" role="status" data-testid="sm-notice">
            {notice}
          </div>
        )}

        <div className="sm-foot">
          <span>
            退出搜索 <b className="sm-key">esc</b>
          </span>
          <span>
            移动光标 <b className="sm-key">↑↓</b>
          </span>
          <span>
            选择条目 <b className="sm-key">↵</b>
          </span>
        </div>
      </div>
    </div>
  );
}
