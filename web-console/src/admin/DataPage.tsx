import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api/client";
import type { DataKind, DataObject, DataVisibility } from "../api/types";
import {
  C,
  DATA_KIND,
  ErrorBanner,
  Pill,
  VISIBILITY,
  errText,
  fmtTime,
  toErrInfo,
  type ErrInfo
} from "./ui";

const KINDS: { value: "" | DataKind; label: string }[] = [
  { value: "", label: "全部类型" },
  { value: "file", label: "文件" },
  { value: "knowledge", label: "知识" },
  { value: "tool_output", label: "工具产物" }
];

/** 后端可写的可见范围白名单 */
const VISIBILITIES: { value: DataVisibility; label: string }[] = [
  { value: "private", label: "仅本人" },
  { value: "dept", label: "本部门" },
  { value: "dept_tree", label: "部门树" },
  { value: "custom", label: "自定义授权" },
  { value: "tenant", label: "全租户" }
];

function fmtBytes(bytes: number | null | undefined): string {
  if (bytes == null) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function splitTags(tags: string): string[] {
  return (tags ?? "")
    .split(/[,，\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export default function DataPage() {
  const [params] = useSearchParams();
  const deepLinkId = params.get("open");

  const [kind, setKind] = useState<"" | DataKind>("");
  const [visibilityFilter, setVisibilityFilter] = useState("");
  const [keyword, setKeyword] = useState("");
  /** 真正发给服务端的 q：输入 300ms 后才更新，避免每个字都打一次接口 */
  const [serverQuery, setServerQuery] = useState("");

  useEffect(() => {
    const timer = setTimeout(() => setServerQuery(keyword.trim()), 300);
    return () => clearTimeout(timer);
  }, [keyword]);

  const [rows, setRows] = useState<DataObject[] | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [err, setErr] = useState<ErrInfo | null>(null);
  const [loading, setLoading] = useState(false);

  const [uploading, setUploading] = useState(false);
  const [uploadErr, setUploadErr] = useState<ErrInfo | null>(null);
  const [uploadOk, setUploadOk] = useState<string | null>(null);
  const [uploadKind, setUploadKind] = useState<DataKind>("file");
  const [uploadVisibility, setUploadVisibility] = useState<DataVisibility>("dept");
  const fileRef = useRef<HTMLInputElement | null>(null);

  const [openId, setOpenId] = useState<string | null>(deepLinkId);
  const [detail, setDetail] = useState<DataObject | null>(null);
  const [detailErr, setDetailErr] = useState<ErrInfo | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [nextVisibility, setNextVisibility] = useState<DataVisibility>("private");
  const [saving, setSaving] = useState(false);
  const [actionErr, setActionErr] = useState<ErrInfo | null>(null);
  const [actionOk, setActionOk] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);

  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listData({
        limit: 200,
        kind: kind || undefined,
        q: serverQuery || undefined
      });
      setRows(res.items ?? []);
      setTotal(res.total ?? 0);
      setErr(null);
    } catch (e) {
      setRows(null);
      setTotal(null);
      setErr(toErrInfo(e));
    } finally {
      setLoading(false);
    }
  }, [kind, serverQuery]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadDetail = useCallback(async (id: string) => {
    setDetailLoading(true);
    setActionErr(null);
    setActionOk(null);
    try {
      const res = await api.getData(id);
      setDetail(res);
      setDetailErr(null);
      setNextVisibility((res.visibility as DataVisibility) ?? "private");
    } catch (e) {
      setDetail(null);
      setDetailErr(toErrInfo(e));
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!openId) {
      setDetail(null);
      setDetailErr(null);
      return;
    }
    void loadDetail(openId);
  }, [openId, loadDetail]);

  const shown = useMemo(() => {
    // 服务端已按关键词过滤过一遍；可见范围没有服务端参数，只能当前页内筛
    const kw = serverQuery.toLowerCase();
    return (rows ?? []).filter((row) => {
      if (visibilityFilter && row.visibility !== visibilityFilter) return false;
      if (!kw) return true;
      const inTitle = row.title.toLowerCase().includes(kw);
      const inTags = splitTags(row.tags).some((t) => t.toLowerCase().includes(kw));
      return inTitle || inTags;
    });
  }, [rows, visibilityFilter, serverQuery]);

  async function onUpload(file: File | null) {
    if (!file) return;
    setUploading(true);
    setUploadErr(null);
    setUploadOk(null);
    const form = new FormData();
    form.append("file", file, file.name);
    form.append("title", file.name);
    form.append("kind", uploadKind);
    form.append("visibility", uploadVisibility);
    try {
      const res = await api.uploadData(form);
      setUploadOk(`已上传 ${res.title}（${fmtBytes(res.size_bytes)}）`);
      await load();
    } catch (e) {
      setUploadErr(toErrInfo(e));
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function onSaveVisibility() {
    if (!openId) return;
    setSaving(true);
    setActionErr(null);
    setActionOk(null);
    try {
      const res = await api.updateDataVisibility(openId, nextVisibility);
      setDetail(res);
      setRows((prev) => (prev ? prev.map((r) => (r.id === res.id ? res : r)) : prev));
      setActionOk(`可见范围已改为 ${VISIBILITY[res.visibility] ?? res.visibility}`);
    } catch (e) {
      setActionErr(toErrInfo(e));
    } finally {
      setSaving(false);
    }
  }

  async function onDownload() {
    if (!openId) return;
    setDownloading(true);
    setActionErr(null);
    setActionOk(null);
    try {
      const { blob, filename } = await api.downloadData(openId);
      saveBlob(blob, filename || `${openId}.bin`);
      setActionOk(`已下载 ${filename}（${fmtBytes(blob.size)}）`);
    } catch (e) {
      setActionErr(toErrInfo(e));
    } finally {
      setDownloading(false);
    }
  }

  async function onDelete(id: string) {
    setDeleting(id);
    setActionErr(null);
    try {
      await api.deleteData(id);
      setRows((prev) => (prev ? prev.filter((r) => r.id !== id) : prev));
      setTotal((prev) => (prev == null ? prev : Math.max(0, prev - 1)));
      if (openId === id) setOpenId(null);
      setConfirmDelete(null);
      setUploadOk(`已删除 ${id}`);
    } catch (e) {
      setActionErr(toErrInfo(e));
    } finally {
      setDeleting(null);
    }
  }

  const denied = err?.status === 403;

  return (
    <div className={C.stack}>
      <div className="admin-page-head flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className={C.h1}>数据与知识库</h1>
          <p className={C.sub}>会话、知识与工具产物的统一清单，可按类型与关键词查找。</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            data-testid="upload-kind"
            value={uploadKind}
            onChange={(e) => setUploadKind(e.target.value as DataKind)}
            className="h-9 rounded-lg border border-[#D6D6E0] bg-white px-2 text-[12.5px] text-[#111114]"
          >
            <option value="file">文件</option>
            <option value="knowledge">知识</option>
            <option value="tool_output">工具产物</option>
          </select>
          <select
            data-testid="upload-visibility"
            value={uploadVisibility}
            onChange={(e) => setUploadVisibility(e.target.value as DataVisibility)}
            className="h-9 rounded-lg border border-[#D6D6E0] bg-white px-2 text-[12.5px] text-[#111114]"
          >
            {VISIBILITIES.map((v) => (
              <option key={v.value} value={v.value}>
                {v.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            data-testid="upload-button"
            disabled={uploading}
            onClick={() => fileRef.current?.click()}
            className={C.btnPrimary}
          >
            {uploading ? "上传中…" : "上传文件"}
          </button>
          <input
            ref={fileRef}
            data-testid="upload-input"
            type="file"
            className="hidden"
            onChange={(e) => void onUpload(e.target.files?.[0] ?? null)}
          />
        </div>
      </div>

      {uploadErr && <ErrorBanner title="上传失败" err={uploadErr} />}
      {uploadOk && (
        <div
          data-testid="upload-ok"
          className="rounded-xl border border-[#E7E7EC] bg-white px-3 py-2 text-[13px] text-[#111114]"
        >
          {uploadOk}
        </div>
      )}

      <section className={C.card}>
        <div className={C.cardHead}>
          <div className="flex flex-wrap items-center gap-2">
            <select
              data-testid="filter-kind"
              value={kind}
              onChange={(e) => setKind(e.target.value as "" | DataKind)}
              className="h-9 rounded-lg border border-[#D6D6E0] bg-white px-2 text-[12.5px] text-[#111114]"
            >
              {KINDS.map((k) => (
                <option key={k.value} value={k.value}>
                  {k.label}
                </option>
              ))}
            </select>
            <select
              data-testid="filter-visibility"
              value={visibilityFilter}
              onChange={(e) => setVisibilityFilter(e.target.value)}
              className="h-9 rounded-lg border border-[#D6D6E0] bg-white px-2 text-[12.5px] text-[#111114]"
              title="当前页内筛选"
            >
              <option value="">全部可见范围</option>
              {VISIBILITIES.map((v) => (
                <option key={v.value} value={v.value}>
                  {v.label}
                </option>
              ))}
            </select>
            <span data-testid="visibility-filter-note" className="text-[11.5px] text-[#9A9AA3]">
              可见范围：当前页内筛选
            </span>
            <div className="w-52 shrink-0">
              <input
                data-testid="filter-keyword"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="搜标题或标签"
                className={C.input}
              />
            </div>
            <button type="button" onClick={() => void load()} className={C.btnGhost}>
              刷新
            </button>
          </div>
          <span className="text-[12px] text-[#6B6B73]">
            共 {total ?? "-"} 条 · 本次取回 {rows?.length ?? 0} 条（上限 200）
          </span>
        </div>

        {denied ? (
          <div data-testid="data-403" className="px-4 py-8 text-center">
            <div className="text-[14px] font-medium text-[#B42318]">无权访问该数据</div>
            <div className="mt-1 text-[12px] text-[#9A9AA3]">{errText(err!)}</div>
          </div>
        ) : (
          err && (
            <div className="px-4 pt-3">
              <ErrorBanner title="读取数据清单失败" err={err} onRetry={() => void load()} />
            </div>
          )
        )}

        {actionErr && (
          <div data-testid="data-action-error" className="px-4 pt-3">
            <ErrorBanner title={actionErr.status === 403 ? "无权访问该数据" : "操作失败"} err={actionErr} />
          </div>
        )}
        {actionOk && (
          <div
            data-testid="data-action-ok"
            className="mx-4 mt-3 rounded-lg border border-[#E7E7EC] bg-[#F5F5F7] px-3 py-2 text-[13px] text-[#111114]"
          >
            {actionOk}
          </div>
        )}

        <div className="overflow-x-auto">
          <table className="w-full" data-testid="data-table">
            <thead>
              <tr className="border-b border-[#EDEDF1]">
                <th className={C.th}>标题</th>
                <th className={C.th}>类型</th>
                <th className={C.th}>可见范围</th>
                <th className={C.th}>所属部门</th>
                <th className={C.th}>大小</th>
                <th className={C.th}>创建时间</th>
                <th className={C.th}>操作</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((row) => (
                <tr
                  key={row.id}
                  data-data-id={row.id}
                  onClick={() => setOpenId(row.id)}
                  className={`${C.row} cursor-pointer`}
                >
                  <td className={C.td}>
                    <div className="max-w-[320px] truncate" title={row.title}>
                      {row.title}
                    </div>
                    <div className="font-mono text-[11px] text-[#9A9AA3]">{row.id}</div>
                  </td>
                  <td className={C.td}>
                    <Pill text={DATA_KIND[row.kind] ?? row.kind} />
                  </td>
                  <td className={C.td}>{VISIBILITY[row.visibility] ?? row.visibility}</td>
                  <td className={`${C.td} font-mono text-[11.5px] text-[#6B6B73]`}>{row.owner_dept_id}</td>
                  <td className={C.td}>{fmtBytes(row.size_bytes)}</td>
                  <td className={C.td}>{fmtTime(row.created_at)}</td>
                  <td className={C.td} onClick={(e) => e.stopPropagation()}>
                    {confirmDelete === row.id ? (
                      <span className="flex items-center gap-3">
                        <button
                          type="button"
                          data-testid="delete-confirm"
                          disabled={deleting === row.id}
                          onClick={() => void onDelete(row.id)}
                          className={C.btnDanger}
                        >
                          {deleting === row.id ? "删除中…" : "确认删除"}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDelete(null)}
                          className="text-[13px] text-[#6B6B73] hover:text-[#111114]"
                        >
                          取消
                        </button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        data-testid="delete-button"
                        onClick={() => setConfirmDelete(row.id)}
                        className={C.btnDanger}
                      >
                        删除
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {!loading && !err && shown.length === 0 && (
                <tr>
                  <td colSpan={7} className={C.empty}>
                    {rows && rows.length > 0 ? "当前页内筛选后没有匹配项" : "还没有任何数据"}
                  </td>
                </tr>
              )}
              {loading && shown.length === 0 && (
                <tr>
                  <td colSpan={7} className={C.empty}>
                    加载中…
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {openId && (
        <div className="fixed inset-0 z-30 flex justify-end" data-testid="data-drawer">
          <div className="flex-1 bg-black/25" onClick={() => setOpenId(null)} aria-hidden />
          <aside className="flex h-full w-[420px] flex-col border-l border-[#E7E7EC] bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-[#EDEDF1] px-4 py-3">
              <div className="min-w-0">
                <div className="text-[14px] font-semibold text-[#111114]">数据详情</div>
                <div className="truncate font-mono text-[11px] text-[#9A9AA3]">{openId}</div>
              </div>
              <button
                type="button"
                data-testid="drawer-close"
                onClick={() => setOpenId(null)}
                className="rounded-md border border-[#D6D6E0] px-2 py-0.5 text-[12px] text-[#6B6B73] hover:text-[#111114]"
              >
                关闭
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
              {detailLoading && <p className="text-[13px] text-[#6B6B73]">加载中…</p>}

              {detailErr && (
                <div data-testid="drawer-error">
                  <ErrorBanner
                    title={detailErr.status === 403 ? "无权访问该数据" : "读取详情失败"}
                    err={detailErr}
                    onRetry={() => void loadDetail(openId)}
                  />
                </div>
              )}

              {detail && (
                <dl className="space-y-2" data-testid="drawer-fields">
                  {[
                    ["标题", detail.title],
                    ["类型", DATA_KIND[detail.kind] ?? detail.kind],
                    ["格式", detail.mime ?? "-"],
                    ["大小", fmtBytes(detail.size_bytes)],
                    ["校验值", detail.sha256 ?? "-"],
                    ["创建者", detail.owner_user_id ?? "-"],
                    ["所属部门", detail.owner_dept_id],
                    ["可见范围", VISIBILITY[detail.visibility] ?? detail.visibility],
                    ["标签", splitTags(detail.tags).join("、") || "-"],
                    ["创建时间", fmtTime(detail.created_at)],
                    ["更新时间", fmtTime(detail.updated_at)]
                  ].map(([k, v]) => (
                    <div key={k} className="grid grid-cols-[72px_1fr] gap-2">
                      <dt className="text-[11.5px] text-[#9A9AA3]">{k}</dt>
                      <dd className="break-all text-[12.5px] text-[#111114]">{v}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>

            <div className="space-y-2 border-t border-[#EDEDF1] px-4 py-3">
              <div className="flex items-center gap-2">
                <select
                  data-testid="visibility-select"
                  value={nextVisibility}
                  onChange={(e) => setNextVisibility(e.target.value as DataVisibility)}
                  className={`${C.select} min-w-0 flex-1`}
                >
                  {VISIBILITIES.map((v) => (
                    <option key={v.value} value={v.value}>
                      {v.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  data-testid="visibility-save"
                  disabled={saving || !detail}
                  onClick={() => void onSaveVisibility()}
                  className={C.btnPrimary}
                >
                  {saving ? "保存中…" : "保存"}
                </button>
              </div>
              <button
                type="button"
                data-testid="download-button"
                disabled={downloading || !detail}
                onClick={() => void onDownload()}
                className={`${C.btnGhost} w-full`}
              >
                {downloading ? "下载中…" : "下载"}
              </button>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
