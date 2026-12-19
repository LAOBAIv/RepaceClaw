import { useCallback, useEffect, useRef, useState } from "react";
import { api as sharedApi, ApiError } from "./api";
import { extractList, extractReason, normalizeSkill } from "./features/FeatureHub";
import { notifySessionFilesChanged, onSessionFilesChanged } from "./sessionFilesBus";
import type { WecomStatus } from "./types";
import { isSystemConnector } from "./types";

export interface ComposerSkill {
  id: string;
  name: string;
  description: string;
}

export interface ComposerPlugin {
  id: string;
  name: string;
  desc: string;
  kind: string;
  status: "enabled" | "disabled";
  built_in?: boolean;
  plugin_id?: string;
  connected?: boolean;
  connection_status?: string;
  tool_count?: number;
}

/** 企业微信内置插件：connectors 首条 builtin_wecom（built_in/kind=plugin/plugin_id=wecom） */
export function isBuiltinWecomPlugin(
  plugin: Pick<ComposerPlugin, "id" | "plugin_id" | "built_in"> | null | undefined
): boolean {
  if (!plugin) return false;
  return (
    plugin.id === "builtin_wecom" ||
    plugin.plugin_id === "wecom" ||
    (Boolean(plugin.built_in) && plugin.plugin_id === "wecom")
  );
}

export function wecomPluginIds(plugins: ComposerPlugin[]): string[] {
  return plugins.some(isBuiltinWecomPlugin) ? ["wecom"] : [];
}

export function sessionHasWecom(pluginIds?: string[] | null): boolean {
  if (!Array.isArray(pluginIds)) return false;
  return pluginIds.some(
    (id) => id === "wecom" || id === "builtin_wecom" || id === "wecom_plugin" || id === "企业微信"
  );
}

export interface ComposerFile {
  id: string;
  title: string;
  filename: string;
  size_bytes: number | null;
  mime: string;
  created_at: string;
  updated_at: string;
  /** 所属会话（严格单会话归属，来自真实接口） */
  session_id: string | null;
  session_title: string | null;
  bound_at: string;
}

const RECENT_SKILLS_KEY = "repace_composer_recent_skills_v1";
const RECENT_SKILLS_LIMIT = 5;

function readRecentSkills(): ComposerSkill[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = JSON.parse(window.localStorage.getItem(RECENT_SKILLS_KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    const out: ComposerSkill[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      const id = str(r.id).trim();
      const name = str(r.name).trim();
      if (!id || !name) continue;
      if (out.some((x) => x.id === id)) continue;
      out.push({ id, name, description: str(r.description).trim() });
      if (out.length >= RECENT_SKILLS_LIMIT) break;
    }
    return out;
  } catch {
    return [];
  }
}

function persistRecentSkills(list: ComposerSkill[]) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(RECENT_SKILLS_KEY, JSON.stringify(list.slice(0, RECENT_SKILLS_LIMIT)));
  } catch {
    /* 隐私模式下写不进去就保持内存态 */
  }
}

function fileTime(file: ComposerFile): number {
  const raw = file.updated_at || file.created_at || file.bound_at;
  if (!raw) return 0;
  const parsed = Date.parse(raw.includes("T") ? raw : raw.replace(" ", "T"));
  return Number.isFinite(parsed) ? parsed : 0;
}

export interface ComposerSelection {
  skills: ComposerSkill[];
  plugins: ComposerPlugin[];
  files: ComposerFile[];
}

function errText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err ?? "未知错误");
}

export function apiDetail(err: unknown): string {
  if (err instanceof ApiError) return err.detail || err.message;
  return errText(err);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

/** /api/v1/skills 空态的 sources_checked 可能是字符串或 {path,exists,is_dir} 对象，统一成可读来源路径 */
function extractSkillSources(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const r = raw as Record<string, unknown>;
  for (const key of ["sources_checked", "sourcesChecked", "sources"]) {
    const value = r[key];
    if (!Array.isArray(value)) continue;
    return value
      .map((item) => {
        if (typeof item === "string") return item.trim();
        if (item && typeof item === "object") {
          const o = item as Record<string, unknown>;
          const p = str(o.path ?? o.name ?? o.source ?? o.id).trim();
          if (!p) return "";
          return o.exists === false ? `${p}（不存在）` : p;
        }
        return item == null ? "" : String(item).trim();
      })
      .filter(Boolean);
  }
  return [];
}

export function formatComposerBytes(bytes: number | null | undefined): string {
  if (bytes == null) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function normalizePlugin(raw: unknown): ComposerPlugin | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id ?? r.connector_id ?? r.name).trim();
  const name = str(r.name ?? r.title ?? id).trim();
  if (!id || !name) return null;
  const kind = str(r.kind ?? r.type ?? "connector").trim() || "connector";
  const enabled =
    r.status === "enabled" || (r.status == null && r.enabled === true);
  const pluginId = str(r.plugin_id ?? "").trim();
  const connectionStatus = str(r.connection_status ?? "").trim();
  const connected =
    typeof r.connected === "boolean"
      ? r.connected
      : connectionStatus
        ? connectionStatus === "connected"
        : undefined;
  const toolCountRaw = r.tool_count;
  const toolCount =
    typeof toolCountRaw === "number" && Number.isFinite(toolCountRaw)
      ? toolCountRaw
      : undefined;
  return {
    id,
    name,
    desc: str(r.desc ?? r.description ?? "").trim(),
    kind,
    status: enabled ? "enabled" : "disabled",
    built_in: r.built_in === true,
    plugin_id: pluginId || undefined,
    connected,
    connection_status: connectionStatus || undefined,
    tool_count: toolCount
  };
}

function normalizeFile(raw: unknown): ComposerFile | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id ?? r.data_id ?? r.object_id).trim();
  if (!id) return null;
  const title = str(r.title ?? r.name ?? r.filename ?? id).trim() || id;
  const filename = str(r.filename ?? r.title ?? r.name ?? id).trim() || title;
  const sizeRaw = r.size_bytes ?? r.size;
  const size = typeof sizeRaw === "number" ? sizeRaw : Number.isFinite(Number(sizeRaw)) && sizeRaw != null ? Number(sizeRaw) : null;
  const sessions = Array.isArray(r.sessions) ? (r.sessions as Array<Record<string, unknown>>) : [];
  const firstSession = sessions[0] || {};
  const sessionIdRaw = r.session_id ?? firstSession.id ?? null;
  const sessionTitleRaw = r.session_title ?? firstSession.title ?? null;
  const sessionId = sessionIdRaw == null ? null : str(sessionIdRaw).trim() || null;
  const sessionTitle = sessionTitleRaw == null ? null : str(sessionTitleRaw).trim() || (sessionId ? sessionId : null);
  return {
    id,
    title,
    filename,
    size_bytes: size,
    mime: str(r.mime ?? r.content_type ?? "").trim(),
    created_at: str(r.created_at ?? r.createdAt ?? "").trim(),
    updated_at: str(r.updated_at ?? r.updatedAt ?? "").trim(),
    session_id: sessionId,
    session_title: sessionTitle,
    bound_at: str(r.bound_at ?? r.boundAt ?? "").trim()
  };
}

export function normalizeFileList(raw: unknown): ComposerFile[] {
  return extractList(raw, ["files", "items", "data"])
    .map(normalizeFile)
    .filter((item): item is ComposerFile => Boolean(item))
    .sort((a, b) => fileTime(b) - fileTime(a));
}

/**
 * 会话输入区「技能 / 插件 / 文件」三个入口的真实数据与选中状态。
 * 文件严格按单会话归属：
 * - 当前会话文件只来自 GET /api/v1/sessions/{id}/files；
 * - 文件列表附带 session_id/session_title，其他会话文件不可选；
 * - 绑定/解绑/重命名/删除全部走真实接口并刷新。
 * Web 与 H5 共用同一套规则。
 */
export function useComposerAttachments(
  sessionId?: string | null,
  ensureSession?: () => Promise<string | null>,
  sessionPluginIds?: string[] | null,
  onSessionPluginsPersisted?: () => void | Promise<void>
) {
  const [skills, setSkills] = useState<ComposerSkill[]>([]);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [skillsError, setSkillsError] = useState<string | null>(null);
  const [skillReason, setSkillReason] = useState("");
  const [skillSources, setSkillSources] = useState<string[]>([]);
  const [selectedSkills, setSelectedSkills] = useState<ComposerSkill[]>([]);
  const [recentSkills, setRecentSkills] = useState<ComposerSkill[]>(() => readRecentSkills());

  const [connectors, setConnectors] = useState<ComposerPlugin[]>([]);
  const [connectorsLoading, setConnectorsLoading] = useState(false);
  const [connectorsError, setConnectorsError] = useState<string | null>(null);
  const [connectorActionError, setConnectorActionError] = useState<string | null>(null);
  const [enablingId, setEnablingId] = useState<string | null>(null);
  const [selectedPlugins, setSelectedPlugins] = useState<ComposerPlugin[]>([]);
  const [wecomStatus, setWecomStatus] = useState<WecomStatus | null>(null);
  const [wecomStatusLoading, setWecomStatusLoading] = useState(false);
  const [wecomStatusError, setWecomStatusError] = useState<string | null>(null);
  const [wecomNotice, setWecomNotice] = useState<string | null>(null);

  const [uploading, setUploading] = useState(false);
  const [uploadMessage, setUploadMessage] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<ComposerFile[]>([]);

  const [sessionFiles, setSessionFiles] = useState<ComposerFile[]>([]);
  const [sessionFilesLoading, setSessionFilesLoading] = useState(false);
  const [sessionFilesError, setSessionFilesError] = useState<string | null>(null);
  const [fileActionMessage, setFileActionMessage] = useState<string | null>(null);
  const [fileActionError, setFileActionError] = useState<string | null>(null);
  const [fileBusyId, setFileBusyId] = useState<string | null>(null);
  const [bindingFiles, setBindingFiles] = useState(false);

  const skillSeq = useRef(0);
  const connectorSeq = useRef(0);
  const sessionFileSeq = useRef(0);
  const enablingRef = useRef(false);
  const sessionIdRef = useRef<string | null>(sessionId ?? null);
  const ensureSessionRef = useRef(ensureSession);
  ensureSessionRef.current = ensureSession;
  const sessionPluginIdsRef = useRef<string[]>(Array.isArray(sessionPluginIds) ? sessionPluginIds : []);
  sessionPluginIdsRef.current = Array.isArray(sessionPluginIds) ? sessionPluginIds : [];
  const onSessionPluginsPersistedRef = useRef(onSessionPluginsPersisted);
  onSessionPluginsPersistedRef.current = onSessionPluginsPersisted;
  const connectorsRef = useRef(connectors);
  connectorsRef.current = connectors;
  const wecomStatusRef = useRef(wecomStatus);
  wecomStatusRef.current = wecomStatus;
  const selectedPluginsRef = useRef(selectedPlugins);
  selectedPluginsRef.current = selectedPlugins;
  const sessionPluginKey = (sessionPluginIds ?? []).join("|");

  const loadSkills = useCallback(async () => {
    const seq = ++skillSeq.current;
    setSkillsLoading(true);
    setSkillsError(null);
    try {
      const raw = await sharedApi.listSkills();
      if (seq !== skillSeq.current) return;
      const list = extractList(raw, ["skills", "items", "data"])
        .map(normalizeSkill)
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
        .map((item) => ({
          id: item.id,
          name: item.name,
          description: str(item.description ?? item.desc ?? "").trim()
        }));
      setSkills(list);
      setSkillReason(extractReason(raw));
      setSkillSources(extractSkillSources(raw));
    } catch (err) {
      if (seq !== skillSeq.current) return;
      setSkills([]);
      setSkillReason("");
      setSkillSources([]);
      setSkillsError(errText(err));
    } finally {
      if (seq === skillSeq.current) setSkillsLoading(false);
    }
  }, []);

  const loadWecomStatus = useCallback(async (): Promise<WecomStatus | null> => {
    setWecomStatusLoading(true);
    setWecomStatusError(null);
    try {
      const status = await sharedApi.getWecomStatus();
      setWecomStatus(status);
      setConnectors((prev) =>
        prev.map((p) =>
          isBuiltinWecomPlugin(p)
            ? {
                ...p,
                connected: status.connected,
                connection_status:
                  status.connection_status ?? (status.connected ? "connected" : "disconnected")
              }
            : p
        )
      );
      return status;
    } catch (err) {
      setWecomStatusError(apiDetail(err));
      return null;
    } finally {
      setWecomStatusLoading(false);
    }
  }, []);

  const loadConnectors = useCallback(async () => {
    const seq = ++connectorSeq.current;
    setConnectorsLoading(true);
    setConnectorsError(null);
    setConnectorActionError(null);
    try {
      const raw = await sharedApi.listConnectors();
      if (seq !== connectorSeq.current) return;
      const list = extractList(raw, ["connectors", "items", "data"])
        .filter((item) => !isSystemConnector(item))
        .map(normalizePlugin)
        .filter((item): item is ComposerPlugin => Boolean(item));
      setConnectors(list);
      if (list.some(isBuiltinWecomPlugin)) void loadWecomStatus();
    } catch (err) {
      if (seq !== connectorSeq.current) return;
      setConnectors([]);
      setConnectorsError(errText(err));
    } finally {
      if (seq === connectorSeq.current) setConnectorsLoading(false);
    }
  }, [loadWecomStatus]);

  // 登录后即加载真实连接器列表，插件入口与已持久化的会话插件选择无需等手动打开面板
  useEffect(() => {
    void loadConnectors();
  }, [loadConnectors]);

  const loadSessionFiles = useCallback(async (sidArg?: string | null) => {
    const sid = sidArg === undefined ? sessionIdRef.current : sidArg;
    const seq = ++sessionFileSeq.current;
    if (!sid) {
      setSessionFiles([]);
      setSessionFilesError(null);
      setSessionFilesLoading(false);
      return;
    }
    setSessionFilesLoading(true);
    setSessionFilesError(null);
    try {
      const raw = await sharedApi.listSessionFiles(sid);
      if (seq !== sessionFileSeq.current) return;
      // 只使用接口真实返回的 files 字段；若返回会话 id 与当前会话不一致则丢弃
      if (raw?.session_id && raw.session_id !== sid) {
        setSessionFiles([]);
        return;
      }
      const next = normalizeFileList(raw?.files ?? []);
      setSessionFiles(next);
      // 已解绑/删除的文件不能继续留在本次引用标签里
      setSelectedFiles((prev) => prev.filter((f) => next.some((sf) => sf.id === f.id)));
    } catch (err) {
      if (seq !== sessionFileSeq.current) return;
      setSessionFiles([]);
      setSessionFilesError(apiDetail(err));
    } finally {
      if (seq === sessionFileSeq.current) setSessionFilesLoading(false);
    }
  }, []);

  /** 新口径：输入区「文件」弹层只展示当前会话文件，不再拉取全局 /api/v1/data */
  const loadFiles = useCallback(async () => {
    await loadSessionFiles();
  }, [loadSessionFiles]);

  useEffect(() => {
    sessionIdRef.current = sessionId ?? null;
    // 切换会话必须清空临时选中并重新拉取当前会话文件，不能沿用上一个会话的标签/缓存
    setSelectedFiles([]);
    setFileActionError(null);
    setFileActionMessage(null);
    setUploadError(null);
    setUploadMessage(null);
    if (sessionId) {
      void loadSessionFiles(sessionId);
    } else {
      sessionFileSeq.current += 1;
      setSessionFiles([]);
      setSessionFilesError(null);
      setSessionFilesLoading(false);
    }
  }, [sessionId, loadSessionFiles]);

  // 切换会话 / 会话 plugin_ids 变化：按真实会话字段恢复企业微信选中态（其余连接器不跨会话沿用）
  useEffect(() => {
    const wantWecom = sessionHasWecom(sessionPluginIdsRef.current);
    setSelectedPlugins((prev) => {
      const others = prev.filter((p) => !isBuiltinWecomPlugin(p));
      if (!wantWecom) return others;
      const builtin =
        prev.find(isBuiltinWecomPlugin) || connectorsRef.current.find(isBuiltinWecomPlugin);
      return builtin ? [...others, builtin] : others;
    });
  }, [sessionId, sessionPluginKey]);

  // connectors 异步返回后补齐企业微信条目（含真实账号/连接状态）
  useEffect(() => {
    const builtin = connectors.find(isBuiltinWecomPlugin);
    if (!builtin) return;
    if (!sessionHasWecom(sessionPluginIdsRef.current)) return;
    setSelectedPlugins((prev) => {
      const exists = prev.some(isBuiltinWecomPlugin);
      if (exists) return prev.map((p) => (isBuiltinWecomPlugin(p) ? { ...p, ...builtin } : p));
      return [...prev.filter((p) => !isBuiltinWecomPlugin(p)), builtin];
    });
  }, [connectors]);

  // 右侧「查看文件」或 H5 文件弹层里的重命名/解绑/删除会广播变更，输入区据此刷新本会话文件
  useEffect(() => {
    return onSessionFilesChanged((changedSid) => {
      const current = sessionIdRef.current;
      if (!current) return;
      if (changedSid && changedSid !== current) return;
      void loadSessionFiles(current);
    });
  }, [loadSessionFiles]);

  const rememberSkill = useCallback((item: ComposerSkill) => {
    setRecentSkills((prev) => {
      const next = [item, ...prev.filter((x) => x.id !== item.id)].slice(0, RECENT_SKILLS_LIMIT);
      persistRecentSkills(next);
      return next;
    });
  }, []);

  const toggleSkill = useCallback(
    (item: ComposerSkill) => {
      if (selectedSkills.some((x) => x.id === item.id)) {
        setSelectedSkills((prev) => prev.filter((x) => x.id !== item.id));
        return;
      }
      setSelectedSkills((prev) => (prev.some((x) => x.id === item.id) ? prev : [...prev, item]));
      rememberSkill(item);
    },
    [selectedSkills, rememberSkill]
  );

  const clearSkills = useCallback(() => {
    setSelectedSkills([]);
  }, []);

  const persistWecomSelection = useCallback(
    async (nextIds: string[], rollbackTo: ComposerPlugin[]): Promise<boolean> => {
      const sid = sessionIdRef.current;
      if (!sid) return true;
      try {
        await sharedApi.patchSession(sid, { plugin_ids: nextIds });
        try {
          await onSessionPluginsPersistedRef.current?.();
        } catch {
          /* 列表刷新失败不影响已落库的选择 */
        }
        return true;
      } catch (err) {
        setSelectedPlugins(rollbackTo);
        setConnectorActionError(`保存插件选择失败：${apiDetail(err)}`);
        return false;
      }
    },
    []
  );

  const togglePlugin = useCallback(
    async (item: ComposerPlugin) => {
      const builtin = isBuiltinWecomPlugin(item);
      const already = selectedPlugins.some((x) => x.id === item.id);
      if (already) {
        const prevSelected = selectedPlugins;
        const next = prevSelected.filter((x) => x.id !== item.id);
        setSelectedPlugins(next);
        setConnectorActionError(null);
        if (builtin) {
          setWecomNotice(null);
          await persistWecomSelection([], prevSelected);
          return;
        }
        return;
      }
      if (builtin) {
        // 内置企业微信走 /plugins/wecom/*，绝不 PATCH /connectors/builtin_wecom；
        // 未连接允许选中（保留入口与提示），但发送前会强制拦截并打开连接弹窗。
        const prevSelected = selectedPlugins;
        const withCurrent =
          connectorsRef.current.find((p) => p.id === item.id) ?? item;
        setSelectedPlugins([...prevSelected, { ...withCurrent, ...item }]);
        setConnectorActionError(null);
        const connected = wecomStatusRef.current?.connected ?? item.connected ?? false;
        setWecomNotice(
          connected ? null : "企业微信未连接：请先点击「连接企业微信」完成授权后再使用。"
        );
        await persistWecomSelection(["wecom"], prevSelected);
        return;
      }
      if (item.status === "enabled") {
        setSelectedPlugins((prev) => (prev.some((x) => x.id === item.id) ? prev : [...prev, item]));
        setConnectorActionError(null);
        return;
      }
      if (enablingRef.current) return;
      enablingRef.current = true;
      setEnablingId(item.id);
      setConnectorActionError(null);
      try {
        await sharedApi.patchConnector(item.id, "enabled");
        const enabledItem: ComposerPlugin = { ...item, status: "enabled" };
        setConnectors((prev) => prev.map((p) => (p.id === item.id ? enabledItem : p)));
        setSelectedPlugins((prev) => (prev.some((x) => x.id === item.id) ? prev : [...prev, enabledItem]));
      } catch (err) {
        setConnectorActionError(`启用「${item.name}」失败：${errText(err)}`);
      } finally {
        enablingRef.current = false;
        setEnablingId(null);
      }
    },
    [selectedPlugins, persistWecomSelection]
  );

  const uploadFile = useCallback(
    async (file: File) => {
      setUploading(true);
      setUploadError(null);
      setUploadMessage(null);
      try {
        // 未创建会话时先创建会话，再上传并自动绑定；创建失败真实提示、不丢文件
        let sid = sessionIdRef.current;
        if (!sid && ensureSessionRef.current) {
          sid = await ensureSessionRef.current();
        }
        if (!sid) {
          setUploadError("尚未创建会话，无法上传并绑定文件；请先发送一条消息创建会话后重试");
          return false;
        }
        sessionIdRef.current = sid;
        const form = new FormData();
        form.append("file", file);
        form.append("title", file.name);
        form.append("kind", "file");
        form.append("visibility", "dept");
        form.append("session_id", sid);
        const res = await sharedApi.uploadDataObject(form);
        const uploadedId = str(res?.id ?? (res as Record<string, unknown>)?.data_id ?? (res as Record<string, unknown>)?.object_id).trim();
        const title = str(res?.title).trim() || file.name;
        // 上传接口按 session_id 自动归属；若返回未带当前会话，按真实接口补一次 POST bind，失败真实提示
        const resSessionId = str((res as Record<string, unknown>)?.session_id ?? "").trim();
        if (uploadedId && resSessionId !== sid) {
          try {
            await sharedApi.bindSessionFiles(sid, [uploadedId]);
          } catch (bindErr) {
            setUploadError(`文件已上传但绑定本会话失败：${apiDetail(bindErr)}`);
            await loadSessionFiles(sid);
            notifySessionFilesChanged(sid);
            return false;
          }
        }
        await loadSessionFiles(sid);
        notifySessionFilesChanged(sid);
        setUploadMessage(uploadedId ? `已上传并绑定到本会话：${title}` : `已上传：${title}`);
        return true;
      } catch (err) {
        setUploadError(`上传失败：${apiDetail(err)}`);
        return false;
      } finally {
        setUploading(false);
      }
    },
    [loadSessionFiles]
  );

  const toggleFile = useCallback(
    (item: ComposerFile) => {
      const currentSid = sessionIdRef.current;
      // 已属于其他会话：禁止选中（严格单会话限制）
      if (item.session_id && item.session_id !== currentSid) return;
      // 当前会话自己的文件允许加入/移出本次引用的输入框标签
      setSelectedFiles((prev) =>
        prev.some((x) => x.id === item.id) ? prev.filter((x) => x.id !== item.id) : [...prev, item]
      );
      setFileActionError(null);
      setFileActionMessage(null);
    },
    []
  );

  const restoreSelectedFiles = useCallback((items: ComposerFile[]) => {
    const currentSid = sessionIdRef.current;
    const usable = items.filter((f) => !(f.session_id && f.session_id !== currentSid));
    setSelectedFiles((prev) => {
      const map = new Map(prev.map((x) => [x.id, x]));
      for (const item of usable) map.set(item.id, item);
      return Array.from(map.values());
    });
  }, []);

  const clearSelectedFiles = useCallback(() => setSelectedFiles([]), []);

  const bindSelectedFiles = useCallback(async () => {
    const currentSid = sessionIdRef.current;
    const ids = selectedFiles
      .filter((f) => !(f.session_id && f.session_id !== currentSid))
      .map((f) => f.id);
    if (!ids.length) return false;
    setBindingFiles(true);
    setFileActionError(null);
    setFileActionMessage(null);
    try {
      let sid = currentSid;
      if (!sid && ensureSessionRef.current) sid = await ensureSessionRef.current();
      if (!sid) {
        setFileActionError("尚未创建会话，无法绑定文件");
        return false;
      }
      sessionIdRef.current = sid;
      const res = await sharedApi.bindSessionFiles(sid, ids);
      const list = normalizeFileList(res?.files ?? []);
      sessionFileSeq.current += 1;
      setSessionFiles(list);
      setSessionFilesError(null);
      setSessionFilesLoading(false);
      setSelectedFiles((prev) => prev.filter((f) => !ids.includes(f.id)));
      notifySessionFilesChanged(sid);
      setFileActionMessage(`已绑定 ${ids.length} 个文件到本会话`);
      return true;
    } catch (err) {
      // 409 等错误展示后端中文 detail，保留选中让用户处理，不假装成功
      setFileActionError(apiDetail(err));
      return false;
    } finally {
      setBindingFiles(false);
    }
  }, [selectedFiles]);

  const removeSessionFile = useCallback(
    async (dataId: string) => {
      const sid = sessionIdRef.current;
      if (!sid) return false;
      setFileBusyId(dataId);
      setFileActionError(null);
      setFileActionMessage(null);
      try {
        await sharedApi.unbindSessionFile(sid, dataId);
        await loadSessionFiles(sid);
        notifySessionFilesChanged(sid);
        setSelectedFiles((prev) => prev.filter((f) => f.id !== dataId));
        setFileActionMessage("已从本会话移除该文件");
        return true;
      } catch (err) {
        setFileActionError(`移除失败：${apiDetail(err)}`);
        return false;
      } finally {
        setFileBusyId(null);
      }
    },
    [loadSessionFiles]
  );

  const renameFile = useCallback(
    async (id: string, title: string) => {
      const next = title.trim();
      if (!next) {
        setFileActionError("标题不能为空");
        return false;
      }
      setFileBusyId(id);
      setFileActionError(null);
      setFileActionMessage(null);
      try {
        await sharedApi.patchDataObject(id, { title: next });
        setSessionFiles((prev) => prev.map((f) => (f.id === id ? { ...f, title: next } : f)));
        setSelectedFiles((prev) => prev.map((f) => (f.id === id ? { ...f, title: next } : f)));
        await loadSessionFiles();
        notifySessionFilesChanged(sessionIdRef.current);
        setFileActionMessage(`已重命名为 ${next}`);
        return true;
      } catch (err) {
        setFileActionError(`重命名失败：${apiDetail(err)}`);
        return false;
      } finally {
        setFileBusyId(null);
      }
    },
    [loadSessionFiles]
  );

  const deleteFile = useCallback(
    async (id: string) => {
      setFileBusyId(id);
      setFileActionError(null);
      setFileActionMessage(null);
      try {
        await sharedApi.deleteDataObject(id);
        setSelectedFiles((prev) => prev.filter((f) => f.id !== id));
        await loadSessionFiles();
        notifySessionFilesChanged(sessionIdRef.current);
        setFileActionMessage("已删除文件");
        return true;
      } catch (err) {
        setFileActionError(`删除失败：${apiDetail(err)}`);
        return false;
      } finally {
        setFileBusyId(null);
      }
    },
    [loadSessionFiles]
  );

  const clearAll = useCallback(() => {
    setSelectedSkills([]);
    // 技能/普通连接器为一次性选择；企业微信是会话级持久插件，发送后保留 pill，切会话按会话 plugin_ids 恢复
    setSelectedPlugins((prev) => prev.filter(isBuiltinWecomPlugin));
    setSelectedFiles([]);
    setWecomNotice(null);
  }, []);

  const compose = useCallback(
    (text: string) =>
      composeComposerContent(text, {
        skills: selectedSkills,
        plugins: selectedPlugins,
        files: selectedFiles
      }),
    [selectedSkills, selectedPlugins, selectedFiles]
  );

  const hasAny =
    selectedSkills.length + selectedPlugins.length + selectedFiles.length + sessionFiles.length > 0;
  const selectedWecomIds = wecomPluginIds(selectedPlugins);
  const selectedWecom = selectedWecomIds.includes("wecom");
  const builtinWecom = connectors.find(isBuiltinWecomPlugin) ?? null;
  const wecomConnected = Boolean(wecomStatus?.connected ?? builtinWecom?.connected ?? false);

  return {
    sessionId: sessionId ?? null,
    skills,
    skillsLoading,
    skillsError,
    skillReason,
    skillSources,
    selectedSkills,
    recentSkills,
    loadSkills,
    toggleSkill,
    clearSkills,
    connectors,
    connectorsLoading,
    connectorsError,
    connectorActionError,
    enablingId,
    selectedPlugins,
    loadConnectors,
    togglePlugin,
    wecomStatus,
    wecomStatusLoading,
    wecomStatusError,
    loadWecomStatus,
    wecomNotice,
    setWecomNotice,
    wecomConnected,
    selectedWecom,
    selectedWecomIds,
    uploading,
    uploadMessage,
    uploadError,
    selectedFiles,
    loadFiles,
    uploadFile,
    toggleFile,
    restoreSelectedFiles,
    clearSelectedFiles,
    sessionFiles,
    sessionFilesLoading,
    sessionFilesError,
    fileActionMessage,
    fileActionError,
    fileBusyId,
    bindingFiles,
    loadSessionFiles,
    refreshSessionFiles: loadSessionFiles,
    bindSelectedFiles,
    removeSessionFile,
    renameFile,
    deleteFile,
    clearAll,
    compose,
    hasAny
  };
}

export type ComposerAttachmentsApi = ReturnType<typeof useComposerAttachments>;

/**
 * 拼装规则：技能行 → 插件行 → 用户原文。
 * 文件不再拼「请参考文件：…」纯文本，而是以 file_ids 交给后端按会话归属校验并注入内容。
 */
export function composeComposerContent(text: string, selection: ComposerSelection): string {
  const lines: string[] = [];
  if (selection.skills.length) {
    lines.push(`[使用技能：${selection.skills.map((s) => s.name).join("、")}]`);
  }
  if (selection.plugins.length) {
    lines.push(`[使用插件：${selection.plugins.map((p) => p.name).join("、")}]`);
  }
  return lines.length ? `${lines.join("\n")}\n${text}` : text;
}