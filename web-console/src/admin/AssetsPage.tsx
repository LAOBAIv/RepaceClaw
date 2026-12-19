import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, type AdminDataAssetsResponse } from "../api/client";
import { C } from "./ui";

function fmtDate(s?: string | null): string {
  if (!s) return "-";
  return s.replace("T", " ").slice(0, 19);
}

export default function AssetsPage() {
  const [params, setParams] = useSearchParams();
  const [data, setData] = useState<AdminDataAssetsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const q = params.get("q") ?? "";
  const owner = params.get("owner") ?? "";
  const kind = params.get("kind") ?? "";
  const visibility = params.get("visibility") ?? "";
  const sort = params.get("sort") ?? "created_desc";
  const page = Math.max(1, Number(params.get("page") ?? "1") || 1);
  const size = 20;

  const [qInput, setQInput] = useState(q);
  const [ownerInput, setOwnerInput] = useState(owner);

  useEffect(() => {
    setQInput(q);
    setOwnerInput(owner);
  }, [q, owner]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    api
      .adminDataAssets({ q, owner, kind, visibility, sort, page, size })
      .then((res) => {
        if (alive) setData(res);
      })
      .catch((e) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [q, owner, kind, visibility, sort, page]);

  const patchParams = (updates: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    Object.entries(updates).forEach(([k, v]) => {
      if (v === null || v === "") next.delete(k);
      else next.set(k, v);
    });
    setParams(next, { replace: true });
  };

  const pages = data ? Math.max(1, Math.ceil(data.total / size)) : 1;

  return (
    <div className="space-y-4">
      <div className="admin-page-head flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className={C.h1}>数据资产台账</h1>
          <p className={C.sub}>平台级数据资产索引与占用盘点；按归属人、类型、可见范围筛选，默认分页。</p>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={sort}
            onChange={(e) => patchParams({ sort: e.target.value, page: "1" })}
            className="h-9 rounded-lg border border-[#D6D6E0] bg-white px-2.5 text-[12.5px]"
            aria-label="排序"
          >
            <option value="created_desc">最新上传</option>
            <option value="size_desc">占用最大优先</option>
            <option value="size_asc">占用最小优先</option>
            <option value="title_asc">标题 A-Z</option>
          </select>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-xl border border-[#E7E7EC] bg-white p-3.5">
          <div className="text-[12px] text-[#6B6B73]">筛选结果</div>
          <div className="mt-1 text-[21px] font-semibold">{data?.summary.filtered_total ?? "-"} 个</div>
        </div>
        <div className="rounded-xl border border-[#E7E7EC] bg-white p-3.5">
          <div className="text-[12px] text-[#6B6B73]">筛选结果占用</div>
          <div className="mt-1 text-[21px] font-semibold">{data?.summary.filtered_bytes_human ?? "-"}</div>
        </div>
        <div className="rounded-xl border border-[#E7E7EC] bg-white p-3.5">
          <div className="text-[12px] text-[#6B6B73]">全平台资产</div>
          <div className="mt-1 text-[21px] font-semibold">{data?.summary.total ?? "-"} 个</div>
        </div>
        <div className="rounded-xl border border-[#E7E7EC] bg-white p-3.5">
          <div className="text-[12px] text-[#6B6B73]">全平台占用</div>
          <div className="mt-1 text-[21px] font-semibold">{data?.summary.total_bytes_human ?? "-"}</div>
        </div>
      </div>

      <form
        className="grid gap-2 rounded-2xl border border-[#E7E7EC] bg-white p-3 sm:grid-cols-2 lg:grid-cols-6"
        onSubmit={(e) => {
          e.preventDefault();
          patchParams({ q: qInput.trim() || null, owner: ownerInput.trim() || null, page: "1" });
        }}
      >
        <input
          value={qInput}
          onChange={(e) => setQInput(e.target.value)}
          placeholder="搜索标题 / 文件名 / 标签"
          className="h-9 rounded-lg border border-[#D6D6E0] px-3 text-[13px] sm:col-span-2 outline-none focus:border-[#111114]"
        />
        <input
          value={ownerInput}
          onChange={(e) => setOwnerInput(e.target.value)}
          placeholder="归属人（用户名或 ID）"
          className="h-9 rounded-lg border border-[#D6D6E0] px-3 text-[13px] outline-none focus:border-[#111114]"
        />
        <select
          value={kind}
          onChange={(e) => patchParams({ kind: e.target.value || null, page: "1" })}
          className="h-9 rounded-lg border border-[#D6D6E0] bg-white px-2.5 text-[13px]"
          aria-label="类型"
        >
          <option value="">全部类型</option>
          <option value="file">文件</option>
          <option value="text">文本</option>
          <option value="table">表格</option>
          <option value="markdown">Markdown</option>
          <option value="docx">Word</option>
          <option value="pdf">PDF</option>
          <option value="html">HTML</option>
        </select>
        <select
          value={visibility}
          onChange={(e) => patchParams({ visibility: e.target.value || null, page: "1" })}
          className="h-9 rounded-lg border border-[#D6D6E0] bg-white px-2.5 text-[13px]"
          aria-label="可见范围"
        >
          <option value="">全部可见范围</option>
          <option value="private">私有</option>
          <option value="team">团队</option>
          <option value="tenant">租户</option>
          <option value="public">公开</option>
        </select>
        <div className="flex gap-2">
          <button type="submit" className="h-9 flex-1 rounded-lg bg-[#111114] px-3 text-[12.5px] text-white">搜索</button>
          <button
            type="button"
            onClick={() => {
              setQInput("");
              setOwnerInput("");
              setParams(new URLSearchParams(), { replace: true });
            }}
            className="h-9 rounded-lg border border-[#D6D6E0] px-3 text-[12.5px]"
          >
            重置
          </button>
        </div>
      </form>

      {error ? <div className="rounded-xl border border-[#F3C4C4] bg-[#FFF7F7] px-4 py-3 text-[13px] text-[#B42318]">{error}</div> : null}

      <div className="overflow-x-auto rounded-2xl border border-[#E7E7EC] bg-white">
        <table className="w-full text-left text-[12.5px]">
          <thead className="bg-[#F7F7FA] text-[#6B6B73]">
            <tr>
              <th className="px-3 py-2.5 font-medium">资产</th>
              <th className="px-3 py-2.5 font-medium">类型</th>
              <th className="px-3 py-2.5 font-medium">可见范围</th>
              <th className="px-3 py-2.5 font-medium">归属人</th>
              <th className="px-3 py-2.5 font-medium">租户</th>
              <th className="px-3 py-2.5 font-medium">大小</th>
              <th className="px-3 py-2.5 font-medium">创建时间</th>
            </tr>
          </thead>
          <tbody>
            {(data?.items ?? []).map((item) => (
              <tr key={item.id} className="border-t border-[#F0F0F4]">
                <td className="max-w-[280px] px-3 py-2.5">
                  <div className="truncate font-medium text-[#111114]">{item.title || item.filename || item.id}</div>
                  <div className="truncate font-mono text-[10.5px] text-[#9A9AA3]">{item.id}</div>
                </td>
                <td className="px-3 py-2.5">{item.kind || "-"}</td>
                <td className="px-3 py-2.5">{item.visibility || "-"}</td>
                <td className="px-3 py-2.5">{item.owner_name || item.owner_user_id || "-"}</td>
                <td className="px-3 py-2.5">{item.tenant_name || item.tenant_id || "-"}</td>
                <td className="px-3 py-2.5">{item.size_human || "-"}</td>
                <td className="px-3 py-2.5 text-[#6B6B73]">{fmtDate(item.created_at)}</td>
              </tr>
            ))}
            {!loading && (data?.items.length ?? 0) === 0 ? (
              <tr>
                <td colSpan={7} className="px-3 py-10 text-center text-[#6B6B73]">
                  当前筛选条件没有数据资产。资产内容仍保存在用户自己的电脑/设备端，服务端仅保留索引。
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px] text-[#6B6B73]">
        <span>
          共 {data?.total ?? 0} 条 · 第 {page} / {pages} 页（每页 {size} 条）
          {loading ? " · 加载中…" : ""}
        </span>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => patchParams({ page: String(page - 1) })}
            className="h-8 rounded-lg border border-[#D6D6E0] bg-white px-3 disabled:opacity-40"
          >
            上一页
          </button>
          <button
            type="button"
            disabled={page >= pages}
            onClick={() => patchParams({ page: String(page + 1) })}
            className="h-8 rounded-lg border border-[#D6D6E0] bg-white px-3 disabled:opacity-40"
          >
            下一页
          </button>
        </div>
      </div>

      {data?.summary.top_owners?.length ? (
        <div className="rounded-2xl border border-[#E7E7EC] bg-white p-4">
          <h2 className="text-[14px] font-semibold">空间占用 Top 用户</h2>
          <div className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {data.summary.top_owners.map((o) => (
              <button
                key={String(o.owner_user_id ?? o.owner_name)}
                type="button"
                onClick={() => patchParams({ owner: String(o.owner_user_id ?? o.owner_name ?? ""), page: "1" })}
                className="rounded-xl border border-[#ECECF1] bg-[#FAFAFC] p-3 text-left hover:border-[#C9C9D6]"
              >
                <div className="truncate text-[13px] font-medium">{o.owner_name || o.owner_user_id || "未知"}</div>
                <div className="mt-1 text-[12px] text-[#6B6B73]">{o.bytes_human} · {o.file_count} 个资产</div>
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}