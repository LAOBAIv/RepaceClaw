import { useParams } from "react-router-dom";
import { C } from "./ui";

const LABELS: Record<string, string> = {
  devices: "设备与任务",
  data: "数据与知识",
  models: "模型与额度",
  deploy: "部署中心"
};

export default function PlaceholderPage() {
  const { key } = useParams<{ key: string }>();
  const label = (key && LABELS[key]) || key || "未知分组";

  return (
    <div className={C.stack}>
      <div className="admin-page-head">
        <h1 className={C.h1}>{label}</h1>
        <p className={C.sub}>这个分组还没有可展示的内容。</p>
      </div>
      <div className="rounded-xl border border-dashed border-[#D6D6E0] bg-white px-6 py-12 text-center">
        <div className="text-[14px] font-medium text-[#111114]">暂无内容</div>
        <p className="mt-1 text-[12.5px] text-[#6B6B73]">接入后在这里展示。</p>
      </div>
    </div>
  );
}
