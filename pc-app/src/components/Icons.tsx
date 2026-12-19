/**
 * 内联 SVG 图标。基线禁止 emoji 当图标，也禁止外链资源，所以全部手写。
 * 语义固定：对话=气泡、任务=清单、设备=显示器、设置=齿轮。
 */

import type { ReactNode } from "react";

interface IconProps {
  size?: number;
  className?: string;
}

function Stroke({ size = 18, className, children }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export function IconChat(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7A2.5 2.5 0 0 1 17.5 16H9l-5 4z" />
    </Stroke>
  );
}

export function IconTask(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M9 6h11M9 12h11M9 18h11M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2" />
    </Stroke>
  );
}

export function IconDevice(p: IconProps) {
  return (
    <Stroke {...p}>
      <rect x="3" y="4.5" width="18" height="12" rx="2.5" />
      <path d="M8 20h8M12 16.5V20" />
    </Stroke>
  );
}

export function IconGear(p: IconProps) {
  return (
    <Stroke {...p}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 14.5a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z" />
    </Stroke>
  );
}

export function IconChevronRight(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M9.5 6l6 6-6 6" />
    </Stroke>
  );
}

export function IconChevronLeft(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M14.5 6l-6 6 6 6" />
    </Stroke>
  );
}

export function IconChevronDown(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M6 9.5l6 6 6-6" />
    </Stroke>
  );
}

export function IconPlus(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M12 5v14M5 12h14" />
    </Stroke>
  );
}

export function IconCheck(p: IconProps) {
  return (
    <Stroke size={p.size ?? 12} className={p.className}>
      <path d="M4.5 12.5l5 5 10-11" strokeWidth={2.4} />
    </Stroke>
  );
}

export function IconSend(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M12 19V5M6 11l6-6 6 6" strokeWidth={2} />
    </Stroke>
  );
}

export function IconStop(p: IconProps) {
  return (
    <Stroke {...p}>
      <rect x="6.5" y="6.5" width="11" height="11" rx="2" />
    </Stroke>
  );
}

export function IconRetry(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M4 12a8 8 0 1 1 2.6 5.9" />
      <path d="M4 17.5V12h5.5" />
    </Stroke>
  );
}

export function IconFile(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M6 3.5h7l5 5V20a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 20z" />
      <path d="M13 3.5v5h5" />
    </Stroke>
  );
}

export function IconClose(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M6 6l12 12M18 6L6 18" />
    </Stroke>
  );
}

export function IconPanel(p: IconProps) {
  return (
    <Stroke {...p}>
      <rect x="3" y="4.5" width="18" height="15" rx="3" />
      <path d="M15 4.5v15" />
    </Stroke>
  );
}

/** 会话列表开关：矩形 + 竖分隔线（spec v2 §2） */
export function IconSidebar(p: IconProps) {
  return (
    <Stroke {...p}>
      <rect x="3" y="4.5" width="18" height="15" rx="3.5" />
      <path d="M9 5v14" />
    </Stroke>
  );
}

/** 铅笔：新建对话 / 标题可编辑提示（spec v2 §3.1） */
export function IconPencil(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M4 20h4l10.5-10.5a2 2 0 0 0 0-2.8l-1.2-1.2a2 2 0 0 0-2.8 0L4 16z" />
      <path d="M14.5 5.5 18.5 9.5" />
    </Stroke>
  );
}

/** 汉堡：顶栏最左「设备与任务」入口（H5 v2 sheetBtn） */
export function IconMenu(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M4 6h16M4 12h16M4 18h16" strokeWidth={2} />
    </Stroke>
  );
}

/** 更多：横向三点（与移动端 more_horiz 同语义，会话头部右槽） */
export function IconMore(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M6 12h.01M12 12h.01M18 12h.01" strokeWidth={2.6} />
    </Stroke>
  );
}

/** 退出登录：门 + 右箭头（与移动端 Icons.logout 同语义，账号面板最底部） */
export function IconLogout(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M13.5 4.5H7.5A2.5 2.5 0 0 0 5 7v10a2.5 2.5 0 0 0 2.5 2.5h6" />
      <path d="M16.5 8.5 20 12l-3.5 3.5" />
      <path d="M20 12h-9" />
    </Stroke>
  );
}

export function IconExpand(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M9 4H5v4M15 20h4v-4M4 9l5-5M20 15l-5 5" />
    </Stroke>
  );
}

export function IconRestore(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M9 9H5V5M15 15h4v4M20 9h-5V4M4 15h5v5" />
    </Stroke>
  );
}

/** ---- v8.6 新增：左栏入口 / 置顶 / 资料库 图标（全部 24 网格，尺寸由调用方给） ---- */
export function IconGrid(p: IconProps) {
  return (
    <Stroke {...p}>
      <rect x="4" y="4" width="6.4" height="6.4" rx="2" />
      <rect x="13.6" y="4" width="6.4" height="6.4" rx="2" />
      <rect x="4" y="13.6" width="6.4" height="6.4" rx="2" />
      <rect x="13.6" y="13.6" width="6.4" height="6.4" rx="2" />
    </Stroke>
  );
}

export function IconClock(p: IconProps) {
  return (
    <Stroke {...p}>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 7.6V12l3 1.8" />
    </Stroke>
  );
}

export function IconLayers(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M12 3.4l8.2 4.3-8.2 4.3-8.2-4.3z" />
      <path d="M3.8 12.6L12 16.9l8.2-4.3" />
      <path d="M3.8 16.7L12 21l8.2-4.3" />
    </Stroke>
  );
}

export function IconDoc(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M6.5 3.5h7l4 4v13h-11z" />
      <path d="M13.2 3.6v4.1h4" />
    </Stroke>
  );
}

/** 置顶图钉：随手问 */
export function IconPin(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M9.5 4h5l-.8 5.4 2.8 2.6v1.9H7.5v-1.9l2.8-2.6L9.5 4z" />
      <path d="M12 14.4V20" />
    </Stroke>
  );
}

/** 资料库头：筛选 */
export function IconFilter(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M4 8h16M4 16h16" />
      <circle cx="9.5" cy="8" r="2.2" />
      <circle cx="14.5" cy="16" r="2.2" />
    </Stroke>
  );
}

/** 资料库头：新建 */
export function IconPlusSquare(p: IconProps) {
  return (
    <Stroke {...p}>
      <rect x="3.4" y="3.4" width="17.2" height="17.2" rx="5" />
      <path d="M12 8v8M8 12h8" />
    </Stroke>
  );
}

/** 浏览器图标（通用） */
export function IconGlobe(p: IconProps) {
  return (
    <Stroke {...p}>
      <circle cx="12" cy="12" r="8.6" />
      <path d="M3.4 12h17.2" />
      <path d="M12 3.4c2.4 2.3 3.6 5.2 3.6 8.6s-1.2 6.3-3.6 8.6c-2.4-2.3-3.6-5.2-3.6-8.6S9.6 5.7 12 3.4z" />
    </Stroke>
  );
}

/** 查看文件 */
export function IconFolder(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M3.6 7.6c0-1.1.9-2 2-2h3.4l1.9 2.1h7.5c1.1 0 2 .9 2 2v8.7c0 1.1-.9 2-2 2H5.6c-1.1 0-2-.9-2-2V7.6z" />
    </Stroke>
  );
}

/** 新建子会话：虚线方框 + 加号 */
export function IconDashedPlus(p: IconProps) {
  return (
    <Stroke {...p}>
      <rect x="3.6" y="3.6" width="16.8" height="16.8" rx="4.2" strokeDasharray="3.6 3.2" />
      <path d="M12 8.4v7.2M8.4 12h7.2" />
    </Stroke>
  );
}
/** 向上箭头：子会话提升为主会话 */
export function IconArrowUp(p: IconProps) {
  return (
    <Stroke {...p}>
      <path d="M12 19V5" />
      <path d="M6 11l6-6 6 6" />
    </Stroke>
  );
}