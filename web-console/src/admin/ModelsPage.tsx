/** 模型与额度：接 /api/v1/models 与 /api/v1/models/quota
 *  - 接口就绪：真表格（模型 / 上下文 / 单价 / 状态）
 *  - 平台管理员：可添加模型、删除模型（二次确认 + 引用校验）
 *  - 接口未就绪（404/501）：显示「接口未就绪 + 接口名」+ 重试，不写「接入后在此展示」
 */
import { useState } from "react";
import type { FormEvent } from "react";
import { api } from "../api/client";
import { C, ErrorBanner, Pill, toErrInfo, useResource, type ErrInfo } from "./ui";
import type { ModelInfoDetail } from "../shared/types";

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const PRICE_MAX = 1_000_000;

function numText(value: number | null | undefined, suffix = ""): string {
  if (value == null) return "—";
  return `${value}${suffix}`;
}

function ctxText(value: number | string | null | undefined): string {
  if (value == null) return "—";
  if (typeof value === "string") return value || "—";
  if (value >= 1000) return `${Math.round(value / 1000)}K`;
  return String(value);
}

function parsePrice(raw: string, label: string): { value?: number; error?: string } {
  const text = raw.trim();
  if (!text) return { error: `${label}不能为空` };
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0 || value > PRICE_MAX) {
    return { error: `${label}必须是 0-${PRICE_MAX} 之间的数字` };
  }
  return { value };
}

export default function ModelsPage() {
  const models = useResource(() => api.modelsDetailed());
  const quota = useResource(() => api.modelQuota());
  const me = useResource(() => api.me());
  const canManage = me.data?.role === "platform_admin";

  const notReady = (status: number | null) => status === 404 || status === 501;
  const rows: ModelInfoDetail[] = models.data?.models ?? [];
  const defaultId = models.data?.default_id ?? models.data?.default ?? null;

  const [addOpen, setAddOpen] = useState(false);
  const [formId, setFormId] = useState("");
  const [formName, setFormName] = useState("");
  const [formContext, setFormContext] = useState("");
  const [formPriceIn, setFormPriceIn] = useState("0");
  const [formPriceOut, setFormPriceOut] = useState("0");
  const [formEnabled, setFormEnabled] = useState(true);
  const [addErr, setAddErr] = useState<ErrInfo | null>(null);
  const [addSubmitting, setAddSubmitting] = useState(false);

  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [rowErr, setRowErr] = useState<ErrInfo | null>(null);
  const [actionOk, setActionOk] = useState<string | null>(null);

  function openAdd() {
    setFormId("");
    setFormName("");
    setFormContext("");
    setFormPriceIn("0");
    setFormPriceOut("0");
    setFormEnabled(true);
    setAddErr(null);
    setAddOpen(true);
  }

  async function onCreate(e: FormEvent) {
    e.preventDefault();
    if (addSubmitting) return;
    const id = formId.trim();
    const name = formName.trim();
    const context = formContext.trim();
    if (!MODEL_ID_RE.test(id)) {
      setAddErr({
        status: null,
        detail: "模型标识格式不合法：仅允许字母、数字、点、下划线、冒号、短横线，以字母或数字开头，最长 64 位"
      });
      return;
    }
    if (!name) {
      setAddErr({ status: null, detail: "模型名称不能为空" });
      return;
    }
    if (name.length > 80) {
      setAddErr({ status: null, detail: "模型名称长度不能超过 80 个字符" });
      return;
    }
    if (context.length > 32) {
      setAddErr({ status: null, detail: "上下文长度描述不能超过 32 个字符" });
      return;
    }
    const pin = parsePrice(formPriceIn, "输入单价");
    if (pin.error) {
      setAddErr({ status: null, detail: pin.error });
      return;
    }
    const pout = parsePrice(formPriceOut, "输出单价");
    if (pout.error) {
      setAddErr({ status: null, detail: pout.error });
      return;
    }
    setAddSubmitting(true);
    setAddErr(null);
    setRowErr(null);
    setActionOk(null);
    try {
      const created = await api.createModel({
        id,
        name,
        context,
        price_in: pin.value,
        price_out: pout.value,
        enabled: formEnabled
      });
      setAddOpen(false);
      setActionOk(`已添加模型 ${created.name}（${created.id}）`);
      await Promise.all([models.reload(), quota.reload()]);
    } catch (err) {
      setAddErr(toErrInfo(err));
    } finally {
      setAddSubmitting(false);
    }
  }

  async function onDelete(target: ModelInfoDetail) {
    if (deleting) return;
    setDeleting(target.id);
    setRowErr(null);
    setActionOk(null);
    try {
      await api.deleteModel(target.id);
      setConfirmDelete(null);
      setActionOk(`已删除模型 ${target.name}（${target.id}）`);
      await Promise.all([models.reload(), quota.reload()]);
    } catch (err) {
      setRowErr(toErrInfo(err));
      setConfirmDelete(null);
    } finally {
      setDeleting(null);
    }
  }

  return (
    <div className={C.stack}>
      <div className="admin-page-head">
        <h1 className={C.h1}>模型与额度</h1>
        <p className={C.sub}>模型清单、上下文与单价取自模型接口；额度用量按模型拆分。</p>
      </div>

      <section className={C.card} data-testid="models-card">
        <div className={C.cardHead}>
          <div className="min-w-0">
            <h2 className="text-[14px] font-semibold text-[#111114]">模型清单</h2>
            <span className={C.hint}>
              {defaultId ? `默认模型：${defaultId}` : ""}
              {models.loading ? " 读取中…" : rows.length ? ` 共 ${rows.length} 个` : ""}
            </span>
          </div>
          {canManage && (
            <button
              type="button"
              data-testid="model-add-button"
              className={C.btnPrimary}
              onClick={openAdd}
            >
              添加模型
            </button>
          )}
        </div>

        {actionOk && (
          <div
            data-testid="model-action-ok"
            className="mx-4 mt-3 rounded-lg border border-[#E7E7EC] bg-[#F5F5F7] px-3 py-2 text-[13px] text-[#111114]"
          >
            {actionOk}
          </div>
        )}
        {rowErr && (
          <div className="mx-4 mt-3" data-testid="model-action-error">
            <ErrorBanner title="模型操作失败" err={rowErr} />
          </div>
        )}

        {models.error && (
          <div className="px-4 py-3">
            <div data-testid="models-error">
              <ErrorBanner
                title={notReady(models.error.status) ? "接口未就绪：/api/v1/models" : "模型接口读取失败"}
                err={models.error}
                onRetry={() => void models.reload()}
              />
            </div>
          </div>
        )}
        {!models.error && !models.loading && rows.length === 0 && (
          <div className={C.empty} data-testid="models-empty">
            接口已通但未返回模型，稍后重试。
          </div>
        )}
        {rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full" data-testid="models-table">
              <thead>
                <tr className="border-b border-[#EDEDF1]">
                  <th className={C.th}>模型</th>
                  <th className={C.th}>ID</th>
                  <th className={C.th}>上下文</th>
                  <th className={C.th}>输入单价</th>
                  <th className={C.th}>输出单价</th>
                  <th className={C.th}>状态</th>
                  {canManage && <th className={C.th}>操作</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((m) => (
                  <tr key={m.id} className={C.row} data-testid="model-row" data-model-id={m.id}>
                    <td className={C.td}>
                      {m.name}
                      {m.id === defaultId ? "（默认）" : ""}
                    </td>
                    <td className={`${C.td} ${C.mono}`}>{m.id}</td>
                    <td className={C.td}>{ctxText(m.context)}</td>
                    <td className={C.td}>{numText(m.price_in)}</td>
                    <td className={C.td}>{numText(m.price_out)}</td>
                    <td className={C.td}>
                      {m.enabled === false ? <Pill text="已停用" /> : <Pill text={m.enabled == null ? "—" : "可用"} tone="strong" />}
                    </td>
                    {canManage && (
                      <td className={C.td}>
                        {confirmDelete === m.id ? (
                          <span className="flex flex-wrap items-center gap-2">
                            <span className="text-[12px] text-[#B42318]">
                              确认删除模型「{m.name}」（{m.id}）？
                            </span>
                            <button
                              type="button"
                              data-testid="model-delete-confirm"
                              disabled={deleting === m.id}
                              onClick={() => void onDelete(m)}
                              className={C.btnDanger}
                            >
                              {deleting === m.id ? "删除中…" : "确认删除"}
                            </button>
                            <button
                              type="button"
                              data-testid="model-delete-cancel"
                              disabled={deleting === m.id}
                              onClick={() => setConfirmDelete(null)}
                              className="text-[13px] text-[#6B6B73] hover:text-[#111114] disabled:opacity-40"
                            >
                              取消
                            </button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            data-testid="model-delete-button"
                            data-model-id={m.id}
                            onClick={() => {
                              setRowErr(null);
                              setActionOk(null);
                              setConfirmDelete(m.id);
                            }}
                            className={C.btnDanger}
                          >
                            删除
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className={C.card} data-testid="quota-card">
        <div className={C.cardHead}>
          <h2 className="text-[14px] font-semibold text-[#111114]">额度与用量</h2>
          <span className={C.hint}>{quota.loading ? "读取中…" : ""}</span>
        </div>
        {quota.error && (
          <div className="px-4 py-3">
            <div data-testid="quota-error">
              <ErrorBanner
                title={notReady(quota.error.status) ? "接口未就绪：/api/v1/models/quota" : "额度接口读取失败"}
                err={quota.error}
                onRetry={() => void quota.reload()}
              />
            </div>
          </div>
        )}
        {quota.data && (
          <div className="px-4 py-3">
            <p className="text-[13px] text-[#111114]" data-testid="quota-total">
              已用 {quota.data.used} / {quota.data.limit} {quota.data.unit}
              {quota.data.limit > 0 ? `（${Math.min(100, Math.round((quota.data.used / quota.data.limit) * 100))}%）` : ""}
            </p>
            <table className="mt-3 w-full" data-testid="quota-table">
              <thead>
                <tr className="border-b border-[#EDEDF1]">
                  <th className={C.th}>模型</th>
                  <th className={C.th}>已用</th>
                </tr>
              </thead>
              <tbody>
                {(quota.data.by_model ?? []).map((m) => (
                  <tr key={m.id} className={C.row} data-testid="quota-row">
                    <td className={C.td}>{m.id}</td>
                    <td className={C.td}>
                      {m.used} {quota.data?.unit}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {(quota.data.by_model ?? []).length === 0 && <p className={C.empty}>暂无分模型用量</p>}
            <p className={`${C.hint} mt-3`}>
              额度上限由当前账号套餐决定；此处仅展示按模型聚合的用量，不支持手动添加或删除历史用量。
            </p>
          </div>
        )}
      </section>

      {addOpen && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center bg-black/25 p-4"
          data-testid="model-add-modal"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !addSubmitting) setAddOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="model-add-title"
            className="w-full max-w-[480px] rounded-xl border border-[#E7E7EC] bg-white shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-[#EDEDF1] px-4 py-3">
              <div>
                <h2 id="model-add-title" className="text-[14px] font-semibold text-[#111114]">
                  添加模型
                </h2>
                <p className={C.hint}>新增后立即写入模型目录并出现在模型清单中。</p>
              </div>
              <button
                type="button"
                data-testid="model-add-close"
                disabled={addSubmitting}
                onClick={() => setAddOpen(false)}
                className="rounded-md border border-[#D6D6E0] px-2 py-0.5 text-[12px] text-[#6B6B73] hover:text-[#111114] disabled:opacity-40"
              >
                关闭
              </button>
            </div>
            <form onSubmit={(e) => void onCreate(e)} className="space-y-3 px-4 py-4" data-testid="model-add-form">
              <label className="block">
                <span className="mb-1 block text-[12px] text-[#6B6B73]">模型标识 *</span>
                <input
                  data-testid="model-id-input"
                  value={formId}
                  onChange={(e) => setFormId(e.target.value)}
                  placeholder="例如 deepseek-v4-mini"
                  autoComplete="off"
                  className={`${C.input} font-mono`}
                />
                <span className={`${C.hint} mt-1 block`}>字母、数字、._:-，以字母或数字开头，最长 64 位</span>
              </label>
              <label className="block">
                <span className="mb-1 block text-[12px] text-[#6B6B73]">模型名称 *</span>
                <input
                  data-testid="model-name-input"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  placeholder="例如 DeepSeek V4 Mini"
                  autoComplete="off"
                  className={C.input}
                />
              </label>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="mb-1 block text-[12px] text-[#6B6B73]">上下文长度</span>
                  <input
                    data-testid="model-context-input"
                    value={formContext}
                    onChange={(e) => setFormContext(e.target.value)}
                    placeholder="例如 128K / 1M"
                    autoComplete="off"
                    className={C.input}
                  />
                </label>
                <label className="flex items-end">
                  <span className="flex h-9 items-center gap-2 text-[13px] text-[#111114]">
                    <input
                      type="checkbox"
                      data-testid="model-enabled-input"
                      checked={formEnabled}
                      onChange={(e) => setFormEnabled(e.target.checked)}
                      className="h-3.5 w-3.5 accent-[#111114]"
                    />
                    启用该模型
                  </span>
                </label>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="mb-1 block text-[12px] text-[#6B6B73]">输入单价</span>
                  <input
                    type="number"
                    min="0"
                    max={PRICE_MAX}
                    step="0.0001"
                    data-testid="model-price-in-input"
                    value={formPriceIn}
                    onChange={(e) => setFormPriceIn(e.target.value)}
                    className={C.input}
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-[12px] text-[#6B6B73]">输出单价</span>
                  <input
                    type="number"
                    min="0"
                    max={PRICE_MAX}
                    step="0.0001"
                    data-testid="model-price-out-input"
                    value={formPriceOut}
                    onChange={(e) => setFormPriceOut(e.target.value)}
                    className={C.input}
                  />
                </label>
              </div>
              {addErr && (
                <div data-testid="model-add-error">
                  <ErrorBanner title="添加模型失败" err={addErr} />
                </div>
              )}
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={addSubmitting}
                  onClick={() => setAddOpen(false)}
                  className={C.btnGhost}
                >
                  取消
                </button>
                <button
                  type="submit"
                  data-testid="model-add-submit"
                  disabled={addSubmitting}
                  className={C.btnPrimary}
                >
                  {addSubmitting ? "提交中…" : "确认添加"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}