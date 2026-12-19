import { IconDashedPlus, IconFilter, IconFolder, IconLayers, IconPlusSquare } from "./Icons";

export type LibraryKind = "筛选" | "新建" | "查看文件" | "技能插件" | "新建子会话";

interface Props {
  onAction: (kind: LibraryKind) => void;
}

const ITEMS: { kind: LibraryKind; label: string; icon: (p: { size?: number }) => JSX.Element }[] = [
  { kind: "查看文件", label: "查看文件", icon: IconFolder },
  { kind: "技能插件", label: "技能插件", icon: IconLayers },
  { kind: "新建子会话", label: "新建子会话", icon: IconDashedPlus },
];

/**
 * 右栏（v8.6）资料库：标题 + 灰底筛选键 + 新建键，下面三条快捷入口
 * （图标 + 文字 + 1px 细分隔线，无卡片边框）。底部不放停止/重试：
 * 停止由发送键承担、重试挂在每条回复下面。
 */
export default function LibraryRail({ onAction }: Props) {
  return (
    <>
      <div className="pane-h rhead">
        <span className="rt">文件</span>
        <button className="rb gray" title="筛选" aria-label="筛选" onClick={() => onAction("筛选")}>
          <IconFilter size={18} />
        </button>
        <button className="rb" title="新建" aria-label="新建" onClick={() => onAction("新建")}>
          <IconPlusSquare size={21} />
        </button>
      </div>

      <div className="rlist">
        {ITEMS.map((it) => {
          const Icon = it.icon;
          return (
            <button key={it.kind} className="ritem" onClick={() => onAction(it.kind)} aria-label={it.label}>
              <Icon size={20} />
              <span>{it.label}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}
