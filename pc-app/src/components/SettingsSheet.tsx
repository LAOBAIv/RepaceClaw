import AvatarControl from "./AvatarControl";
import { IconClose } from "./Icons";
import type { LogEntry } from "./types";
import type { AvatarActionResult } from "../lib/avatar";

interface Props {
  open: boolean;
  tauri: boolean;
  account: string;
  plan: string;
  avatarUrl: string;
  avatarSyncKey?: number;
  avatarBusy: "" | "uploading" | "deleting";
  host: string;
  deviceId: string;
  identityFile: string;
  registeredAt: string;
  connText: string;
  hbAck: string;
  autostart: boolean | null;
  username: string;
  password: string;
  busy: string;
  canConnect: boolean;
  canDisconnect: boolean;
  logs: LogEntry[];
  onUploadAvatar: (file: File) => Promise<AvatarActionResult>;
  onDeleteAvatar: () => Promise<AvatarActionResult>;
  onUsername: (v: string) => void;
  onPassword: (v: string) => void;
  onLoginRegister: () => void;
  onConnect: () => void;
  onReconnect: () => void;
  onDisconnect: () => void;
  onToggleAutostart: () => void;
  onResetIdentity: () => void;
  onCopyLogs: () => void;
  onClearLogs: () => void;
  onClose: () => void;
}

/**
 * 「设置」入口。把原来散在顶栏和卡片里的运维动作（登录注册、连接、开机自启、
 * 运行日志）收进一个浮层，功能一个都没删，只是换了位置。
 */
export default function SettingsSheet(p: Props) {
  if (!p.open) return null;
  const busyText = p.busy === "login" ? "登录中…" : p.busy === "register" ? "注册中…" : "登录并注册本机";

  return (
    <div className="sheet-mask" onClick={p.onClose} role="presentation">
      <div className="sheet" role="dialog" aria-label="设置" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <h2>设置</h2>
          <button className="icon-btn" onClick={p.onClose} aria-label="关闭设置">
            <IconClose size={16} />
          </button>
        </div>

        <div className="sheet-body">
          {!p.tauri && (
            <div className="hint-strong">
              当前是浏览器预览（npm run dev，未在 Tauri 内运行）：本地身份、命令执行、开机自启不可用，设备列表仍从服务端实时读取。
            </div>
          )}

          <section className="sheet-block">
            <h3>账号</h3>
            <AvatarControl
              variant="settings"
              name={p.account}
              plan={p.plan}
              avatarUrl={p.avatarUrl}
              avatarSyncKey={p.avatarSyncKey}
              busy={p.avatarBusy}
              onUpload={p.onUploadAvatar}
              onDelete={p.onDeleteAvatar}
            />
            <dl className="kv">
              <dt>账号</dt>
              <dd>
                {p.account} · {p.plan}
              </dd>
              <dt>本地身份</dt>
              <dd className="mono">{p.deviceId || "（未注册）"}</dd>
              <dt>注册时间</dt>
              <dd className="mono">{p.registeredAt || "—"}</dd>
            </dl>
            <div className="form-row" style={{ marginTop: 12 }}>
              <label className="field">
                用户名
                <input value={p.username} onChange={(e) => p.onUsername(e.target.value)} autoComplete="off" />
              </label>
              <label className="field">
                密码
                <input
                  type="password"
                  value={p.password}
                  onChange={(e) => p.onPassword(e.target.value)}
                  autoComplete="off"
                />
              </label>
            </div>
            <div className="btn-row">
              <button className="btn btn-sm btn-primary" onClick={p.onLoginRegister} disabled={p.busy !== ""}>
                {busyText}
              </button>
              <button className="btn btn-sm" onClick={p.onResetIdentity} disabled={!p.deviceId}>
                清除身份
              </button>
            </div>
          </section>

          <section className="sheet-block">
            <h3>设备</h3>
            <dl className="kv">
              <dt>主机名</dt>
              <dd>{p.host || "—"}</dd>
              <dt>连接状态</dt>
              <dd>{p.connText}</dd>
              <dt>心跳回执</dt>
              <dd className="mono">{p.hbAck || "—"}</dd>
              <dt>身份文件</dt>
              <dd className="mono">{p.identityFile || "—"}</dd>
            </dl>
            <div className="btn-row">
              <button className="btn btn-sm" onClick={p.onConnect} disabled={!p.canConnect}>
                连接
              </button>
              <button className="btn btn-sm" onClick={p.onReconnect} disabled={!p.deviceId}>
                手动重连
              </button>
              <button className="btn btn-sm" onClick={p.onDisconnect} disabled={!p.canDisconnect}>
                断开
              </button>
              <button className="btn btn-sm" onClick={p.onToggleAutostart}>
                开机自启：{p.autostart === null ? "不可用" : p.autostart ? "开" : "关"}
              </button>
            </div>
          </section>

          <section className="sheet-block">
            <h3>运行日志</h3>
            <div className="log-box">
              {p.logs.length === 0 && <div className="log-line"><span className="log-msg">暂无日志</span></div>}
              {p.logs.map((l) => (
                <div key={l.id} className={`log-line log-${l.level}`}>
                  <span className="log-time">{l.at}</span>
                  <span className="log-msg">{l.message}</span>
                </div>
              ))}
            </div>
            <div className="btn-row">
              <button className="btn btn-sm" onClick={p.onCopyLogs} disabled={p.logs.length === 0}>
                复制
              </button>
              <button className="btn btn-sm" onClick={p.onClearLogs} disabled={p.logs.length === 0}>
                清空
              </button>
            </div>
            <div className="hint">日志同时写入应用数据目录下的日志文件。</div>
          </section>
        </div>
      </div>
    </div>
  );
}
