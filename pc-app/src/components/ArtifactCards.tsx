import type { ArtifactView } from "./types";

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "未知大小";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(at: number): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}月${d.getDate()}日 ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function FileIcon({ state }: { state: ArtifactView["state"] }) {
  const stroke = state === "missing" ? "var(--danger)" : state === "online" || state === "cloud" ? "currentColor" : "var(--text3)";
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={stroke} strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
      {state === "online" && <path d="M12 11v6m0 0-2.5-2.5M12 17l2.5-2.5" />}
      {state === "cloud" && <path d="M8.5 15.5h7a2.5 2.5 0 0 0 .3-4.98 4 4 0 0 0-7.6-1.02 2.8 2.8 0 0 0 .3 6z" />}
      {state === "offline" && <path d="M8 12h8" />}
      {state === "missing" && <path d="M9 9l6 6m0-6-6 6" />}
    </svg>
  );
}

interface Props {
  artifacts: ArtifactView[];
  onDownload: (a: ArtifactView) => void;
  onUploadCloud: (a: ArtifactView) => void;
}

const STATE_LABEL: Record<ArtifactView["state"], string> = {
  online: "可下载",
  offline: "设备离线",
  missing: "不可用",
  cloud: "已存云端",
};

const STATE_SUB: Record<ArtifactView["state"], string> = {
  online: "点击下载 · 文件由来源电脑直传，不经过云端",
  offline: "文件所在电脑已离线",
  missing: "文件已不存在，无法下载",
  cloud: "已存云端 · 任意端可取",
};

export default function ArtifactCards({ artifacts, onDownload, onUploadCloud }: Props) {
  if (!artifacts.length) return null;
  return (
    <section className="artifact-section" data-testid="artifact-section" aria-label="产物">
      <div className="artifact-section-title">
        <span>产物</span>
        <span className="artifact-section-hint">默认只保存在来源电脑，点击才下载；不会自动上传云端</span>
      </div>
      {artifacts.map((a) => {
        const state = a.state;
        return (
          <div
            key={a.id}
            className={`artifact-card is-${state}${a.uploading ? " is-uploading" : ""}`}
            data-testid="artifact-card"
            data-artifact-id={a.id}
            data-state={state}
            role="button"
            tabIndex={0}
            aria-label={`产物 ${a.name}，${STATE_SUB[state]}，来自电脑 ${a.deviceLabel}`}
            onClick={() => onDownload(a)}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onDownload(a);
              }
            }}
          >
            <span className="artifact-icon" aria-hidden="true">
              <FileIcon state={state} />
            </span>
            <span className="artifact-body">
              <span className="artifact-name" title={a.name}>
                {a.name}
              </span>
              <span className="artifact-sub" data-testid="artifact-sub">
                {STATE_SUB[state]}
              </span>
              <span className="artifact-meta" data-testid="artifact-meta">
                来自电脑 {a.deviceLabel} · {formatBytes(a.size)} · {formatTime(a.at)}
              </span>
            </span>
            <span className="artifact-side">
              <span className={`artifact-badge badge-${state}`} data-testid="artifact-badge">
                {STATE_LABEL[state]}
              </span>
              {state === "online" && (
                <button
                  type="button"
                  className="artifact-cloud-btn"
                  data-testid="artifact-upload-cloud"
                  disabled={a.uploading}
                  title="手动上传到云端资料库（仅点击后上传一次；不点就只留在本机）"
                  onClick={(e) => {
                    e.stopPropagation();
                    onUploadCloud(a);
                  }}
                >
                  {a.uploading ? "上传中…" : "上传到云端"}
                </button>
              )}
            </span>
          </div>
        );
      })}
    </section>
  );
}