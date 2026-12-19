import { useCallback, useEffect, useRef, useState } from "react";
import {
  api as sharedApi,
  ApiError,
  readDataObjectText,
  writeClipboardText
} from "./api";
import { formatComposerBytes, normalizeFileList, type ComposerFile } from "./composerAttachments";
import { FileRowIcon } from "./ComposerPanels";
import { notifySessionFilesChanged, onSessionFilesChanged } from "./sessionFilesBus";
import "./SessionFilesPanel.css";

function errDetail(err: unknown): string {
  if (err instanceof ApiError) return err.detail || err.message;
  if (err instanceof Error) return err.message;
  return String(err ?? "未知错误");
}

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function fileTime(file: ComposerFile): number {
  const raw = file.bound_at || file.updated_at || file.created_at;
  if (!raw) return 0;
  const parsed = Date.parse(raw.includes("T") ? raw : raw.replace(" ", "T"));
  return Number.isFinite(parsed) ? parsed : 0;
}

function fmtFileTime(raw: string): string {
  if (!raw) return "—";
  const date = new Date(raw.includes("T") ? raw : raw.replace(" ", "T"));
  if (Number.isNaN(date.getTime())) return raw.slice(0, 16);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(
    date.getHours()
  )}:${p(date.getMinutes())}`;
}

function fileTypeLabel(file: ComposerFile): string {
  const mime = (file.mime || "").trim();
  if (mime) return mime;
  const name = (file.filename || file.title || "").trim();
  const ext = /\.([a-z0-9]{1,10})$/i.exec(name)?.[1];
  return ext ? ext.toUpperCase() : "文件";
}

/**
 * 当前会话全部文件（不受最近 10 条限制）的管理面板。
 * 数据只来自 GET /api/v1/sessions/{id}/files；PC 右侧栏与 H5 底部弹层共用。
 */
export function SessionFilesPanel({
  sessionId,
  onClose
}: {
  sessionId?: string | null;
  onClose?: () => void;
}) {
  const [files, setFiles] = useState<ComposerFile[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const sidRef = useRef<string | null>(sessionId ?? null);
  sidRef.current = sessionId ?? null;

  const load = useCallback(async (sidArg?: string | null, silent = false) => {
    const sid = sidArg === undefined ? sidRef.current : sidArg;
    const seq = ++seqRef.current;
    if (!sid) {
      setFiles([]);
      setError(null);
      setLoading(false);
      return;
    }
    if (!silent) setLoading(true);
    setError(null);
    try {
      const raw = await sharedApi.listSessionFiles(sid);
      if (seq !== seqRef.current) return;
      if (raw?.session_id && raw.session_id !== sid) {
        setFiles([]);
        return;
      }
      const list = normalizeFileList(raw?.files ?? []).sort((a, b) => fileTime(b) - fileTime(a));
      setFiles(list);
    } catch (err) {
      if (seq !== seqRef.current) return;
      setFiles([]);
      setError(errDetail(err));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setRenaming(null);
    setConfirmDeleteId(null);
    setMsg(null);
    setActionError(null);
    setBusyId(null);
    void load(sessionId);
  }, [sessionId, load]);

  useEffect(() => {
    return onSessionFilesChanged((changedSid) => {
      const current = sidRef.current;
      if (!current) return;
      if (changedSid && changedSid !== current) return;
      void load(current, true);
    });
  }, [load]);

  const refresh = async () => {
    setMsg(null);
    setActionError(null);
    setConfirmDeleteId(null);
    await load(sessionId);
    setMsg("已刷新本会话文件");
  };

  const download = async (file: ComposerFile) => {
    setBusyId(file.id);
    setActionError(null);
    setMsg(null);
    try {
      const { blob, filename } = await sharedApi.downloadDataObject(file.id);
      const name = filename || file.filename || file.title || file.id;
      saveBlob(blob, name);
      setMsg(`已开始下载：${name}`);
    } catch (err) {
      setActionError(`下载失败：${errDetail(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const copyText = async (file: ComposerFile) => {
    setBusyId(file.id);
    setActionError(null);
    setMsg(null);
    try {
      const text = await readDataObjectText(file.id, {
        mime: file.mime,
        filename: file.filename || file.title,
        title: file.title
      });
      await writeClipboardText(text);
      setMsg(`已复制文本内容：${file.title}（${text.length} 字符）`);
    } catch (err) {
      setActionError(`复制失败：${errDetail(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const startRename = (file: ComposerFile) => {
    setRenaming({ id: file.id, value: file.title });
    setConfirmDeleteId(null);
    setActionError(null);
    setMsg(null);
  };

  const submitRename = async () => {
    if (!renaming || !sessionId) return;
    const next = renaming.value.trim();
    if (!next) {
      setActionError("重命名失败：标题不能为空");
      return;
    }
    setBusyId(renaming.id);
    setActionError(null);
    setMsg(null);
    try {
      await sharedApi.patchDataObject(renaming.id, { title: next });
      setRenaming(null);
      await load(sessionId);
      notifySessionFilesChanged(sessionId);
      setMsg(`已重命名为：${next}`);
    } catch (err) {
      setActionError(`重命名失败：${errDetail(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const removeFromSession = async (file: ComposerFile) => {
    if (!sessionId) return;
    setBusyId(file.id);
    setActionError(null);
    setMsg(null);
    setConfirmDeleteId(null);
    try {
      await sharedApi.unbindSessionFile(sessionId, file.id);
      await load(sessionId);
      notifySessionFilesChanged(sessionId);
      setMsg(`已从本会话移除：${file.title}`);
    } catch (err) {
      setActionError(`移除失败：${errDetail(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const deleteFile = async (file: ComposerFile) => {
    if (confirmDeleteId !== file.id) {
      setConfirmDeleteId(file.id);
      setActionError(null);
      setMsg(null);
      return;
    }
    setBusyId(file.id);
    setActionError(null);
    setMsg(null);
    try {
      await sharedApi.deleteDataObject(file.id);
      setConfirmDeleteId(null);
      if (renaming?.id === file.id) setRenaming(null);
      await load(sessionId);
      notifySessionFilesChanged(sessionId);
      setMsg(`已删除文件：${file.title}`);
    } catch (err) {
      setActionError(`删除失败：${errDetail(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      className="sfp"
      data-testid="session-files-panel"
      data-session-id={sessionId ?? ""}
    >
      <div className="sfp-toolbar">
        <span className="sfp-count" data-testid="session-files-count">
          本会话文件 ({files.length})
        </span>
        <div className="sfp-toolbar-actions">
          <button
            type="button"
            className="sfp-btn"
            data-testid="session-files-refresh"
            disabled={loading || !sessionId}
            onClick={() => void refresh()}
          >
            {loading ? "刷新中…" : "刷新"}
          </button>
          {onClose && (
            <button
              type="button"
              className="sfp-btn"
              data-testid="session-files-close"
              onClick={onClose}
            >
              关闭
            </button>
          )}
        </div>
      </div>

      {msg && (
        <div className="sfp-msg" role="status" data-testid="session-files-message">
          {msg}
        </div>
      )}
      {actionError && (
        <div className="sfp-error" role="alert" data-testid="session-files-error">
          {actionError}
        </div>
      )}

      {!sessionId ? (
        <div className="sfp-state" data-testid="session-files-no-session">
          尚未创建会话，暂无本会话文件
        </div>
      ) : loading && files.length === 0 ? (
        <div className="sfp-state" data-testid="session-files-loading">
          读取本会话文件…
        </div>
      ) : error ? (
        <div className="sfp-state sfp-state-error" data-testid="session-files-load-error">
          <div>本会话文件读取失败：{error}</div>
          <button
            type="button"
            className="sfp-btn"
            onClick={() => void load(sessionId)}
          >
            重试
          </button>
        </div>
      ) : files.length === 0 ? (
        <div className="sfp-state" data-testid="session-files-empty">
          本会话暂无文件
        </div>
      ) : (
        <div className="sfp-list" data-testid="session-files-list">
          {files.map((file) => {
            const busy = busyId === file.id;
            const time = file.bound_at || file.updated_at || file.created_at;
            return (
              <div
                key={file.id}
                className="sfp-row"
                data-testid="session-file-item"
                data-file-id={file.id}
                data-file-title={file.title}
                data-session-id={sessionId}
              >
                <div className="sfp-row-head">
                  <span className="sfp-ico">
                    <FileRowIcon file={file} />
                  </span>
                  <div className="sfp-main">
                    {renaming?.id === file.id ? (
                      <div className="sfp-rename">
                        <input
                          type="text"
                          className="sfp-input"
                          data-testid="session-file-rename-input"
                          value={renaming.value}
                          autoFocus
                          aria-label="文件标题"
                          onChange={(event) =>
                            setRenaming((cur) =>
                              cur ? { ...cur, value: event.target.value } : cur
                            )
                          }
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              event.preventDefault();
                              void submitRename();
                            } else if (event.key === "Escape") {
                              setRenaming(null);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="sfp-btn primary"
                          data-testid="session-file-rename-save"
                          disabled={busy}
                          onClick={() => void submitRename()}
                        >
                          保存
                        </button>
                        <button
                          type="button"
                          className="sfp-btn"
                          data-testid="session-file-rename-cancel"
                          onClick={() => setRenaming(null)}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <>
                        <b className="sfp-title" title={file.title}>
                          {file.title}
                        </b>
                        <span className="sfp-meta" data-testid="session-file-meta">
                          <span>类型：{fileTypeLabel(file)}</span>
                          <span>大小：{file.size_bytes != null ? formatComposerBytes(file.size_bytes) : "未知"}</span>
                          <span>时间：{fmtFileTime(time)}</span>
                        </span>
                      </>
                    )}
                  </div>
                </div>
                <div className="sfp-actions">
                  <button
                    type="button"
                    className="sfp-btn"
                    data-testid="session-file-copy"
                    disabled={busy}
                    onClick={() => void copyText(file)}
                  >
                    复制文本
                  </button>
                  <button
                    type="button"
                    className="sfp-btn"
                    data-testid="session-file-download"
                    disabled={busy}
                    onClick={() => void download(file)}
                  >
                    下载
                  </button>
                  <button
                    type="button"
                    className="sfp-btn"
                    data-testid="session-file-rename"
                    disabled={busy}
                    onClick={() => startRename(file)}
                  >
                    重命名
                  </button>
                  <button
                    type="button"
                    className="sfp-btn"
                    data-testid="session-file-unbind"
                    disabled={busy}
                    onClick={() => void removeFromSession(file)}
                  >
                    从会话移除
                  </button>
                  <button
                    type="button"
                    className={`sfp-btn${confirmDeleteId === file.id ? " danger-solid" : " danger"}`}
                    data-testid="session-file-delete"
                    disabled={busy}
                    onClick={() => void deleteFile(file)}
                  >
                    {confirmDeleteId === file.id ? "确认删除" : "删除"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}