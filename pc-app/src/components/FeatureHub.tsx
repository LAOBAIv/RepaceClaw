import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  createSchedule,
  deleteDataObject,
  deleteSchedule,
  downloadDataObject,
  getModelQuota,
  listConnectors,
  listData,
  listDevices,
  listModelsDetailed,
  listSchedules,
  listSessionFiles,
  listSessions,
  unbindSessionFile,
  listSkills,
  isSystemConnector,
  patchConnector,
  patchDataObject,
  patchSchedule,
  runSchedule,
  uploadDataObject,
  type ConnectorInfo,
  type DataObjectInfo,
  type DeviceInfo,
  type ModelInfoDetail,
  type ModelQuotaResponse,
  type ScheduleInfo,
  type SessionRow,
  type SkillInfo,
} from "../lib/api";
import "./FeatureHub.css";

export type FeatureKey = "workbench" | "schedules" | "plugins" | "data";

const FEATURE_META: Record<FeatureKey, { title: string; sub: string }> = {
  workbench: { title: "工作台", sub: "设备在线、会话进度与模型用量" },
  schedules: { title: "定时任务", sub: "按 Cron 自动执行指令" },
  plugins: { title: "插件 · 技能", sub: "连接器开关与可用技能清单" },
  data: { title: "文件管理", sub: "按会话查看、上传与管理文件" },
};

const DATA_KIND_TEXT: Record<string, string> = {
  file: "文件",
  knowledge: "知识",
  tool_output: "工具产物",
};

const VISIBILITY_TEXT: Record<string, string> = {
  private: "仅本人",
  dept: "本部门",
  dept_tree: "部门树",
  custom: "自定义授权",
  tenant: "全租户",
};

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err ?? "未知错误");
}

export function extractList(raw: unknown, keys: string[]): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    for (const key of keys) {
      const value = (raw as Record<string, unknown>)[key];
      if (Array.isArray(value)) return value;
    }
  }
  return [];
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

function str(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function fmtTime(value: string | null | undefined): string {
  if (!value) return "—";
  const ts = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  const d = new Date(Number.isNaN(ts) ? value : ts);
  if (Number.isNaN(d.getTime())) return value;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtBytes(bytes: number | null | undefined): string {
  if (bytes == null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function normalizeSchedule(raw: unknown): ScheduleInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id ?? r.schedule_id ?? r.scheduleId);
  if (!id) return null;
  const status = str(r.status);
  const enabled =
    typeof r.enabled === "boolean"
      ? r.enabled
      : r.enabled == null
        ? status !== "disabled" && status !== "paused"
        : Boolean(r.enabled);
  const lastRun = r.last_run_at ?? r.last_run;
  const nextRun = r.next_run_at ?? r.next_run;
  return {
    ...(r as Record<string, unknown>),
    id,
    title: str(r.title ?? r.name ?? "未命名任务"),
    cron: str(r.cron ?? r.schedule ?? ""),
    prompt: str(r.prompt ?? r.instruction ?? ""),
    device_id: r.device_id == null ? null : str(r.device_id),
    enabled,
    last_run_at: lastRun == null ? null : str(lastRun),
    next_run_at: nextRun == null ? null : str(nextRun),
    last_run: lastRun == null ? null : str(lastRun),
    next_run: nextRun == null ? null : str(nextRun),
    last_task_id: r.last_task_id == null ? null : str(r.last_task_id),
    last_error: r.last_error == null ? null : str(r.last_error),
  };
}

export function normalizeSkill(raw: unknown): SkillInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const name = str(r.name ?? r.title ?? r.skill_name ?? r.id);
  if (!name) return null;
  const id = str(r.id ?? r.skill_id ?? r.name ?? name);
  return {
    ...(r as Record<string, unknown>),
    id,
    name,
    description: r.description == null ? (r.desc == null ? null : String(r.desc)) : String(r.description),
    desc: r.desc == null ? null : String(r.desc),
    status: r.status == null ? null : String(r.status),
    enabled: typeof r.enabled === "boolean" ? r.enabled : null,
    version: r.version == null ? null : String(r.version),
  };
}

function skillStatus(s: SkillInfo): string {
  if (typeof s.enabled === "boolean") return s.enabled ? "已启用" : "已停用";
  if (s.status) return s.status === "enabled" ? "已启用" : s.status === "disabled" ? "已停用" : s.status;
  return "状态未提供";
}

function skillEnabled(s: SkillInfo): boolean {
  if (typeof s.enabled === "boolean") return s.enabled;
  return s.status === "enabled" || s.status === "active";
}

function tagsOf(item: DataObjectInfo): string[] {
  if (Array.isArray(item.tags)) return item.tags.map((t) => String(t)).filter(Boolean);
  if (typeof item.tags === "string") {
    return item.tags
      .split(/[,，\s]+/)
      .map((t) => t.trim())
      .filter(Boolean);
  }
  return [];
}

function ErrorBox({ text, onRetry }: { text: string; onRetry?: () => void }) {
  return (
    <div className="fh-error" role="alert">
      <span>{text}</span>
      {onRetry && (
        <button type="button" className="fh-btn" onClick={onRetry}>
          重试
        </button>
      )}
    </div>
  );
}

function EmptyState({
  kind,
  title,
  desc,
  action,
}: {
  kind: "schedule" | "data";
  title: string;
  desc?: string;
  action?: ReactNode;
}) {
  return (
    <div className="fh-empty-state" role="status">
      <span className="fh-empty-icon" aria-hidden="true">
        {kind === "schedule" ? (
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3.5" y="5" width="17" height="15" rx="3" />
            <path d="M3.5 9.5h17M8 3.5v3M16 3.5v3M12 12.5v3l2 1.2" />
          </svg>
        ) : (
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <path d="M4 7.5A2.5 2.5 0 0 1 6.5 5h4l2 2h5A2.5 2.5 0 0 1 20 9.5v7A2.5 2.5 0 0 1 17.5 19h-11A2.5 2.5 0 0 1 4 16.5z" />
            <path d="M8 13h8M8 16h5" />
          </svg>
        )}
      </span>
      <div className="fh-empty-title">{title}</div>
      {desc && <div className="fh-empty-desc">{desc}</div>}
      {action && <div className="fh-empty-action">{action}</div>}
    </div>
  );
}

/* ============================ 工作台 ============================ */

function WorkbenchPanel({
  getToken,
  onSelectSession,
  headerSlot,
}: {
  getToken: () => Promise<string>;
  onSelectSession: (id: string) => void;
  headerSlot: HTMLElement | null;
}) {
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [models, setModels] = useState<ModelInfoDetail[]>([]);
  const [defaultModel, setDefaultModel] = useState<string | null>(null);
  const [quota, setQuota] = useState<ModelQuotaResponse | null>(null);
  const [errors, setErrors] = useState<Record<string, string | null>>({});
  const [loading, setLoading] = useState(true);
  const [selectedDevice, setSelectedDevice] = useState<string | null>(null);
  const [showAllSessions, setShowAllSessions] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    void (async () => {
      try {
        const token = await getToken();
        const results = await Promise.allSettled([
          listDevices(token),
          listSessions(token),
          listModelsDetailed(token),
          getModelQuota(token),
        ]);
        if (!alive) return;
        const [dRes, sRes, mRes, qRes] = results;
        const nextErrors: Record<string, string | null> = {};
        if (dRes.status === "fulfilled") {
          setDevices(extractList(dRes.value, ["devices", "items"]) as DeviceInfo[]);
        } else {
          setDevices([]);
          nextErrors.devices = errText(dRes.reason);
        }
        if (sRes.status === "fulfilled") {
          setSessions(extractList(sRes.value, ["sessions", "items"]) as SessionRow[]);
        } else {
          setSessions([]);
          nextErrors.sessions = errText(sRes.reason);
        }
        if (mRes.status === "fulfilled") {
          const raw = mRes.value as unknown as Record<string, unknown>;
          setModels(extractList(raw, ["models", "items"]) as ModelInfoDetail[]);
          setDefaultModel(str(raw.default_id ?? raw.default) || null);
        } else {
          setModels([]);
          setDefaultModel(null);
          nextErrors.models = errText(mRes.reason);
        }
        if (qRes.status === "fulfilled") {
          setQuota(qRes.value ?? null);
        } else {
          setQuota(null);
          nextErrors.quota = errText(qRes.reason);
        }
        setErrors(nextErrors);
      } catch (err) {
        if (!alive) return;
        const msg = errText(err);
        setDevices([]);
        setSessions([]);
        setModels([]);
        setDefaultModel(null);
        setQuota(null);
        setErrors({ devices: msg, sessions: msg, models: msg, quota: msg });
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [tick, getToken]);

  const reload = () => setTick((n) => n + 1);

  const onlineCount = devices.filter((d) => d.status === "online").length;
  const runningCount = sessions.filter((s) => s.status === "running").length;
  const doneCount = sessions.filter((s) => s.status !== "running").length;
  const sortedSessions = useMemo(
    () => sessions.slice().sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? "")),
    [sessions]
  );
  /** 默认只展示最近 5 条，避免长列表把「模型与用量」挤到页面底部；可展开全部/收起 */
  const SESSION_PREVIEW_LIMIT = 5;
  const visibleSessions = showAllSessions
    ? sortedSessions
    : sortedSessions.slice(0, SESSION_PREVIEW_LIMIT);
  const quotaPct = quota && quota.limit > 0 ? Math.round((quota.used / quota.limit) * 100) : null;
  const quotaOver = Boolean(quota && (quota.limit <= 0 ? quota.used > 0 : quota.used > quota.limit));
  const quotaStatusText = quota
    ? quotaOver
      ? `已超限 · 超额 ${quota.used - quota.limit} ${quota.unit}`
      : quota.limit > 0 && quota.used === quota.limit
        ? "已达上限"
        : quotaPct != null
          ? `已用 ${quotaPct}%`
          : "—"
    : "";
  const quotaModelLabel = (id: string) => {
    const v = (id || "").trim();
    if (!v || v.toLowerCase() === "unknown" || v.toLowerCase() === "unrecognized") return "其他（未识别）";
    return v;
  };

  const openSession = (id: string) => {
    onSelectSession(id);
  };

  return (
    <>
      {headerSlot &&
        createPortal(
          <>
            <span className="fh-top-note">{loading ? "正在同步…" : "数据实时来自服务端接口"}</span>
            <button type="button" className="fh-btn" onClick={reload}>
              刷新
            </button>
          </>,
          headerSlot
        )}
      <div className="fh-panel fh-workbench" data-testid="workbench-panel">
      <div className="fh-stats">
        <div className="fh-stat" data-testid="wb-stat-devices">
          <div className="fh-stat-k">设备在线</div>
          <div className="fh-stat-v">
            {onlineCount}
            <span className="fh-stat-sub"> / {devices.length} 台</span>
          </div>
        </div>
        <div className="fh-stat" data-testid="wb-stat-sessions">
          <div className="fh-stat-k">会话</div>
          <div className="fh-stat-v">
            {runningCount}
            <span className="fh-stat-sub"> 进行中 · {doneCount} 已完成</span>
          </div>
        </div>
        <div className="fh-stat" data-testid="wb-stat-models">
          <div className="fh-stat-k">可用模型</div>
          <div className="fh-stat-v">
            {models.length}
            <span className="fh-stat-sub">{defaultModel ? ` · 默认 ${defaultModel}` : ""}</span>
          </div>
        </div>
        <div className="fh-stat" data-testid="wb-stat-quota">
          <div className="fh-stat-k">用量配额</div>
          <div className="fh-stat-v">
            {quota ? (
              <>
                {quota.used}
                <span className="fh-stat-sub">
                  {" "}
                  / {quota.limit} {quota.unit}
                  {quotaPct != null ? ` · ${quotaPct}%` : ""}
                </span>
              </>
            ) : errors.quota ? (
              <span className="fh-stat-err">读取失败</span>
            ) : (
              "—"
            )}
          </div>
          {quota && (
            <div
              className={`fh-stat-sub${quotaOver ? " fh-danger-text" : ""}`}
              data-testid="wb-quota-status"
            >
              {quotaStatusText}
            </div>
          )}
        </div>
      </div>

      {quota && quotaOver && (
        <div className="fh-error" role="alert" data-testid="wb-quota-over">
          用量配额已超限（超额 {quota.used - quota.limit} {quota.unit}）：当前已用 {quota.used} / {quota.limit}{" "}
          {quota.unit}
          {quotaPct != null ? `（${quotaPct}%）` : ""}，请升级套餐或等待下个周期重置。
        </div>
      )}

      {errors.quota && <ErrorBox text={`用量读取失败：${errors.quota}`} onRetry={reload} />}

      <div className="fh-wb-grid">
      <div className="fh-card fh-wb-devices">
        <div className="fh-card-h">
          <b>设备</b>
          <span className="fh-count">{devices.length}</span>
        </div>
        {errors.devices ? (
          <ErrorBox text={`设备读取失败：${errors.devices}`} onRetry={reload} />
        ) : devices.length === 0 ? (
          <div className="fh-empty">{loading ? "读取中…" : "暂无设备"}</div>
        ) : (
          <div className="fh-rows">
            {devices.map((d) => (
              <div key={d.device_id} className="fh-row-wrap">
                <button
                  type="button"
                  className={`fh-row fh-row-btn${selectedDevice === d.device_id ? " is-on" : ""}`}
                  data-testid="wb-device"
                  data-device-id={d.device_id}
                  onClick={() => setSelectedDevice(d.device_id)}
                >
                  <span className={`fh-dot${d.status === "online" ? " on" : ""}`} />
                  <span className="fh-row-main">
                    <span className="fh-row-title">{d.display_name || d.device_id}</span>
                    <span className="fh-row-sub">
                      {d.device_id} · {d.kind || "—"} · {d.os || "—"} · 最后在线 {fmtTime(d.last_seen_at)}
                    </span>
                  </span>
                  <span className={`fh-badge${d.status === "online" ? " ok" : ""}`}>
                    {d.status === "online" ? "在线" : "离线"}
                  </span>
                </button>
                {selectedDevice === d.device_id && (
                  <div className="fh-subpanel" data-testid="wb-device-detail">
                    <div>
                      设备 ID：{d.device_id} · 类型：{d.kind || "—"} · 系统：{d.os || "—"}
                    </div>
                    <div>
                      能力：{Array.isArray(d.capabilities) && d.capabilities.length ? d.capabilities.join("、") : "—"}
                    </div>
                    <div>最后在线：{fmtTime(d.last_seen_at)}</div>
                    {sessions.filter((s) => s.device_id === d.device_id).length > 0 && (
                      <div className="fh-chiprow">
                        {sessions
                          .filter((s) => s.device_id === d.device_id)
                          .slice(0, 6)
                          .map((s) => (
                            <button
                              key={s.id}
                              type="button"
                              className="fh-linkbtn"
                              onClick={() => openSession(s.id)}
                            >
                              {s.title || "未命名会话"}
                            </button>
                          ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="fh-card fh-wb-sessions">
        <div className="fh-card-h">
          <b>会话</b>
          <span className="fh-count" data-testid="wb-sessions-total">
            共 {sessions.length} 条
          </span>
        </div>
        {errors.sessions ? (
          <ErrorBox text={`会话读取失败：${errors.sessions}`} onRetry={reload} />
        ) : sortedSessions.length === 0 ? (
          <div className="fh-empty">{loading ? "读取中…" : "暂无会话"}</div>
        ) : (
          <>
            <div className="fh-rows">
              {visibleSessions.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className="fh-row fh-row-btn"
                  data-testid="wb-session"
                  data-session-id={s.id}
                  onClick={() => openSession(s.id)}
                >
                  <span className="fh-row-main">
                    <span className="fh-row-title">{s.title || "未命名会话"}</span>
                    <span className="fh-row-sub">
                      {s.id} · 更新于 {fmtTime(s.updated_at)}
                    </span>
                  </span>
                  <span className={`fh-badge${s.status === "running" ? " live" : " ok"}`}>
                    {s.status === "running" ? "进行中" : "已完成"}
                  </span>
                </button>
              ))}
            </div>
            {sortedSessions.length > SESSION_PREVIEW_LIMIT && (
              <div className="fh-more-row">
                <button
                  type="button"
                  className="fh-btn"
                  data-testid="wb-sessions-toggle"
                  aria-expanded={showAllSessions}
                  onClick={() => setShowAllSessions((v) => !v)}
                >
                  {showAllSessions
                    ? `收起（仅显示最近 ${SESSION_PREVIEW_LIMIT} 条）`
                    : `展开全部（共 ${sortedSessions.length} 条）`}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      <div className="fh-card fh-wb-models">
        <div className="fh-card-h">
          <b>模型与用量</b>
          <span className="fh-count">{models.length}</span>
        </div>
        {errors.models ? (
          <ErrorBox text={`模型读取失败：${errors.models}`} onRetry={reload} />
        ) : models.length === 0 ? (
          <div className="fh-empty">{loading ? "读取中…" : "暂无模型数据"}</div>
        ) : (
          <div className="fh-rows">
            {models.map((m) => (
              <div key={m.id} className="fh-row">
                <span className="fh-row-main">
                  <span className="fh-row-title">{m.name || m.id}</span>
                  <span className="fh-row-sub">
                    {m.id}
                    {m.context ? ` · 上下文 ${String(m.context)}` : ""}
                    {m.price_in != null || m.price_out != null
                      ? ` · 单价（元/千 tokens）输入 ${m.price_in ?? "—"} / 输出 ${m.price_out ?? "—"}`
                      : ""}
                  </span>
                </span>
                <span className="fh-badge ok">
                  {m.enabled === false ? "停用" : m.id === defaultModel || m.default ? "默认" : "可用"}
                </span>
              </div>
            ))}
          </div>
        )}
        {quota && Array.isArray(quota.by_model) && quota.by_model.length > 0 && (
          <div className="fh-subpanel" data-testid="wb-quota-detail">
            <div>
              配额：{quota.used} / {quota.limit} {quota.unit}
              {quotaPct != null ? `（${quotaPct}%）` : ""}
              {quotaOver ? ` · ${quotaStatusText}` : ""}
            </div>
            {quota.by_model.map((row) => (
              <div key={row.id}>
                {quotaModelLabel(row.id)}：{row.used} {quota.unit}
              </div>
            ))}
          </div>
        )}
      </div>
      </div>
    </div>
    </>
  );
}

/* ============================ 定时任务 ============================ */

const EMPTY_SCHEDULE_FORM = { title: "", cron: "", prompt: "", device_id: "", enabled: true };

function SchedulesPanel({ getToken, headerSlot }: { getToken: () => Promise<string>; headerSlot: HTMLElement | null }) {
  const [items, setItems] = useState<ScheduleInfo[]>([]);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [deviceErr, setDeviceErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [form, setForm] = useState({ ...EMPTY_SCHEDULE_FORM });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [rowBusy, setRowBusy] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const reload = () => setTick((n) => n + 1);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    void (async () => {
      try {
        const token = await getToken();
        const raw = await listSchedules(token);
        if (!alive) return;
        const list = extractList(raw, ["schedules", "items", "data"])
          .map(normalizeSchedule)
          .filter((x): x is ScheduleInfo => Boolean(x));
        setItems(list);
        setErr(null);
      } catch (e) {
        if (!alive) return;
        setItems([]);
        setErr(errText(e));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [tick, getToken]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const token = await getToken();
        const res = await listDevices(token);
        if (alive) setDevices(extractList(res, ["devices", "items"]) as DeviceInfo[]);
      } catch (e) {
        if (alive) setDeviceErr(errText(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, [getToken]);

  const openCreate = () => {
    setEditingId(null);
    setForm({ ...EMPTY_SCHEDULE_FORM });
    setFormOpen(true);
    setActionErr(null);
    setMsg(null);
  };

  const openEdit = (item: ScheduleInfo) => {
    setEditingId(item.id);
    setForm({
      title: item.title,
      cron: item.cron,
      prompt: item.prompt,
      device_id: item.device_id ?? "",
      enabled: item.enabled,
    });
    setFormOpen(true);
    setActionErr(null);
    setMsg(null);
  };

  const submitForm = async () => {
    setActionErr(null);
    setMsg(null);
    const title = form.title.trim();
    const cron = form.cron.trim();
    const prompt = form.prompt.trim();
    if (!title) {
      setActionErr("请填写任务标题");
      return;
    }
    if (cron.split(/\s+/).filter(Boolean).length !== 5) {
      setActionErr("Cron 需为 5 段：分 时 日 月 周");
      return;
    }
    if (!prompt) {
      setActionErr("请填写要执行的 prompt");
      return;
    }
    const payload = {
      title,
      cron,
      prompt,
      device_id: form.device_id || null,
      enabled: form.enabled,
    };
    setSaving(true);
    try {
      const token = await getToken();
      if (editingId) await patchSchedule(token, editingId, payload);
      else await createSchedule(token, payload);
      setMsg(editingId ? "定时任务已更新" : "定时任务已创建");
      setFormOpen(false);
      setEditingId(null);
      setForm({ ...EMPTY_SCHEDULE_FORM });
      reload();
    } catch (e) {
      setActionErr(errText(e));
    } finally {
      setSaving(false);
    }
  };

  const toggleEnabled = async (item: ScheduleInfo) => {
    setRowBusy(item.id);
    setActionErr(null);
    setMsg(null);
    try {
      const token = await getToken();
      await patchSchedule(token, item.id, { enabled: !item.enabled });
      setMsg(item.enabled ? "已停用" : "已启用");
      reload();
    } catch (e) {
      setActionErr(errText(e));
    } finally {
      setRowBusy(null);
    }
  };

  const runNow = async (item: ScheduleInfo) => {
    setRowBusy(item.id);
    setActionErr(null);
    setMsg(null);
    try {
      const token = await getToken();
      const res = await runSchedule(token, item.id);
      const raw = (res ?? {}) as Record<string, unknown>;
      const t =
        raw.task_id ??
        (raw.task && typeof raw.task === "object"
          ? (raw.task as Record<string, unknown>).task_id
          : null);
      setMsg(t ? `已触发立即执行 · 任务 ${String(t)}` : "已触发立即执行");
      reload();
    } catch (e) {
      setActionErr(errText(e));
    } finally {
      setRowBusy(null);
    }
  };

  const removeItem = async (item: ScheduleInfo) => {
    if (confirmDel !== item.id) {
      setConfirmDel(item.id);
      return;
    }
    setRowBusy(item.id);
    setActionErr(null);
    setMsg(null);
    try {
      const token = await getToken();
      await deleteSchedule(token, item.id);
      setConfirmDel(null);
      setMsg("定时任务已删除");
      reload();
    } catch (e) {
      setActionErr(errText(e));
    } finally {
      setRowBusy(null);
    }
  };

  return (
    <>
      {headerSlot &&
        createPortal(
          <>
            <span className="fh-top-note">{loading ? "正在读取…" : `共 ${items.length} 条任务`}</span>
            <button type="button" className="fh-btn" onClick={reload}>
              刷新
            </button>
            <button type="button" className="fh-btn primary" data-testid="schedule-new" onClick={openCreate}>
              新建任务
            </button>
          </>,
          headerSlot
        )}
      <div className="fh-panel fh-schedules" data-testid="schedules-panel">
      {msg && (
        <div className="fh-ok" role="status">
          {msg}
        </div>
      )}
      {actionErr && <ErrorBox text={`操作失败：${actionErr}`} />}

      {formOpen && (
        <div className="fh-card fh-form" data-testid="schedule-form">
          <div className="fh-card-h">
            <b>{editingId ? "编辑定时任务" : "新建定时任务"}</b>
          </div>
          <label className="fh-field">
            <span>标题</span>
            <input
              className="fh-input"
              data-testid="schedule-title"
              value={form.title}
              onChange={(e) => setForm({ ...form, title: e.target.value })}
              placeholder="例如：每日晨报汇总"
            />
          </label>
          <label className="fh-field">
            <span>Cron（5 段：分 时 日 月 周）</span>
            <input
              className="fh-input"
              data-testid="schedule-cron"
              value={form.cron}
              onChange={(e) => setForm({ ...form, cron: e.target.value })}
              placeholder="0 9 * * 1-5"
            />
          </label>
          <label className="fh-field">
            <span>Prompt</span>
            <textarea
              className="fh-input fh-textarea"
              data-testid="schedule-prompt"
              rows={3}
              value={form.prompt}
              onChange={(e) => setForm({ ...form, prompt: e.target.value })}
              placeholder="到点后要发送给 AI 的指令"
            />
          </label>
          <div className="fh-field-row">
            <label className="fh-field">
              <span>设备（可选）</span>
              <select
                className="fh-input"
                data-testid="schedule-device"
                value={form.device_id}
                onChange={(e) => setForm({ ...form, device_id: e.target.value })}
              >
                <option value="">不指定设备</option>
                {devices.map((d) => (
                  <option key={d.device_id} value={d.device_id}>
                    {d.display_name || d.device_id}
                  </option>
                ))}
              </select>
            </label>
            <label className="fh-check">
              <input
                type="checkbox"
                data-testid="schedule-enabled"
                checked={form.enabled}
                onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
              />
              <span>启用</span>
            </label>
          </div>
          {deviceErr && <div className="fh-muted">设备列表读取失败：{deviceErr}</div>}
          <div className="fh-form-actions">
            <button
              type="button"
              className="fh-btn"
              onClick={() => {
                setFormOpen(false);
                setEditingId(null);
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="fh-btn primary"
              data-testid="schedule-save"
              disabled={saving}
              onClick={() => void submitForm()}
            >
              {saving ? "保存中…" : editingId ? "保存修改" : "创建"}
            </button>
          </div>
        </div>
      )}

      <div className="fh-card">
        <div className="fh-card-h">
          <b>任务列表</b>
          <span className="fh-count">{items.length}</span>
        </div>
        {err ? (
          <ErrorBox text={`定时任务读取失败：${err}`} onRetry={reload} />
        ) : items.length === 0 ? (
          loading ? (
            <div className="fh-empty">正在读取…</div>
          ) : (
            <EmptyState
              kind="schedule"
              title="暂无定时任务"
              desc="按 Cron 自动执行指令，到点后发送 Prompt。点击「新建任务」创建第一条任务。"
              action={
                <button type="button" className="fh-btn primary" data-testid="schedule-empty-new" onClick={openCreate}>
                  新建任务
                </button>
              }
            />
          )
        ) : (
          <div className="fh-rows">
            {items.map((item) => (
              <div key={item.id} className="fh-row-wrap" data-testid="schedule-row" data-schedule-id={item.id}>
                <div className="fh-row fh-schedule-row">
                  <span className="fh-row-main">
                    <span className="fh-row-title">
                      {item.title}
                      <span className={`fh-badge${item.enabled ? " ok" : ""}`}>
                        {item.enabled ? "已启用" : "已停用"}
                      </span>
                    </span>
                    <span className="fh-row-sub">
                      Cron: {item.cron || "—"}
                      {item.device_id ? ` · 设备 ${item.device_id}` : " · 不指定设备"}
                    </span>
                    <span className="fh-row-sub fh-prompt" title={item.prompt}>{item.prompt}</span>
                    <span className="fh-row-meta">
                      上次执行：{fmtTime(item.last_run_at ?? item.last_run)} · 下次执行：
                      {fmtTime(item.next_run_at ?? item.next_run)} · 最近任务：{item.last_task_id || "—"}
                    </span>
                    <span className={`fh-row-meta${item.last_error ? " fh-danger-text" : ""}`}>
                      最近错误：{item.last_error || "—"}
                    </span>
                  </span>
                  <span className="fh-actions">
                    <button
                      type="button"
                      className="fh-btn"
                      data-testid="schedule-run"
                      disabled={rowBusy === item.id}
                      onClick={() => void runNow(item)}
                    >
                      立即执行
                    </button>
                    <button
                      type="button"
                      className="fh-btn"
                      data-testid="schedule-toggle"
                      disabled={rowBusy === item.id}
                      onClick={() => void toggleEnabled(item)}
                    >
                      {item.enabled ? "停用" : "启用"}
                    </button>
                    <button
                      type="button"
                      className="fh-btn"
                      data-testid="schedule-edit"
                      disabled={rowBusy === item.id}
                      onClick={() => openEdit(item)}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="fh-btn danger"
                      data-testid="schedule-delete"
                      disabled={rowBusy === item.id}
                      onClick={() => void removeItem(item)}
                    >
                      {confirmDel === item.id ? "确认删除" : "删除"}
                    </button>
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      </div>
    </>
  );
}

/* ============================ 插件 · 技能 ============================ */

function PluginsPanel({ getToken, headerSlot }: { getToken: () => Promise<string>; headerSlot: HTMLElement | null }) {
  const [connectors, setConnectors] = useState<ConnectorInfo[]>([]);
  const [connLoading, setConnLoading] = useState(true);
  const [connErr, setConnErr] = useState<string | null>(null);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [skillReason, setSkillReason] = useState("");
  const [skillLoading, setSkillLoading] = useState(true);
  const [skillErr, setSkillErr] = useState<string | null>(null);
  const [openSkill, setOpenSkill] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const reload = () => setTick((n) => n + 1);

  useEffect(() => {
    let alive = true;
    setConnLoading(true);
    void (async () => {
      try {
        const token = await getToken();
        const res = await listConnectors(token);
        if (!alive) return;
        setConnectors((extractList(res, ["connectors", "items"]) as ConnectorInfo[]).filter((c) => !isSystemConnector(c)));
        setConnErr(null);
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
  }, [tick, getToken]);

  useEffect(() => {
    let alive = true;
    setSkillLoading(true);
    void (async () => {
      try {
        const token = await getToken();
        const raw = await listSkills(token);
        if (!alive) return;
        const list = extractList(raw, ["skills", "items", "data"])
          .map(normalizeSkill)
          .filter((x): x is SkillInfo => Boolean(x));
        setSkills(list);
        setSkillReason(extractReason(raw));
        setSkillErr(null);
      } catch (e) {
        if (!alive) return;
        setSkills([]);
        setSkillReason("");
        setSkillErr(errText(e));
      } finally {
        if (alive) setSkillLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [tick, getToken]);

  const toggleConnector = async (c: ConnectorInfo) => {
    const next = c.status === "enabled" ? "disabled" : "enabled";
    setBusyId(c.id);
    setActionErr(null);
    setMsg(null);
    try {
      const token = await getToken();
      await patchConnector(token, c.id, next);
      setMsg(`${c.name} 已${next === "enabled" ? "启用" : "停用"}`);
      reload();
    } catch (e) {
      setActionErr(errText(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      {headerSlot &&
        createPortal(
          <>
            <span className="fh-top-note">
              {connLoading || skillLoading
                ? "正在读取…"
                : `插件 ${connectors.length} 个 · 技能 ${skills.length} 个`}
            </span>
            <button type="button" className="fh-btn" onClick={reload}>
              刷新
            </button>
          </>,
          headerSlot
        )}
      <div className="fh-panel fh-plugins" data-testid="plugins-panel">
      {msg && (
        <div className="fh-ok" role="status">
          {msg}
        </div>
      )}
      {actionErr && <ErrorBox text={`操作失败：${actionErr}`} />}

      <div className="fh-card">
        <div className="fh-card-h">
          <b>插件 / 连接器</b>
          <span className="fh-count">{connectors.length}</span>
        </div>
        {connErr ? (
          <ErrorBox text={`插件读取失败：${connErr}`} onRetry={reload} />
        ) : connectors.length === 0 ? (
          <div className="fh-empty">{connLoading ? "读取中…" : "暂无插件"}</div>
        ) : (
          <div className="fh-rows">
            {connectors.map((c) => {
              const on = c.status === "enabled";
              return (
                <div key={c.id} className="fh-row" data-testid="plugin-row" data-plugin-id={c.id}>
                  <span className="fh-row-main">
                    <span className="fh-row-title">
                      {c.name}
                      {c.version ? <span className="fh-ver">v{c.version}</span> : null}
                    </span>
                    <span className="fh-row-sub">
                      {c.id} · {c.kind || "connector"}
                      {c.desc ? ` · ${c.desc}` : ""}
                    </span>
                  </span>
                  <span className={`fh-badge${on ? " ok" : ""}`}>{on ? "已启用" : "已停用"}</span>
                  <button
                    type="button"
                    className="fh-btn"
                    data-testid="plugin-toggle"
                    disabled={busyId === c.id}
                    onClick={() => void toggleConnector(c)}
                  >
                    {busyId === c.id ? "处理中…" : on ? "停用" : "启用"}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="fh-card">
        <div className="fh-card-h">
          <b>技能</b>
          <span className="fh-count">{skills.length}</span>
        </div>
        {skillErr ? (
          <ErrorBox text={`技能读取失败：${skillErr}`} onRetry={reload} />
        ) : skills.length === 0 ? (
          <div className="fh-empty">
            {skillLoading ? "读取中…" : skillReason ? `技能列表为空：${skillReason}` : "暂无技能"}
          </div>
        ) : (
          <div className="fh-rows">
            {skills.map((s) => (
              <div key={s.id} className="fh-row-wrap" data-testid="skill-row" data-skill-id={s.id}>
                <div className="fh-row">
                  <span className="fh-row-main">
                    <span className="fh-row-title">{s.name}</span>
                    <span className="fh-row-sub">
                      {s.id}
                      {s.version ? ` · v${s.version}` : ""}
                      {s.description || s.desc ? ` · ${s.description || s.desc}` : ""}
                    </span>
                  </span>
                  <span className={`fh-badge${skillEnabled(s) ? " ok" : ""}`}>{skillStatus(s)}</span>
                  <button
                    type="button"
                    className="fh-btn"
                    data-testid="skill-detail-toggle"
                    aria-expanded={openSkill === s.id}
                    onClick={() => setOpenSkill((cur) => (cur === s.id ? null : s.id))}
                  >
                    {openSkill === s.id ? "收起" : "查看详情"}
                  </button>
                </div>
                {openSkill === s.id && (
                  <div className="fh-subpanel" data-testid="skill-detail">
                    <div>
                      名称：{s.name} · 状态：{skillStatus(s)}
                      {s.version ? ` · 版本：${s.version}` : ""}
                    </div>
                    <div>描述：{s.description || s.desc || "—"}</div>
                    <pre className="fh-json">{JSON.stringify(s, null, 2)}</pre>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
      </div>
    </>
  );
}

/* ============================ 资料库 ============================ */

type PreviewState = { title: string; mime: string; url?: string; text?: string; unsupported?: boolean };

function readDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
    reader.readAsDataURL(blob);
  });
}

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function DataPanel({
  getToken,
  focusToken = 0,
  headerSlot,
}: {
  getToken: () => Promise<string>;
  focusToken?: number;
  headerSlot: HTMLElement | null;
}) {
  const [items, setItems] = useState<DataObjectInfo[]>([]);
  const [total, setTotal] = useState(0);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [kind, setKind] = useState("");
  const [visFilter, setVisFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [uploadKind, setUploadKind] = useState("file");
  const [uploadVis, setUploadVis] = useState("private");
  const [uploading, setUploading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editTags, setEditTags] = useState("");
  const [editVis, setEditVis] = useState("private");
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  /** 会话管理范围：all=全部（按会话分组） / unbound=未绑定 / session:<id>=某会话 */
  const [scope, setScope] = useState("all");
  const [sessionOptions, setSessionOptions] = useState<{ id: string; title: string }[]>([]);
  const [sessionItems, setSessionItems] = useState<DataObjectInfo[]>([]);
  const [sessionItemsLoading, setSessionItemsLoading] = useState(false);
  const [sessionItemsErr, setSessionItemsErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const reload = () => setTick((n) => n + 1);

  /* 从右栏「筛选 / 查看文件 / 新建」进入资料库时尽量聚焦搜索框 */
  useEffect(() => {
    if (!focusToken) return;
    const timer = window.setTimeout(() => {
      searchRef.current?.focus();
    }, 60);
    return () => window.clearTimeout(timer);
  }, [focusToken]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    void (async () => {
      try {
        const token = await getToken();
        const res = await listData(token, {
          limit: 200,
          kind: kind || undefined,
          q: debounced || undefined,
        });
        if (!alive) return;
        const raw = res as unknown as Record<string, unknown>;
        const list = extractList(raw, ["items", "data", "objects"]) as DataObjectInfo[];
        setItems(list);
        setTotal(typeof raw.total === "number" ? raw.total : list.length);
        // 合并服务端会话列表与文件归属字段，保证「各会话」筛选包含真实会话标题
        try {
          const sres = await listSessions(token);
          if (!alive) return;
          const map = new Map<string, string>();
          for (const s of sres.sessions ?? []) {
            if (s?.id) map.set(s.id, s.title || s.id);
          }
          for (const d of list) {
            if (d.session_id) map.set(d.session_id, d.session_title || map.get(d.session_id) || d.session_id);
            for (const s of d.sessions ?? []) {
              if (s?.id) map.set(s.id, s.title || map.get(s.id) || s.id);
            }
          }
          setSessionOptions(Array.from(map.entries()).map(([id, title]) => ({ id, title })));
        } catch {
          if (!alive) return;
          const map = new Map<string, string>();
          for (const d of list) {
            if (d.session_id) map.set(d.session_id, d.session_title || d.session_id);
            for (const s of d.sessions ?? []) {
              if (s?.id) map.set(s.id, s.title || s.id);
            }
          }
          setSessionOptions(Array.from(map.entries()).map(([id, title]) => ({ id, title })));
        }
        setErr(null);
      } catch (e) {
        if (!alive) return;
        setItems([]);
        setTotal(0);
        setErr(errText(e));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [debounced, kind, tick, getToken]);

  /** 选定某个会话时以 GET /api/v1/sessions/{id}/files 为准展示该会话全部文件（不受全局 limit 截断） */
  useEffect(() => {
    if (!scope.startsWith("session:")) {
      setSessionItems([]);
      setSessionItemsErr(null);
      setSessionItemsLoading(false);
      return;
    }
    const sid = scope.slice("session:".length);
    if (!sid) return;
    let alive = true;
    setSessionItemsLoading(true);
    setSessionItemsErr(null);
    void (async () => {
      try {
        const token = await getToken();
        const res = await listSessionFiles(token, sid);
        if (!alive) return;
        const list = Array.isArray(res.files) ? res.files : [];
        setSessionItems(list);
      } catch (e) {
        if (!alive) return;
        setSessionItems([]);
        setSessionItemsErr(errText(e));
      } finally {
        if (alive) setSessionItemsLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [scope, tick, getToken]);

  useEffect(() => {
    return () => {
      if (preview?.url) URL.revokeObjectURL(preview.url);
    };
  }, [preview]);

  const shown = useMemo(
    () => (visFilter ? items.filter((d) => (d.visibility ?? "") === visFilter) : items),
    [items, visFilter]
  );

  const unboundShown = useMemo(
    () => shown.filter((d) => !d.session_id && !(d.sessions && d.sessions.length > 0)),
    [shown]
  );

  /** 全部视图按所属会话分组：有归属的按会话标题分组，未绑定单独一组；不冒充会话文件 */
  const groupedShown = useMemo(() => {
    const groups = new Map<string, { id: string | null; title: string; items: DataObjectInfo[] }>();
    for (const d of shown) {
      const sid = d.session_id || null;
      const key = sid ?? "__unbound__";
      const title = sid ? d.session_title || sid : "未绑定";
      if (!groups.has(key)) groups.set(key, { id: sid, title, items: [] });
      groups.get(key)!.items.push(d);
    }
    return Array.from(groups.values()).sort((a, b) => {
      if (a.id === null) return 1;
      if (b.id === null) return -1;
      return a.title.localeCompare(b.title, "zh-CN");
    });
  }, [shown]);

  /** 单会话视图按本地搜索/类型/可见范围过滤该会话真实文件 */
  const filteredSessionItems = useMemo(() => {
    const q = debounced.toLowerCase();
    return sessionItems.filter((d) => {
      if (kind && d.kind !== kind) return false;
      if (visFilter && (d.visibility ?? "") !== visFilter) return false;
      if (!q) return true;
      return `${d.title ?? ""} ${tagsOf(d).join(" ")}`.toLowerCase().includes(q);
    });
  }, [sessionItems, debounced, kind, visFilter]);

  const unbind = async (item: DataObjectInfo) => {
    const sid = item.session_id;
    if (!sid) return;
    setBusyId(item.id);
    setActionErr(null);
    setMsg(null);
    try {
      const token = await getToken();
      await unbindSessionFile(token, sid, item.id);
      setMsg(`已从会话「${item.session_title || sid}」移除 ${item.title || item.id}`);
      reload();
    } catch (e) {
      setActionErr(`从会话解除关联失败：${errText(e)}`);
    } finally {
      setBusyId(null);
    }
  };

  const uploadFiles = async (fileList: FileList | null) => {
    const files = Array.from(fileList ?? []);
    if (!files.length) return;
    setUploading(true);
    setActionErr(null);
    setMsg(null);
    try {
      const token = await getToken();
      for (const file of files) {
        const form = new FormData();
        form.append("file", file);
        form.append("title", file.name);
        form.append("kind", uploadKind);
        form.append("visibility", uploadVis);
        await uploadDataObject(token, form);
      }
      setMsg(`已上传 ${files.length} 个文件`);
      reload();
    } catch (e) {
      setActionErr(`上传失败：${errText(e)}`);
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const download = async (item: DataObjectInfo) => {
    setBusyId(item.id);
    setActionErr(null);
    setMsg(null);
    try {
      const token = await getToken();
      const { blob, filename } = await downloadDataObject(token, item.id);
      saveBlob(blob, filename || item.title || item.id);
      setMsg(`已开始下载 ${filename || item.title}`);
    } catch (e) {
      setActionErr(`下载失败：${errText(e)}`);
    } finally {
      setBusyId(null);
    }
  };

  const openPreview = async (item: DataObjectInfo) => {
    setBusyId(item.id);
    setActionErr(null);
    setMsg(null);
    try {
      const token = await getToken();
      const { blob, contentType } = await downloadDataObject(token, item.id);
      const mime = (item.mime || contentType || blob.type || "").toLowerCase();
      const textual =
        mime.startsWith("text/") ||
        mime.includes("json") ||
        mime.includes("xml") ||
        mime.includes("javascript") ||
        mime === "";
      if (textual) {
        const text = await blob.text();
        setPreview({ title: item.title, mime: mime || "text/plain", text });
      } else if (mime.startsWith("image/")) {
        const dataUrl = await readDataUrl(blob);
        setPreview({ title: item.title, mime, url: dataUrl });
      } else {
        setPreview({
          title: item.title,
          mime: mime || "application/octet-stream",
          unsupported: true,
        });
      }
    } catch (e) {
      setActionErr(`预览失败：${errText(e)}`);
    } finally {
      setBusyId(null);
    }
  };

  const openEdit = (item: DataObjectInfo) => {
    setEditId(item.id);
    setEditTitle(item.title);
    setEditTags(tagsOf(item).join(", "));
    setEditVis(item.visibility || "private");
    setActionErr(null);
    setMsg(null);
  };

  const saveEdit = async (item: DataObjectInfo) => {
    const title = editTitle.trim();
    if (!title) {
      setActionErr("标题不能为空");
      return;
    }
    setBusyId(item.id);
    setActionErr(null);
    setMsg(null);
    try {
      const token = await getToken();
      const tags = editTags
        .split(/[,，]/)
        .map((t) => t.trim())
        .filter(Boolean);
      await patchDataObject(token, item.id, { title, tags, visibility: editVis });
      setMsg("资料已更新");
      setEditId(null);
      reload();
    } catch (e) {
      setActionErr(`保存失败：${errText(e)}`);
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (item: DataObjectInfo) => {
    if (confirmDel !== item.id) {
      setConfirmDel(item.id);
      return;
    }
    setBusyId(item.id);
    setActionErr(null);
    setMsg(null);
    try {
      const token = await getToken();
      await deleteDataObject(token, item.id);
      setConfirmDel(null);
      setMsg(`已删除 ${item.title}`);
      reload();
    } catch (e) {
      setActionErr(`删除失败：${errText(e)}`);
    } finally {
      setBusyId(null);
    }
  };

  const onPickFiles = (e: ChangeEvent<HTMLInputElement>) => {
    void uploadFiles(e.target.files);
  };

  const scopeSid = scope.startsWith("session:") ? scope.slice("session:".length) : "";
  const scopeTitle = scopeSid
    ? sessionOptions.find((s) => s.id === scopeSid)?.title ||
      sessionItems[0]?.session_title ||
      scopeSid
    : "";
  const hasFilter = Boolean(query.trim() || kind || visFilter);

  const closePreview = () => setPreview(null);

  const renderRow = (item: DataObjectInfo) => (
    <div key={item.id} className="fh-row-wrap" data-testid="data-row" data-data-id={item.id} data-session-id={item.session_id ?? ""}>
      <div className="fh-row">
        <span className="fh-row-main">
          <span className="fh-row-title">{item.title}</span>
          <span className="fh-row-sub">
            {item.id} · {DATA_KIND_TEXT[item.kind] ?? item.kind ?? "资料"} ·{" "}
            {fmtBytes(item.size_bytes)} ·{" "}
            {VISIBILITY_TEXT[item.visibility ?? ""] ?? item.visibility ?? "—"}
            {item.mime ? ` · ${item.mime}` : ""}
          </span>
          <span className="fh-row-meta" data-testid="data-row-session">
            所属会话：{item.session_title || item.session_id || "未绑定"}
            {item.bound_at ? ` · 关联于 ${fmtTime(item.bound_at)}` : ""}
          </span>
          <span className="fh-row-meta">
            更新于 {fmtTime(item.updated_at ?? item.created_at)}
            {tagsOf(item).length > 0 ? ` · 标签：${tagsOf(item).join("、")}` : ""}
          </span>
        </span>
        <span className="fh-actions">
          <button
            type="button"
            className="fh-btn"
            data-testid="data-preview"
            disabled={busyId === item.id}
            onClick={() => void openPreview(item)}
          >
            预览
          </button>
          <button
            type="button"
            className="fh-btn"
            data-testid="data-download"
            disabled={busyId === item.id}
            onClick={() => void download(item)}
          >
            下载
          </button>
          <button
            type="button"
            className="fh-btn"
            data-testid="data-edit"
            aria-label="重命名/编辑"
            disabled={busyId === item.id}
            onClick={() => openEdit(item)}
          >
            重命名
          </button>
          {item.session_id && (
            <button
              type="button"
              className="fh-btn"
              data-testid="data-unbind"
              disabled={busyId === item.id}
              onClick={() => void unbind(item)}
            >
              解绑
            </button>
          )}
          <button
            type="button"
            className="fh-btn danger"
            data-testid="data-delete"
            disabled={busyId === item.id}
            onClick={() => void remove(item)}
          >
            {confirmDel === item.id ? "确认删除" : "删除"}
          </button>
        </span>
      </div>
      {editId === item.id && (
        <div className="fh-subpanel fh-edit" data-testid="data-edit-form">
          <label className="fh-field">
            <span>标题</span>
            <input
              className="fh-input"
              data-testid="data-edit-title"
              value={editTitle}
              onChange={(e) => setEditTitle(e.target.value)}
            />
          </label>
          <label className="fh-field">
            <span>标签（逗号分隔）</span>
            <input
              className="fh-input"
              data-testid="data-edit-tags"
              value={editTags}
              onChange={(e) => setEditTags(e.target.value)}
              placeholder="例如：报告, 财务"
            />
          </label>
          <label className="fh-field">
            <span>可见范围</span>
            <select
              className="fh-input"
              value={editVis}
              onChange={(e) => setEditVis(e.target.value)}
            >
              {["private", "dept", "dept_tree", "custom", "tenant"].map((v) => (
                <option key={v} value={v}>
                  {VISIBILITY_TEXT[v] ?? v}
                </option>
              ))}
            </select>
          </label>
          <div className="fh-form-actions">
            <button type="button" className="fh-btn" onClick={() => setEditId(null)}>
              取消
            </button>
            <button
              type="button"
              className="fh-btn primary"
              data-testid="data-edit-save"
              disabled={busyId === item.id}
              onClick={() => void saveEdit(item)}
            >
              {busyId === item.id ? "保存中…" : "保存"}
            </button>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <>
      {headerSlot &&
        createPortal(
          <>
            <span className="fh-top-note">{loading ? "正在读取…" : `共 ${total} 条资料`}</span>
            <button type="button" className="fh-btn" onClick={reload}>
              刷新
            </button>
            <button
              type="button"
              className="fh-btn primary"
              data-testid="data-upload-trigger"
              disabled={uploading}
              onClick={() => fileRef.current?.click()}
            >
              {uploading ? "上传中…" : "上传资料"}
            </button>
          </>,
          headerSlot
        )}
      <div className="fh-panel fh-data" data-testid="data-panel">
      <div className="fh-card fh-upload-card">
        <div className="fh-card-h">
          <b>上传资料</b>
          <span className="fh-card-hint">选择类型与可见范围后，从本机选择文件上传</span>
        </div>
        <div className="fh-upload-row">
          <label className="fh-inline-field">
            <span>类型</span>
            <select
              className="fh-input fh-select"
              value={uploadKind}
              onChange={(e) => setUploadKind(e.target.value)}
              aria-label="上传类型"
            >
              <option value="file">文件</option>
              <option value="knowledge">知识</option>
              <option value="tool_output">工具产物</option>
            </select>
          </label>
          <label className="fh-inline-field">
            <span>可见范围</span>
            <select
              className="fh-input fh-select"
              value={uploadVis}
              onChange={(e) => setUploadVis(e.target.value)}
              aria-label="上传可见范围"
            >
              {["private", "dept", "dept_tree", "tenant"].map((v) => (
                <option key={v} value={v}>
                  {VISIBILITY_TEXT[v] ?? v}
                </option>
              ))}
            </select>
          </label>
          <input
            ref={fileRef}
            type="file"
            data-testid="data-upload-input"
            className="fh-file"
            multiple
            disabled={uploading}
            onChange={onPickFiles}
          />
          <button
            type="button"
            className="fh-btn primary"
            data-testid="data-upload-pick"
            disabled={uploading}
            onClick={() => fileRef.current?.click()}
          >
            {uploading ? "上传中…" : "选择文件上传"}
          </button>
        </div>
      </div>

      <div className="fh-toolbar fh-filterbar">
        <input
          ref={searchRef}
          className="fh-input fh-search"
          data-testid="data-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索标题或标签"
          aria-label="搜索资料"
        />
        <select
          className="fh-input fh-select"
          data-testid="data-kind-filter"
          value={kind}
          onChange={(e) => setKind(e.target.value)}
          aria-label="按类型筛选"
        >
          <option value="">全部类型</option>
          <option value="file">文件</option>
          <option value="knowledge">知识</option>
          <option value="tool_output">工具产物</option>
        </select>
        <select
          className="fh-input fh-select"
          data-testid="data-vis-filter"
          value={visFilter}
          onChange={(e) => setVisFilter(e.target.value)}
          aria-label="按可见范围筛选"
        >
          <option value="">全部可见范围</option>
          {["private", "dept", "dept_tree", "custom", "tenant"].map((v) => (
            <option key={v} value={v}>
              {VISIBILITY_TEXT[v] ?? v}
            </option>
          ))}
        </select>
        <select
          className="fh-input fh-select"
          data-testid="data-session-filter"
          value={scope}
          onChange={(e) => setScope(e.target.value)}
          aria-label="按会话筛选"
        >
          <option value="all">全部（按会话分组）</option>
          <option value="unbound">未绑定</option>
          {sessionOptions.map((s) => (
            <option key={s.id} value={`session:${s.id}`}>
              会话：{s.title}
            </option>
          ))}
        </select>
      </div>

      {msg && (
        <div className="fh-ok" role="status">
          {msg}
        </div>
      )}
      {actionErr && <ErrorBox text={actionErr} />}

      <div className="fh-card">
        <div className="fh-card-h">
          <b>资料清单</b>
          <span className="fh-count">
            {scopeSid
              ? filteredSessionItems.length
              : scope === "unbound"
                ? unboundShown.length
                : shown.length}
            {!scopeSid && total !== shown.length ? ` / ${total}` : ""}
          </span>
        </div>
        {err && !scopeSid ? (
          <ErrorBox text={`资料读取失败：${err}`} onRetry={reload} />
        ) : scopeSid ? (
          sessionItemsLoading ? (
            <div className="fh-empty">读取会话文件…</div>
          ) : sessionItemsErr ? (
            <ErrorBox text={`读取会话文件失败：${sessionItemsErr}`} onRetry={reload} />
          ) : filteredSessionItems.length === 0 ? (
            <div className="fh-empty">{sessionItems.length === 0 ? "该会话暂无文件" : "没有匹配筛选的文件"}</div>
          ) : (
            <div className="fh-session-groups">
              <div className="fh-session-group" data-testid="data-session-group" data-session-id={scopeSid}>
                <div className="fh-session-group-h">
                  <b>会话：{scopeTitle}</b>
                  <span className="fh-count" data-testid="data-session-group-count">
                    {sessionItems.length} 个文件
                  </span>
                </div>
                <div className="fh-rows">{filteredSessionItems.map(renderRow)}</div>
              </div>
            </div>
          )
        ) : loading && items.length === 0 ? (
          <div className="fh-empty">读取中…</div>
        ) : scope === "unbound" ? (
          unboundShown.length === 0 ? (
            <div className="fh-empty" data-testid="data-unbound-empty">
              暂无未绑定文件
            </div>
          ) : (
            <div className="fh-session-groups">
              <div className="fh-session-group" data-testid="data-unbound-group" data-session-id="">
                <div className="fh-session-group-h">
                  <b>未绑定</b>
                  <span className="fh-count">{unboundShown.length} 个文件</span>
                </div>
                <div className="fh-rows">{unboundShown.map(renderRow)}</div>
              </div>
            </div>
          )
        ) : groupedShown.length === 0 ? (
          <EmptyState
            kind="data"
            title={hasFilter ? "没有匹配的资料" : "暂无资料"}
            desc={
              hasFilter
                ? "换个关键词或调整筛选条件后再试。"
                : "上传文件、知识或工具产物，按会话统一查看与管理。"
            }
            action={
              <button
                type="button"
                className="fh-btn primary"
                data-testid="data-empty-upload"
                disabled={uploading}
                onClick={() => fileRef.current?.click()}
              >
                选择文件上传
              </button>
            }
          />
        ) : (
          <div className="fh-session-groups">
            {groupedShown.map((g) => (
              <div
                key={g.id ?? "__unbound__"}
                className="fh-session-group"
                data-testid={g.id ? "data-session-group" : "data-unbound-group"}
                data-session-id={g.id ?? ""}
              >
                <div className="fh-session-group-h">
                  <b>{g.id ? `会话：${g.title}` : "未绑定"}</b>
                  <span className="fh-count">{g.items.length} 个文件</span>
                </div>
                <div className="fh-rows">{g.items.map(renderRow)}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      {preview && (
        <div className="fh-modal-mask" onClick={closePreview}>
          <div
            className="fh-modal"
            role="dialog"
            aria-label="资料预览"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="fh-modal-h">
              <b>{preview.title}</b>
              <button type="button" className="fh-btn" onClick={closePreview}>
                关闭
              </button>
            </div>
            <div className="fh-modal-b">
              {preview.text != null ? (
                <pre className="fh-preview-text">{preview.text}</pre>
              ) : preview.mime.startsWith("image/") && preview.url ? (
                <img className="fh-preview-img" src={preview.url} alt={preview.title} />
              ) : preview.unsupported ? (
                <div className="fh-empty">
                  该文件类型（{preview.mime}）暂不支持内嵌预览，请关闭后点击「下载」查看。
                </div>
              ) : null}
            </div>
          </div>
        </div>
      )}
      </div>
    </>
  );
}

/* ============================ 入口 ============================ */

export function FeatureHub({
  view,
  getToken,
  onSelectSession,
  dataFocusToken = 0,
}: {
  view: FeatureKey;
  getToken: () => Promise<string>;
  onSelectSession: (id: string) => void;
  dataFocusToken?: number;
}) {
  const tokenRef = useRef(getToken);
  tokenRef.current = getToken;
  const stableGetToken = useCallback(() => tokenRef.current(), []);
  const meta = FEATURE_META[view];
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null);
  return (
    <section className={`fh fh-view-${view}`} data-testid={`feature-${view}`} aria-label={meta.title}>
      <header className="fh-top">
        <div className="fh-top-inner">
          <div className="fh-heading">
            <h1 className="fh-title">{meta.title}</h1>
            <p className="fh-sub">{meta.sub}</p>
          </div>
          <div className="fh-top-actions" ref={setHeaderSlot} />
        </div>
      </header>
      <div className="fh-body">
        {view === "workbench" && (
          <WorkbenchPanel getToken={stableGetToken} onSelectSession={onSelectSession} headerSlot={headerSlot} />
        )}
        {view === "schedules" && <SchedulesPanel getToken={stableGetToken} headerSlot={headerSlot} />}
        {view === "plugins" && <PluginsPanel getToken={stableGetToken} headerSlot={headerSlot} />}
        {view === "data" && (
          <DataPanel getToken={stableGetToken} focusToken={dataFocusToken} headerSlot={headerSlot} />
        )}
      </div>
    </section>
  );
}