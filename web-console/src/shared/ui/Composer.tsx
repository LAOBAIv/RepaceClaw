import { useState, type KeyboardEvent } from "react";
import { useApp } from "../store";

/** 输入区：运行中把发送键换成停止键 */
export function Composer({ placeholder }: { placeholder?: string }) {
  const activeId = useApp((s) => s.activeId);
  const live = useApp((s) => s.live);
  const devices = useApp((s) => s.devices);
  const deviceId = useApp((s) => s.deviceId);
  const send = useApp((s) => s.send);
  const stop = useApp((s) => s.stop);

  const [text, setText] = useState("");

  const running =
    !!live && live.sessionId === activeId && (live.phase === "running" || live.phase === "connecting");
  const device = devices.find((d) => d.device_id === deviceId);

  async function submit() {
    const value = text.trim();
    if (!value || !activeId || running) return;
    setText("");
    await send(value);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  }

  return (
    <div className="composer">
      <div className="composer-box">
        <textarea
          data-testid="composer-input"
          value={text}
          rows={1}
          placeholder={placeholder ?? "输入指令，Enter 发送，Shift+Enter 换行"}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          disabled={!activeId}
        />
        {running ? (
          <button type="button" className="btn-stop" data-testid="composer-stop" onClick={() => void stop()}>
            停止
          </button>
        ) : (
          <button
            type="button"
            className="btn-send"
            data-testid="composer-send"
            disabled={!text.trim() || !activeId}
            onClick={() => void submit()}
          >
            发送
          </button>
        )}
      </div>
      <div className="composer-meta">
        <span>{device ? `发送到 ${device.display_name}` : "未选择设备"}</span>
        <span className="dot-sep">·</span>
        <span>{running ? "任务执行中" : "就绪"}</span>
      </div>
    </div>
  );
}
