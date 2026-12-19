import type { ReactNode } from "react";
import { IconClose } from "./Icons";

interface Props {
  /** 面板标题，同时作为无障碍名（UIA 定位用） */
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** 底部固定区（停止 / 重试） */
  foot?: ReactNode;
  /** true = 底部弹层（选择设备），false = 顶栏下方下拉 */
  bottom?: boolean;
  /** 内容区自定义内边距（账号面板要贴边） */
  flush?: boolean;
}

/**
 * 顶部下拉面板的公共外壳（H5 v2 .topsheet）。
 * 只在打开时渲染：关掉就从 DOM 里摘掉，UIA 树里不会留同名元素。
 */
export default function Sheet({ title, onClose, children, foot, bottom = false, flush = false }: Props) {
  return (
    <section className={`topsheet ${bottom ? "is-bottom" : ""}`} aria-label={title}>
      <div className="ts-head">
        <h2>{title}</h2>
        <button className="icon-btn" data-close onClick={onClose} aria-label={`关闭${title}`}>
          <IconClose size={18} />
        </button>
      </div>
      <div className="ts-body" style={flush ? { padding: 0 } : undefined}>
        {children}
      </div>
      {foot && <div className="ts-foot">{foot}</div>}
    </section>
  );
}
