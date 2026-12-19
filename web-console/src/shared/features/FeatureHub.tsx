import { useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, DragEvent as ReactDragEvent } from "react";
import { api, ApiError, readDataObjectText, writeClipboardText } from "../api";
import { useApp } from "../store";
import { notifySessionFilesChanged } from "../sessionFilesBus";
import type {
  ConnectorInfo,
  DataObjectInfo,
  Device,
  ModelInfoDetail,
  ModelQuotaResponse,
  ScheduleInfo,
  Session,
  SkillInfo
} from "../types";
import { isSystemConnector } from "../types";
import { DeployReference } from "../deploy/DeployReference";
import "./FeatureHub.css";

export type FeatureKey = "workbench" | "schedules" | "plugins" | "data" | "deploy";

const FEATURE_META: Record<FeatureKey, { title: string; sub: string }> = {
  workbench: { title: "工作台", sub: "设备在线、会话进度与模型用量" },
  schedules: { title: "定时任务", sub: "按 Cron 自动执行指令" },
  plugins: { title: "插件 · 技能", sub: "连接器开关与可用技能清单" },
  data: { title: "文件管理", sub: "上传、检索、预览与管理文件" },
  deploy: { title: "执行控制", sub: "Phase 1 真实控制面接入 · 默认关闭（VITE_PHASE1_DEPLOY_ENABLED=1 启用）" }
};

const DATA_KIND_TEXT: Record<string, string> = {
  file: "文件",
  knowledge: "知识",
  tool_output: "工具产物"
};

const VISIBILITY_TEXT: Record<string, string> = {
  private: "仅本人",
  dept: "本部门",
  dept_tree: "部门树",
  custom: "自定义授权",
  tenant: "全租户"
};

function errText(err: unknown): string {
  if (err instanceof ApiError) return err.message;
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

/** 服务端空列表时带回来的真实原因（与 PC FeatureHub 对齐） */
export function extractReason(raw: unknown): string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "";
  const r = raw as Record<string, unknown>;
  for (const key of ["reason", "empty_reason", "message", "detail", "error"]) {
    const v = r[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

/** /api/v1/skills 空态可能返回 sources_checked，按真实内容展示已检查来源（兼容字符串与 {path,exists,is_dir} 对象） */
export function extractSources(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const r = raw as Record<string, unknown>;
  for (const key of ["sources_checked", "sourcesChecked", "sources"]) {
    const v = r[key];
    if (Array.isArray(v)) {
      return v
        .map((x) => {
          if (typeof x === "string") return x.trim();
          if (!x || typeof x !== "object") return x == null ? "" : String(x).trim();
          const o = x as Record<string, unknown>;
          const p = str(o.path ?? o.name ?? o.source ?? o.id).trim();
          if (!p) return "";
          if (o.exists === false) return `${p}（不存在）`;
          if (o.exists === true) return o.is_dir === true ? `${p}（存在，目录）` : `${p}（存在）`;
          return p;
        })
        .filter(Boolean);
    }
  }
  return [];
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
  return {
    ...(r as Record<string, unknown>),
    id,
    title: str(r.title ?? r.name ?? "未命名任务"),
    cron: str(r.cron ?? r.schedule ?? ""),
    prompt: str(r.prompt ?? r.instruction ?? ""),
    device_id: r.device_id == null ? null : str(r.device_id),
    enabled,
    last_run: r.last_run == null ? null : str(r.last_run),
    next_run: r.next_run == null ? null : str(r.next_run),
    last_task_id: r.last_task_id == null ? null : str(r.last_task_id)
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
    version: r.version == null ? null : String(r.version)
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

/* ============================ 工作台 ============================ */

function WorkbenchPanel({ onClose }: { onClose: () => void }) {
  const selectSession = useApp((s) => s.selectSession);
  const setDevice = useApp((s) => s.setDevice);

  const [devices, setDevices] = useState<Device[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [models, setModels] = useState<ModelInfoDetail[]>([]);
  const [defaultModel, setDefaultModel] = useState<string | null>(null);
  const [quota, setQuota] = useState<ModelQuotaResponse | null>(null);
  const [errors, setErrors] = useState<Record<string, string | null>>({});
  const [loading, setLoading] = useState(true);
  const [selectedDevice, setSelectedDevice] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    void Promise.allSettled([
      api.listDevices(),
      api.listSessions(),
      api.listModelsDetailed(),
      api.getModelQuota()
    ]).then((results) => {
      if (!alive) return;
      const [dRes, sRes, mRes, qRes] = results;
      const nextErrors: Record<string, string | null> = {};
      if (dRes.status === "fulfilled") {
        setDevices(extractList(dRes.value, ["devices", "items"]) as Device[]);
      } else {
        setDevices([]);
        nextErrors.devices = errText(dRes.reason);
      }
      if (sRes.status === "fulfilled") {
        setSessions(extractList(sRes.value, ["sessions", "items"]) as Session[]);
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
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [tick]);

  const reload = () => setTick((n) => n + 1);

  const onlineCount = devices.filter((d) => d.status === "online").length;
  const runningCount = sessions.filter((s) => s.status === "running").length;
  const doneCount = sessions.filter((s) => s.status !== "running").length;
    const sortedSessions = useMemo(
    () =>
      sessions
        .slice()
        .sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? "")),
    [sessions]
  );

  const openSession = (id: string) => {
    void selectSession(id).then(() => onClose());
  };

  const pickDevice = (d: Device) => {
    setSelectedDevice(d.device_id);
    setDevice(d.device_id);
  };

  return (
    <div className="fh-panel fh-workbench" data-testid="workbench-panel">
      <div className="fh-toolbar">
        <span className="fh-muted">{loading ? "读取中…" : "以下数据实时来自服务端接口"}</span>
        <button type="button" className="fh-btn" onClick={reload}>
          刷新
        </button>
      </div>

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
            <span className="fh-stat-sub">
              {defaultModel ? ` · 默认 ${defaultModel}` : ""}
            </span>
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
                </span>
              </>
            ) : errors.quota ? (
              <span className="fh-stat-err">读取失败</span>
            ) : (
              "—"
            )}
          </div>
        </div>
      </div>

      {errors.quota && <ErrorBox text={`用量读取失败：${errors.quota}`} onRetry={reload} />}

      <div className="fh-card">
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
                  onClick={() => pickDevice(d)}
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
                            <button key={s.id} type="button" className="fh-linkbtn" onClick={() => openSession(s.id)}>
                              {s.title}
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

      <div className="fh-card">
        <div className="fh-card-h">
          <b>会话</b>
          <span className="fh-count">{sessions.length}</span>
        </div>
        {errors.sessions ? (
          <ErrorBox text={`会话读取失败：${errors.sessions}`} onRetry={reload} />
        ) : sortedSessions.length === 0 ? (
          <div className="fh-empty">{loading ? "读取中…" : "暂无会话"}</div>
        ) : (
          <div className="fh-rows">
            {sortedSessions.map((s) => (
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
        )}
      </div>

      <div className="fh-card">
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
                      ? ` · 价格 ${m.price_in ?? "—"}/${m.price_out ?? "—"}`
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
            </div>
            {quota.by_model.map((row) => (
              <div key={row.id}>
                {row.id}：{row.used} {quota.unit}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/* ============================ 定时任务 ============================ */

const EMPTY_SCHEDULE_FORM = { title: "", cron: "", prompt: "", device_id: "", enabled: true };

function SchedulesPanel() {
  const [items, setItems] = useState<ScheduleInfo[]>([]);
  const [devices, setDevices] = useState<Device[]>([]);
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
    api
      .listSchedules()
      .then((raw) => {
        if (!alive) return;
        const list = extractList(raw, ["schedules", "items", "data"])
          .map(normalizeSchedule)
          .filter((x): x is ScheduleInfo => Boolean(x));
        setItems(list);
        setErr(null);
      })
      .catch((e) => {
        if (!alive) return;
        setItems([]);
        setErr(errText(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [tick]);

  useEffect(() => {
    let alive = true;
    api
      .listDevices()
      .then((res) => {
        if (alive) setDevices(extractList(res, ["devices", "items"]) as Device[]);
      })
      .catch((e) => {
        if (alive) setDeviceErr(errText(e));
      });
    return () => {
      alive = false;
    };
  }, []);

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
      enabled: item.enabled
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
      enabled: form.enabled
    };
    setSaving(true);
    try {
      if (editingId) await api.patchSchedule(editingId, payload);
      else await api.createSchedule(payload);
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
      await api.patchSchedule(item.id, { enabled: !item.enabled });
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
      const res = await api.runSchedule(item.id);
      const raw = (res ?? {}) as Record<string, unknown>;
      const t = raw.task_id ?? (raw.task && typeof raw.task === "object" ? (raw.task as Record<string, unknown>).task_id : null);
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
      await api.deleteSchedule(item.id);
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
    <div className="fh-panel fh-schedules" data-testid="schedules-panel">
      <div className="fh-toolbar">
        <span className="fh-muted">{loading ? "读取中…" : `共 ${items.length} 条`}</span>
        <div className="fh-toolbar-right">
          <button type="button" className="fh-btn" onClick={reload}>
            刷新
          </button>
          <button type="button" className="fh-btn primary" data-testid="schedule-new" onClick={openCreate}>
            新建任务
          </button>
        </div>
      </div>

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
            <button type="button" className="fh-btn primary" data-testid="schedule-save" disabled={saving} onClick={() => void submitForm()}>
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
          <div className="fh-empty">{loading ? "读取中…" : "暂无定时任务，点击「新建任务」创建第一条"}</div>
        ) : (
          <div className="fh-rows">
            {items.map((item) => (
              <div key={item.id} className="fh-row-wrap" data-testid="schedule-row" data-schedule-id={item.id}>
                <div className="fh-row fh-schedule-row">
                  <span className="fh-row-main">
                    <span className="fh-row-title">
                      {item.title}
                      <span className={`fh-badge${item.enabled ? " ok" : ""}`}>{item.enabled ? "已启用" : "已停用"}</span>
                    </span>
                    <span className="fh-row-sub">
                      Cron: {item.cron || "—"}
                      {item.device_id ? ` · 设备 ${item.device_id}` : " · 不指定设备"}
                    </span>
                    <span className="fh-row-sub fh-prompt">{item.prompt}</span>
                    <span className="fh-row-meta">
                      上次执行：{fmtTime(item.last_run)} · 下次执行：{fmtTime(item.next_run)} · 最近任务：
                      {item.last_task_id || "—"}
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
  );
}

/* ============================ 插件 · 技能 ============================ */

function PluginsPanel() {
  const [connectors, setConnectors] = useState<ConnectorInfo[]>([]);
  const [connLoading, setConnLoading] = useState(true);
  const [connErr, setConnErr] = useState<string | null>(null);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [skillLoading, setSkillLoading] = useState(true);
  const [skillErr, setSkillErr] = useState<string | null>(null);
  const [skillReason, setSkillReason] = useState("");
  const [skillSources, setSkillSources] = useState<string[]>([]);
  const [openSkill, setOpenSkill] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const reload = () => setTick((n) => n + 1);

  useEffect(() => {
    let alive = true;
    setConnLoading(true);
    api
      .listConnectors()
      .then((res) => {
        if (!alive) return;
        setConnectors((extractList(res, ["connectors", "items"]) as ConnectorInfo[]).filter((c) => !isSystemConnector(c)));
        setConnErr(null);
      })
      .catch((e) => {
        if (!alive) return;
        setConnectors([]);
        setConnErr(errText(e));
      })
      .finally(() => {
        if (alive) setConnLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [tick]);

  useEffect(() => {
    let alive = true;
    setSkillLoading(true);
    api
      .listSkills()
      .then((raw) => {
        if (!alive) return;
        const list = extractList(raw, ["skills", "items", "data"])
          .map(normalizeSkill)
          .filter((x): x is SkillInfo => Boolean(x));
        setSkills(list);
        setSkillReason(extractReason(raw));
        setSkillSources(extractSources(raw));
        setSkillErr(null);
      })
      .catch((e) => {
        if (!alive) return;
        setSkills([]);
        setSkillReason("");
        setSkillSources([]);
        setSkillErr(errText(e));
      })
      .finally(() => {
        if (alive) setSkillLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [tick]);

  const toggleConnector = async (c: ConnectorInfo) => {
    const next = c.status === "enabled" ? "disabled" : "enabled";
    setBusyId(c.id);
    setActionErr(null);
    setMsg(null);
    try {
      await api.patchConnector(c.id, next);
      setMsg(`${c.name} 已${next === "enabled" ? "启用" : "停用"}`);
      reload();
    } catch (e) {
      setActionErr(errText(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="fh-panel fh-plugins" data-testid="plugins-panel">
      <div className="fh-toolbar">
        <span className="fh-muted">
          插件 {connectors.length} 个 · 技能 {skills.length} 个
        </span>
        <button type="button" className="fh-btn" onClick={reload}>
          刷新
        </button>
      </div>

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
                      {c.version ? <span className="fh-muted"> v{c.version}</span> : null}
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
          skillLoading ? (
            <div className="fh-empty" data-testid="skill-empty">读取中…</div>
          ) : (
            <div className="fh-empty fh-skill-empty" data-testid="skill-empty">
              <div data-testid="skill-empty-reason">
                {skillReason ? `技能列表为空：${skillReason}` : "暂无技能"}
              </div>
              {skillSources.length > 0 && (
                <div className="fh-muted" data-testid="skill-sources">
                  已检查来源：{skillSources.join("、")}
                </div>
              )}
              <div>
                <button type="button" className="fh-btn" data-testid="skill-retry" onClick={reload}>
                  重试
                </button>
              </div>
            </div>
          )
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
  );
}

/* ============================ 资料库 ============================ */

type PreviewState = { title: string; mime: string; url?: string; text?: string };
type UploadEntry = {
  id: string;
  name: string;
  size: number;
  status: "uploading" | "success" | "error";
  error?: string;
};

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

function DataPanel({ focusSearchOnMount = false }: { focusSearchOnMount?: boolean }) {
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
  const [uploads, setUploads] = useState<UploadEntry[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const uploadSeq = useRef(0);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editTags, setEditTags] = useState("");
  const [editVis, setEditVis] = useState("private");
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  /** 资料库按会话管理：全部 / 未绑定 / 指定会话 */
  const [sessionFilter, setSessionFilter] = useState<string>("all");
  const fileRef = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const reload = () => setTick((n) => n + 1);

  useEffect(() => {
    if (!focusSearchOnMount) return;
    const timer = window.setTimeout(() => {
      searchRef.current?.focus();
      searchRef.current?.select();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [focusSearchOnMount]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    api
      .listData({ limit: 200, kind: kind || undefined, q: debounced || undefined })
      .then((res) => {
        if (!alive) return;
        const raw = res as unknown as Record<string, unknown>;
        const list = extractList(raw, ["items", "data", "objects"]) as DataObjectInfo[];
        setItems(list);
        setTotal(typeof raw.total === "number" ? raw.total : list.length);
        setErr(null);
      })
      .catch((e) => {
        if (!alive) return;
        setItems([]);
        setTotal(0);
        setErr(errText(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [debounced, kind, tick]);

  useEffect(() => {
    return () => {
      if (preview?.url) URL.revokeObjectURL(preview.url);
    };
  }, [preview]);

  const shown = useMemo(
    () => (visFilter ? items.filter((d) => (d.visibility ?? "") === visFilter) : items),
    [items, visFilter]
  );

  /** 按真实 session_id/session_title 分组（未绑定单独一组），不伪造归属 */
  const sessionGroups = useMemo(() => {
    const map = new Map<string, { id: string; title: string; items: DataObjectInfo[] }>();
    for (const item of shown) {
      const sid = (item.session_id ?? "").trim();
      const key = sid || "__unbound__";
      let entry = map.get(key);
      if (!entry) {
        const title = sid ? ((item.session_title ?? "").trim() || sid) : "未绑定";
        entry = { id: sid, title, items: [] };
        map.set(key, entry);
      }
      entry.items.push(item);
    }
    return Array.from(map.values());
  }, [shown]);

  const sessionFilterOptions = useMemo(() => {
    const active = sessionGroups.filter((g) => g.id);
    const unboundCount = sessionGroups.find((g) => !g.id)?.items.length ?? 0;
    return { active, unboundCount };
  }, [sessionGroups]);

  const effectiveSessionFilter =
    sessionFilter === "all" ||
    sessionFilter === "unbound" ||
    sessionGroups.some((g) => g.id === sessionFilter)
      ? sessionFilter
      : "all";
  const filteredGroups = sessionGroups.filter((g) => {
    if (effectiveSessionFilter === "all") return true;
    if (effectiveSessionFilter === "unbound") return !g.id;
    return g.id === effectiveSessionFilter;
  });
  const filteredFileCount = filteredGroups.reduce((sum, g) => sum + g.items.length, 0);

  const updateUpload = (id: string, patch: Partial<UploadEntry>) => {
    setUploads((prev) => prev.map((u) => (u.id === id ? { ...u, ...patch } : u)));
  };

  const uploadFiles = async (fileList: FileList | File[] | null) => {
    const files = Array.from(fileList ?? []);
    if (!files.length) return;
    const entries: UploadEntry[] = files.map((file) => ({
      id: `upload-${++uploadSeq.current}`,
      name: file.name,
      size: file.size,
      status: "uploading"
    }));
    setUploads(entries);
    setUploading(true);
    setActionErr(null);
    setMsg(null);
    let ok = 0;
    const failedNames: string[] = [];
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const entry = entries[i];
        const form = new FormData();
        form.append("file", file);
        form.append("title", file.name);
        form.append("kind", uploadKind);
        form.append("visibility", uploadVis);
        try {
          await api.uploadDataObject(form);
          ok += 1;
          updateUpload(entry.id, { status: "success" });
        } catch (e) {
          failedNames.push(file.name);
          updateUpload(entry.id, { status: "error", error: errText(e) });
        }
      }
      if (ok > 0) {
        setMsg(`已上传 ${ok} 个文件${failedNames.length ? `，${failedNames.length} 个失败` : ""}`);
        reload();
      }
      if (failedNames.length > 0) {
        setActionErr(`上传失败 ${failedNames.length} 个：${failedNames.join("、")}`);
      }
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
      const { blob, filename } = await api.downloadDataObject(item.id);
      saveBlob(blob, filename || item.title || item.id);
      setMsg(`已开始下载 ${filename || item.title}`);
    } catch (e) {
      setActionErr(`下载失败：${errText(e)}`);
    } finally {
      setBusyId(null);
    }
  };

  const copyItem = async (item: DataObjectInfo) => {
    setBusyId(item.id);
    setActionErr(null);
    setMsg(null);
    try {
      const text = await readDataObjectText(item.id, {
        mime: item.mime,
        filename: item.filename || item.title,
        title: item.title
      });
      await writeClipboardText(text);
      setMsg(`已复制文本内容：${item.title}（${text.length} 字符）`);
    } catch (e) {
      setActionErr(`复制失败：${errText(e)}`);
    } finally {
      setBusyId(null);
    }
  };

  const openPreview = async (item: DataObjectInfo) => {
    setBusyId(item.id);
    setActionErr(null);
    setMsg(null);
    try {
      const { blob, contentType } = await api.downloadDataObject(item.id);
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
      } else {
        const url = URL.createObjectURL(blob);
        setPreview({ title: item.title, mime: mime || "application/octet-stream", url });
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
      const tags = editTags
        .split(/[,，]/)
        .map((t) => t.trim())
        .filter(Boolean);
      await api.patchDataObject(item.id, { title, tags, visibility: editVis });
      setMsg("文件已更新");
      setEditId(null);
      notifySessionFilesChanged(item.session_id ?? null);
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
      await api.deleteDataObject(item.id);
      setConfirmDel(null);
      setMsg(`已删除 ${item.title}`);
      notifySessionFilesChanged(item.session_id ?? null);
      reload();
    } catch (e) {
      setActionErr(`删除失败：${errText(e)}`);
    } finally {
      setBusyId(null);
    }
  };

  const unbindFromSession = async (item: DataObjectInfo) => {
    if (!item.session_id) return;
    setBusyId(item.id);
    setActionErr(null);
    setMsg(null);
    try {
      await api.unbindSessionFile(item.session_id, item.id);
      setMsg(`已从会话移除 ${item.title}`);
      notifySessionFilesChanged(item.session_id);
      reload();
    } catch (e) {
      setActionErr(`移除失败：${errText(e)}`);
    } finally {
      setBusyId(null);
    }
  };

  const onPickFiles = (e: ChangeEvent<HTMLInputElement>) => {
    void uploadFiles(e.target.files);
  };

  const onDropFiles = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    if (uploading) return;
    void uploadFiles(e.dataTransfer.files);
  };

  const closePreview = () => setPreview(null);

  return (
    <div className="fh-panel fh-data" data-testid="data-panel">
      <div className="fh-card">
        <div className="fh-card-h">
          <b>上传文件</b>
        </div>
        <div className="fh-upload-row">
          <select className="fh-input fh-select" value={uploadKind} onChange={(e) => setUploadKind(e.target.value)} aria-label="上传类型">
            <option value="file">文件</option>
            <option value="knowledge">知识</option>
            <option value="tool_output">工具产物</option>
          </select>
          <select className="fh-input fh-select" value={uploadVis} onChange={(e) => setUploadVis(e.target.value)} aria-label="上传可见范围">
            {["private", "dept", "dept_tree", "tenant"].map((v) => (
              <option key={v} value={v}>
                {VISIBILITY_TEXT[v] ?? v}
              </option>
            ))}
          </select>
          <input
            ref={fileRef}
            type="file"
            data-testid="data-upload-input"
            className="fh-file"
            multiple
            disabled={uploading}
            aria-label="选择要上传的文件"
            onChange={onPickFiles}
          />
        </div>
        <div
          className={`fh-drop${dragOver ? " is-drag" : ""}${uploading ? " is-busy" : ""}`}
          data-testid="data-dropzone"
          onDragOver={(e) => {
            e.preventDefault();
            if (!uploading) setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={onDropFiles}
        >
          <span className="fh-drop-text">将文件拖拽到此处，或</span>
          <button
            type="button"
            className="fh-btn"
            data-testid="data-upload-trigger"
            disabled={uploading}
            onClick={() => fileRef.current?.click()}
          >
            {uploading ? "上传中…" : "选择文件"}
          </button>
          <span className="fh-muted">支持多文件</span>
        </div>
        {uploads.length > 0 && (
          <div className="fh-upload-list" data-testid="data-upload-list" aria-live="polite">
            {uploads.map((u) => (
              <div
                key={u.id}
                className={`fh-upload-item is-${u.status}`}
                data-testid="data-upload-item"
                data-status={u.status}
              >
                <span className="fh-upload-name" data-testid="data-upload-name">
                  {u.name}
                </span>
                <span className="fh-muted">{fmtBytes(u.size)}</span>
                <span className="fh-upload-state" data-testid="data-upload-status">
                  {u.status === "uploading"
                    ? "上传中…"
                    : u.status === "success"
                      ? "已上传"
                      : `上传失败${u.error ? `：${u.error}` : ""}`}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="fh-toolbar">
        <input
          className="fh-input fh-search"
          ref={searchRef}
          data-testid="data-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索标题或标签"
          aria-label="搜索文件"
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
        <button type="button" className="fh-btn" onClick={reload}>
          刷新
        </button>
      </div>

      {/* 按会话筛选：全部 / 未绑定 / 各真实会话 */}
      <div className="fh-session-filters" data-testid="data-session-filters" role="tablist" aria-label="按会话筛选资料">
        <button
          type="button"
          className={`fh-session-chip${effectiveSessionFilter === "all" ? " on" : ""}`}
          data-testid="data-session-filter-all"
          aria-selected={effectiveSessionFilter === "all"}
          onClick={() => setSessionFilter("all")}
        >
          全部 ({shown.length})
        </button>
        <button
          type="button"
          className={`fh-session-chip${effectiveSessionFilter === "unbound" ? " on" : ""}`}
          data-testid="data-session-filter-unbound"
          aria-selected={effectiveSessionFilter === "unbound"}
          onClick={() => setSessionFilter("unbound")}
        >
          未绑定 ({sessionFilterOptions.unboundCount})
        </button>
        {sessionFilterOptions.active.map((g) => (
          <button
            type="button"
            key={g.id}
            className={`fh-session-chip${effectiveSessionFilter === g.id ? " on" : ""}`}
            data-testid="data-session-filter-session"
            data-session-id={g.id}
            aria-selected={effectiveSessionFilter === g.id}
            title={`会话：${g.title}`}
            onClick={() => setSessionFilter(g.id)}
          >
            会话：{g.title} ({g.items.length})
          </button>
        ))}
      </div>

      {msg && (
        <div className="fh-ok" role="status">
          {msg}
        </div>
      )}
      {actionErr && <ErrorBox text={actionErr} />}

      <div className="fh-card">
        <div className="fh-card-h">
          <b>文件清单</b>
          <span className="fh-count">
            {filteredFileCount}
            {total !== filteredFileCount ? ` / ${total}` : ""}
          </span>
        </div>
        {err ? (
          <ErrorBox text={`文件读取失败：${err}`} onRetry={reload} />
        ) : shown.length === 0 ? (
          <div className="fh-empty">{loading ? "读取中…" : "暂无文件"}</div>
        ) : filteredGroups.length === 0 || filteredFileCount === 0 ? (
          <div className="fh-empty" data-testid="data-session-empty">
            {effectiveSessionFilter === "unbound" ? "暂无未绑定文件" : "该会话下暂无文件"}
          </div>
        ) : (
          <div className="fh-session-groups">
            {filteredGroups.map((group) => (
              <div
                key={group.id || "__unbound__"}
                className="fh-session-group"
                data-testid="data-session-group"
                data-session-id={group.id}
              >
                <div className="fh-session-head">
                  <b>
                    {group.id ? `会话：${group.title}` : "未绑定文件"}
                  </b>
                  <span className="fh-count">{group.items.length}</span>
                  {group.id && <span className="fh-session-id">{group.id}</span>}
                </div>
                <div className="fh-rows">
                  {group.items.map((item) => (
                    <div key={item.id} className="fh-row-wrap" data-testid="data-row" data-data-id={item.id} data-session-id={item.session_id ?? ""}>
                      <div className="fh-row">
                        <span className="fh-row-main">
                          <span className="fh-row-title">{item.title}</span>
                          <span className="fh-row-sub">
                            {item.id} · {DATA_KIND_TEXT[item.kind] ?? item.kind ?? "资料"} · {fmtBytes(item.size_bytes ?? item.size)} ·{" "}
                            {VISIBILITY_TEXT[item.visibility ?? ""] ?? item.visibility ?? "—"}
                            {item.mime ? ` · ${item.mime}` : ""}
                          </span>
                          <span className="fh-row-meta" data-testid="data-row-session">
                            {item.session_id
                              ? `所属会话：${item.session_title || item.session_id}`
                              : "所属会话：未绑定"}
                            {" · "}更新于 {fmtTime(item.updated_at ?? item.created_at)}
                            {tagsOf(item).length > 0 ? ` · 标签：${tagsOf(item).join("、")}` : ""}
                          </span>
                        </span>
                        <span className="fh-actions">
                          <button
                            type="button"
                            className="fh-btn"
                            data-testid="data-copy"
                            disabled={busyId === item.id}
                            onClick={() => void copyItem(item)}
                          >
                            复制文本
                          </button>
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
                            disabled={busyId === item.id}
                            onClick={() => openEdit(item)}
                          >
                            重命名/编辑
                          </button>
                          {item.session_id && (
                            <button
                              type="button"
                              className="fh-btn"
                              data-testid="data-unbind"
                              disabled={busyId === item.id}
                              onClick={() => void unbindFromSession(item)}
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
                            <input className="fh-input" value={editTitle} onChange={(e) => setEditTitle(e.target.value)} />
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
                            <select className="fh-input" value={editVis} onChange={(e) => setEditVis(e.target.value)}>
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
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {preview && (
        <div className="fh-modal-mask" onClick={closePreview}>
          <div className="fh-modal" role="dialog" aria-label="资料预览" onClick={(e) => e.stopPropagation()}>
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
              ) : preview.url ? (
                <iframe className="fh-preview-frame" title={preview.title} src={preview.url} />
              ) : null}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ============================ 入口 ============================ */

export function FeatureHub({
  view,
  onBack,
  onSwitch,
  showSwitcher = false,
  focusDataSearch = false,
  platform = "web"
}: {
  view: FeatureKey;
  onBack: () => void;
  onSwitch?: (view: FeatureKey) => void;
  showSwitcher?: boolean;
  focusDataSearch?: boolean;
  platform?: "web" | "h5";
}) {
  const meta = FEATURE_META[view];
  return (
    <section className={`fh fh-view-${view}`} data-testid={`feature-${view}`} aria-label={meta.title}>
      <div className="fh-top" data-testid="feature-top">
        <button type="button" className="fh-back" data-testid="feature-back" onClick={onBack}>
          ← 返回聊天
        </button>
        <div className="fh-heading">
          <div className="fh-title">{meta.title}</div>
          <div className="fh-sub">{meta.sub}</div>
        </div>
      </div>
      {showSwitcher && onSwitch && (
        <nav className="fh-switcher" data-testid="feature-switcher" aria-label="切换功能">
          {(Object.keys(FEATURE_META) as FeatureKey[]).map((key) => (
            <button
              key={key}
              type="button"
              className={`fh-switch${view === key ? " on" : ""}`}
              data-testid={`feature-switch-${key}`}
              aria-current={view === key ? "page" : undefined}
              onClick={() => onSwitch(key)}
            >
              {FEATURE_META[key].title}
            </button>
          ))}
        </nav>
      )}
      <div className="fh-body">
        {view === "workbench" && <WorkbenchPanel onClose={onBack} />}
        {view === "schedules" && <SchedulesPanel />}
        {view === "plugins" && <PluginsPanel />}
        {view === "data" && <DataPanel focusSearchOnMount={focusDataSearch} />}
        {view === "deploy" && <DeployReference platform={platform} />}
      </div>
    </section>
  );
}
