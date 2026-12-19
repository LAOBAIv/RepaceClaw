import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  downloadDataObject,
  listConnectors,
  listSkills,
  isSystemConnector,
  patchConnector,
  uploadDataObject,
  type ConnectorInfo,
  type DataObjectInfo,
  type SkillInfo,
} from "../lib/api";
import { extractList, normalizeSkill } from "./FeatureHub";
import { IconCheck, IconChevronDown, IconFile } from "./Icons";

const RECENT_SKILLS_KEY = "repace_skill_recent_v1";

type EntryKind = "skills" | "plugins" | "files";

interface ChipsProps {
  getToken: () => Promise<string>;
  selectedSkills: SkillInfo[];
  onChangeSkills: (next: SkillInfo[]) => void;
  selectedPlugins: ConnectorInfo[];
  onChangePlugins: (next: ConnectorInfo[]) => void;
  selectedFiles: DataObjectInfo[];
  onChangeFiles: (next: DataObjectInfo[]) => void;
  /** 当前真实会话 id（空串 / casual 时为 ""） */
  sessionId: string;
  /** 当前会话已关联文件（唯一来源 GET /sessions/{id}/files） */
  sessionFiles: DataObjectInfo[];
  onEnsureSessionForFiles: (titleHint?: string) => Promise<string | null>;
  onBindSessionFiles: (
    sid: string,
    dataIds: string[]
  ) => Promise<{ ok: boolean; error?: string; files?: DataObjectInfo[] }>;
  onRefreshSessionFiles: (sid?: string) => Promise<DataObjectInfo[]>;
  modelOpen: boolean;
  reasoningOpen: boolean;
  sheetOpen?: boolean;
  onBeforeOpen: () => void;
  onManagePlugins: () => void;
  onToast: (msg: string) => void;
  /** 可选：输入容器内部的面板挂载点；提供时展开面板内嵌在输入容器内（参考 B），不再固定悬浮 */
  getPanelHost?: () => HTMLElement | null;
}

interface TagsProps {
  getToken: () => Promise<string>;
  selectedSkills: SkillInfo[];
  onChangeSkills: (next: SkillInfo[]) => void;
  selectedPlugins: ConnectorInfo[];
  onChangePlugins: (next: ConnectorInfo[]) => void;
  selectedFiles: DataObjectInfo[];
  onChangeFiles: (next: DataObjectInfo[]) => void;
  /** 当前会话已关联文件：× 触发 DELETE 解绑并刷新 */
  sessionFiles: DataObjectInfo[];
  onUnbindSessionFile: (dataId: string) => Promise<void>;
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err ?? "未知错误");
}

function extractReason(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const r = raw as Record<string, unknown>;
  for (const key of ["reason", "empty_reason", "message", "detail", "error"]) {
    const v = r[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function fmtBytes(bytes: number | null | undefined): string {
  if (bytes == null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtTime(value: string | null | undefined): string {
  if (!value) return "—";
  const ts = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  const d = new Date(Number.isNaN(ts) ? value : ts);
  if (Number.isNaN(d.getTime())) return value;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function timeValue(value: string | null | undefined): number {
  if (!value) return 0;
  const ts = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  const n = Number.isNaN(ts) ? Date.parse(value) : ts;
  return Number.isNaN(n) ? 0 : n;
}

function firstChar(name: string): string {
  const s = name.trim();
  if (!s) return "?";
  return Array.from(s)[0].toUpperCase();
}

function hueOf(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) % 360;
  return h;
}

function iconStyle(name: string): CSSProperties {
  const h = hueOf(name);
  return { background: `hsl(${h} 68% 93%)`, color: `hsl(${h} 46% 36%)` };
}

function extOf(title: string): string {
  const m = /\.([a-z0-9]{1,6})$/i.exec(title.trim());
  return m ? m[1].toUpperCase() : "";
}

function fileBadge(f: DataObjectInfo): string {
  const ext = extOf(f.title || "");
  if (ext) return ext.slice(0, 4);
  if ((f.mime ?? "").startsWith("image/")) return "IMG";
  if ((f.mime ?? "").includes("pdf")) return "PDF";
  return "FILE";
}

function isImageFile(f: DataObjectInfo): boolean {
  if ((f.mime ?? "").toLowerCase().startsWith("image/")) return true;
  return /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(f.title || "");
}

function readRecentSkills(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_SKILLS_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === "string" && x.trim() !== "");
  } catch {
    /* 本地记录不可读时视为无常用技能 */
  }
  return [];
}

function normalizeConnector(raw: unknown): ConnectorInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id : r.id == null ? "" : String(r.id);
  if (!id) return null;
  const name = typeof r.name === "string" && r.name.trim() ? r.name : id;
  const status = typeof r.status === "string" ? r.status : "disabled";
  return {
    id,
    name,
    status,
    kind: r.kind == null ? undefined : String(r.kind),
    version: r.version == null ? undefined : String(r.version),
    desc: r.desc == null ? (r.description == null ? undefined : String(r.description)) : String(r.desc),
  };
}

export function ComposerEntryChips({
  getToken,
  selectedSkills,
  onChangeSkills,
  selectedPlugins,
  onChangePlugins,
  selectedFiles,
  onChangeFiles,
  sessionId,
  sessionFiles,
  onEnsureSessionForFiles,
  onBindSessionFiles,
  onRefreshSessionFiles,
  modelOpen,
  reasoningOpen,
  sheetOpen = false,
  onBeforeOpen,
  onManagePlugins,
  onToast,
  getPanelHost,
}: ChipsProps) {
  const [open, setOpen] = useState<EntryKind | null>(null);
  const [query, setQuery] = useState("");
  const [actionErr, setActionErr] = useState("");
  const searchRef = useRef<HTMLInputElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const [popPos, setPopPos] = useState<{ left: number; bottom: number; width: number } | null>(null);
  const getTokenRef = useRef(getToken);
  getTokenRef.current = getToken;
  const onManagePluginsRef = useRef(onManagePlugins);
  onManagePluginsRef.current = onManagePlugins;
  const getPanelHostRef = useRef(getPanelHost);
  getPanelHostRef.current = getPanelHost;
  const renderEntryPanel = (node: ReactNode) => {
    const host = getPanelHostRef.current?.() ?? null;
    return host ? createPortal(node, host) : node;
  };
  const onEnsureSessionForFilesRef = useRef(onEnsureSessionForFiles);
  onEnsureSessionForFilesRef.current = onEnsureSessionForFiles;
  const onBindSessionFilesRef = useRef(onBindSessionFiles);
  onBindSessionFilesRef.current = onBindSessionFiles;
  const onRefreshSessionFilesRef = useRef(onRefreshSessionFiles);
  onRefreshSessionFilesRef.current = onRefreshSessionFiles;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [skillsErr, setSkillsErr] = useState("");
  const [skillReason, setSkillReason] = useState("");
  const [recentNames, setRecentNames] = useState<string[]>([]);
  const [skillTick, setSkillTick] = useState(0);

  const [connectors, setConnectors] = useState<ConnectorInfo[]>([]);
  const [connLoading, setConnLoading] = useState(false);
  const [connErr, setConnErr] = useState("");
  const [pluginTick, setPluginTick] = useState(0);
  const [busyConnectorId, setBusyConnectorId] = useState("");

  const [filesLoading, setFilesLoading] = useState(false);
  const [filesErr, setFilesErr] = useState("");
  const [fileTick, setFileTick] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [uploadMsg, setUploadMsg] = useState("");
  const [uploadErr, setUploadErr] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  /** 打开弹层时重置本地搜索/错误，聚焦搜索框；关闭其它浮层由 App 的 onBeforeOpen 完成 */
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActionErr("");
    setUploadMsg("");
    setUploadErr("");
    const t = window.setTimeout(() => searchRef.current?.focus(), 0);
    return () => window.clearTimeout(t);
  }, [open]);

  /** 弹层固定定位在输入区上方：宽度宽贴输入区（上限 920），窄窗自适应，不溢出窗口 */
  useEffect(() => {
    if (!open || getPanelHostRef.current?.()) {
      setPopPos(null);
      return;
    }
    const update = () => {
      const host = popRef.current?.closest(".composer") as HTMLElement | null;
      const anchor = host ?? (popRef.current?.parentElement as HTMLElement | null);
      if (!anchor) return;
      const r = anchor.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = Math.max(280, Math.min(920, vw - 48, r.width - 24));
      const left = Math.max(12, Math.min(r.left + 12 + (r.width - 24 - width) / 2, vw - width - 12));
      const bottom = Math.max(12, vh - r.top + 8);
      setPopPos({ left, bottom, width });
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [open]);

  /** 模型 / 推理强度浮层或底部设备/账号弹层打开时，关闭本组弹层（全局互斥） */
  useEffect(() => {
    if (modelOpen || reasoningOpen || sheetOpen) setOpen(null);
  }, [modelOpen, reasoningOpen, sheetOpen]);

  /** Esc 关闭当前弹层 */
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  /** 技能列表：真实 GET /api/v1/skills */
  useEffect(() => {
    if (open !== "skills") return;
    let alive = true;
    setSkillsLoading(true);
    setSkillsErr("");
    setRecentNames(readRecentSkills());
    void (async () => {
      try {
        const token = await getTokenRef.current();
        const raw = await listSkills(token);
        if (!alive) return;
        const list = extractList(raw, ["skills", "items", "data"])
          .map(normalizeSkill)
          .filter((x): x is SkillInfo => Boolean(x));
        setSkills(list);
        setSkillReason(extractReason(raw));
        setSkillsErr("");
      } catch (e) {
        if (!alive) return;
        setSkills([]);
        setSkillReason("");
        setSkillsErr(errText(e));
      } finally {
        if (alive) setSkillsLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [open, skillTick]);

  /** 插件列表：真实 GET /api/v1/connectors */
  useEffect(() => {
    if (open !== "plugins") return;
    let alive = true;
    setConnLoading(true);
    setConnErr("");
    void (async () => {
      try {
        const token = await getTokenRef.current();
        const raw = await listConnectors(token);
        if (!alive) return;
        const list = extractList(raw, ["connectors", "items", "data"])
          .filter((item) => !isSystemConnector(item))
          .map(normalizeConnector)
          .filter((x): x is ConnectorInfo => Boolean(x));
        setConnectors(list);
        setConnErr("");
      } catch (e) {
        if (!alive) return;
        setConnectors([]);
        setConnErr(errText(e));
      } finally {
        if (alive) setConnLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [open, pluginTick]);

  /** 文件弹层：只读当前会话 GET /sessions/{id}/files（绝不调用全局 /api/v1/data 展示非会话文件） */
  useEffect(() => {
    if (open !== "files") return;
    let alive = true;
    setFilesErr("");
    setActionErr("");
    const sid = sessionIdRef.current;
    if (!sid) {
      setFilesLoading(false);
      return;
    }
    setFilesLoading(true);
    void (async () => {
      try {
        await onRefreshSessionFilesRef.current(sid);
        if (alive) setFilesErr("");
      } catch (e) {
        if (alive) setFilesErr(errText(e));
      } finally {
        if (alive) setFilesLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [open, fileTick, sessionId]);

  const toggleOpen = (kind: EntryKind) => {
    if (open === kind) {
      setOpen(null);
      return;
    }
    onBeforeOpen();
    setOpen(kind);
  };

  const q = query.trim().toLowerCase();
  const matches = (...parts: (string | null | undefined)[]) =>
    !q || parts.filter(Boolean).join(" ").toLowerCase().includes(q);

  const filteredSkills = skills.filter((s) => matches(s.name, s.description ?? s.desc ?? ""));
  const recentSkills = filteredSkills.filter((s) => recentNames.includes(s.name));
  const filteredConnectors = connectors.filter((c) => matches(c.name, c.desc ?? "", c.kind ?? ""));

  /** 文件弹层只认当前会话：sessionFiles 来自 GET /sessions/{id}/files，按最近时间倒序取前 10 条 */
  const recentSessionFiles = [...sessionFiles]
    .sort(
      (a, b) =>
        timeValue(b.updated_at || b.created_at || b.bound_at) -
        timeValue(a.updated_at || a.created_at || a.bound_at)
    )
    .slice(0, 10);
  const filteredSessionFiles = recentSessionFiles.filter((f) =>
    matches(f.title, f.mime ?? "", f.filename ?? "")
  );

  const toggleSkill = (s: SkillInfo) => {
    if (selectedSkills.some((x) => x.id === s.id)) {
      onChangeSkills(selectedSkills.filter((x) => x.id !== s.id));
    } else {
      onChangeSkills([...selectedSkills, s]);
    }
  };

  const toggleFile = (f: DataObjectInfo) => {
    if (selectedFiles.some((x) => x.id === f.id)) {
      onChangeFiles(selectedFiles.filter((x) => x.id !== f.id));
    } else {
      onChangeFiles([...selectedFiles, f]);
    }
  };

  const clickConnector = async (c: ConnectorInfo) => {
    if (busyConnectorId) return;
    const already = selectedPlugins.some((x) => x.id === c.id);
    if (already) {
      onChangePlugins(selectedPlugins.filter((x) => x.id !== c.id));
      return;
    }
    if (c.status === "enabled") {
      onChangePlugins([...selectedPlugins, c]);
      return;
    }
    setBusyConnectorId(c.id);
    setActionErr("");
    try {
      const token = await getTokenRef.current();
      await patchConnector(token, c.id, "enabled");
      const enabled: ConnectorInfo = { ...c, status: "enabled" };
      setConnectors((prev) => prev.map((x) => (x.id === c.id ? { ...x, status: "enabled" } : x)));
      if (!selectedPlugins.some((x) => x.id === c.id)) {
        onChangePlugins([...selectedPlugins, enabled]);
      }
      onToast(`已启用插件 ${c.name}`);
    } catch (e) {
      const msg = errText(e);
      setActionErr(`启用插件失败：${msg}`);
      onToast(`启用插件失败：${msg}`);
    } finally {
      setBusyConnectorId("");
    }
  };

  const onUploadPicked = async (file: File | null) => {
    if (!file || uploading) return;
    setUploading(true);
    setUploadErr("");
    setUploadMsg("");
    try {
      // 未创建会话时先创建会话再上传绑定；创建失败不丢文件也不假成功
      let sid = sessionIdRef.current;
      if (!sid) {
        const created = await onEnsureSessionForFilesRef.current(file.name);
        if (!created) {
          setUploadErr("上传失败：未能创建会话");
          onToast("上传失败：未能创建会话");
          return;
        }
        sid = created;
      }
      const token = await getTokenRef.current();
      const form = new FormData();
      form.append("file", file);
      form.append("kind", "file");
      form.append("visibility", "dept");
      const res = await uploadDataObject(token, form);
      if (!res.id) throw new Error("上传接口未返回文件 id");
      const title =
        (typeof res.title === "string" && res.title.trim()) || res.id || file.name || "未命名文件";
      const bind = await onBindSessionFilesRef.current(sid, [res.id]);
      if (!bind.ok) {
        const msg = `文件已上传但绑定本会话失败：${bind.error || "未知错误"}`;
        setUploadErr(msg);
        onToast(msg);
        setFileTick((n) => n + 1);
        return;
      }
      try {
        await onRefreshSessionFilesRef.current(sid);
      } catch {
        /* 绑定回调已刷新；此处失败不覆盖成功消息 */
      }
      const msg = `已上传 ${title}`;
      setUploadMsg(msg);
      onToast(msg);
      setFileTick((n) => n + 1);
    } catch (e) {
      const msg = errText(e);
      setUploadErr(`上传失败：${msg}`);
      onToast(`上传失败：${msg}`);
    } finally {
      setUploading(false);
    }
  };

  const renderSkillRow = (s: SkillInfo) => {
    const on = selectedSkills.some((x) => x.id === s.id);
    const desc = s.description ?? s.desc ?? "";
    return (
      <button
        type="button"
        key={s.id}
        className={`entry-row${on ? " is-selected" : ""}`}
        data-testid="entry-skill-row"
        data-skill-id={s.id}
        aria-pressed={on}
        onClick={() => toggleSkill(s)}
      >
        <span className="entry-ico" style={iconStyle(s.name)} aria-hidden="true">
          {firstChar(s.name)}
        </span>
        <span className="entry-line">
          <span className="entry-name">{s.name}</span>
          {desc ? <span className="entry-desc">{desc}</span> : null}
        </span>
        {on && (
          <span className="entry-check" aria-hidden="true">
            <IconCheck size={14} />
          </span>
        )}
      </button>
    );
  };

  return (
    <>
      <div className="model-wrap entry-wrap">
        <button
          type="button"
          className={`chip entry-chip${open === "skills" ? " is-open" : ""}`}
          onClick={() => toggleOpen("skills")}
          aria-haspopup="dialog"
          aria-expanded={open === "skills"}
          aria-label="选择技能"
          title="技能"
          data-testid="composer-chip-skills"
        >
          <span className="entry-chip-ico" aria-hidden="true">
            ✦
          </span>
          <span className="chip-name">技能</span>
          {selectedSkills.length > 0 && <span className="entry-count">{selectedSkills.length}</span>}
          <span className="cv">
            <IconChevronDown size={13} />
          </span>
        </button>
        {open === "skills" && (
          <>
            <button type="button" className="model-scrim" aria-label="关闭技能弹层" onClick={() => setOpen(null)} />
            {renderEntryPanel(
            <div
              ref={popRef}
              className="entry-pop"
              role="dialog"
              aria-label="选择技能"
              data-testid="composer-pop-skills"
              style={!getPanelHostRef.current?.() && popPos ? { left: popPos.left, bottom: popPos.bottom, width: popPos.width } : undefined}
            >
              <div className="entry-scroll">
                {skillsErr ? (
                  <div className="entry-state err" role="alert">
                    <span>技能读取失败：{skillsErr}</span>
                    <button type="button" className="entry-mini-btn" onClick={() => setSkillTick((n) => n + 1)}>
                      重试
                    </button>
                  </div>
                ) : skillsLoading && skills.length === 0 ? (
                  <div className="entry-state">读取中…</div>
                ) : skills.length === 0 ? (
                  <div className="entry-state">
                    {skillReason ? `技能列表为空：${skillReason}` : "暂无可用技能"}
                  </div>
                ) : filteredSkills.length === 0 ? (
                  <div className="entry-state">没有匹配“{query.trim()}”的技能</div>
                ) : (
                  <>
                    {recentSkills.length > 0 && (
                      <>
                        <div className="entry-group">常用 ({recentSkills.length})</div>
                        {recentSkills.map((s) => renderSkillRow(s))}
                      </>
                    )}
                    <div className="entry-group">全部技能 ({filteredSkills.length})</div>
                    {filteredSkills.map((s) => renderSkillRow(s))}
                  </>
                )}
              </div>
              <div className="entry-foot entry-actions">
                <span className="entry-foot-info">已选 {selectedSkills.length} 个</span>
                <button
                  type="button"
                  className="entry-foot-btn ghost"
                  disabled={selectedSkills.length === 0}
                  onClick={() => onChangeSkills([])}
                >
                  清空所选
                </button>
              </div>
              <div className="entry-search">
                <input
                  ref={searchRef}
                  className="entry-search-input"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索技能名称或描述"
                  aria-label="搜索技能"
                />
              </div>
            </div>
            )}
          </>
        )}
      </div>

      <div className="model-wrap entry-wrap">
        <button
          type="button"
          className={`chip entry-chip${open === "plugins" ? " is-open" : ""}`}
          onClick={() => toggleOpen("plugins")}
          aria-haspopup="dialog"
          aria-expanded={open === "plugins"}
          aria-label="选择插件"
          title="插件"
          data-testid="composer-chip-plugins"
        >
          <span className="entry-chip-ico" aria-hidden="true">
            ◈
          </span>
          <span className="chip-name">插件</span>
          {selectedPlugins.length > 0 && <span className="entry-count">{selectedPlugins.length}</span>}
          <span className="cv">
            <IconChevronDown size={13} />
          </span>
        </button>
        {open === "plugins" && (
          <>
            <button type="button" className="model-scrim" aria-label="关闭插件弹层" onClick={() => setOpen(null)} />
            {renderEntryPanel(
            <div
              ref={popRef}
              className="entry-pop"
              role="dialog"
              aria-label="选择插件"
              data-testid="composer-pop-plugins"
              style={!getPanelHostRef.current?.() && popPos ? { left: popPos.left, bottom: popPos.bottom, width: popPos.width } : undefined}
            >
              <div className="entry-scroll">
                {actionErr && (
                  <div className="entry-state err" role="alert">
                    {actionErr}
                  </div>
                )}
                {connErr ? (
                  <div className="entry-state err" role="alert">
                    <span>插件读取失败：{connErr}</span>
                    <button type="button" className="entry-mini-btn" onClick={() => setPluginTick((n) => n + 1)}>
                      重试
                    </button>
                  </div>
                ) : connLoading && connectors.length === 0 ? (
                  <div className="entry-state">读取中…</div>
                ) : connectors.length === 0 ? (
                  <div className="entry-state">暂无可用插件</div>
                ) : filteredConnectors.length === 0 ? (
                  <div className="entry-state">没有匹配“{query.trim()}”的插件</div>
                ) : (
                  filteredConnectors.map((c) => {
                    const on = selectedPlugins.some((x) => x.id === c.id);
                    const enabled = c.status === "enabled";
                    const busy = busyConnectorId === c.id;
                    return (
                      <button
                        type="button"
                        key={c.id}
                        className={`entry-row${on ? " is-selected" : ""}`}
                        data-testid="entry-plugin-row"
                        data-plugin-id={c.id}
                        aria-pressed={on}
                        disabled={Boolean(busyConnectorId)}
                        onClick={() => void clickConnector(c)}
                      >
                        <span className="entry-ico" style={iconStyle(c.name)} aria-hidden="true">
                          {firstChar(c.name)}
                        </span>
                        <span className="entry-line">
                          <span className="entry-name">{c.name}</span>
                          {c.kind && (
                            <span className={`entry-kind${c.kind === "mcp" ? " mcp" : ""}`}>
                              {c.kind === "mcp" ? "MCP" : c.kind}
                            </span>
                          )}
                          {c.desc ? <span className="entry-desc">{c.desc}</span> : null}
                        </span>
                        <span className={`entry-status${enabled ? " on" : ""}`}>
                          <span className="entry-dot" aria-hidden="true" />
                          {busy ? "处理中…" : enabled ? "已启用" : "未启用"}
                        </span>
                        {on && (
                          <span className="entry-check" aria-hidden="true">
                            <IconCheck size={14} />
                          </span>
                        )}
                      </button>
                    );
                  })
                )}
              </div>
              <div className="entry-foot entry-foot-col entry-actions">
                <button
                  type="button"
                  className="entry-foot-btn entry-action-row"
                  aria-label="＋ 添加插件"
                  data-testid="plugins-add-entry"
                  onClick={() => {
                    setOpen(null);
                    onManagePluginsRef.current();
                  }}
                >
                  <span className="entry-action-ico" aria-hidden="true">＋</span>
                  <span className="entry-action-label">添加插件</span>
                  <span className="entry-action-arrow" aria-hidden="true">↗</span>
                </button>
                <button
                  type="button"
                  className="entry-foot-btn entry-action-row"
                  aria-label="⚙ 管理插件"
                  data-testid="plugins-manage-entry"
                  onClick={() => {
                    setOpen(null);
                    onManagePluginsRef.current();
                  }}
                >
                  <span className="entry-action-ico" aria-hidden="true">⚙</span>
                  <span className="entry-action-label">管理插件</span>
                  <span className="entry-action-arrow" aria-hidden="true">↗</span>
                </button>
              </div>
              <div className="entry-search">
                <input
                  ref={searchRef}
                  className="entry-search-input"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索插件名称或描述"
                  aria-label="搜索插件"
                />
              </div>
            </div>
            )}
          </>
        )}
      </div>

      <div className="model-wrap entry-wrap">
        <button
          type="button"
          className={`chip entry-chip${open === "files" ? " is-open" : ""}`}
          onClick={() => toggleOpen("files")}
          aria-haspopup="dialog"
          aria-expanded={open === "files"}
          aria-label="选择文件"
          title="文件"
          data-testid="composer-chip-files"
        >
          <span className="entry-chip-ico" aria-hidden="true">
            ▤
          </span>
          <span className="chip-name">文件</span>
          {selectedFiles.length > 0 && <span className="entry-count">{selectedFiles.length}</span>}
          <span className="cv">
            <IconChevronDown size={13} />
          </span>
        </button>
        {open === "files" && (
          <>
            <button type="button" className="model-scrim" aria-label="关闭文件弹层" onClick={() => setOpen(null)} />
            {renderEntryPanel(
            <div
              ref={popRef}
              className="entry-pop"
              role="dialog"
              aria-label="选择文件"
              data-testid="composer-pop-files"
              style={!getPanelHostRef.current?.() && popPos ? { left: popPos.left, bottom: popPos.bottom, width: popPos.width } : undefined}
            >
              <div className="entry-scroll">
                {actionErr && (
                  <div className="entry-state err" role="alert" data-testid="entry-file-action-err">
                    {actionErr}
                  </div>
                )}
                {filesErr && (
                  <div className="entry-state err" role="alert">
                    <span>文件读取失败：{filesErr}</span>
                    <button type="button" className="entry-mini-btn" onClick={() => setFileTick((n) => n + 1)}>
                      重试
                    </button>
                  </div>
                )}
                {filesLoading && sessionFiles.length === 0 ? (
                  <div className="entry-state">读取中…</div>
                ) : (
                  <>
                    <div className="entry-group" data-testid="session-file-group">
                      本会话文件
                      {recentSessionFiles.length > 0 ? ` · 最近 ${recentSessionFiles.length} 条` : ""}
                      {sessionFiles.length > 10 ? `（共 ${sessionFiles.length} 条，右侧「查看文件」管理全部）` : ""}
                    </div>
                    {sessionFiles.length === 0 ? (
                      <div className="entry-state" data-testid="session-file-empty">
                        {sessionId
                          ? "本会话暂无文件，点击下方「＋ 上传文件」上传并自动绑定当前会话"
                          : "尚未创建会话；点击「＋ 上传文件」会自动创建会话并绑定"}
                      </div>
                    ) : filteredSessionFiles.length === 0 ? (
                      <div className="entry-state">没有匹配“{query.trim()}”的本会话文件</div>
                    ) : (
                      filteredSessionFiles.map((f) => {
                        const on = selectedFiles.some((x) => x.id === f.id);
                        return (
                          <button
                            type="button"
                            key={f.id}
                            className={`entry-row entry-file-row${on ? " is-selected" : ""}`}
                            data-testid="session-file-row"
                            data-file-id={f.id}
                            data-session-id={f.session_id ?? sessionId}
                            aria-pressed={on}
                            onClick={() => toggleFile(f)}
                          >
                            <span className="entry-ico file" style={iconStyle(f.title)} aria-hidden="true">
                              {fileBadge(f)}
                            </span>
                            <span className="entry-line">
                              <span className="entry-name">{f.title || f.filename || f.id}</span>
                              <span className="entry-desc">
                                {fmtBytes(f.size_bytes ?? f.size)} · {fmtTime(f.updated_at || f.created_at)}
                              </span>
                            </span>
                            {on && (
                              <span className="entry-check" aria-hidden="true">
                                <IconCheck size={14} />
                              </span>
                            )}
                          </button>
                        );
                      })
                    )}
                  </>
                )}
              </div>
              <div className="entry-foot entry-foot-col entry-actions">
                <input
                  ref={fileInputRef}
                  type="file"
                  className="entry-file-input"
                  data-testid="entry-file-input"
                  onChange={(e) => {
                    const picked = e.target.files?.[0] ?? null;
                    e.target.value = "";
                    void onUploadPicked(picked);
                  }}
                />
                <button
                  type="button"
                  className="entry-foot-btn entry-action-row"
                  data-testid="entry-upload-btn"
                  aria-label="＋ 上传文件"
                  disabled={uploading}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <span className="entry-action-ico" aria-hidden="true">＋</span>
                  <span className="entry-action-label">{uploading ? "上传中…" : "上传文件"}</span>
                  <span className="entry-action-arrow" aria-hidden="true">↗</span>
                </button>
                {!sessionId && <span className="entry-upload-hint">未创建会话，上传时自动创建并绑定当前会话</span>}
                {uploadMsg && (
                  <span className="entry-upload-ok" data-testid="entry-upload-ok">
                    {uploadMsg}
                  </span>
                )}
                {uploadErr && (
                  <span className="entry-upload-err" role="alert" data-testid="entry-upload-err">
                    {uploadErr}
                  </span>
                )}
              </div>
              <div className="entry-search">
                <input
                  ref={searchRef}
                  className="entry-search-input"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索文件名称…"
                  aria-label="搜索文件"
                />
              </div>
            </div>
            )}
          </>
        )}
      </div>
    </>
  );
}

export function ComposerEntryTags({
  getToken,
  selectedSkills,
  onChangeSkills,
  selectedPlugins,
  onChangePlugins,
  selectedFiles,
  onChangeFiles,
  sessionFiles,
  onUnbindSessionFile,
}: TagsProps) {
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  const [unbindingId, setUnbindingId] = useState("");
  const dataUrlsRef = useRef<Record<string, string>>({});
  const getTokenRef = useRef(getToken);
  getTokenRef.current = getToken;
  const allFileTags = [
    ...sessionFiles.map((f) => ({ f, bound: true })),
    ...selectedFiles
      .filter((f) => !sessionFiles.some((b) => b.id === f.id))
      .map((f) => ({ f, bound: false })),
  ];

  useEffect(() => {
    let alive = true;
    const activeIds = new Set(allFileTags.map((x) => x.f.id));
    Object.keys(dataUrlsRef.current).forEach((id) => {
      if (!activeIds.has(id)) {
        delete dataUrlsRef.current[id];
        setThumbs((prev) => {
          if (!(id in prev)) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }
    });
    allFileTags
      .filter((x) => isImageFile(x.f))
      .forEach(({ f }) => {
        if (dataUrlsRef.current[f.id]) return;
        void (async () => {
          try {
            const token = await getTokenRef.current();
            const { blob } = await downloadDataObject(token, f.id);
            if (!alive) return;
            const url = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
              reader.onerror = () => reject(reader.error ?? new Error("read failed"));
              reader.readAsDataURL(blob);
            });
            if (!alive || !url) return;
            dataUrlsRef.current[f.id] = url;
            setThumbs((prev) => ({ ...prev, [f.id]: url }));
          } catch {
            /* 缩略图下载失败时回退为文件图标 */
          }
        })();
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionFiles, selectedFiles]);

  useEffect(
    () => () => {
      dataUrlsRef.current = {};
    },
    []
  );

  const hasAny =
    selectedSkills.length > 0 ||
    selectedPlugins.length > 0 ||
    selectedFiles.length > 0 ||
    sessionFiles.length > 0;
  if (!hasAny) return null;

  const removeBoundFile = async (f: DataObjectInfo) => {
    if (unbindingId) return;
    setUnbindingId(f.id);
    try {
      await onUnbindSessionFile(f.id);
    } catch {
      /* 失败提示由 App 统一 toast + 日志，标签保留 */
    } finally {
      setUnbindingId("");
    }
  };

  return (
    <div className="composer-tags" aria-label="已选上下文">
      {selectedSkills.map((s) => (
        <span key={`skill-${s.id}`} className="composer-tag" data-kind="skill" data-testid="composer-tag-skill">
          <span className="tag-ico" style={iconStyle(s.name)} aria-hidden="true">
            {firstChar(s.name)}
          </span>
          <span className="tag-text">技能 · {s.name}</span>
          <button
            type="button"
            className="tag-x"
            aria-label={`移除技能 ${s.name}`}
            onClick={() => onChangeSkills(selectedSkills.filter((x) => x.id !== s.id))}
          >
            ×
          </button>
        </span>
      ))}
      {selectedPlugins.map((p) => (
        <span key={`plugin-${p.id}`} className="composer-tag" data-kind="plugin" data-testid="composer-tag-plugin">
          <span className="tag-ico" style={iconStyle(p.name)} aria-hidden="true">
            {firstChar(p.name)}
          </span>
          <span className="tag-text">插件 · {p.name}</span>
          <button
            type="button"
            className="tag-x"
            aria-label={`移除插件 ${p.name}`}
            onClick={() => onChangePlugins(selectedPlugins.filter((x) => x.id !== p.id))}
          >
            ×
          </button>
        </span>
      ))}
      {sessionFiles.map((f) => (
        <span
          key={`session-file-${f.id}`}
          className="composer-tag is-bound"
          data-kind="session-file"
          data-bound="session"
          data-file-id={f.id}
          data-testid="composer-tag-session-file"
          title={`本会话文件：${f.title || f.id}`}
        >
          {thumbs[f.id] ? (
            <img className="tag-thumb" src={thumbs[f.id]} alt="" aria-hidden="true" />
          ) : (
            <span className="tag-file-ico" aria-hidden="true">
              <IconFile size={16} />
            </span>
          )}
          <span className="tag-text">文件 · {f.title || f.id}</span>
          <button
            type="button"
            className="tag-x"
            aria-label={`从本会话移除文件 ${f.title || f.id}`}
            disabled={unbindingId === f.id}
            onClick={() => void removeBoundFile(f)}
          >
            ×
          </button>
        </span>
      ))}
      {selectedFiles
        .filter((f) => !sessionFiles.some((b) => b.id === f.id))
        .map((f) => (
          <span
            key={`file-${f.id}`}
            className="composer-tag"
            data-kind="file"
            data-bound="selected"
            data-file-id={f.id}
            data-testid="composer-tag-file"
            title={`待绑定到本会话：${f.title || f.id}`}
          >
            {thumbs[f.id] ? (
              <img className="tag-thumb" src={thumbs[f.id]} alt="" aria-hidden="true" />
            ) : (
              <span className="tag-file-ico" aria-hidden="true">
                <IconFile size={16} />
              </span>
            )}
            <span className="tag-text">文件 · {f.title || f.id}</span>
            <button
              type="button"
              className="tag-x"
              aria-label={`移除文件 ${f.title || f.id}`}
              onClick={() => onChangeFiles(selectedFiles.filter((x) => x.id !== f.id))}
            >
              ×
            </button>
          </span>
        ))}
    </div>
  );
}