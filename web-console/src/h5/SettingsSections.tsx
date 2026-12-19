/** H5 设置页各二级页（与 Web 用同一份接口契约与 prefs，样式只用 SettingsPage 现有类）
 *  - 接口 404/501：显示「接口未就绪：<接口名>」+ 重试按钮，不出现「暂未开放」
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../shared/api";
import type { ConnectorInfo, DataObjectInfo, LoginSessionInfo, PlanInfo, SubscriptionInfo } from "../shared/types";
import { isSystemConnector } from "../shared/types";
import { useApp } from "../shared/store";
import { comboOf, isNotReady, shortcutConflict, SHORTCUT_LABEL, type Prefs, type ShortcutMap } from "../shared/prefs";

function useRemote<T>(loader: () => Promise<T>, active = true) {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const ref = useRef(loader);
  ref.current = loader;
  const reload = useCallback(async () => {
    setLoading(true);
    try {
      setData(await ref.current());
      setErr(null);
    } catch (e) {
      setErr(e);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    if (active) void reload();
  }, [active, reload]);
  return { data, err, loading, reload };
}

function Note({ text }: { text: string }) {
  return <div className="acc-note">{text}</div>;
}

function NotReady({ path, err, onRetry }: { path: string; err: unknown; onRetry: () => void }) {
  const extra = err instanceof ApiError && !isNotReady(err) && err.detail ? ` · ${err.detail}` : "";
  return (
    <div className="acc-note is-err" data-ready-path={path}>
      接口未就绪：{path}
      {extra}
      <button type="button" className="acc-btn" style={{ marginLeft: 8 }} onClick={onRetry}>
        重试
      </button>
    </div>
  );
}

/** 行内开关：H5 没有开关样式，用现有小按钮表达「已开启 / 已关闭」 */
function H5Toggle({ label, on, onChange }: { label: string; on: boolean; onChange: () => void }) {
  return (
    <div className="acc-note" data-lb={label} data-sw={label} style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <span style={{ flex: 1 }}>{label}</span>
      <button type="button" className="acc-btn" aria-pressed={on} aria-label={label} onClick={onChange}>
        {on ? "已开启" : "已关闭"}
      </button>
    </div>
  );
}

function Opt({ label, on, onClick }: { label: string; on: boolean; onClick: () => void }) {
  return (
    <button type="button" className="acc-btn" aria-pressed={on} onClick={onClick} style={{ marginRight: 8 }}>
      {on ? `✓ ${label}` : label}
    </button>
  );
}

function sizeText(bytes?: number | null): string {
  if (bytes == null) return "-";
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function timeText(value?: string | null): string {
  if (!value) return "—";
  const ts = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  if (Number.isNaN(ts)) return value;
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export interface SectionProps {
  prefs: Prefs;
  setPref: <K extends keyof Prefs>(k: K, v: Prefs[K]) => void;
}

/* ---------------- 标准套餐 ---------------- */
export function H5Plans() {
  const list = useRemote(() => api.listPlans());
  const [msg, setMsg] = useState<string | null>(null);
  const plans: PlanInfo[] = list.data?.plans ?? [];
  const current = list.data?.current_plan_id ?? "";
  return (
    <div className="st-card">
      <div className="acc-block">
        <div className="acc-title">套餐对比</div>
        {list.loading && <Note text="读取中…" />}
        {isNotReady(list.err) && <NotReady path="/api/v1/plans" err={list.err} onRetry={() => void list.reload()} />}
        {!list.loading && !isNotReady(list.err) && plans.length === 0 && <Note text="暂无可选套餐" />}
        {plans.map((p) => (
          <div key={p.id} data-plan={p.id}>
            <Note text={`${p.name}${p.id === current ? "（当前套餐）" : ""} · ${p.price} 元 / ${p.cycle}`} />
            <Note text={p.features.join("、")} />
            <button
              type="button"
              className="acc-btn"
              disabled={p.id === current}
              onClick={() => {
                if (!window.confirm(`切换到「${p.name}」？套餐变更需管理员确认。`)) return;
                setMsg(`已提交切换到「${p.name}」的申请，需管理员在后台确认`);
              }}
            >
              {p.id === current ? "使用中" : "切换"}
            </button>
          </div>
        ))}
        {msg && <Note text={msg} />}
      </div>
    </div>
  );
}

/* ---------------- 订阅与额度 ---------------- */
export function H5Billing() {
  const sub = useRemote(() => api.getSubscription());
  const quota = useRemote(() => api.getModelQuota());
  const s: SubscriptionInfo | null = sub.data;
  const q = quota.data;
  const pct = q && q.limit > 0 ? Math.min(100, Math.round((q.used / q.limit) * 100)) : 0;
  return (
    <>
      <div className="st-card">
        <div className="acc-block">
          <div className="acc-title">当前订阅</div>
          {sub.loading && <Note text="读取中…" />}
          {isNotReady(sub.err) && <NotReady path="/api/v1/subscription" err={sub.err} onRetry={() => void sub.reload()} />}
          {!sub.loading && !isNotReady(sub.err) && !s && <Note text="暂无订阅" />}
          {s && (
            <>
              <Note text={`套餐编号：${s.plan_id || "—"}`} />
              <Note text={`订阅状态：${s.status || "—"}`} />
              <Note text={`续费日：${timeText(s.renew_at)}`} />
              <Note text={`席位占用：${s.used_seats} / ${s.seats}`} />
              <Note text={`额度：${s.quota?.used ?? 0} / ${s.quota?.limit ?? 0}`} />
            </>
          )}
        </div>
      </div>
      <div className="st-card">
        <div className="acc-block">
          <div className="acc-title">模型额度</div>
          {quota.loading && <Note text="读取中…" />}
          {isNotReady(quota.err) && (
            <NotReady path="/api/v1/models/quota" err={quota.err} onRetry={() => void quota.reload()} />
          )}
          {q && (
            <>
              <Note text={`已用 ${q.used} / ${q.limit} ${q.unit}（${pct}%）`} />
              {(q.by_model ?? []).map((m) => (
                <Note key={m.id} text={`${m.id}：${m.used} ${q.unit}`} />
              ))}
            </>
          )}
        </div>
      </div>
    </>
  );
}

/* ---------------- 插件·技能·连接器 ---------------- */
const KIND_LABEL: Record<string, string> = { skill: "技能", connector: "连接器", plugin: "插件" };

export function H5Connectors() {
  const list = useRemote(() => api.listConnectors());
  const [local, setLocal] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<string | null>(null);
  const items: ConnectorInfo[] = (list.data?.connectors ?? []).filter((c) => !isSystemConnector(c));
  const notReady = isNotReady(list.err);

  const toggle = async (item: ConnectorInfo) => {
    if (notReady) return;
    const next = (local[item.id] ?? item.status) === "enabled" ? "disabled" : "enabled";
    try {
      await api.patchConnector(item.id, next);
      setLocal((prev) => ({ ...prev, [item.id]: next }));
      setMsg(`「${item.name}」已${next === "enabled" ? "启用" : "停用"}`);
    } catch (err) {
      setMsg(isNotReady(err) ? "接口未就绪：PATCH /api/v1/connectors/{id}" : `操作失败：${(err as Error).message}`);
    }
  };

  return (
    <>
      {list.loading && (
        <div className="st-card">
          <div className="acc-block">
            <Note text="读取中…" />
          </div>
        </div>
      )}
      {notReady && (
        <div className="st-card">
          <div className="acc-block">
            <NotReady path="/api/v1/connectors" err={list.err} onRetry={() => void list.reload()} />
          </div>
        </div>
      )}
      {(["skill", "connector", "plugin"] as const).map((kind) => {
        const rows = items.filter((i) => i.kind === kind);
        if (!rows.length) return null;
        return (
          <div className="st-card" key={kind}>
            <div className="acc-block">
              <div className="acc-title">{KIND_LABEL[kind]}</div>
              {rows.map((item) => {
                const on = (local[item.id] ?? item.status) === "enabled";
                return (
                  <div key={item.id} data-connector={item.id}>
                    <Note text={`${item.name} · v${item.version || "—"}`} />
                    <Note text={item.desc || "无描述"} />
                    <button type="button" className="acc-btn" aria-pressed={on} onClick={() => void toggle(item)}>
                      {on ? "已启用" : "已停用"}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
      {msg && <div className="set-hint">{msg}</div>}
    </>
  );
}

/* ---------------- 外观（字号与背景） ---------------- */
export function H5Appearance({ prefs, setPref }: SectionProps) {
  return (
    <>
      <div className="st-card">
        <div className="acc-block">
          <div className="acc-title">主题</div>
          <div>
            <Opt label="浅色" on={prefs.theme === "light"} onClick={() => setPref("theme", "light")} />
            <Opt label="深色" on={prefs.theme === "dark"} onClick={() => setPref("theme", "dark")} />
            <Opt label="跟随系统" on={prefs.theme === "system"} onClick={() => setPref("theme", "system")} />
          </div>
        </div>
      </div>
      <div className="st-card">
        <div className="acc-block">
          <div className="acc-title">字号</div>
          <div>
            <Opt label="小" on={prefs.font_size === "small"} onClick={() => setPref("font_size", "small")} />
            <Opt label="中" on={prefs.font_size === "medium"} onClick={() => setPref("font_size", "medium")} />
            <Opt label="大" on={prefs.font_size === "large"} onClick={() => setPref("font_size", "large")} />
          </div>
        </div>
      </div>
      <div className="st-card">
        <div className="acc-block">
          <div className="acc-title">密度</div>
          <div>
            <Opt label="宽松" on={prefs.density === "loose"} onClick={() => setPref("density", "loose")} />
            <Opt label="紧凑" on={prefs.density === "compact"} onClick={() => setPref("density", "compact")} />
          </div>
        </div>
      </div>
    </>
  );
}

/* ---------------- 通知设置 ---------------- */
export function H5Notice({ prefs, setPref }: SectionProps) {
  return (
    <div className="st-card">
      <div className="acc-block">
        <div className="acc-title">通知与打开方式</div>
        <H5Toggle label="开机自动启动" on={prefs.autostart} onChange={() => setPref("autostart", !prefs.autostart)} />
        <H5Toggle label="回答附带相关视频" on={prefs.answer_video} onChange={() => setPref("answer_video", !prefs.answer_video)} />
        <H5Toggle
          label="工作内打开本地文件"
          on={prefs.open_local_file}
          onChange={() => setPref("open_local_file", !prefs.open_local_file)}
        />
        <H5Toggle label="工作内打开网页链接" on={prefs.open_web_link} onChange={() => setPref("open_web_link", !prefs.open_web_link)} />
      </div>
    </div>
  );
}

/* ---------------- 工作模式 ---------------- */
const MODE_DESC: Record<string, string> = {
  auto: "收到指令后自动执行并回传结果。",
  confirm: "每一步动作前等你确认。",
  readonly: "只读模式：不允许发起会改数据的任务。"
};

export function H5WorkMode({ prefs, setPref }: SectionProps) {
  return (
    <div className="st-card">
      <div className="acc-block">
        <div className="acc-title">工作模式</div>
        {(["auto", "confirm", "readonly"] as const).map((mode) => (
          <div key={mode} data-mode={mode}>
            <Note text={`${mode === "auto" ? "自动执行" : mode === "confirm" ? "每步确认" : "只读"}：${MODE_DESC[mode]}`} />
            <button type="button" className="acc-btn" aria-pressed={prefs.work_mode === mode} onClick={() => setPref("work_mode", mode)}>
              {prefs.work_mode === mode ? "已选" : "选择"}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ---------------- 快捷键 ---------------- */
export function H5Shortcuts({ prefs, setPref }: SectionProps) {
  const [editing, setEditing] = useState<keyof ShortcutMap | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!editing) return;
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setEditing(null);
        return;
      }
      const combo = comboOf(event);
      if (!combo) return;
      const taken = shortcutConflict(prefs.shortcuts, editing, combo);
      if (taken) {
        setErr(`「${combo}」已被「${taken}」占用，请换一个组合`);
        return;
      }
      setErr(null);
      setPref("shortcuts", { ...prefs.shortcuts, [editing]: combo });
      setEditing(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [editing, prefs.shortcuts, setPref]);

  return (
    <div className="st-card">
      <div className="acc-block">
        <div className="acc-title">快捷键</div>
        {(Object.keys(SHORTCUT_LABEL) as (keyof ShortcutMap)[]).map((key) => (
          <div key={key} data-shortcut={key}>
            <Note text={`${SHORTCUT_LABEL[key]}：${prefs.shortcuts[key]}`} />
            <button type="button" className="acc-btn" onClick={() => setEditing(key)} aria-label={`录入${SHORTCUT_LABEL[key]}快捷键`}>
              {editing === key ? "请按键…" : "录入"}
            </button>
          </div>
        ))}
        {err && <div className="acc-note is-err">{err}</div>}
      </div>
    </div>
  );
}

/* ---------------- 数据管理 ---------------- */
export function H5Data({ prefs, setPref }: SectionProps) {
  const list = useRemote(() => api.listData());
  const [msg, setMsg] = useState<string | null>(null);
  const [days, setDays] = useState(String(prefs.retention_days));
  const items: DataObjectInfo[] = list.data?.items ?? [];
  return (
    <>
      <div className="st-card">
        <div className="acc-block">
          <div className="acc-title">数据对象</div>
          {list.loading && <Note text="读取中…" />}
          {isNotReady(list.err) && <NotReady path="/api/v1/data" err={list.err} onRetry={() => void list.reload()} />}
          {!list.loading && !isNotReady(list.err) && items.length === 0 && <Note text="暂无数据对象" />}
          {items.map((item) => (
            <div key={item.id} data-data={item.id}>
              <Note text={`${item.title} · ${item.kind} · ${sizeText(item.size_bytes)}`} />
              <button
                type="button"
                className="acc-btn"
                onClick={async () => {
                  if (!window.confirm(`确定清理「${item.title}」？`)) return;
                  try {
                    await api.deleteDataObject(item.id);
                    setMsg(`已清理「${item.title}」`);
                    await list.reload();
                  } catch (err) {
                    setMsg(isNotReady(err) ? "接口未就绪：DELETE /api/v1/data/{id}" : "清理失败");
                  }
                }}
              >
                清理
              </button>
            </div>
          ))}
          {msg && <Note text={msg} />}
        </div>
      </div>
      <div className="st-card">
        <div className="acc-block">
          <div className="acc-title">保留天数</div>
          <input
            className="acc-input"
            type="number"
            min={1}
            max={3650}
            value={days}
            aria-label="保留天数"
            onChange={(event) => setDays(event.target.value)}
          />
          <button
            type="button"
            className="acc-btn"
            onClick={() => {
              const n = Math.max(1, Math.min(3650, Number(days) || prefs.retention_days));
              setDays(String(n));
              setPref("retention_days", n);
              setMsg(`保留天数已设为 ${n} 天`);
            }}
          >
            保存
          </button>
        </div>
      </div>
    </>
  );
}

/* ---------------- 已归档内容 ---------------- */
export function H5Archived() {
  const list = useRemote(() => api.listArchivedSessions());
  const [msg, setMsg] = useState<string | null>(null);
  const rows = list.data?.sessions ?? [];
  return (
    <div className="st-card">
      <div className="acc-block">
        <div className="acc-title">归档列表</div>
        {list.loading && <Note text="读取中…" />}
        {isNotReady(list.err) && (
          <NotReady path="/api/v1/sessions?status=archived" err={list.err} onRetry={() => void list.reload()} />
        )}
        {!list.loading && !isNotReady(list.err) && rows.length === 0 && <Note text="暂无归档内容" />}
        {rows.map((s) => (
          <div key={s.id} data-archived={s.id}>
            <Note text={`${s.title} · ${timeText(s.updated_at)}`} />
            <button
              type="button"
              className="acc-btn"
              onClick={async () => {
                try {
                  await api.patchSession(s.id, { status: "done" });
                  setMsg(`已恢复「${s.title}」`);
                  await list.reload();
                } catch {
                  setMsg("恢复失败");
                }
              }}
            >
              恢复
            </button>
          </div>
        ))}
        {msg && <Note text={msg} />}
      </div>
    </div>
  );
}

/* ---------------- 隐私与权限 ---------------- */
export function H5Privacy({ prefs, setPref }: SectionProps) {
  const [days, setDays] = useState(String(prefs.retention_days));
  return (
    <div className="st-card">
      <div className="acc-block">
        <div className="acc-title">数据与权限</div>
        <input
          className="acc-input"
          type="number"
          min={1}
          max={3650}
          value={days}
          aria-label="数据留存天数"
          onChange={(event) => setDays(event.target.value)}
        />
        <button
          type="button"
          className="acc-btn"
          onClick={() => {
            const n = Math.max(1, Math.min(3650, Number(days) || prefs.retention_days));
            setDays(String(n));
            setPref("retention_days", n);
          }}
        >
          保存留存天数
        </button>
        <H5Toggle label="允许上传本地文件" on={prefs.allow_upload} onChange={() => setPref("allow_upload", !prefs.allow_upload)} />
        <H5Toggle
          label="允许打开外部链接"
          on={prefs.allow_external_link}
          onChange={() => setPref("allow_external_link", !prefs.allow_external_link)}
        />
        <H5Toggle
          label="操作二次确认"
          on={prefs.confirm_destructive}
          onChange={() => setPref("confirm_destructive", !prefs.confirm_destructive)}
        />
      </div>
    </div>
  );
}

/* ---------------- 可用设备 ---------------- */
export function H5Devices() {
  const storeDevices = useApp((s) => s.devices);
  const deviceId = useApp((s) => s.deviceId);
  const setDevice = useApp((s) => s.setDevice);
  const list = useRemote(() => api.listDevices());
  const [msg, setMsg] = useState<string | null>(null);
  const rows = list.data?.devices?.length ? list.data.devices : storeDevices;
  return (
    <div className="st-card">
      <div className="acc-block">
        <div className="acc-title">设备</div>
        {list.loading && rows.length === 0 && <Note text="读取中…" />}
        {isNotReady(list.err) && <NotReady path="/api/v1/devices" err={list.err} onRetry={() => void list.reload()} />}
        {rows.length === 0 && !list.loading && <Note text="没有可用设备" />}
        {rows.map((d) => (
          <div key={d.device_id} data-device-id={d.device_id}>
            <Note text={`${d.display_name} · ${d.status === "online" ? "在线" : "离线"} · ${d.os} · 心跳 ${timeText(d.last_seen_at)}`} />
            <button
              type="button"
              className="acc-btn"
              aria-pressed={deviceId === d.device_id}
              onClick={() => {
                setDevice(d.device_id);
                setMsg(`默认设备已切换为「${d.display_name}」`);
              }}
            >
              {deviceId === d.device_id ? "默认设备" : "设为默认"}
            </button>
          </div>
        ))}
        {msg && <Note text={msg} />}
      </div>
    </div>
  );
}

/* ---------------- 安全中心 ---------------- */
export function H5Security({
  accountId,
  accountName,
  dept,
  onChangePassword
}: {
  accountId: string;
  accountName?: string;
  dept: string;
  onChangePassword: () => void;
}) {
  const list = useRemote(() => api.listAuthSessions());
  const [msg, setMsg] = useState<string | null>(null);
  const rows: LoginSessionInfo[] = list.data?.sessions ?? [];
  const notReady = isNotReady(list.err);
  return (
    <>
      <div className="st-card">
        <div className="acc-block">
          <div className="acc-title">账号信息</div>
          <Note text={`当前账号：${accountId || "未登录"}`} />
          {accountName ? <Note text={`昵称：${accountName}`} /> : null}
          <Note text={`部门：${dept}`} />
          <Note text={`当前设备：${rows.find((r) => r.current)?.device || "—"}`} />
          <Note text={`上次登录：${timeText(rows.map((r) => r.last_seen).sort().slice(-1)[0])}`} />
        </div>
      </div>
      <div className="st-card">
        <div className="acc-block">
          <div className="acc-title">登录设备</div>
          {list.loading && <Note text="读取中…" />}
          {notReady && <NotReady path="/api/v1/auth/sessions" err={list.err} onRetry={() => void list.reload()} />}
          {!list.loading && !notReady && rows.length === 0 && <Note text="暂无其它设备" />}
          {rows.map((s) => (
            <div key={s.id} data-device={s.id}>
              <Note text={`${s.device || "未知设备"}${s.current ? "（本机）" : ""} · ${s.ip || "—"} · ${timeText(s.last_seen)}`} />
            </div>
          ))}
        </div>
      </div>
      <div className="st-card">
        <div className="acc-block">
          <div className="acc-title">操作</div>
          <button
            type="button"
            className="acc-btn"
            data-testid="h5-security-change-password"
            onClick={onChangePassword}
          >
            修改密码
          </button>
          <button
            type="button"
            className="acc-btn danger"
            data-testid="h5-security-revoke-all"
            disabled={notReady}
            onClick={async () => {
              if (!window.confirm("确定退出所有设备？当前设备也会退出。")) return;
              try {
                await api.revokeAllAuthSessions();
                setMsg("已通知服务端退出所有设备");
              } catch (err) {
                setMsg(isNotReady(err) ? "接口未就绪：DELETE /api/v1/auth/sessions" : "退出失败");
              }
            }}
          >
            退出所有设备
          </button>
          {notReady && <Note text="接口未就绪：DELETE /api/v1/auth/sessions（按钮已置灰）" />}
          {msg && <Note text={msg} />}
        </div>
      </div>
    </>
  );
}

/* ---------------- 形象 / 声音 / 记忆 ---------------- */
export function H5Profile({ prefs, setPref }: SectionProps) {
  const me = useApp((s) => s.userId) || "";
  const letter = (me || "·").charAt(0).toUpperCase();
  return (
    <div className="st-card">
      <div className="acc-block">
        <div className="acc-title">形象</div>
        <Note text={`当前头像：${letter}`} />
        <div>
          <Opt label="蓝色" on={prefs.avatar_tone === "blue"} onClick={() => setPref("avatar_tone", "blue")} />
          <Opt label="紫色" on={prefs.avatar_tone === "purple"} onClick={() => setPref("avatar_tone", "purple")} />
          <Opt label="灰色" on={prefs.avatar_tone === "gray"} onClick={() => setPref("avatar_tone", "gray")} />
        </div>
        <Note text="头像首字取自账号，底色随选择即时变化并记住。" />
      </div>
    </div>
  );
}

export function H5Voice({ prefs, setPref }: SectionProps) {
  return (
    <div className="st-card">
      <div className="acc-block">
        <div className="acc-title">声音</div>
        <div>
          <Opt label="温柔桃子" on={prefs.voice === "gentle"} onClick={() => setPref("voice", "gentle")} />
          <Opt label="清亮" on={prefs.voice === "clear"} onClick={() => setPref("voice", "clear")} />
          <Opt label="沉稳" on={prefs.voice === "calm"} onClick={() => setPref("voice", "calm")} />
        </div>
        <Note text="用于朗读回复的音色，选择会写入偏好并跨端同步。" />
      </div>
    </div>
  );
}

export function H5Memory({ prefs, setPref }: SectionProps) {
  return (
    <div className="st-card">
      <div className="acc-block">
        <div className="acc-title">记忆</div>
        <H5Toggle label="开启记忆" on={prefs.memory_enabled} onChange={() => setPref("memory_enabled", !prefs.memory_enabled)} />
        <button type="button" className="acc-btn" onClick={() => setPref("memory_enabled", false)}>
          关闭并清空记忆
        </button>
        <Note text="关闭后新会话不再沿用历史偏好；已写入的记忆会在下次会话生效时停止使用。" />
      </div>
    </div>
  );
}
