import { useEffect, useMemo, useRef, useState } from "react";
import { SERVER_HTTP_BASE } from "../lib/config";
import type { TaskItem } from "./types";

/**
 * 全局搜索弹窗（侧栏品牌行右侧放大镜打开）。
 *
 * 结构固定五段：搜索输入 → 五个标签 → 正文（空输入＝历史/快捷创建/最近对话，
 * 有输入＝四组结果）→ 底部快捷键提示。
 * 结果分组顺序固定：会话 / 资料 / 技能 / 插件；技能与连接器已接入服务端，真实清单在「插件 · 技能」页查看。
 * 键盘只走 Esc / ↑↓ / ↵，不做任何坐标定位。
 */

export type SearchTab = "all" | "session" | "data" | "skill" | "plugin";

const HISTORY_KEY = "pc_search_history_v1";
const MAX_HISTORY = 8;

const TABS: { key: SearchTab; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "session", label: "会话" },
  { key: "data", label: "资料" },
  { key: "skill", label: "技能" },
  { key: "plugin", label: "插件" },
];

interface DataRow {
  id: string;
  title: string;
  kind?: string;
  kb?: string;
}

interface Row {
  key: string;
  run: () => void;
}

interface Group {
  key: string;
  label: string;
  count: number;
  rows: Row[];
  /** 组末尾的「查看全部 N 条」或说明空态 */
  tail?: { text: string; tone: "more" | "red" | "note"; run?: () => void };
}

function loadHistory(): string[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const arr = raw ? (JSON.parse(raw) as unknown) : [];
    if (!Array.isArray(arr)) return [];
    return arr.filter((x): x is string => typeof x === "string" && x.trim() !== "").slice(0, MAX_HISTORY);
  } catch {
    return [];
  }
}

function saveHistory(list: string[]) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, MAX_HISTORY)));
  } catch {
    /* 隐私模式写不进去就只当本次会话有效 */
  }
}

function hhmm(at: number): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

interface Props {
  tasks: TaskItem[];
  activeTaskId: string;
  /** 取用户 Bearer token：资料检索要带鉴权，token 由 App 统一维护 */
  getToken: () => Promise<string>;
  onSelectTask: (id: string) => void;
  onNewChat: () => void;
  onFocusComposer: () => void;
  onOpenLibrary: () => void;
  onClose: () => void;
}

export default function SearchModal({
  tasks,
  activeTaskId,
  getToken,
  onSelectTask,
  onNewChat,
  onFocusComposer,
  onOpenLibrary,
  onClose,
}: Props) {
  const [q, setQ] = useState("");
  const [tab, setTab] = useState<SearchTab>("all");
  const [history, setHistory] = useState<string[]>(() => loadHistory());
  const [dataRows, setDataRows] = useState<DataRow[]>([]);
  const [dataState, setDataState] = useState<"idle" | "loading" | "error">("idle");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const query = q.trim();

  /** 会话候选：系统会话（随手问）不进搜索列表，与左栏口径一致 */
  const sessions = useMemo(
    () => tasks.filter((t) => !t.isSystem && t.id !== "casual"),
    [tasks]
  );

  /* 资料：/api/v1/data 支持 q（匹配标题与标签），输入停顿 260ms 再打，避免每个字符一发 */
  useEffect(() => {
    if (!query) {
      setDataRows([]);
      setDataState("idle");
      return;
    }
    let alive = true;
    setDataState("loading");
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const token = await getToken();
          const res = await fetch(
            `${SERVER_HTTP_BASE}/api/v1/data?q=${encodeURIComponent(query)}&limit=20`,
            { headers: token ? { Authorization: `Bearer ${token}` } : {} }
          );
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const body = (await res.json()) as { items?: unknown[] };
          const items = Array.isArray(body.items) ? body.items : [];
          const rows: DataRow[] = items.map((it, i) => {
            const o = (it ?? {}) as Record<string, unknown>;
            const pick = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : "");
            return {
              id: pick("id") || pick("object_id") || `d${i}`,
              title: pick("title") || pick("name") || pick("file_name") || "未命名资料",
              kind: pick("kind") || pick("type") || pick("mime") || "",
              kb: pick("kb_name") || pick("knowledge_base_name") || pick("workspace_name") || "",
            };
          });
          if (!alive) return;
          setDataRows(rows);
          setDataState("idle");
        } catch {
          if (!alive) return;
          setDataRows([]);
          setDataState("error");
        }
      })();
    }, 260);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [query, getToken]);

  const hitHistory = (text: string) => {
    const next = [text, ...history.filter((h) => h !== text)].slice(0, MAX_HISTORY);
    setHistory(next);
    saveHistory(next);
  };

  /* ------- 结果模型：按固定分组顺序生成，键盘只在这份扁平表上移动 ------- */
  const groups = useMemo<Group[]>(() => {
    const out: Group[] = [];
    const lower = query.toLowerCase();

    const sessionHits = query
      ? sessions.filter((t) => (t.title || t.tool || "").toLowerCase().includes(lower))
      : [];

    const sessionRows: Row[] = sessionHits.slice(0, 5).map((t) => ({
      key: `s-${t.id}`,
      run: () => {
        onSelectTask(t.id);
        onClose();
      },
    }));

    const dataRowsMapped: Row[] = dataRows.slice(0, 5).map((d) => ({
      key: `d-${d.id}`,
      run: () => {
        onOpenLibrary();
        onClose();
      },
    }));

    const wantSession = tab === "all" || tab === "session";
    const wantData = tab === "all" || tab === "data";

    if (wantSession) {
      out.push({
        key: "session",
        label: "会话",
        count: sessionHits.length,
        rows: sessionRows,
        tail:
          sessionHits.length > 5
            ? { text: `查看全部 ${sessionHits.length} 条`, tone: "more", run: () => setTab("session") }
            : undefined,
      });
    }
    if (wantData) {
      out.push({
        key: "data",
        label: "资料",
        count: dataRows.length,
        rows: dataRowsMapped,
        tail:
          dataRows.length > 5
            ? { text: `查看全部 ${dataRows.length} 条`, tone: "more", run: () => setTab("data") }
            : undefined,
      });
    }
    if (tab === "all" || tab === "skill") {
      out.push({
        key: "skill",
        label: "技能",
        count: 0,
        rows: [],
        tail: { text: "技能清单已接入服务端，请从左侧栏「插件 · 技能」查看实时列表", tone: "note" },
      });
    }
    if (tab === "all" || tab === "plugin") {
      out.push({
        key: "plugin",
        label: "插件",
        count: 0,
        rows: [],
        tail: { text: "连接器清单已接入服务端，请从左侧栏「插件 · 技能」查看实时列表", tone: "note" },
      });
    }
    return out;
  }, [query, tab, sessions, dataRows, onSelectTask, onClose, onOpenLibrary]);

  const flat = useMemo(() => groups.flatMap((g) => g.rows), [groups]);
  /** 只有会话与资料是真数据，技能/插件指引不算「命中」 */
  const contentHits = groups
    .filter((g) => g.key === "session" || g.key === "data")
    .reduce((n, g) => n + g.count, 0);

  /* 结果集变了就把高亮拉回第一条，避免高亮停在已消失的行上 */
  useEffect(() => {
    setActive(0);
  }, [query, tab]);

  const runRow = (row: Row | undefined, remember: boolean) => {
    if (!row) return;
    if (remember && query) hitHistory(query);
    row.run();
  };

  /* 键盘：Esc 关闭并清空；↑↓ 移动高亮；↵ 触发高亮行 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setQ("");
        onClose();
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (flat.length) setActive((i) => (i + 1) % flat.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        if (flat.length) setActive((i) => (i - 1 + flat.length) % flat.length);
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        runRow(flat[active], true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  /* 输入为空时的快捷创建（只保留有真实事件的入口） */
  const quickRows = useMemo<{ key: string; label: string; hint: string; run: () => void }[]>(() => {
    return [
      {
        key: "task",
        label: "新工作任务",
        hint: "↵",
        run: () => {
          onClose();
          onFocusComposer();
        },
      },
      {
        key: "chat",
        label: "新对话",
        hint: "Ctrl + Shift + K",
        run: () => {
          onNewChat();
          onClose();
        },
      },
    ];
  }, [onClose, onFocusComposer, onNewChat]);

  const emptyRows: Row[] = useMemo(() => quickRows.map((r) => ({ key: `q-${r.key}`, run: r.run })), [quickRows]);

  /** 空输入态也用同一套键盘模型：快捷创建四行 + 最近对话前 10 行 */
  const recent = useMemo(() => sessions.slice(0, 10), [sessions]);
  const idleFlat = useMemo<Row[]>(
    () => [
      ...emptyRows,
      ...recent.map((t) => ({
        key: `r-${t.id}`,
        run: () => {
          onSelectTask(t.id);
          onClose();
        },
      })),
    ],
    [emptyRows, recent, onSelectTask, onClose]
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (query) return; // 有输入时走上面那套
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter") {
        if (!idleFlat.length) return;
        e.preventDefault();
        if (e.key === "ArrowDown") setActive((i) => (i + 1) % idleFlat.length);
        else if (e.key === "ArrowUp") setActive((i) => (i - 1 + idleFlat.length) % idleFlat.length);
        else idleFlat[Math.min(active, idleFlat.length - 1)]?.run();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [query, idleFlat, active]);

  const rowIndex = (key: string) => flat.findIndex((r) => r.key === key);

  return (
    <div className="smask" onClick={onClose}>
      <div
        className="smodal"
        data-testid="search-modal"
        role="dialog"
        aria-modal="true"
        aria-label="全局搜索"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sm-top">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="#9A9AA3"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="6.5" />
            <path d="M16 16l4.5 4.5" />
          </svg>
          <input
            ref={inputRef}
            autoFocus
            className="sm-input"
            value={q}
            placeholder="搜索"
            aria-label="全局搜索"
            onChange={(e) => {
              setQ(e.target.value);
            }}
          />
          <button
            type="button"
            className="sm-x"
            aria-label="关闭搜索"
            title="关闭搜索"
            onClick={() => {
              setQ("");
              onClose();
            }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>

        <div className="sm-tabs">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              className={`sm-chip ${tab === t.key ? "on" : ""}`}
              data-testid={`search-tab-${t.key}`}
              aria-pressed={tab === t.key}
              onClick={() => setTab(t.key)}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="sm-body">
          {!query ? (
            <>
              <div className="sm-sec">
                <div className="sm-st">
                  <span>搜索历史</span>
                  <button
                    type="button"
                    className="sm-clear"
                    aria-label="清空搜索历史"
                    onClick={() => {
                      setHistory([]);
                      saveHistory([]);
                    }}
                  >
                    管理
                  </button>
                </div>
                {history.length === 0 ? (
                  <div className="sm-empty">还没有搜索记录</div>
                ) : (
                  <div className="sm-his">
                    {history.map((h) => (
                      <button
                        key={h}
                        type="button"
                        className="sm-hchip"
                        onClick={() => {
                          setQ(h);
                          inputRef.current?.focus();
                        }}
                      >
                        {h}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="sm-sec">
                <div className="sm-st">
                  <span>快捷创建</span>
                </div>
                {quickRows.map((r, i) => (
                  <button
                    key={r.key}
                    type="button"
                    className={`sm-row sm-qrow ${active === i ? "on" : ""}`}
                    onClick={r.run}
                  >
                    <span className="sm-qt">{r.label}</span>
                    <span className="sm-qk">{r.hint}</span>
                  </button>
                ))}
              </div>

              <div className="sm-sec">
                <div className="sm-st">
                  <span>最近对话</span>
                </div>
                {recent.length === 0 ? (
                  <div className="sm-empty">还没有会话</div>
                ) : (
                  recent.map((t, i) => (
                    <button
                      key={t.id}
                      type="button"
                      className={`sm-row sm-srow ${active === emptyRows.length + i ? "on" : ""}`}
                      data-sid={t.id}
                      onClick={() => {
                        onSelectTask(t.id);
                        onClose();
                      }}
                    >
                      <span className="sm-lead" aria-hidden="true" />
                      <span className="sm-title">{t.title || t.tool}</span>
                      <span className="sm-time">{hhmm(t.startedAt)}</span>
                    </button>
                  ))
                )}
              </div>
            </>
          ) : (
            <>
              {contentHits === 0 && (
                <div className="sm-empty">没有匹配的内容</div>
              )}
              {groups.map((g) => (
                <div className="sm-sec" key={g.key} data-group={g.key}>
                  <div className="sm-st">
                    <span>{g.label}</span>
                    <span className="sm-count">{g.count}</span>
                  </div>

                  {g.rows.map((row, i) => {
                    const t = row.key.startsWith("s-")
                      ? sessions.find((x) => `s-${x.id}` === row.key)
                      : null;
                    const d = row.key.startsWith("d-")
                      ? dataRows.find((x) => `d-${x.id}` === row.key)
                      : null;
                    const idx = rowIndex(row.key);
                    if (t) {
                      return (
                        <button
                          key={row.key}
                          type="button"
                          className={`sm-row sm-srow ${idx === active ? "on" : ""} ${
                            t.id === activeTaskId ? "cur" : ""
                          }`}
                          data-sid={t.id}
                          onClick={() => runRow(row, true)}
                        >
                          <span className="sm-lead" aria-hidden="true" />
                          <span className="sm-title">{t.title || t.tool}</span>
                        </button>
                      );
                    }
                    if (d) {
                      return (
                        <button
                          key={row.key}
                          type="button"
                          className={`sm-row sm-drow ${idx === active ? "on" : ""}`}
                          onClick={() => runRow(row, true)}
                        >
                          <span className="sm-badge">{d.kind || "资料"}</span>
                          <span className="sm-dtext">
                            <span className="sm-title">{d.title}</span>
                            {d.kb && <span className="sm-sub">{d.kb}</span>}
                          </span>
                        </button>
                      );
                    }
                    return (
                      <button
                        key={row.key}
                        type="button"
                        className={`sm-row ${idx === active ? "on" : ""}`}
                        onClick={() => runRow(row, true)}
                      >
                        <span className="sm-title">{row.key.slice(2)}</span>
                        <span className="sm-time">{i}</span>
                      </button>
                    );
                  })}

                  {g.tail &&
                    (g.tail.tone === "red" ? (
                      <div className="sm-red">{g.tail.text}</div>
                    ) : g.tail.tone === "note" ? (
                      <div className="sm-empty">{g.tail.text}</div>
                    ) : (
                      <button type="button" className="sm-more" onClick={g.tail.run}>
                        {g.tail.text}
                      </button>
                    ))}
                  {g.key === "data" && dataState === "loading" && <div className="sm-empty">资料检索中…</div>}
                </div>
              ))}
            </>
          )}
        </div>

        <div className="sm-foot">
          <span>退出搜索 Esc</span>
          <span>移动光标 ↑↓</span>
          <span>选择条目 ↵</span>
        </div>
      </div>
    </div>
  );
}
