/** H5 图标：尺寸/线宽照搬「确认版-移动端.html」里的 inline SVG */

export function IcMenu() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
      <path d="M4 7h16M4 12h16M4 17h16" />
    </svg>
  );
}

/** 顶部「会话列表」按钮：圆角方框侧栏轮廓 + 左内侧圆角实心短条，22×22，颜色沿用 currentColor */
export function IcSidebar() {
  return (
    <svg
      className="ic-sidebar"
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3" y="3.5" width="18" height="17" rx="5.5" />
      <rect x="7.2" y="8.2" width="2.8" height="7.6" rx="1.4" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IcNew() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

/** 确认版 269-271 行：顶栏右侧键用的是铅笔（19px / stroke 1.8） */
export function IcPencil() {
  return (
    <svg
      width="19"
      height="19"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z" />
    </svg>
  );
}

export function IcSearch() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#9A9AA3" strokeWidth="2" strokeLinecap="round">
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l4.5 4.5" />
    </svg>
  );
}

export function IcChat() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 12.4c0 3.6-3.6 6.5-8 6.5-1 0-2-.1-2.9-.4L4.4 20l1.2-3.4C4.6 15.4 4 14 4 12.4 4 8.8 7.6 5.9 12 5.9s8 2.9 8 6.5z" />
    </svg>
  );
}

/** 会话行图标（普通会话）：线性对话气泡，16px，颜色由 .drow .ico 控制 */
export function IcBubbleLine() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 12.2c0 3.3-3.6 6-8 6-1 0-2-.1-2.9-.4L4.4 19.8l1.2-3.2C4.6 15.3 4 13.8 4 12.2 4 8.9 7.6 6.2 12 6.2s8 2.7 8 6z" />
    </svg>
  );
}

/** 会话行图标（有子会话）：两层堆叠卡片，表示可展开；16px */
export function IcStack() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="8.6" width="13.2" height="9" rx="2.2" />
      <path d="M7.4 5.4h9.2a3.2 3.2 0 0 1 3.2 3.2v6.4" />
    </svg>
  );
}

export function IcGrid() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <rect x="4" y="4" width="6.4" height="6.4" rx="2" />
      <rect x="13.6" y="4" width="6.4" height="6.4" rx="2" />
      <rect x="4" y="13.6" width="6.4" height="6.4" rx="2" />
      <rect x="13.6" y="13.6" width="6.4" height="6.4" rx="2" />
    </svg>
  );
}

export function IcClock() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <circle cx="12" cy="12" r="8" />
      <path d="M12 7.6V12l3 1.8" />
    </svg>
  );
}

export function IcLayers() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
      <path d="M12 3.4l8.2 4.3-8.2 4.3-8.2-4.3z" />
      <path d="M3.8 12.6L12 16.9l8.2-4.3" />
      <path d="M3.8 16.7L12 21l8.2-4.3" />
    </svg>
  );
}

export function IcDoc() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
      <path d="M6.5 3.5h7l4 4v13h-11z" />
      <path d="M13.2 3.6v4.1h4" />
    </svg>
  );
}

export function IcPin() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9.5 4h5l-.8 5.4 2.8 2.6v1.9H7.5v-1.9l2.8-2.6L9.5 4z" />
      <path d="M12 14.4V20" />
    </svg>
  );
}

export function IcArchive() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3.5" y="4.5" width="17" height="4" rx="1" />
      <path d="M5 8.5v9.6c0 1 .8 1.9 1.9 1.9h10.2c1 0 1.9-.8 1.9-1.9V8.5" />
      <path d="M10 12.2h4" />
    </svg>
  );
}

export function IcTrash() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4.5 6.5h15" />
      <path d="M9.5 6.5V4.8c0-.7.6-1.3 1.3-1.3h2.4c.7 0 1.3.6 1.3 1.3v1.7" />
      <path d="M6.6 6.5l.8 12.2c0 .9.8 1.6 1.7 1.6h5.8c.9 0 1.7-.7 1.7-1.6l.8-12.2" />
      <path d="M10.4 10.2v6.4M13.6 10.2v6.4" />
    </svg>
  );
}

export function IcChevRight({ size = 14, color }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color ?? "#9A9AA3"} strokeWidth="2" strokeLinecap="round">
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

export function IcChevDown({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="#6B6B73" strokeWidth="2" strokeLinecap="round">
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

export function IcSend() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 19V5" />
      <path d="M5 12l7-7 7 7" />
    </svg>
  );
}

export function IcStop() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
      <rect x="5" y="5" width="14" height="14" rx="2.5" />
    </svg>
  );
}

/** 执行（派设备任务）：与「发送」区分开的次要按钮图标 */
export function IcPlay() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M7 5.5v13l11-6.5z" />
    </svg>
  );
}

export function IcRedo() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 11a8 8 0 1 0-2.3 6" />
      <path d="M20 4.5V11h-6.5" />
    </svg>
  );
}

export function IcCopy() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <rect x="8.5" y="8.5" width="11" height="11" rx="2.5" />
      <path d="M5.5 15.5A2.5 2.5 0 0 1 4 13.2V6.5A2.5 2.5 0 0 1 6.5 4h6.7a2.5 2.5 0 0 1 2.3 1.5" />
    </svg>
  );
}

export function IcDownload() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 4v11" />
      <path d="M7.8 11.2L12 15.4l4.2-4.2" />
      <path d="M5 19.5h14" />
    </svg>
  );
}

export function IcShare() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 13.5V19a1.5 1.5 0 0 0 1.5 1.5h13A1.5 1.5 0 0 0 20 19v-5.5" />
      <path d="M12 15V4" />
      <path d="M7.8 8.2L12 4l4.2 4.2" />
    </svg>
  );
}

export function IcEdit() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 20h4L20 8l-4-4L4 16v4z" />
    </svg>
  );
}

export function IcMore() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
      <circle cx="6" cy="12" r="1.5" />
      <circle cx="12" cy="12" r="1.5" />
      <circle cx="18" cy="12" r="1.5" />
    </svg>
  );
}

export function IcClose() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

/* ---------- 全屏设置页（照「确认版-移动端.html」447-524 行的 inline SVG 逐值搬） ---------- */

/** 设置页左上「返回」键：22×22 / stroke 2 的左箭头（原三横线易被误认为侧栏菜单） */
export function IcBack() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#111114" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M15 5l-7 7 7 7" />
    </svg>
  );
}

/** 设置页右上「更多」键：稿件 20×20 三个 r=1.9 圆点 */
export function IcMoreDots() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="#111114">
      <circle cx="5" cy="12" r="1.9" />
      <circle cx="12" cy="12" r="1.9" />
      <circle cx="19" cy="12" r="1.9" />
    </svg>
  );
}

/** 头像右上角加号：18×18 / stroke #6B6B73 / 2 */
export function IcPlusAvatar() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#6B6B73" strokeWidth="2" strokeLinecap="round">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

/** 昵称右侧箭头：14×14 / stroke #9A9AA3 / 2.4 */
export function IcArrowRight() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#9A9AA3" strokeWidth="2.4" strokeLinecap="round">
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

export function IcStarFill() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="#fff">
      <path d="M12 2l2.4 6.2L21 10l-5.2 4 1.6 7-5.4-3.6L6.6 21 8.2 14 3 10l6.6-1.8z" />
    </svg>
  );
}

export function IcClockFill() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3.5 2" />
    </svg>
  );
}

export function IcSpeaker() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="#fff">
      <path d="M4 9h3l4-4v14l-4-4H4z" />
      <path d="M15 8.5a5 5 0 0 1 0 7" stroke="#fff" strokeWidth="1.8" fill="none" strokeLinecap="round" />
    </svg>
  );
}

export function IcPuzzle() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="#fff">
      <path d="M12 3a4 4 0 0 1 4 4v1a4 4 0 0 1 0 8v1a4 4 0 1 1-8 0v-1a4 4 0 0 1 0-8V7a4 4 0 0 1 4-4z" />
    </svg>
  );
}

export function IcBell() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="#fff">
      <path d="M12 3a5 5 0 0 1 5 5v4l1.5 3h-13L7 12V8a5 5 0 0 1 5-5z" />
      <path d="M10 19a2 2 0 0 0 4 0" fill="#fff" />
    </svg>
  );
}

export function IcBubble() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="#fff">
      <path d="M4 5h16v11H9l-5 4z" />
    </svg>
  );
}

/** 模型胶囊图标（模型切换为网页/H5 既有功能，不在确认版稿件内，用中性四角星） */
export function IcModel() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#6B6B73" strokeWidth="1.8" strokeLinejoin="round">
      <path d="M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z" />
    </svg>
  );
}

export function IcCheck() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#111114" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 13l4 4 10-10" />
    </svg>
  );
}

/** 执行控制参考界面入口：显示器 + 播放三角 */
export function IcDeploy() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3.2" y="4.5" width="17.6" height="12" rx="2.4" />
      <path d="M8.5 20h7M12 16.5V20" />
      <path d="M10.4 8.4l3.8 2.1-3.8 2.1z" fill="currentColor" stroke="none" />
    </svg>
  );
}
