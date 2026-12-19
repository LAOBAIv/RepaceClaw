import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiError, api } from "../api/client";
import type { CreateGrantRequest, Grant } from "../api/types";
import {
  C,
  ErrorBanner,
  GRANTEE_TYPE,
  GRANT_LEVEL,
  OBJECT_TYPE,
  Pill,
  fmtExpiry,
  fmtTime,
  isExpired,
  toErrInfo,
  useResource,
  type ErrInfo
} from "./ui";

const DENY_TEXT = "当前账号没有该授权单的管理权限（需要平台管理员或对象所属部门管理员）";

type ObjOption = { id: string; label: string };

/** 422 的 detail 是数组（每项 {loc,msg}），拼成中文可读串；403 的 string detail 原样保留 */
function grantErr(e: unknown): ErrInfo {
  if (e instanceof ApiError) {
    try {
      const body = JSON.parse(e.body) as { detail?: unknown };
      if (Array.isArray(body.detail)) {
        const parts = (body.detail as Array<{ loc?: unknown[]; msg?: string; type?: string }>).map((item) => {
          const field = Array.isArray(item.loc) ? item.loc.filter((x) => x !== "body").join(".") : "";
          const msg = item.msg === "Field required" ? "必填" : (item.msg ?? item.type ?? "校验失败");
          return field ? `字段 ${field} ${msg}` : msg;
        });
        return { status: e.status, detail: parts.join("；"), raw: e.body };
      }
    } catch {
      /* 非 JSON，走 toErrInfo 兜底 */
    }
  }
  return toErrInfo(e);
}

export default function GrantsPage() {
  const list = useResource(() => api.listGrants());
  const depts = useResource(() => api.listDepartments());

  const [objectType, setObjectType] = useState<CreateGrantRequest["object_type"]>("session");
  const [objectId, setObjectId] = useState("");
  const [objQuery, setObjQuery] = useState("");
  const [objOpen, setObjOpen] = useState(false);

  const [granteeType, setGranteeType] = useState<CreateGrantRequest["grantee_type"]>("dept");
  const [granteeId, setGranteeId] = useState("");
  const [level, setLevel] = useState<CreateGrantRequest["level"]>("read");
  const [expiresAt, setExpiresAt] = useState("");

  const [options, setOptions] = useState<ObjOption[]>([]);
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [optionsErr, setOptionsErr] = useState<ErrInfo | null>(null);
  const [userOptions, setUserOptions] = useState<ObjOption[]>([]);

  const [formErr, setFormErr] = useState<ErrInfo | null>(null);
  const [formHint, setFormHint] = useState<string | null>(null);
  const [okText, setOkText] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const grants = useMemo(() => list.data?.grants ?? [], [list.data]);
  const departments = useMemo(() => depts.data?.departments ?? [], [depts.data]);
  const denied = list.error?.status === 403;

  const shortId = (id: string) => (id.length > 6 ? id.slice(-6) : id);

  /** 对象下拉：按类型拉真实数据，标题 + id 末 6 位 */
  const loadOptions = useCallback(async (type: CreateGrantRequest["object_type"]) => {
    setOptionsLoading(true);
    setOptionsErr(null);
    try {
      if (type === "session") {
        const res = await api.listSessions();
        setOptions(
          (res.sessions ?? []).map((s) => ({
            id: s.id,
            label: `${s.title || "未命名会话"} · ${shortId(s.id)}`
          }))
        );
      } else if (type === "task") {
        const res = await api.listTasks(50);
        setOptions(
          (res.tasks ?? []).map((t) => ({
            id: t.task_id,
            label: `${t.instruction.slice(0, 24) || "未命名任务"} · ${shortId(t.task_id)}`
          }))
        );
      } else {
        const res = await api.listData({ limit: 200 });
        setOptions(
          (res.items ?? []).map((d) => ({
            id: d.id,
            label: `${d.title || "未命名数据"} · ${shortId(d.id)}`
          }))
        );
      }
    } catch (err) {
      setOptions([]);
      setOptionsErr(toErrInfo(err));
    } finally {
      setOptionsLoading(false);
    }
  }, []);

  useEffect(() => {
    setObjectId("");
    setObjQuery("");
    void loadOptions(objectType);
  }, [objectType, loadOptions]);

  /** 被授权方候选：部门来自部门列表，用户来自各部门成员并集 */
  useEffect(() => {
    if (departments.length === 0) return;
    let cancelled = false;
    void (async () => {
      const results = await Promise.all(
        departments.map(async (d) => {
          try {
            const res = await api.listDeptMembers(d.id);
            return (res.members ?? []).map((m) => ({
              id: m.user_id,
              label: `${m.user_id} · ${d.name}`
            }));
          } catch {
            return [] as ObjOption[];
          }
        })
      );
      if (cancelled) return;
      const merged = new Map<string, ObjOption>();
      for (const item of results.flat()) if (!merged.has(item.id)) merged.set(item.id, item);
      setUserOptions([...merged.values()]);
    })();
    return () => {
      cancelled = true;
    };
  }, [departments]);

  const filteredObjects = useMemo(() => {
    const q = objQuery.trim().toLowerCase();
    const base = q && objQuery !== options.find((o) => o.id === objectId)?.label
      ? options.filter((o) => o.label.toLowerCase().includes(q) || o.id.toLowerCase().includes(q))
      : options;
    return base.slice(0, 40);
  }, [objQuery, options, objectId]);

  const granteeOptions: ObjOption[] = useMemo(
    () =>
      granteeType === "dept"
        ? departments.map((d) => ({ id: d.id, label: `${d.name} · ${d.id}` }))
        : userOptions,
    [granteeType, departments, userOptions]
  );

  useEffect(() => {
    setGranteeId("");
  }, [granteeType]);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormErr(null);
    setOkText(null);
    setFormHint(null);
    if (!objectId.trim()) {
      setFormHint("请先从下拉里选一个对象");
      return;
    }
    if (!granteeId.trim()) {
      setFormHint(granteeType === "dept" ? "请选择被授权部门" : "请选择被授权用户");
      return;
    }
    setSubmitting(true);
    try {
      const payload: CreateGrantRequest = {
        object_type: objectType,
        object_id: objectId.trim(),
        grantee_type: granteeType,
        grantee_id: granteeId.trim(),
        level
      };
      // 到期时间按东八区墙钟提交，后端与列表显示同一个时区
      if (expiresAt) payload.expires_at = `${expiresAt}:00+08:00`;
      const created = await api.createGrant(payload);
      setOkText(`已创建授权 ${created.id}`);
      setObjectId("");
      setObjQuery("");
      setGranteeId("");
      setExpiresAt("");
      await list.reload();
    } catch (err) {
      const info = grantErr(err);
      setFormErr(
        err instanceof ApiError && err.status === 403
          ? { ...info, detail: `${DENY_TEXT}｜后端：${info.detail}` }
          : info
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function onRevoke(g: Grant) {
    setRevokingId(g.id);
    setFormErr(null);
    setOkText(null);
    try {
      await api.deleteGrant(g.id);
      setOkText(`已撤销授权 ${g.id}`);
      await list.reload();
    } catch (err) {
      setFormErr(grantErr(err));
    } finally {
      setRevokingId(null);
      setConfirmRevoke(null);
    }
  }

  return (
    <div className={C.stack}>
      <div className="admin-page-head flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className={C.h1}>授权管理</h1>
          <p className={C.sub}>给部门或用户开单个会话 / 任务 / 数据的读、写权限。</p>
        </div>
        <button type="button" onClick={() => void list.reload()} className={C.btnGhost}>
          刷新
        </button>
      </div>

      {list.error && (
        <div data-testid="grant-list-error">
          {denied ? (
            <div className="rounded-xl border border-[#FDE7C7] bg-[#FFFBF2] px-3 py-2 text-[13px] text-[#8A5A00]">
              {DENY_TEXT}
              <span className="ml-2 text-[12px] opacity-80">{list.error.detail}</span>
            </div>
          ) : (
            <ErrorBanner title="读取授权列表失败" err={list.error} onRetry={() => void list.reload()} />
          )}
        </div>
      )}

      {formErr && (
        <div data-testid="grant-form-error">
          <ErrorBanner title="授权操作失败" err={formErr} />
        </div>
      )}
      {formHint && (
        <div
          data-testid="grant-form-hint"
          className="rounded-xl border border-[#FDE7C7] bg-[#FFFBF2] px-3 py-2 text-[13px] text-[#8A5A00]"
        >
          {formHint}
        </div>
      )}
      {okText && (
        <div
          data-testid="grant-ok"
          className="rounded-xl border border-[#E7E7EC] bg-white px-3 py-2 text-[13px] text-[#111114]"
        >
          {okText}
        </div>
      )}

      <section className={C.card}>
        <div className={C.cardHead}>
          <h2 className="text-[14px] font-semibold text-[#111114]">授权单</h2>
          <span className="text-[12px] text-[#9A9AA3]">共 {grants.length} 条</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full" data-testid="grant-table">
            <thead>
              <tr className="border-b border-[#EDEDF1]">
                <th className={C.th}>对象</th>
                <th className={C.th}>所属部门</th>
                <th className={C.th}>被授权方</th>
                <th className={C.th}>级别</th>
                <th className={C.th}>状态</th>
                <th className={C.th}>到期时间</th>
                <th className={C.th}>创建时间</th>
                <th className={C.th}>操作</th>
              </tr>
            </thead>
            <tbody>
              {grants.map((g: Grant) => {
                const expired = isExpired(g.expires_at);
                return (
                  <tr key={g.id} data-grant-id={g.id} className={C.row}>
                    <td className={C.td}>
                      <div className="flex items-center gap-2">
                        <Pill text={OBJECT_TYPE[g.object_type] ?? g.object_type} />
                        <span className="truncate">{g.object_title || "未命名对象"}</span>
                      </div>
                      <div className="mt-0.5 font-mono text-[11px] text-[#9A9AA3]">{g.object_id}</div>
                    </td>
                    <td className={C.td}>
                      <span className="font-mono text-[12px] text-[#4B4B55]">{g.owner_dept_id ?? "-"}</span>
                    </td>
                    <td className={C.td}>
                      <div className="flex items-center gap-2">
                        <Pill text={GRANTEE_TYPE[g.grantee_type] ?? g.grantee_type} />
                        <span className="font-mono text-[12px] text-[#4B4B55]">{g.grantee_id}</span>
                      </div>
                    </td>
                    <td className={C.td}>
                      <Pill text={GRANT_LEVEL[g.level ?? ""] ?? g.level ?? "-"} tone="strong" />
                    </td>
                    <td className={C.td} data-grant-status={expired ? "expired" : "active"}>
                      <Pill text={expired ? "已过期" : "生效"} tone={expired ? "danger" : "neutral"} />
                    </td>
                    <td className={C.td}>{fmtExpiry(g.expires_at)}</td>
                    <td className={C.td}>{fmtTime(g.created_at)}</td>
                    <td className={C.td}>
                      {confirmRevoke === g.id ? (
                        <span className="flex items-center gap-3">
                          <button
                            type="button"
                            data-testid="grant-revoke-confirm"
                            disabled={revokingId === g.id}
                            onClick={() => void onRevoke(g)}
                            className={C.btnDanger}
                          >
                            {revokingId === g.id ? "撤销中…" : "确认撤销"}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmRevoke(null)}
                            className="text-[13px] text-[#6B6B73] hover:text-[#111114]"
                          >
                            取消
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          data-testid="grant-revoke"
                          onClick={() => setConfirmRevoke(g.id)}
                          className={C.btnDanger}
                        >
                          撤销
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
              {!list.loading && !list.error && grants.length === 0 && (
                <tr>
                  <td colSpan={8} className={C.empty}>
                    当前没有任何授权单
                  </td>
                </tr>
              )}
              {list.loading && grants.length === 0 && (
                <tr>
                  <td colSpan={8} className={C.empty}>
                    加载中…
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <form
        onSubmit={onSubmit}
        data-testid="grant-form"
        className={`${C.card} ${C.cardPad}`}
      >
        <h2 className="text-[14px] font-semibold text-[#111114]">新建授权</h2>
        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-[12px] text-[#6B6B73]">对象类型</span>
            <select
              data-testid="grant-object-type"
              value={objectType}
              onChange={(e) => setObjectType(e.target.value as CreateGrantRequest["object_type"])}
              className={C.select}
            >
              <option value="session">会话</option>
              <option value="task">任务</option>
              <option value="data">数据</option>
            </select>
          </label>

          <div className="relative md:col-span-2">
            <span className="mb-1 block text-[12px] text-[#6B6B73]">对象</span>
            <input
              data-testid="grant-object-search"
              value={objQuery}
              onChange={(e) => {
                setObjQuery(e.target.value);
                setObjectId("");
                setObjOpen(true);
              }}
              onFocus={() => setObjOpen(true)}
              onBlur={() => window.setTimeout(() => setObjOpen(false), 150)}
              placeholder={
                optionsLoading ? "正在读取可选对象…" : "输入标题或 id 末几位搜索，点选后提交真实 id"
              }
              className={C.input}
            />
            <input type="hidden" data-testid="grant-object-id" value={objectId} readOnly />
            {objOpen && (
              <div className="absolute z-10 mt-1 max-h-64 w-full overflow-y-auto rounded-lg border border-[#E7E7EC] bg-white py-1 shadow-lg">
                {optionsErr && (
                  <div className="px-3 py-2 text-[12px] text-[#B42318]">候选读取失败</div>
                )}
                {!optionsErr && filteredObjects.length === 0 && !optionsLoading && (
                  <div className="px-3 py-2 text-[12px] text-[#9A9AA3]">没有匹配的对象</div>
                )}
                {filteredObjects.map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    data-object-id={o.id}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setObjectId(o.id);
                      setObjQuery(o.label);
                      setObjOpen(false);
                    }}
                    className={[
                      "block w-full truncate px-3 py-1.5 text-left text-[13px] hover:bg-[#F7F8FA]",
                      objectId === o.id ? "bg-[#EFEFF3] font-medium" : "text-[#111114]"
                    ].join(" ")}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            )}
            <div className="mt-1 font-mono text-[11px] text-[#9A9AA3]">
              {objectId ? `已选 ${objectId}` : "未选择对象"}
            </div>
          </div>

          <label className="block">
            <span className="mb-1 block text-[12px] text-[#6B6B73]">被授权方类型</span>
            <select
              data-testid="grant-grantee-type"
              value={granteeType}
              onChange={(e) => setGranteeType(e.target.value as CreateGrantRequest["grantee_type"])}
              className={C.select}
            >
              <option value="dept">部门</option>
              <option value="user">用户</option>
            </select>
          </label>

          <label className="block md:col-span-2">
            <span className="mb-1 block text-[12px] text-[#6B6B73]">被授权方</span>
            <select
              data-testid="grant-grantee-id"
              value={granteeId}
              onChange={(e) => setGranteeId(e.target.value)}
              className={C.select}
            >
              <option value="">
                {granteeType === "dept" ? "请选择部门" : "请选择用户"}
              </option>
              {granteeOptions.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="mb-1 block text-[12px] text-[#6B6B73]">级别</span>
            <select
              data-testid="grant-level"
              value={level}
              onChange={(e) => setLevel(e.target.value as CreateGrantRequest["level"])}
              className={C.select}
            >
              <option value="read">只读</option>
              <option value="write">可写</option>
            </select>
          </label>

          <label className="block">
            <span className="mb-1 block text-[12px] text-[#6B6B73]">到期时间</span>
            <input
              data-testid="grant-expires"
              type="datetime-local"
              value={expiresAt}
              onChange={(e) => setExpiresAt(e.target.value)}
              className={C.input}
            />
            <span className="mt-1 block text-[11px] text-[#9A9AA3]">留空表示长期有效</span>
          </label>

          <div className="flex items-end md:col-span-2">
            <button type="submit" data-testid="grant-submit" disabled={submitting} className={C.btnPrimary}>
              {submitting ? "提交中…" : "创建授权"}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
