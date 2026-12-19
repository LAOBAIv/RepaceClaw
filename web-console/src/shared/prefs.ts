/** 偏好设置：统一走后端 GET/PUT /api/v1/prefs，本地 localStorage 只做缓存（断网可读）。
 *  - Web 与 H5 共用同一份 prefs 结构，字段名与后端契约一致
 *  - 主题 / 字号 / 密度会实时写到 <html data-theme / data-font / data-density> 上，刷新后按缓存恢复
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api";

export const PREFS_KEY = "repace_prefs_v1";
/** 偏好变化时派发的窗口事件：发送框等组件据此即时跟随（不重复拉接口） */
export const PREFS_EVENT = "repace-prefs-changed";

export type WorkMode = "auto" | "confirm" | "readonly";
export type ThemeMode = "light" | "dark" | "system";
export type FontSize = "small" | "medium" | "large";
export type Density = "loose" | "compact";

export interface ShortcutMap {
  new_session: string;
  search: string;
  toggle_sidebar: string;
  send: string;
  stop: string;
}

export interface Prefs {
  theme: ThemeMode;
  font_size: FontSize;
  density: Density;
  autostart: boolean;
  answer_video: boolean;
  open_local_file: boolean;
  open_web_link: boolean;
  work_mode: WorkMode;
  shortcuts: ShortcutMap;
  retention_days: number;
  allow_upload: boolean;
  allow_external_link: boolean;
  confirm_destructive: boolean;
  avatar_tone: "blue" | "purple" | "gray";
  voice: "gentle" | "clear" | "calm";
  memory_enabled: boolean;
}

export const DEFAULT_PREFS: Prefs = {
  theme: "light",
  font_size: "medium",
  density: "loose",
  autostart: true,
  answer_video: true,
  open_local_file: true,
  open_web_link: false,
  work_mode: "auto",
  shortcuts: {
    new_session: "Ctrl+K",
    search: "Ctrl+F",
    toggle_sidebar: "Ctrl+B",
    send: "Enter",
    stop: "Esc"
  },
  retention_days: 30,
  allow_upload: true,
  allow_external_link: false,
  confirm_destructive: true,
  avatar_tone: "blue",
  voice: "gentle",
  memory_enabled: false
};

export const SHORTCUT_LABEL: Record<keyof ShortcutMap, string> = {
  new_session: "新建会话",
  search: "搜索会话",
  toggle_sidebar: "展开侧栏",
  send: "发送",
  stop: "停止"
};

const THEMES: ThemeMode[] = ["light", "dark", "system"];
const FONTS: FontSize[] = ["small", "medium", "large"];
const DENSITIES: Density[] = ["loose", "compact"];
const MODES: WorkMode[] = ["auto", "confirm", "readonly"];

function pickEnum<T extends string>(value: unknown, allowed: T[], fallback: T): T {
  return typeof value === "string" && (allowed as string[]).includes(value) ? (value as T) : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** 后端可能返回半份数据：逐字段白名单合并，坏值回落默认，不让旧数据把界面弄崩 */
export function mergePrefs(raw: unknown): Prefs {
  const src = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const sc = (src.shortcuts && typeof src.shortcuts === "object" ? src.shortcuts : {}) as Record<string, unknown>;
  const days = Number(src.retention_days);
  return {
    theme: pickEnum(src.theme, THEMES, DEFAULT_PREFS.theme),
    font_size: pickEnum(src.font_size, FONTS, DEFAULT_PREFS.font_size),
    density: pickEnum(src.density, DENSITIES, DEFAULT_PREFS.density),
    autostart: bool(src.autostart, DEFAULT_PREFS.autostart),
    answer_video: bool(src.answer_video, DEFAULT_PREFS.answer_video),
    open_local_file: bool(src.open_local_file, DEFAULT_PREFS.open_local_file),
    open_web_link: bool(src.open_web_link, DEFAULT_PREFS.open_web_link),
    work_mode: pickEnum(src.work_mode, MODES, DEFAULT_PREFS.work_mode),
    shortcuts: {
      new_session: typeof sc.new_session === "string" && sc.new_session ? sc.new_session : DEFAULT_PREFS.shortcuts.new_session,
      search: typeof sc.search === "string" && sc.search ? sc.search : DEFAULT_PREFS.shortcuts.search,
      toggle_sidebar:
        typeof sc.toggle_sidebar === "string" && sc.toggle_sidebar ? sc.toggle_sidebar : DEFAULT_PREFS.shortcuts.toggle_sidebar,
      send: typeof sc.send === "string" && sc.send ? sc.send : DEFAULT_PREFS.shortcuts.send,
      stop: typeof sc.stop === "string" && sc.stop ? sc.stop : DEFAULT_PREFS.shortcuts.stop
    },
    retention_days: Number.isFinite(days) && days > 0 ? Math.min(3650, Math.round(days)) : DEFAULT_PREFS.retention_days,
    allow_upload: bool(src.allow_upload, DEFAULT_PREFS.allow_upload),
    allow_external_link: bool(src.allow_external_link, DEFAULT_PREFS.allow_external_link),
    confirm_destructive: bool(src.confirm_destructive, DEFAULT_PREFS.confirm_destructive),
    avatar_tone: pickEnum(src.avatar_tone, ["blue", "purple", "gray"] as const, DEFAULT_PREFS.avatar_tone),
    voice: pickEnum(src.voice, ["gentle", "clear", "calm"] as const, DEFAULT_PREFS.voice),
    memory_enabled: bool(src.memory_enabled, DEFAULT_PREFS.memory_enabled)
  };
}

export function readLocalPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    return mergePrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function writeLocalPrefs(prefs: Prefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* 隐私模式写不进去，不影响本次使用 */
  }
}

/** 主题/字号/密度落到 <html> 上：CSS 侧只认这三个 data 属性 */
export function applyPrefs(prefs: Prefs): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const resolved =
    prefs.theme === "system"
      ? window.matchMedia?.("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : prefs.theme;
  root.dataset.theme = resolved;
  root.dataset.font = prefs.font_size;
  root.dataset.density = prefs.density;
}

export function isNotReady(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 501);
}

export function prefsErrorText(err: unknown): string {
  if (isNotReady(err)) return "接口未就绪：/api/v1/prefs（当前改动只存本地）";
  if (err instanceof ApiError) return `HTTP ${err.status} · ${err.detail || "写入失败"}`;
  return (err as Error)?.message ?? "写入失败";
}

export type PrefsSync = "idle" | "saving" | "saved" | "local";

export interface UsePrefs {
  prefs: Prefs;
  sync: PrefsSync;
  error: string | null;
  setPref: <K extends keyof Prefs>(key: K, value: Prefs[K]) => void;
  patch: (part: Partial<Prefs>) => void;
  reload: () => Promise<void>;
}

/** 偏好读写：先本地、再远端；远端未就绪时保持「只存本地」并给出接口名 */
export function usePrefs(active = true): UsePrefs {
  const [prefs, setPrefs] = useState<Prefs>(() => readLocalPrefs());
  const [sync, setSync] = useState<PrefsSync>("idle");
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    applyPrefs(prefs);
    return () => {
      alive.current = false;
    };
    // 只在挂载与主题/字号/密度变化时重落 DOM
  }, [prefs.theme, prefs.font_size, prefs.density]); // eslint-disable-line react-hooks/exhaustive-deps

  const reload = useCallback(async () => {
    try {
      const remote = await api.getPrefs();
      const merged = mergePrefs({ ...prefs, ...remote });
      if (!alive.current) return;
      setPrefs(merged);
      writeLocalPrefs(merged);
      applyPrefs(merged);
      setSync("saved");
      setError(null);
    } catch (err) {
      if (!alive.current) return;
      setSync("local");
      setError(prefsErrorText(err));
    }
  }, [prefs]);

  useEffect(() => {
    if (!active) return;
    void reload();
    // 只在首次打开时拉一次，避免每次改一个开关都重新 GET
  }, [active]); // eslint-disable-line react-hooks/exhaustive-deps

  const persist = useCallback((next: Prefs) => {
    writeLocalPrefs(next);
    applyPrefs(next);
    /* 通知同页其它组件（发送框读工作模式） */
    try {
      window.dispatchEvent(new CustomEvent(PREFS_EVENT, { detail: next }));
    } catch {
      /* 老浏览器不支持 CustomEvent 构造时忽略 */
    }
    if (timer.current) window.clearTimeout(timer.current);
    setSync("saving");
    timer.current = window.setTimeout(() => {
      api
        .putPrefs({ ...next })
        .then(() => {
          if (!alive.current) return;
          setSync("saved");
          setError(null);
        })
        .catch((err) => {
          if (!alive.current) return;
          setSync("local");
          setError(prefsErrorText(err));
        });
    }, 350);
  }, []);

  const patch = useCallback(
    (part: Partial<Prefs>) => {
      setPrefs((prev) => {
        const next = { ...prev, ...part };
        persist(next);
        return next;
      });
    },
    [persist]
  );

  const setPref = useCallback(
    <K extends keyof Prefs>(key: K, value: Prefs[K]) => {
      setPrefs((prev) => {
        const next = { ...prev, [key]: value };
        persist(next);
        return next;
      });
    },
    [persist]
  );

  return { prefs, sync, error, setPref, patch, reload };
}

/** 只读快照：给发送框这类只需要「当前档位」的组件用，不触发任何请求 */
export function usePrefsSnapshot(): Prefs {
  const [snap, setSnap] = useState<Prefs>(() => readLocalPrefs());
  useEffect(() => {
    const onCustom = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      setSnap(detail && typeof detail === "object" ? mergePrefs(detail) : readLocalPrefs());
    };
    const onStorage = () => setSnap(readLocalPrefs());
    window.addEventListener(PREFS_EVENT, onCustom as EventListener);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(PREFS_EVENT, onCustom as EventListener);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  return snap;
}

/** 快捷键冲突检测：返回被占用的那项标签，没有冲突返回 null */
export function shortcutConflict(shortcuts: ShortcutMap, key: keyof ShortcutMap, combo: string): string | null {
  const target = combo.trim().toLowerCase();
  for (const [k, v] of Object.entries(shortcuts) as [keyof ShortcutMap, string][]) {
    if (k === key) continue;
    if (v.trim().toLowerCase() === target) return SHORTCUT_LABEL[k];
  }
  return null;
}

/** 判断键盘事件是否匹配某个组合串（默认「Enter」发送；Shift+Enter 仍换行） */
export function matchesShortcut(
  event: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean },
  combo: string
): boolean {
  const raw = (combo || "Enter").trim();
  const parts = raw.split("+").map((p) => p.trim()).filter(Boolean);
  const target = parts[parts.length - 1] ?? "Enter";
  const wantCtrl = parts.some((p) => p.toLowerCase() === "ctrl");
  const wantMeta = parts.some((p) => p.toLowerCase() === "cmd" || p.toLowerCase() === "meta");
  const wantAlt = parts.some((p) => p.toLowerCase() === "alt");
  const wantShift = parts.some((p) => p.toLowerCase() === "shift");
  if (event.key.toLowerCase() !== target.toLowerCase()) return false;
  return (
    event.ctrlKey === wantCtrl &&
    event.metaKey === wantMeta &&
    event.altKey === wantAlt &&
    event.shiftKey === wantShift
  );
}

/** 把 KeyboardEvent 压成「Ctrl+Shift+K」这种组合串 */
export function comboOf(event: KeyboardEvent): string | null {
  const key = event.key;
  if (key === "Control" || key === "Shift" || key === "Alt" || key === "Meta") return null;
  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.metaKey) parts.push("Cmd");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  const name = key.length === 1 ? key.toUpperCase() : key;
  parts.push(name);
  return parts.join("+");
}
