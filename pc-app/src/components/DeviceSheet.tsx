import Sheet from "./Sheet";
import { IconCheck, IconDevice } from "./Icons";
import type { DeviceInfo } from "./types";

const DIRECT_CHAT_DEVICE_ID = "__direct_chat__";

interface Props {
  devices: DeviceInfo[];
  currentDeviceId: string;
  devicesNote: string;
  onSelect: (id: string) => void;
  onClose: () => void;
}

function osText(os?: string): string {
  if (!os) return "";
  if (os === "windows") return "Windows";
  if (os === "darwin" || os === "macos") return "macOS";
  if (os === "linux") return "Linux";
  return os;
}

/**
 * 底部弹层「选择设备」：输入区设备 chip 拉起，选完即切设备。
 * 行高 40 / 圆角 10 / 选中浅灰底 + 右勾选；数据全部来自真实设备列表。
 */
export default function DeviceSheet({ devices, currentDeviceId, devicesNote, onSelect, onClose }: Props) {
  const isDirectChat = currentDeviceId === DIRECT_CHAT_DEVICE_ID;
  return (
    <Sheet title="选择设备" onClose={onClose} bottom flush>
      <div className="sel-group">选择设备</div>
      <button
        className={`dev${isDirectChat ? " is-selected" : ""}`}
        onClick={() => onSelect(DIRECT_CHAT_DEVICE_ID)}
        aria-label="选择 对话"
        data-testid="device-direct-chat"
        aria-pressed={isDirectChat}
      >
        <span className="di">
          <IconDevice size={16} />
        </span>
        <span className="st" />
        <span className="dn">
          <b>对话</b>
          <i>与 AI 直连，不使用电脑</i>
        </span>
        {isDirectChat ? (
          <span className="dev-check" aria-hidden="true">
            <IconCheck size={16} />
          </span>
        ) : null}
      </button>
      <div className="sel-group">电脑设备</div>
      {devices.length === 0 ? (
        <div className="empty dev-empty">{devicesNote}</div>
      ) : (
        devices.map((d) => {
          const selected = !isDirectChat && d.device_id === currentDeviceId;
          return (
            <button
              key={d.device_id}
              className={`dev${selected ? " is-selected" : ""}`}
              onClick={() => onSelect(d.device_id)}
              aria-label={`选择 ${d.display_name}`}
              aria-pressed={selected}
              title={d.device_id}
            >
              <span className="di">
                <IconDevice size={16} />
              </span>
              <span className={`st ${d.status === "online" ? "is-online" : ""}`} />
              <span className="dn">
                <b>{d.display_name}</b>
                <i>
                  {osText(d.os) ? `${osText(d.os)} · ` : ""}
                  {d.status === "online" ? "在线" : "离线"}
                </i>
              </span>
              {selected ? (
                <span className="dev-check" aria-hidden="true">
                  <IconCheck size={16} />
                </span>
              ) : d.status !== "online" ? (
                <span className="pill is-gray">离线</span>
              ) : null}
            </button>
          );
        })
      )}
      {devices.length > 0 && devicesNote ? (
        <div className="empty dev-empty" role="status">{devicesNote}</div>
      ) : null}
      <div className="dev-foot-note">在线设备可直接接收任务，离线设备会排队等待</div>
    </Sheet>
  );
}