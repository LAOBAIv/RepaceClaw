import Sheet from "./Sheet";
import AvatarControl from "./AvatarControl";
import {
  IconChevronRight,
  IconDevice,
  IconGear,
  IconTask,
} from "./Icons";
import type { DeviceInfo } from "./types";
import type { AvatarActionResult } from "../lib/avatar";

const DIRECT_CHAT_DEVICE_ID = "__direct_chat__";

interface Props {
  account: string;
  plan: string;
  avatarUrl: string;
  avatarSyncKey?: number;
  avatarBusy: "" | "uploading" | "deleting";
  devices: DeviceInfo[];
  currentDeviceId: string;
  devicesNote: string;
  onUploadAvatar: (file: File) => Promise<AvatarActionResult>;
  onDeleteAvatar: () => Promise<AvatarActionResult>;
  onSelectDevice: (id: string) => void;
  onOpenSessions: () => void;
  onOpenSettings: () => void;
  onLogout: () => void;
  onClose: () => void;
}

function deviceSub(d: DeviceInfo): string {
  if (d.kind === "cloud") return d.status === "online" ? "云电脑 · 在线" : "云电脑 · 离线";
  return d.status === "online" ? "在线" : "离线";
}

function osText(os?: string): string {
  if (!os) return "";
  if (os === "windows") return "Windows";
  if (os === "darwin" || os === "macos") return "macOS";
  if (os === "linux") return "Linux";
  return os;
}

/**
 * 面板三「账号」（H5 v2 #accountSheet）：账号区 → 设备区 → 会话 / 设置 → 退出登录。
 * 当前仅单账号，不提供额外的假账号入口。
 * 设备行点击即切设备（沿用现有 activeDeviceId 逻辑）。
 */
export default function AccountSheet({
  account,
  plan,
  avatarUrl,
  avatarSyncKey,
  avatarBusy,
  devices,
  currentDeviceId,
  devicesNote,
  onUploadAvatar,
  onDeleteAvatar,
  onSelectDevice,
  onOpenSessions,
  onOpenSettings,
  onLogout,
  onClose,
}: Props) {
  const isDirectChat = currentDeviceId === DIRECT_CHAT_DEVICE_ID;
  return (
    <Sheet title="账号" onClose={onClose} flush>
      {/* 1. 账号（真实只有本机这一条，不造假账号）：头像可真实上传/删除 */}
      <AvatarControl
        variant="account"
        name={account}
        plan={plan}
        avatarUrl={avatarUrl}
        avatarSyncKey={avatarSyncKey}
        busy={avatarBusy}
        onUpload={onUploadAvatar}
        onDelete={onDeleteAvatar}
      />

      {/* 2. 设备 */}
      <div className="sect">设备</div>
      <button
        className="dev"
        onClick={() => onSelectDevice(DIRECT_CHAT_DEVICE_ID)}
        aria-label="设备 对话"
        data-testid="device-direct-chat"
      >
        <span className="di">
          <IconDevice size={20} />
        </span>
        <span className="st" />
        <span className="dn">
          <b>对话</b>
          <i>与 AI 直连，不使用电脑</i>
        </span>
        {isDirectChat && <span className="pill">当前</span>}
      </button>
      {devices.length === 0 ? (
        <div className="empty" style={{ padding: "6px 16px 12px" }}>
          {devicesNote}
        </div>
      ) : (
        devices.map((d) => (
          <button
            key={d.device_id}
            className="dev"
            onClick={() => onSelectDevice(d.device_id)}
            aria-label={`设备 ${d.display_name}`}
            title={d.device_id}
          >
            <span className="di">
              <IconDevice size={20} />
            </span>
            <span className={`st ${d.status === "online" ? "is-online" : ""}`} />
            <span className="dn">
              <b>{d.display_name}</b>
              <i>
                {osText(d.os) ? `${osText(d.os)} · ` : ""}
                {deviceSub(d)}
              </i>
            </span>
            {!isDirectChat && d.device_id === currentDeviceId && <span className="pill">当前</span>}
          </button>
        ))
      )}
      {devices.length > 0 && devicesNote ? (
        <div className="empty" style={{ padding: "6px 16px 12px" }} role="status">
          {devicesNote}
        </div>
      ) : null}

      {/* 3. 功能入口 */}
      <button className="menu-row" onClick={onOpenSessions} aria-label="会话">
        <span className="mi">
          <IconTask size={20} />
        </span>
        <span className="mt">会话</span>
        <span className="cv">
          <IconChevronRight size={18} />
        </span>
      </button>
      <button className="menu-row" onClick={onOpenSettings} aria-label="设置">
        <span className="mi">
          <IconGear size={20} />
        </span>
        <span className="mt">设置</span>
        <span className="cv">
          <IconChevronRight size={18} />
        </span>
      </button>

      {/* 4. 退出登录（单账号） */}
      <div className="dashed" />
      <button className="logout" onClick={onLogout} aria-label="退出登录">
        退出登录
      </button>
    </Sheet>
  );
}
