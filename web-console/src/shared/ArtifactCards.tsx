import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "./api";
import type { ArtifactInfo } from "./types";
import { scrubLocalPaths } from "./markdown";
import "./artifact-cards.css";

export type ArtifactDisplayState = "downloadable" | "offline" | "unavailable";

interface CardNotice {
  kind: "info" | "error" | "ok";
  text: string;
}

function artifactKey(a: ArtifactInfo): string {
  return `${a.data_id}:${a.version ?? 1}`;
}

function cleanFilename(name: string | null | undefined, fallback = "产物文件"): string {
  const scrubbed = scrubLocalPaths(String(name ?? "")).trim();
  const base = scrubbed.split(/[\\/]/).pop() ?? "";
  const safe = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return safe || fallback;
}

function formatBytes(item: ArtifactInfo): string {
  const raw = item.size ?? item.size_bytes ?? 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return "大小未知";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function sourceLabelOf(item: ArtifactInfo): string {
  const raw =
    item.source_label ||
    item.holder_device_name ||
    item.device_name ||
    item.holders?.find((holder) => holder.source)?.device_name ||
    item.holders?.[0]?.device_name ||
    "";
  const cleaned = scrubLocalPaths(String(raw)).trim();
  if (!cleaned) return "来源电脑未知";
  return /^来自电脑/.test(cleaned) ? cleaned : `来自电脑 ${cleaned}`;
}

function baseDisplayState(item: ArtifactInfo): ArtifactDisplayState {
  const raw = String(item.state ?? "").toLowerCase();
  if (
    item.available === false ||
    item.missing === true ||
    raw === "unavailable" ||
    raw === "missing" ||
    raw === "deleted" ||
    raw === "error"
  ) {
    return "unavailable";
  }
  if (raw === "uploaded") return "downloadable";
  if (raw === "device_only" || raw === "") {
    const holders = Array.isArray(item.holders) ? item.holders : [];
    const anyOnline =
      holders.some((holder) => holder.online) ||
      item.holder_online === true ||
      item.device_online === true;
    if (item.downloadable === true || anyOnline) return "downloadable";
    const hasSource =
      holders.length > 0 ||
      Boolean(item.device_id || item.device_name || item.holder_device_id || item.holder_device_name);
    return hasSource ? "offline" : "unavailable";
  }
  return item.downloadable ? "downloadable" : "unavailable";
}

function effectiveDisplayState(item: ArtifactInfo, override?: ArtifactDisplayState): ArtifactDisplayState {
  const base = baseDisplayState(item);
  if (override === "unavailable") return "unavailable";
  if (override === "offline") return base === "downloadable" ? "downloadable" : "offline";
  if (override === "downloadable") return base === "unavailable" ? "unavailable" : "downloadable";
  return base;
}

function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.detail || `HTTP ${err.status}`;
  if (err instanceof Error) return err.message;
  return "未知错误";
}

function classifyError(err: unknown): "offline" | "unavailable" | null {
  if (err instanceof ApiError) {
    const code = (err.code || "").toLowerCase();
    if (code === "device_offline") return "offline";
    if (
      code === "artifact_missing" ||
      code === "file_not_found" ||
      code === "artifact_storage_missing" ||
      code === "artifact_not_found"
    ) {
      return "unavailable";
    }
    if (err.status === 409 && /离线|offline/i.test(err.detail || "")) return "offline";
    if (err.status === 404 || err.status === 410) return "unavailable";
  }
  return null;
}

function saveBlobToDisk(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

const OFFLINE_EXPLANATION =
  "文件所在电脑已离线，无法下载。文件仍保存在来源电脑上，设备上线后可下载；系统不会排队，也不会自动补传。";
const UNAVAILABLE_EXPLANATION =
  "该产物当前不可用：来源文件不存在或无法读取。系统不会自动重试或补传。";

/**
 * 会话产物卡片（Web / H5 共用）
 * - 三态：可下载 / 设备离线 / 不可用
 * - 只展示文件名、来源设备、大小；不展示任何本机绝对路径
 * - 默认留在设备，不自动上传；仅点击「上传到云端」才调用上传接口
 * - 设备离线时只提示说明，不发假进度、不排队、不自动补传
 */
export function ArtifactCards({ sessionId }: { sessionId: string | null }) {
  const [items, setItems] = useState<ArtifactInfo[]>([]);
  const [overrides, setOverrides] = useState<Record<string, ArtifactDisplayState>>({});
  const [notices, setNotices] = useState<Record<string, CardNotice>>({});
  const [busy, setBusy] = useState<Record<string, "download" | "upload" | undefined>>({});
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadSeq = useRef(0);

  const bypassRef = useRef<Record<string, number>>({});

  const load = useCallback(
    async (silent = false) => {
      const sid = sessionId;
      if (!sid) {
        setItems([]);
        return;
      }
      const seq = ++loadSeq.current;
      if (!silent) setLoading(true);
      try {
        const res = await api.listSessionArtifacts(sid);
        if (seq !== loadSeq.current) return;
        setItems(Array.isArray(res?.items) ? res.items : []);
        setLoadError(null);
        setOverrides((prev) => {
          // 设备重新上线后清掉旧的离线覆盖；已确认不可用的覆盖保留到刷新仍能对上
          const next: Record<string, ArtifactDisplayState> = {};
          for (const [key, value] of Object.entries(prev)) {
            const item = (res?.items ?? []).find((row) => artifactKey(row) === key);
            if (!item) continue;
            const base = baseDisplayState(item);
            if (value === "offline" && base === "downloadable") continue;
            if (value === "unavailable" && base === "downloadable") {
              const hits = bypassRef.current[key] ?? 0;
              if (hits <= 0) continue;
            }
            next[key] = value;
          }
          return next;
        });
      } catch (err) {
        if (seq !== loadSeq.current) return;
        if (err instanceof ApiError && err.status === 404) {
          // 服务端产物接口尚未部署时不打扰现有页面（老环境降级为空）
          setItems([]);
          setLoadError(null);
        } else if (!silent) {
          setLoadError(`产物列表加载失败：${errorMessage(err)}`);
        }
      } finally {
        if (seq === loadSeq.current) setLoading(false);
      }
    },
    [sessionId]
  );

  useEffect(() => {
    setItems([]);
    setOverrides({});
    setNotices({});
    setBusy({});
    setLoadError(null);
    bypassRef.current = {};
    if (!sessionId) return;
    void load(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") void load(true);
    }, 15000);
    const onFocus = () => void load(true);
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      loadSeq.current += 1;
    };
  }, [sessionId, load]);

  const setNotice = (key: string, kind: CardNotice["kind"], text: string) => {
    setNotices((prev) => ({ ...prev, [key]: { kind, text } }));
  };

  const setOverride = (key: string, state: ArtifactDisplayState | undefined) => {
    setOverrides((prev) => {
      const next = { ...prev };
      if (state) next[key] = state;
      else delete next[key];
      return next;
    });
  };

  const applyServerItem = (updated: ArtifactInfo) => {
    const key = artifactKey(updated);
    setItems((prev) => {
      const exists = prev.some((row) => artifactKey(row) === key);
      if (!exists) return [...prev, updated];
      return prev.map((row) => (artifactKey(row) === key ? { ...row, ...updated } : row));
    });
    setOverride(key, undefined);
    delete bypassRef.current[key];
  };

  const markRuntimeState = (item: ArtifactInfo, state: "offline" | "unavailable") => {
    const key = artifactKey(item);
    setOverride(key, state);
    if (state === "unavailable") bypassRef.current[key] = (bypassRef.current[key] ?? 0) + 1;
    setItems((prev) =>
      prev.map((row) => {
        if (artifactKey(row) !== key) return row;
        if (state === "offline") {
          return {
            ...row,
            holder_online: false,
            device_online: false,
            downloadable: false,
            holders: Array.isArray(row.holders)
              ? row.holders.map((holder) => ({ ...holder, online: false }))
              : row.holders
          };
        }
        return { ...row, available: false, downloadable: false };
      })
    );
  };

  const handleDownload = async (item: ArtifactInfo) => {
    const key = artifactKey(item);
    const state = effectiveDisplayState(item, overrides[key]);
    if (state === "offline") {
      setNotice(key, "info", OFFLINE_EXPLANATION);
      return;
    }
    if (state === "unavailable") {
      setNotice(key, "info", UNAVAILABLE_EXPLANATION);
      return;
    }
    if (busy[key]) return;
    setBusy((prev) => ({ ...prev, [key]: "download" }));
    setNotices((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    try {
      const res = await api.downloadArtifact(item.data_id, item.version ?? 1);
      const name = cleanFilename(item.filename || res.filename, "产物文件");
      saveBlobToDisk(res.blob, name);
      setNotice(key, "ok", `已开始下载：${name}`);
    } catch (err) {
      const kind = classifyError(err);
      if (kind === "offline") {
        markRuntimeState(item, "offline");
        setNotice(key, "info", OFFLINE_EXPLANATION);
      } else if (kind === "unavailable") {
        markRuntimeState(item, "unavailable");
        setNotice(key, "info", UNAVAILABLE_EXPLANATION);
      } else {
        setNotice(key, "error", `下载失败：${errorMessage(err)}`);
      }
    } finally {
      setBusy((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const handleUpload = async (item: ArtifactInfo) => {
    const key = artifactKey(item);
    const state = effectiveDisplayState(item, overrides[key]);
    if (state !== "downloadable") {
      setNotice(key, "info", state === "offline" ? OFFLINE_EXPLANATION : UNAVAILABLE_EXPLANATION);
      return;
    }
    if (busy[key]) return;
    setBusy((prev) => ({ ...prev, [key]: "upload" }));
    setNotices((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    try {
      // 用户点击后才从设备取真实字节，再上传到云端；不在后台自动上传
      const source = await api.downloadArtifact(item.data_id, item.version ?? 1);
      const name = cleanFilename(item.filename || source.filename, "产物文件");
      const uploaded = await api.uploadArtifact(item.data_id, item.version ?? 1, source.blob, name);
      applyServerItem({ ...item, ...uploaded });
      setNotice(key, "ok", "已存云端，四端可取。");
    } catch (err) {
      const kind = classifyError(err);
      if (kind === "offline") {
        markRuntimeState(item, "offline");
        setNotice(key, "info", OFFLINE_EXPLANATION);
      } else if (kind === "unavailable") {
        markRuntimeState(item, "unavailable");
        setNotice(key, "info", UNAVAILABLE_EXPLANATION);
      } else {
        setNotice(key, "error", `上传到云端失败：${errorMessage(err)}`);
      }
    } finally {
      setBusy((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const rendered = useMemo(
    () =>
      items.map((item) => {
        const key = artifactKey(item);
        const state = effectiveDisplayState(item, overrides[key]);
        const cloudSaved = String(item.state ?? "").toLowerCase() === "uploaded";
        const filename = cleanFilename(item.filename, `产物-${item.data_id}`);
        const source = sourceLabelOf(item);
        const size = formatBytes(item);
        const busyKind = busy[key];
        const notice = notices[key];
        return { item, key, state, cloudSaved, filename, source, size, busyKind, notice };
      }),
    [items, overrides, busy, notices]
  );

  if (!rendered.length && !loadError) return null;

  return (
    <section className="artifacts" aria-label="本会话产物" data-testid="session-artifacts">
      <div className="artifacts-head">
        <div className="artifacts-heading">
          <span className="artifacts-title">本会话产物</span>
          <span className="artifacts-count">{items.length}</span>
        </div>
        <button
          type="button"
          className="artifacts-refresh"
          data-testid="artifact-refresh"
          onClick={() => void load(false)}
          disabled={loading}
        >
          {loading ? "刷新中…" : "刷新"}
        </button>
      </div>
      <div className="artifacts-note">默认留在设备，服务器不存内容；需要时手动点击「上传到云端」。</div>

      {loadError && (
        <div className="artifacts-error" role="alert">
          {loadError}
          <button type="button" onClick={() => void load(false)}>
            重试
          </button>
        </div>
      )}

      <div className="artifact-list">
        {rendered.map(({ item, key, state, cloudSaved, filename, source, size, busyKind, notice }) => {
          const offline = state === "offline";
          const unavailable = state === "unavailable";
          const canUpload = state === "downloadable" && !cloudSaved;
          const badge = offline ? "设备离线" : unavailable ? "不可用" : cloudSaved ? "已存云端" : "可下载";
          const stateDetail = offline
            ? "文件所在电脑已离线"
            : unavailable
              ? "来源文件不存在或无法读取"
              : cloudSaved
                ? "可下载 · 四端可取"
                : "设备在线 · 可下载";
          return (
            <article
              key={key}
              className={`artifact-card is-${state}${cloudSaved ? " is-cloud" : ""}`}
              data-testid="artifact-card"
              data-artifact-id={item.data_id}
              data-artifact-state={state}
              data-artifact-raw-state={item.state ?? ""}
              data-artifact-cloud={cloudSaved ? "1" : "0"}
              onClick={() => {
                if (offline) setNotice(key, "info", OFFLINE_EXPLANATION);
                else if (unavailable) setNotice(key, "info", UNAVAILABLE_EXPLANATION);
              }}
            >
              <div className="artifact-top">
                <span className="artifact-ico" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
                    <path d="M14 3v5h5" />
                  </svg>
                </span>
                <div className="artifact-info">
                  <div className="artifact-name" data-testid="artifact-filename" title={filename}>
                    {filename}
                  </div>
                  <div className="artifact-meta">
                    <span className="artifact-source" data-testid="artifact-source">
                      {source}
                    </span>
                    <span className="artifact-sep" aria-hidden="true">
                      ·
                    </span>
                    <span className="artifact-size" data-testid="artifact-size">
                      {size}
                    </span>
                  </div>
                </div>
              </div>

              <div className="artifact-status-row">
                <span className="artifact-badge" data-testid="artifact-status">
                  {badge}
                </span>
                <span className="artifact-state-detail" data-testid="artifact-state-detail">
                  {stateDetail}
                </span>
              </div>

              <div className="artifact-actions">
                <button
                  type="button"
                  className="artifact-btn"
                  data-testid="artifact-download-btn"
                  data-action="download"
                  title={offline ? "文件所在电脑已离线，点击查看说明" : unavailable ? "产物不可用，点击查看说明" : `下载 ${filename}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    void handleDownload(item);
                  }}
                >
                  {busyKind === "download" ? "获取中…" : "下载"}
                </button>
                {canUpload && (
                  <button
                    type="button"
                    className="artifact-btn is-upload"
                    data-testid="artifact-upload-btn"
                    data-action="upload"
                    title="默认不上传；点击后才会把文件从电脑传到云端，其他端随后可下载"
                    onClick={(event) => {
                      event.stopPropagation();
                      void handleUpload(item);
                    }}
                  >
                    {busyKind === "upload" ? "上传中…" : "上传到云端"}
                  </button>
                )}
                {cloudSaved && state === "downloadable" && (
                  <span className="artifact-cloud-tag" data-testid="artifact-cloud-saved">
                    已存云端 · 四端可取
                  </span>
                )}
              </div>

              {notice && (
                <div
                  className={`artifact-notice is-${notice.kind}`}
                  data-testid="artifact-notice"
                  role={notice.kind === "error" ? "alert" : "status"}
                >
                  {notice.text}
                </div>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}

export default ArtifactCards;