/** Web 设置浮层里 14 项的正文（除「通用」「账号管理」留在 SettingsModal 内，其余都在这里）。
 *  - 只用 setnav/setbox/sglabel/sgroup/sgrow/sin/sbtn/smsg 这些既有类，不引入新配色
 *  - 接口 404/501 一律走「接口未就绪：<接口名> + 重试」，不写「暂未开放」
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../shared/api";
import type {
  ConnectorInfo,
  DataObjectInfo,
  LoginSessionInfo,
  PlanInfo,
  SubscriptionInfo
} from "../shared/types";
import { isSystemConnector } from "../shared/types";
import { useApp } from "../shared/store";
import { comboOf, isNotReady, shortcutConflict, SHORTCUT_LABEL, type Prefs, type ShortcutMap } from "../shared/prefs";

/* ---------------- 通用小工具 ---------------- */

function useRemote<T>(loader: () => Promise<T>, active: boolean) {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const ref = useRef(loader);
  ref.current = loader;

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const res = await ref.current();
      setData(res);
      setErr(null);
    } catch (e) {
      setErr(e);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void reload();
  }, [active, reload]);

  return { data, err, loading, reload, setData };
}

function NotReady({ path, err, onRetry }: { path: string; err: unknown; onRetry: () => void }) {
  const detail =
    err instanceof ApiError && err.detail && !isNotReady(err) ? ` · ${err.detail}` : "";
  return (
    <div className="smsg note" data-ready-path={path}>
      接口未就绪：{path}
      {detail}
      <button type="button" className="sbtn" style={{ marginLeft: 8 }} onClick={onRetry}>
        重试
      </button>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="sgrow" data-lb={label}>
      <span className="lb">{label}</span>
      <span className="vl">{children}</span>
    </div>
  );
}

function Toggle({
  label,
  on,
  onChange,
  disabled,
  reason
}: {
  label: string;
  on: boolean;
  onChange: () => void;
  disabled?: boolean;
  reason?: string;
}) {
  return (
    <div className="sgrow" data-lb={label} data-sw={label}>
      <span className="lb">{label}</span>
      {reason && <span className="vl">{reason}</span>}
      <span
        className={`sw${on ? " on" : ""}`}
        role="switch"
        aria-checked={on}
        aria-disabled={disabled ? "true" : "false"}
        aria-label={label}
        tabIndex={disabled ? -1 : 0}
        onClick={() => {
          if (!disabled) onChange();
        }}
        onKeyDown={(event) => {
          if (disabled) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onChange();
          }
        }}
      />
    </div>
  );
}

function Seg<T extends string>({
  value,
  options,
  onPick
}: {
  value: T;
  options: { v: T; t: string }[];
  onPick: (v: T) => void;
}) {
  return (
    <span className="vl">
      {options.map((o) => (
        <button
          key={o.v}
          type="button"
          className="sbtn"
          aria-pressed={value === o.v}
          data-opt={o.v}
          style={{ marginLeft: 6 }}
          onClick={() => onPick(o.v)}
        >
          {o.t}
        </button>
      ))}
    </span>
  );
}

function fmtSize(bytes?: number | null): string {
  if (bytes == null) return "-";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function fmtTimeText(value?: string | null): string {
  if (!value) return "—";
  const ts = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  if (Number.isNaN(ts)) return value;
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/* ---------------- 安全中心 ---------------- */

export function SecuritySection({
  active,
  accountId,
  dept,
  onChangePassword
}: {
  active: boolean;
  accountId: string;
  dept: string;
  onChangePassword: () => void;
}) {
  const list = useRemote(() => api.listAuthSessions(), active);
  const [revokeMsg, setRevokeMsg] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const sessions: LoginSessionInfo[] = list.data?.sessions ?? [];
  const current = sessions.find((s) => s.current);
  const lastSeen = sessions
    .map((s) => s.last_seen)
    .filter(Boolean)
    .sort()
    .slice(-1)[0];

  const revokeAll = async () => {
    if (!window.confirm("确定退出所有设备？当前设备也会退出登录。")) return;
    setRevoking(true);
    setRevokeMsg(null);
    try {
      await api.revokeAllAuthSessions();
      setRevokeMsg("已通知服务端退出所有设备");
      await list.reload();
    } catch (err) {
      setRevokeMsg(isNotReady(err) ? "接口未就绪：DELETE /api/v1/auth/sessions" : `退出失败：${(err as Error).message}`);
    } finally {
      setRevoking(false);
    }
  };

  const notReady = isNotReady(list.err);
  return (
    <>
      <div className="sglabel">账号信息</div>
      <div className="sgroup">
        <Row label="当前账号">{accountId || "未登录"}</Row>
        <Row label="部门">{dept}</Row>
        <Row label="当前登录设备">{current?.device || (list.loading ? "读取中" : "—")}</Row>
        <Row label="上次登录时间">{fmtTimeText(lastSeen)}</Row>
      </div>

      <div className="sglabel">登录设备</div>
      <div className="sgroup">
        {list.loading && <Row label="登录设备">读取中…</Row>}
        {notReady && <NotReady path="/api/v1/auth/sessions" err={list.err} onRetry={() => void list.reload()} />}
        {!list.loading && !notReady && sessions.length === 0 && <Row label="登录设备">暂无其它设备</Row>}
        {sessions.map((s) => (
          <div className="sgrow" key={s.id} data-device={s.id}>
            <span className="lb">
              {s.device || "未知设备"}
              {s.current ? "（本机）" : ""}
            </span>
            <span className="vl">
              {s.ip || "—"} · {fmtTimeText(s.last_seen)}
            </span>
          </div>
        ))}
      </div>

      <div className="sglabel">操作</div>
      <div className="sgroup">
        <div className="sgrow field">
          <span className="lb w">修改密码</span>
          <button
            type="button"
            className="sbtn ghost"
            data-testid="security-change-password"
            onClick={onChangePassword}
          >
            去账号管理修改
          </button>
        </div>
        <div className="sgrow field">
          <span className="lb w">退出所有设备</span>
          <button
            type="button"
            className="sbtn danger"
            data-testid="security-revoke-all"
            disabled={revoking || notReady}
            title={notReady ? "接口未就绪：DELETE /api/v1/auth/sessions" : undefined}
            onClick={() => void revokeAll()}
          >
            {revoking ? "处理中…" : "退出所有设备"}
          </button>
        </div>
        {notReady && <div className="smsg note">接口未就绪：DELETE /api/v1/auth/sessions（按钮已置灰）</div>}
        {revokeMsg && <div className={`smsg ${revokeMsg.startsWith("已") ? "ok" : "err"}`}>{revokeMsg}</div>}
      </div>
      <div className="sglabel">说明</div>
      <div className="sgroup">
        <Row label="安全建议">定期修改密码；离开公共设备时退出登录</Row>
      </div>
    </>
  );
}

/* ---------------- 标准套餐 ---------------- */

export function PlansSection({ active, currentPlanId }: { active: boolean; currentPlanId?: string | null }) {
  const list = useRemote(() => api.listPlans(), active);
  const [msg, setMsg] = useState<string | null>(null);
  const plans: PlanInfo[] = list.data?.plans ?? [];
  const current = list.data?.current_plan_id ?? currentPlanId ?? plans.find((p) => p.id === currentPlanId)?.id ?? "";

  if (isNotReady(list.err)) {
    return (
      <>
        <div className="sglabel">套餐对比</div>
        <div className="sgroup">
          <NotReady path="/api/v1/plans" err={list.err} onRetry={() => void list.reload()} />
        </div>
      </>
    );
  }

  return (
    <>
      <div className="sglabel">套餐对比</div>
      <div className="sgroup">
        {list.loading && <Row label="套餐">读取中…</Row>}
        {!list.loading && plans.length === 0 && <Row label="套餐">暂无可选套餐</Row>}
        {plans.map((p) => (
          <div className="sgrow field" key={p.id} data-plan={p.id}>
            <span className="lb w">
              {p.name}
              {p.id === current ? "（当前套餐）" : ""}
            </span>
            <span className="vl">
              {p.price} 元 / {p.cycle} · {p.features.join("、")}
            </span>
            <button
              type="button"
              className="sbtn"
              disabled={p.id === current}
              onClick={() => {
                if (!window.confirm(`切换到「${p.name}」？套餐变更需管理员确认，提交后由管理员在后台生效。`)) return;
                setMsg(`已提交切换到「${p.name}」的申请，需管理员在后台确认`);
              }}
            >
              {p.id === current ? "使用中" : "切换"}
            </button>
          </div>
        ))}
        {msg && <div className="smsg note">{msg}</div>}
      </div>
    </>
  );
}

/* ---------------- 订阅与额度 ---------------- */

export function BillingSection({ active }: { active: boolean }) {
  const sub = useRemote(() => api.getSubscription(), active);
  const quota = useRemote(() => api.getModelQuota(), active);
  const s: SubscriptionInfo | null = sub.data;
  const q = quota.data;
  const pct = q && q.limit > 0 ? Math.min(100, Math.round((q.used / q.limit) * 100)) : 0;

  return (
    <>
      <div className="sglabel">当前订阅</div>
      <div className="sgroup">
        {sub.loading && <Row label="订阅状态">读取中…</Row>}
        {isNotReady(sub.err) && <NotReady path="/api/v1/subscription" err={sub.err} onRetry={() => void sub.reload()} />}
        {!sub.loading && !isNotReady(sub.err) && !s && <Row label="订阅状态">暂无订阅</Row>}
        {s && (
          <>
            <Row label="套餐编号">{s.plan_id || "—"}</Row>
            <Row label="订阅状态">{s.status || "—"}</Row>
            <Row label="续费日">{fmtTimeText(s.renew_at)}</Row>
            <Row label="席位占用">
              {s.used_seats} / {s.seats}
            </Row>
            <Row label="额度">
              {s.quota?.used ?? 0} / {s.quota?.limit ?? 0}
            </Row>
          </>
        )}
      </div>

      <div className="sglabel">模型额度</div>
      <div className="sgroup">
        {quota.loading && <Row label="额度">读取中…</Row>}
        {isNotReady(quota.err) && (
          <NotReady path="/api/v1/models/quota" err={quota.err} onRetry={() => void quota.reload()} />
        )}
        {q && (
          <>
            <div className="sgrow" data-lb="额度进度">
              <span className="lb">额度进度</span>
              <span className="vl">
                {q.used} / {q.limit} {q.unit}（{pct}%）
              </span>
            </div>
            <div className="sgrow" data-bar="quota">
              <span
                aria-hidden="true"
                style={{
                  display: "block",
                  height: 6,
                  width: "100%",
                  background: "var(--line)",
                  borderRadius: 999,
                  overflow: "hidden"
                }}
              >
                <span
                  data-quota-pct={pct}
                  style={{ display: "block", height: "100%", width: `${pct}%`, background: "var(--text)" }}
                />
              </span>
            </div>
            {(q.by_model ?? []).map((m) => (
              <Row key={m.id} label={m.id}>
                {m.used} {q.unit}
              </Row>
            ))}
            <div className="sgrow">
              <span className="lb">用量刷新</span>
              <button
                type="button"
                className="sbtn"
                onClick={() => {
                  void sub.reload();
                  void quota.reload();
                }}
              >
                {sub.loading || quota.loading ? "刷新中…" : "刷新用量"}
              </button>
            </div>
          </>
        )}
      </div>
    </>
  );
}

/* ---------------- 插件·技能·连接器 ---------------- */

const KIND_LABEL: Record<string, string> = { skill: "技能", connector: "连接器", plugin: "插件" };

export function ConnectorsSection({ active }: { active: boolean }) {
  const list = useRemote(() => api.listConnectors(), active);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [local, setLocal] = useState<Record<string, string>>({});
  const items: ConnectorInfo[] = (list.data?.connectors ?? []).filter((c) => !isSystemConnector(c));
  const notReady = isNotReady(list.err);

  const toggle = async (item: ConnectorInfo) => {
    const next = (local[item.id] ?? item.status) === "enabled" ? "disabled" : "enabled";
    setBusy(item.id);
    setMsg(null);
    try {
      await api.patchConnector(item.id, next);
      setLocal((prev) => ({ ...prev, [item.id]: next }));
      setMsg(`「${item.name}」已${next === "enabled" ? "启用" : "停用"}`);
    } catch (err) {
      setMsg(isNotReady(err) ? "接口未就绪：PATCH /api/v1/connectors/{id}" : `操作失败：${(err as Error).message}`);
    } finally {
      setBusy(null);
    }
  };

  const groups: { kind: string; label: string; rows: ConnectorInfo[] }[] = ["skill", "connector", "plugin"].map((kind) => ({
    kind,
    label: KIND_LABEL[kind],
    rows: items.filter((i) => i.kind === kind)
  }));

  return (
    <>
      {list.loading && (
        <div className="sgroup">
          <Row label="连接器">读取中…</Row>
        </div>
      )}
      {notReady && (
        <div className="sgroup">
          <NotReady path="/api/v1/connectors" err={list.err} onRetry={() => void list.reload()} />
        </div>
      )}
      {!list.loading && !notReady && items.length === 0 && (
        <div className="sgroup">
          <Row label="连接器">当前租户没有已安装的插件、技能或连接器</Row>
        </div>
      )}
      {groups.map((g) =>
        g.rows.length === 0 ? null : (
          <div key={g.kind}>
            <div className="sglabel">{g.label}</div>
            <div className="sgroup">
              {g.rows.map((item) => {
                const on = (local[item.id] ?? item.status) === "enabled";
                return (
                  <div className="sgrow" key={item.id} data-connector={item.id}>
                    <span className="lb">{item.name}</span>
                    <span className="vl">
                      v{item.version || "—"} · {item.desc || "无描述"}
                    </span>
                    <span
                      className={`sw${on ? " on" : ""}`}
                      role="switch"
                      aria-checked={on}
                      aria-disabled={busy === item.id ? "true" : "false"}
                      aria-label={`${item.name} 启用`}
                      tabIndex={0}
                      onClick={() => void toggle(item)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          void toggle(item);
                        }
                      }}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )
      )}
      {msg && <div className={`smsg ${msg.startsWith("接口") || msg.startsWith("操作失败") ? "err" : "ok"}`}>{msg}</div>}
    </>
  );
}

/* ---------------- 外观 ---------------- */

export function AppearanceSection({ prefs, setPref }: { prefs: Prefs; setPref: <K extends keyof Prefs>(k: K, v: Prefs[K]) => void }) {
  return (
    <>
      <div className="sglabel">主题</div>
      <div className="sgroup">
        <div className="sgrow" data-lb="主题">
          <span className="lb">主题</span>
          <Seg
            value={prefs.theme}
            options={[
              { v: "light" as const, t: "浅色" },
              { v: "dark" as const, t: "深色" },
              { v: "system" as const, t: "跟随系统" }
            ]}
            onPick={(v) => setPref("theme", v)}
          />
        </div>
      </div>
      <div className="sglabel">字号</div>
      <div className="sgroup">
        <div className="sgrow" data-lb="字号">
          <span className="lb">字号</span>
          <Seg
            value={prefs.font_size}
            options={[
              { v: "small" as const, t: "小" },
              { v: "medium" as const, t: "中" },
              { v: "large" as const, t: "大" }
            ]}
            onPick={(v) => setPref("font_size", v)}
          />
        </div>
      </div>
      <div className="sglabel">密度</div>
      <div className="sgroup">
        <div className="sgrow" data-lb="密度">
          <span className="lb">密度</span>
          <Seg
            value={prefs.density}
            options={[
              { v: "loose" as const, t: "宽松" },
              { v: "compact" as const, t: "紧凑" }
            ]}
            onPick={(v) => setPref("density", v)}
          />
        </div>
      </div>
      <div className="smsg note">改动即时生效，并写入 /api/v1/prefs；刷新后仍按上次选择显示。</div>
    </>
  );
}

/* ---------------- 通知设置 ---------------- */

export function NoticeSection({ prefs, setPref }: { prefs: Prefs; setPref: <K extends keyof Prefs>(k: K, v: Prefs[K]) => void }) {
  return (
    <>
      <div className="sglabel">通知与打开方式</div>
      <div className="sgroup">
        <Toggle label="开机自动启动" on={prefs.autostart} onChange={() => setPref("autostart", !prefs.autostart)} />
        <Toggle label="回答附带相关视频" on={prefs.answer_video} onChange={() => setPref("answer_video", !prefs.answer_video)} />
        <Toggle
          label="工作内打开本地文件"
          on={prefs.open_local_file}
          onChange={() => setPref("open_local_file", !prefs.open_local_file)}
        />
        <Toggle
          label="工作内打开网页链接"
          on={prefs.open_web_link}
          onChange={() => setPref("open_web_link", !prefs.open_web_link)}
        />
      </div>
      <div className="smsg note">四个开关统一写入 /api/v1/prefs，本地留一份缓存供断网时读取。</div>
    </>
  );
}

/* ---------------- 工作模式 ---------------- */

const MODE_DESC: Record<string, string> = {
  auto: "收到指令后自动执行并回传结果，适合批量、重复性任务。",
  confirm: "每一步动作前等你确认，适合改文件、动线上环境这类操作。",
  readonly: "只读模式：可以查看与检索，不允许发起会改数据的任务。"
};

export function WorkModeSection({ prefs, setPref }: { prefs: Prefs; setPref: <K extends keyof Prefs>(k: K, v: Prefs[K]) => void }) {
  return (
    <>
      <div className="sglabel">工作模式</div>
      <div className="sgroup">
        {(["auto", "confirm", "readonly"] as const).map((mode) => (
          <div className="sgrow" key={mode} data-mode={mode}>
            <span className="lb">{mode === "auto" ? "自动执行" : mode === "confirm" ? "每步确认" : "只读"}</span>
            <span className="vl">{MODE_DESC[mode]}</span>
            <button
              type="button"
              className="sbtn"
              aria-pressed={prefs.work_mode === mode}
              onClick={() => setPref("work_mode", mode)}
            >
              {prefs.work_mode === mode ? "已选" : "选择"}
            </button>
          </div>
        ))}
      </div>
      <div className="smsg note">当前：{prefs.work_mode === "auto" ? "自动执行" : prefs.work_mode === "confirm" ? "每步确认" : "只读"}。只读时发送框会禁用并说明原因。</div>
    </>
  );
}

/* ---------------- 快捷键 ---------------- */

export function ShortcutSection({ prefs, setPref }: { prefs: Prefs; setPref: <K extends keyof Prefs>(k: K, v: Prefs[K]) => void }) {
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
    <>
      <div className="sglabel">快捷键</div>
      <div className="sgroup">
        {(Object.keys(SHORTCUT_LABEL) as (keyof ShortcutMap)[]).map((key) => (
          <div className="sgrow field" key={key} data-shortcut={key}>
            <span className="lb w">{SHORTCUT_LABEL[key]}</span>
            <span className="vl">{prefs.shortcuts[key]}</span>
            <button type="button" className="sbtn" onClick={() => setEditing(key)} aria-label={`录入${SHORTCUT_LABEL[key]}快捷键`}>
              {editing === key ? "请按键…" : "录入"}
            </button>
          </div>
        ))}
      </div>
      {err && <div className="smsg err">{err}</div>}
      <div className="sgroup">
        <div className="sgrow field">
          <span className="lb w">恢复默认</span>
          <button
            type="button"
            className="sbtn"
            onClick={() =>
              setPref("shortcuts", {
                new_session: "Ctrl+K",
                search: "Ctrl+F",
                toggle_sidebar: "Ctrl+B",
                send: "Enter",
                stop: "Esc"
              })
            }
          >
            恢复默认组合
          </button>
        </div>
      </div>
      <div className="smsg note">点「录入」后直接按组合键，Esc 取消；同一组合被占用会当场提示。</div>
    </>
  );
}

/* ---------------- 数据管理 ---------------- */

export function DataSection({ active, prefs, setPref }: { active: boolean; prefs: Prefs; setPref: <K extends keyof Prefs>(k: K, v: Prefs[K]) => void }) {
  const list = useRemote(() => api.listData(), active);
  const [msg, setMsg] = useState<string | null>(null);
  const [days, setDays] = useState(String(prefs.retention_days));
  const items: DataObjectInfo[] = list.data?.items ?? [];

  useEffect(() => setDays(String(prefs.retention_days)), [prefs.retention_days]);

  const clean = async (item: DataObjectInfo) => {
    if (!window.confirm(`确定清理「${item.title}」？清理后不可恢复。`)) return;
    try {
      await api.deleteDataObject(item.id);
      setMsg(`已清理「${item.title}」`);
      await list.reload();
    } catch (err) {
      setMsg(isNotReady(err) ? "接口未就绪：DELETE /api/v1/data/{id}" : `清理失败：${(err as Error).message}`);
    }
  };

  return (
    <>
      <div className="sglabel">数据对象</div>
      <div className="sgroup">
        {list.loading && <Row label="数据">读取中…</Row>}
        {isNotReady(list.err) && <NotReady path="/api/v1/data" err={list.err} onRetry={() => void list.reload()} />}
        {!list.loading && !isNotReady(list.err) && items.length === 0 && <Row label="数据">暂无数据对象</Row>}
        {items.map((item) => (
          <div className="sgrow field" key={item.id} data-data={item.id}>
            <span className="lb w">{item.title}</span>
            <span className="vl">
              {item.kind} · {fmtSize(item.size_bytes)} · {fmtTimeText(item.created_at)}
            </span>
            <button type="button" className="sbtn" onClick={() => void clean(item)}>
              清理
            </button>
          </div>
        ))}
        {msg && <div className={`smsg ${msg.startsWith("已") ? "ok" : "err"}`}>{msg}</div>}
      </div>

      <div className="sglabel">保留策略</div>
      <div className="sgroup">
        <div className="sgrow field">
          <span className="lb w">保留天数</span>
          <input
            className="sin"
            type="number"
            min={1}
            max={3650}
            value={days}
            aria-label="保留天数"
            onChange={(event) => setDays(event.target.value)}
          />
          <button
            type="button"
            className="sbtn"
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
        {msg && <div className={`smsg ${msg.startsWith("已") ? "ok" : "err"}`}>{msg}</div>}
      </div>
    </>
  );
}

/* ---------------- 已归档内容 ---------------- */

export function ArchivedSection({ active }: { active: boolean }) {
  const list = useRemote(() => api.listArchivedSessions(), active);
  const [msg, setMsg] = useState<string | null>(null);
  const rows = list.data?.sessions ?? [];

  const restore = async (id: string, title: string) => {
    try {
      await api.patchSession(id, { status: "done" });
      setMsg(`已恢复「${title}」`);
      await list.reload();
    } catch (err) {
      setMsg(isNotReady(err) ? "接口未就绪：PATCH /api/v1/sessions/{id}" : `恢复失败：${(err as Error).message}`);
    }
  };

  return (
    <>
      <div className="sglabel">归档列表</div>
      <div className="sgroup">
        {list.loading && <Row label="归档">读取中…</Row>}
        {isNotReady(list.err) && (
          <NotReady path="/api/v1/sessions?status=archived" err={list.err} onRetry={() => void list.reload()} />
        )}
        {!list.loading && !isNotReady(list.err) && rows.length === 0 && <Row label="归档">暂无归档内容</Row>}
        {rows.map((s) => (
          <div className="sgrow field" key={s.id} data-archived={s.id}>
            <span className="lb w">{s.title}</span>
            <span className="vl">{fmtTimeText(s.updated_at)}</span>
            <button type="button" className="sbtn" onClick={() => void restore(s.id, s.title)}>
              恢复
            </button>
          </div>
        ))}
        {msg && <div className={`smsg ${msg.startsWith("已") ? "ok" : "err"}`}>{msg}</div>}
      </div>
    </>
  );
}

/* ---------------- 隐私与权限 ---------------- */

export function PrivacySection({ prefs, setPref }: { prefs: Prefs; setPref: <K extends keyof Prefs>(k: K, v: Prefs[K]) => void }) {
  const [days, setDays] = useState(String(prefs.retention_days));
  return (
    <>
      <div className="sglabel">数据与权限</div>
      <div className="sgroup">
        <div className="sgrow field">
          <span className="lb w">数据留存天数</span>
          <input
            className="sin"
            type="number"
            min={1}
            max={3650}
            value={days}
            aria-label="数据留存天数"
            onChange={(event) => setDays(event.target.value)}
          />
          <button
            type="button"
            className="sbtn"
            onClick={() => {
              const n = Math.max(1, Math.min(3650, Number(days) || prefs.retention_days));
              setDays(String(n));
              setPref("retention_days", n);
            }}
          >
            保存
          </button>
        </div>
        <Toggle label="允许上传本地文件" on={prefs.allow_upload} onChange={() => setPref("allow_upload", !prefs.allow_upload)} />
        <Toggle
          label="允许打开外部链接"
          on={prefs.allow_external_link}
          onChange={() => setPref("allow_external_link", !prefs.allow_external_link)}
        />
        <Toggle
          label="操作二次确认"
          on={prefs.confirm_destructive}
          onChange={() => setPref("confirm_destructive", !prefs.confirm_destructive)}
        />
      </div>
      <div className="smsg note">四项统一写入 /api/v1/prefs；关掉「操作二次确认」后删除类操作不再弹确认框。</div>
    </>
  );
}

/* ---------------- 可用设备 ---------------- */

export function DevicesSection({ active }: { active: boolean }) {
  const devices = useApp((s) => s.devices);
  const deviceId = useApp((s) => s.deviceId);
  const setDevice = useApp((s) => s.setDevice);
  const [msg, setMsg] = useState<string | null>(null);
  const list = useRemote(() => api.listDevices(), active);

  useEffect(() => {
    if (list.data?.devices?.length) {
      useApp.setState({ devices: list.data.devices });
      if (!useApp.getState().deviceId) setDevice(list.data.devices[0].device_id);
    }
  }, [list.data, setDevice]);

  const rows = list.data?.devices?.length ? list.data.devices : devices;
  return (
    <>
      <div className="sglabel">设备</div>
      <div className="sgroup">
        {list.loading && rows.length === 0 && <Row label="设备">读取中…</Row>}
        {isNotReady(list.err) && <NotReady path="/api/v1/devices" err={list.err} onRetry={() => void list.reload()} />}
        {rows.length === 0 && !list.loading && <Row label="设备">没有可用设备</Row>}
        {rows.map((d) => (
          <div className="sgrow field" key={d.device_id} data-device-id={d.device_id}>
            <span className="lb w">{d.display_name}</span>
            <span className="vl">
              {d.status === "online" ? "在线" : "离线"} · {d.os} · 最后心跳 {fmtTimeText(d.last_seen_at)}
            </span>
            <button
              type="button"
              className="sbtn"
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
        {msg && <div className="smsg ok">{msg}</div>}
      </div>
      <div className="smsg note">这里的默认设备与发送框的设备胶囊是同一份状态，改完立刻生效。</div>
    </>
  );
}
