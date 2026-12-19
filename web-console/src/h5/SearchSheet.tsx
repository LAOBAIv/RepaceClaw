import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, getToken } from "../shared/api";
import { useApp } from "../shared/store";
import type { ConnectorInfo, SkillInfo } from "../shared/types";
import { isSystemConnector } from "../shared/types";
import { extractList, normalizeSkill, type FeatureKey } from "../shared/features/FeatureHub";
import { isSystemSession } from "../shared/util";
import { IcChat, IcClose, IcDoc, IcGrid, IcPencil, IcSearch } from "./icons";

/** 搜索历史：本地存 8 条，去重，最近一次在最前（H5 独立 key，不与 Web 共用） */
const HISTORY_KEY = "h5_search_history_v1";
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

/** 资料行只需要这几个字段，不引 Web 端 DataObject（避免把 web 请求层带进 H5 包） */
type DataRow = {
  id: string;
  title: string;
  kind?: string;
  mime?: string;
  owner_dept_id?: string;
};

const DATA_KIND_TEXT: Record<string, string> = {
  file: "文件",
  knowledge: "知识库",
  tool_output: "工具产物"
};

function readHistory(): string[] {
  try {
    const raw = JSON.parse(window.localStorage.getItem(HISTORY_KEY) ?? "[]");
    return Array.isArray(raw)
      ? raw.filter((x): x is string => typeof x === "string" && x.trim() !== "").slice(0, HISTORY_MAX)
      : [];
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


type Props = {
  open: boolean;
  /** 只关弹层（X / Esc） */
  onClose: () => void;
  /** 关弹层 + 关抽屉（进会话之前用） */
  onNavigate: () => void;
  /** 关弹层 + 关抽屉 + 立即新建真实会话并聚焦主输入框 */
  onNewTask: () => void;
  /** 打开侧栏功能页（资料库 / 插件·技能） */
  onOpenFeature: (view: FeatureKey) => void;
};

export function SearchSheet({ open, onClose, onNavigate, onNewTask, onOpenFeature }: Props) {
  const sessions = useApp((s) => s.sessions);
  const selectSession = useApp((s) => s.selectSession);

  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<TabKey>("all");
  const [history, setHistory] = useState<string[]>(() => readHistory());
  const [dataRows, setDataRows] = useState<DataRow[]>([]);
  const [dataErr, setDataErr] = useState("");
  const [dataLoading, setDataLoading] = useState(false);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [plugins, setPlugins] = useState<ConnectorInfo[]>([]);
  const [libLoading, setLibLoading] = useState(false);
  const [libErr, setLibErr] = useState("");
  const [notice, setNotice] = useState("");

  const inputRef = useRef<HTMLInputElement>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const wasOpenRef = useRef(false);

  // 打开即聚焦输入框（autoFocus 在整屏层里偶发失效，补一次）；关闭时焦点还给 nav-search
  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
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

  const q = query.trim();

  /** 唯一的关闭入口：Esc / X 都走这里，query、notice、标签一起清 */
  const closeAndClear = useCallback(() => {
    setQuery("");
    setNotice("");
    setTab("all");
    onClose();
  }, [onClose]);

  // Esc 关闭 + Tab 焦点陷阱（不做下滑关闭手势）
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeAndClear();
        return;
      }
      if (event.key !== "Tab") return;
      const box = sheetRef.current;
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
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, closeAndClear]);

  /** 资料：服务端支持 q（中文由 URLSearchParams 编码）；250ms 防抖 + AbortController */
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
      fetch(`/api/v1/data?${qs.toString()}`, {
        signal: controller.signal,
        headers: {
          Accept: "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        }
      })
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return (await res.json()) as { items?: DataRow[] };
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

  /** 技能 / 插件：打开弹层时读取真实接口，失败只显示错误，不放假数据 */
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
    const l = q.toLowerCase();
    if (!l) return [];
    return skills.filter((s) => `${s.name} ${s.description ?? ""} ${s.id}`.toLowerCase().includes(l));
  }, [skills, q]);

  const pluginHits = useMemo(() => {
    const l = q.toLowerCase();
    if (!l) return [];
    return plugins.filter((p) => `${p.name} ${p.desc ?? ""} ${p.id}`.toLowerCase().includes(l));
  }, [plugins, q]);

  const remember = useCallback((word: string) => {
    const w = word.trim();
    if (!w) return;
    const next = [w, ...readHistory().filter((x) => x !== w)].slice(0, HISTORY_MAX);
    try {
      window.localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
    } catch {
      /* 隐私模式写不进去就只在内存里 */
    }
    setHistory(next);
  }, []);

  const clearHistory = () => {
    try {
      window.localStorage.removeItem(HISTORY_KEY);
    } catch {
      /* 忽略 */
    }
    setHistory([]);
  };

  const sessionHits = useMemo(() => {
    const lower = q.toLowerCase();
    if (!lower) return [];
    return sessions
      .filter((s) => !isSystemSession(s))
      .filter((s) => (s.title ?? "").toLowerCase().includes(lower))
      .sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
  }, [sessions, q]);

  const recent = useMemo(
    () =>
      [...sessions]
        .filter((s) => !isSystemSession(s))
        .sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""))
        .slice(0, 10),
    [sessions]
  );

  const openSession = (id: string) => {
    remember(q);
    onNavigate();
    void selectSession(id);
  };

  /** 资料行：打开真实资料库页面 */
  const openDataPage = () => {
    remember(q);
    onOpenFeature("data");
  };

  const sessionNodes = (limit: number) =>
    sessionHits.slice(0, limit).map((s) => (
      <button key={s.id} type="button" className="ss-row" data-testid="ss-session-row" onClick={() => openSession(s.id)}>
        <span className="ss-ico" aria-hidden="true">
          <IcChat />
        </span>
        <span className="ss-title">{s.title}</span>
      </button>
    ));

  const dataNodes = (limit: number) =>
    dataRows.slice(0, limit).map((d) => (
      <button
        key={d.id}
        type="button"
        className="ss-row ss-row-tall"
        data-testid="ss-data-row"
        aria-label={`${d.title}（资料）`}
        onClick={openDataPage}
      >
        <span className="ss-ico" aria-hidden="true">
          <IcDoc />
        </span>
        <span className="ss-col">
          <span className="ss-title">{d.title}</span>
          <span className="ss-sub">
            {DATA_KIND_TEXT[d.kind ?? ""] ?? d.kind ?? "资料"}
            {(d.owner_dept_id || d.mime) && ` · ${d.owner_dept_id || d.mime}`}
          </span>
        </span>
      </button>
    ));

  const group = (title: string, count: number | string, nodes: React.ReactNode, more?: { total: number; onMore: () => void }) => (
    <section className="ss-group">
      <div className="ss-gh">
        <span>{title}</span>
        <span className="ss-count">{count}</span>
      </div>
      <div className="ss-rows">{nodes}</div>
      {more && more.total > 0 && (
        <button type="button" className="ss-more" onClick={more.onMore}>
          查看全部 {more.total} 条
        </button>
      )}
    </section>
  );

  let body: React.ReactNode = null;

  if (!q) {
    // ---------- 空输入：搜索历史 / 快捷创建 / 最近对话 ----------
    // 触屏上没有硬件键盘，行尾不再挂任何快捷键提示（之前挂了也按不出来）
    const quick: { key: string; label: string; icon: React.ReactNode; run: () => void }[] = [
      { key: "quick-task", label: "新工作任务", icon: <IcPencil />, run: onNewTask },
      { key: "quick-session", label: "新对话", icon: <IcChat />, run: onNewTask },
      { key: "quick-doc", label: "创建新文档", icon: <IcDoc />, run: () => setNotice("创建新文档能力暂不可用") },
      { key: "quick-canvas", label: "创建画布", icon: <IcGrid />, run: () => setNotice("创建画布能力暂不可用") }
    ];

    body = (
      <>
        <section className="ss-group">
          <div className="ss-gh">
            <span>搜索历史</span>
            {history.length > 0 && (
              <button type="button" className="ss-link" onClick={clearHistory}>
                管理
              </button>
            )}
          </div>
          {history.length === 0 ? (
            <div className="ss-empty">暂无搜索历史</div>
          ) : (
            <div className="ss-chips">
              {history.map((h) => (
                <button
                  key={h}
                  type="button"
                  className="ss-hchip"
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

        <section className="ss-group">
          <div className="ss-gh">
            <span>快捷创建</span>
          </div>
          <div className="ss-rows">
            {quick.map((item) => (
              <button key={item.key} type="button" className="ss-row" data-testid={item.key} onClick={item.run}>
                <span className="ss-ico" aria-hidden="true">
                  {item.icon}
                </span>
                <span className="ss-title">{item.label}</span>
              </button>
            ))}
          </div>
        </section>

        <section className="ss-group">
          <div className="ss-gh">
            <span>最近对话</span>
          </div>
          {recent.length === 0 ? (
            <div className="ss-empty">暂无会话</div>
          ) : (
            <div className="ss-rows">
              {recent.map((s) => (
                <button key={s.id} type="button" className="ss-row" data-testid="ss-recent-row" onClick={() => openSession(s.id)}>
                  <span className="ss-ico" aria-hidden="true">
                    <IcChat />
                  </span>
                  <span className="ss-title">{s.title}</span>
                  <span className="ss-time">{fmtClock(s.updated_at)}</span>
                </button>
              ))}
            </div>
          )}
        </section>
      </>
    );
  } else if (tab === "session") {
    body =
      sessionHits.length === 0 ? (
        <div className="ss-empty">没有匹配的内容</div>
      ) : (
        <section className="ss-group">
          <div className="ss-rows">{sessionNodes(50)}</div>
        </section>
      );
  } else if (tab === "data") {
    body = dataLoading ? (
      <div className="ss-empty">检索中…</div>
    ) : dataErr ? (
      <div className="ss-empty">资料检索失败：{dataErr}</div>
    ) : dataRows.length === 0 ? (
      <div className="ss-empty">没有匹配的内容</div>
    ) : (
      <section className="ss-group">
        <div className="ss-rows">{dataNodes(50)}</div>
      </section>
    );
  } else if (tab === "skill") {
    body = libLoading ? (
      <div className="ss-empty">读取中…</div>
    ) : libErr ? (
      <div className="ss-empty">{libErr}</div>
    ) : skillHits.length === 0 ? (
      <div className="ss-empty">没有匹配的内容</div>
    ) : (
      <section className="ss-group">
        <div className="ss-rows">
          {skillHits.map((s) => (
            <button key={s.id} type="button" className="ss-row ss-row-tall" data-testid="ss-skill-row" onClick={() => onOpenFeature("plugins")}>
              <span className="ss-ico" aria-hidden="true">
                <IcGrid />
              </span>
              <span className="ss-col">
                <span className="ss-title">{s.name}</span>
                <span className="ss-sub">{s.description || s.status || s.id}</span>
              </span>
            </button>
          ))}
        </div>
      </section>
    );
  } else if (tab === "plugin") {
    body = libLoading ? (
      <div className="ss-empty">读取中…</div>
    ) : libErr ? (
      <div className="ss-empty">{libErr}</div>
    ) : pluginHits.length === 0 ? (
      <div className="ss-empty">没有匹配的内容</div>
    ) : (
      <section className="ss-group">
        <div className="ss-rows">
          {pluginHits.map((p) => (
            <button key={p.id} type="button" className="ss-row ss-row-tall" data-testid="ss-plugin-row" onClick={() => onOpenFeature("plugins")}>
              <span className="ss-ico" aria-hidden="true">
                <IcGrid />
              </span>
              <span className="ss-col">
                <span className="ss-title">{p.name}</span>
                <span className="ss-sub">{p.desc || p.id}</span>
              </span>
            </button>
          ))}
        </div>
      </section>
    );
  } else {
    const bothEmpty = sessionHits.length === 0 && !dataLoading && dataRows.length === 0 && skillHits.length === 0 && pluginHits.length === 0;
    body = (
      <>
        {sessionHits.length > 0 &&
          group("会话", sessionHits.length, sessionNodes(5), {
            total: sessionHits.length > 5 ? sessionHits.length : 0,
            onMore: () => setTab("session")
          })}
        {dataRows.length > 0 &&
          group("资料", dataRows.length, dataNodes(5), {
            total: dataRows.length > 5 ? dataRows.length : 0,
            onMore: () => setTab("data")
          })}
        {skillHits.length > 0 &&
          group(
            "技能",
            skillHits.length,
            skillHits.slice(0, 5).map((s) => (
              <button key={s.id} type="button" className="ss-row ss-row-tall" onClick={() => onOpenFeature("plugins")}>
                <span className="ss-ico" aria-hidden="true">
                  <IcGrid />
                </span>
                <span className="ss-col">
                  <span className="ss-title">{s.name}</span>
                  <span className="ss-sub">{s.description || s.id}</span>
                </span>
              </button>
            ))
          )}
        {pluginHits.length > 0 &&
          group(
            "插件",
            pluginHits.length,
            pluginHits.slice(0, 5).map((p) => (
              <button key={p.id} type="button" className="ss-row ss-row-tall" onClick={() => onOpenFeature("plugins")}>
                <span className="ss-ico" aria-hidden="true">
                  <IcGrid />
                </span>
                <span className="ss-col">
                  <span className="ss-title">{p.name}</span>
                  <span className="ss-sub">{p.desc || p.id}</span>
                </span>
              </button>
            ))
          )}
        {bothEmpty && <div className="ss-empty">没有匹配的内容</div>}
      </>
    );
  }

  if (!open) return null;

  return (
    <div className="ssheet" data-testid="search-sheet" role="dialog" aria-modal="true" aria-label="全局搜索" ref={sheetRef}>
      <div className="ss-top">
        <div className="ss-field">
          <IcSearch />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setNotice("");
            }}
            placeholder="搜索"
            aria-label="全局搜索"
            autoFocus
          />
        </div>
        <button type="button" className="ss-x" aria-label="关闭搜索" onClick={closeAndClear}>
          <IcClose />
        </button>
      </div>

      <div className="ss-tabs" role="tablist" aria-label="搜索范围">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={tab === t.key}
            data-testid={t.tid}
            className={`ss-chip${tab === t.key ? " on" : ""}`}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="ss-body">{body}</div>

      {notice && (
        <div className="ss-miss ss-notice" role="status" data-testid="ss-notice">
          {notice}
        </div>
      )}
    </div>
  );
}
