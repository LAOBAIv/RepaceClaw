import { useEffect, useState } from "react";
import { api, type AdminCatalog } from "../api/client";
import { C } from "./ui";

export default function CatalogPage() {
  const [data, setData] = useState<AdminCatalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api
      .adminCatalog()
      .then(setData)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, []);

  return (
    <div className="space-y-5">
      <div className="admin-page-head">
        <h1 className={C.h1}>能力目录</h1>
        <p className={C.sub}>
          只读盘点当前平台内置技能与插件（连接器）；系统级连接器不对普通用户渲染，管理员在此查看标识与状态。
        </p>
      </div>
      {error ? <div className="rounded-xl border border-[#F3C4C4] bg-[#FFF7F7] px-4 py-3 text-[13px] text-[#B42318]">{error}</div> : null}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-xl border border-[#E7E7EC] bg-white p-3.5">
          <div className="text-[12px] text-[#6B6B73]">内置技能</div>
          <div className="mt-1 text-[21px] font-semibold">{data?.summary.skills_total ?? "-"}</div>
        </div>
        <div className="rounded-xl border border-[#E7E7EC] bg-white p-3.5">
          <div className="text-[12px] text-[#6B6B73]">已启用技能</div>
          <div className="mt-1 text-[21px] font-semibold">{data?.summary.skills_enabled ?? "-"}</div>
        </div>
        <div className="rounded-xl border border-[#E7E7EC] bg-white p-3.5">
          <div className="text-[12px] text-[#6B6B73]">连接器总数</div>
          <div className="mt-1 text-[21px] font-semibold">{data?.summary.connectors_total ?? "-"}</div>
        </div>
        <div className="rounded-xl border border-[#E7E7EC] bg-white p-3.5">
          <div className="text-[12px] text-[#6B6B73]">系统级连接器</div>
          <div className="mt-1 text-[21px] font-semibold">{data?.summary.connectors_system ?? "-"}</div>
        </div>
      </div>

      <section>
        <h2 className="mb-2 text-[15px] font-semibold">技能（平台内置 / 按账号安装）</h2>
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {(data?.skills ?? []).map((s) => (
            <div key={s.id} className="rounded-2xl border border-[#E7E7EC] bg-white p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="font-semibold text-[#111114]">{s.name || s.id}</div>
                <span className={`rounded-full px-2 py-0.5 text-[11px] ${s.enabled ? "bg-[#E6F4E5] text-[#2F6B2F]" : "bg-[#F1F1F5] text-[#6B6B73]"}`}>
                  {s.enabled ? "已启用" : "已停用"}
                </span>
              </div>
              <p className="mt-1.5 text-[12.5px] text-[#6B6B73]">{s.description || "暂无描述"}</p>
              <div className="mt-2 font-mono text-[10.5px] text-[#9A9AA3]">
                {s.source} · v{s.version || "-"} · {s.id}
              </div>
            </div>
          ))}
          {loading ? <div className="text-[13px] text-[#6B6B73]">加载中…</div> : null}
        </div>
      </section>

      <section>
        <h2 className="mb-2 text-[15px] font-semibold">连接器（插件）</h2>
        <div className="overflow-x-auto rounded-2xl border border-[#E7E7EC] bg-white">
          <table className="w-full text-left text-[12.5px]">
            <thead className="bg-[#F7F7FA] text-[#6B6B73]">
              <tr>
                <th className="px-3 py-2.5 font-medium">名称</th>
                <th className="px-3 py-2.5 font-medium">标识</th>
                <th className="px-3 py-2.5 font-medium">类型</th>
                <th className="px-3 py-2.5 font-medium">状态</th>
                <th className="px-3 py-2.5 font-medium">级别</th>
                <th className="px-3 py-2.5 font-medium">说明</th>
              </tr>
            </thead>
            <tbody>
              {(data?.connectors ?? []).map((c) => (
                <tr key={c.id} className="border-t border-[#F0F0F4]">
                  <td className="px-3 py-2.5 font-medium">{c.name}</td>
                  <td className="px-3 py-2.5 font-mono text-[11px] text-[#6B6B73]">{c.id}</td>
                  <td className="px-3 py-2.5">{c.kind}</td>
                  <td className="px-3 py-2.5">{c.status}</td>
                  <td className="px-3 py-2.5">
                    {c.is_system ? (
                      <span className="rounded-full bg-[#FDF0D5] px-2 py-0.5 text-[11px] text-[#9A6700]">系统级 · 不对用户展示</span>
                    ) : (
                      <span className="rounded-full bg-[#E6F4E5] px-2 py-0.5 text-[11px] text-[#2F6B2F]">业务插件</span>
                    )}
                  </td>
                  <td className="max-w-[360px] truncate px-3 py-2.5 text-[#6B6B73]">{c.desc || (c.built_in ? "内置企业微信插件" : "-")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}