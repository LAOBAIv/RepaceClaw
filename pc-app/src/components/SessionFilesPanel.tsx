import { useMemo, useState } from "react";
import {
  deleteDataObject,
  downloadDataObject,
  patchDataObject,
  type DataObjectInfo,
} from "../lib/api";
import { IconChevronLeft } from "./Icons";

interface Props {
  sessionId: string;
  files: DataObjectInfo[];
  getToken: () => Promise<string>;
  onRefresh: () => Promise<DataObjectInfo[]>;
  onUnbind: (dataId: string) => Promise<void>;
  onBack: () => void;
  onToast: (msg: string) => void;
}

function fmtBytes(bytes: number | null | undefined): string {
  if (bytes == null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtTime(value: string | null | undefined): string {
  if (!value) return "—";
  const ts = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  const d = new Date(Number.isNaN(ts) ? value : ts);
  if (Number.isNaN(d.getTime())) return value;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function extOf(f: DataObjectInfo): string {
  const title = f.title || f.filename || "";
  const m = /\.([a-z0-9]{1,6})$/i.exec(title.trim());
  if (m) return m[1].toUpperCase();
  const mime = (f.mime || f.type || "").toLowerCase();
  if (mime.startsWith("image/")) return "IMG";
  if (mime.includes("pdf")) return "PDF";
  return "FILE";
}

function textKind(f: DataObjectInfo): boolean {
  const mime = (f.mime || f.type || "").toLowerCase();
  if (mime.startsWith("text/") || mime.includes("json") || mime.includes("xml") || mime.includes("javascript")) return true;
  return /\.(txt|md|markdown|csv|tsv|json|xml|yml|yaml|log|js|jsx|ts|tsx|mjs|cjs|css|html|htm|py|java|c|cpp|h|sh|ps1|sql|ini|conf)$/i.test(
    f.title || f.filename || ""
  );
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e ?? "未知错误");
}

/**
 * 右侧栏「查看文件」：当前会话全部文件（GET /sessions/{id}/files，无 10 条限制）。
 * 所有管理操作走真实接口并在成功后重新拉取列表；不做本地假状态。
 */
export default function SessionFilesPanel({
  sessionId,
  files,
  getToken,
  onRefresh,
  onUnbind,
  onBack,
  onToast,
}: Props) {
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState("");
  const [renamingId, setRenamingId] = useState("");
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState("");
  const [copyingId, setCopyingId] = useState("");

  const sorted = useMemo(() => {
    const timeOf = (v: string | null | undefined) => {
      if (!v) return 0;
      const n = Date.parse(v);
      return Number.isNaN(n) ? 0 : n;
    };
    return [...files].sort(
      (a, b) =>
        timeOf(b.updated_at || b.created_at || b.bound_at) - timeOf(a.updated_at || a.created_at || a.bound_at)
    );
  }, [files]);

  const doRefresh = async (toastOnSuccess = true) => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await onRefresh();
      if (toastOnSuccess) onToast("已刷新本会话文件");
    } catch (e) {
      onToast(`刷新失败：${errText(e)}`);
    } finally {
      setRefreshing(false);
    }
  };

  const download = async (f: DataObjectInfo) => {
    setBusyId(f.id);
    try {
      const token = await getToken();
      const { blob, filename } = await downloadDataObject(token, f.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename || f.filename || f.title || f.id;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      onToast(`已下载 ${f.title || f.id}`);
    } catch (e) {
      onToast(`下载失败：${errText(e)}`);
    } finally {
      setBusyId("");
    }
  };

  const copyText = async (f: DataObjectInfo) => {
    if (copyingId) return;
    setCopyingId(f.id);
    try {
      if (!textKind(f)) {
        const mime = f.mime || f.type || "未知类型";
        onToast(`复制失败：该文件不是文本文件（${mime}），请使用下载`);
        return;
      }
      const token = await getToken();
      const { blob } = await downloadDataObject(token, f.id);
      const text = await blob.text();
      if (!text) {
        onToast("复制失败：文件内容为空");
        return;
      }
      await navigator.clipboard.writeText(text);
      onToast(`已复制文本内容：${f.title || f.id}`);
    } catch (e) {
      onToast(`复制失败：${errText(e)}`);
    } finally {
      setCopyingId("");
    }
  };

  const saveRename = async (f: DataObjectInfo) => {
    const next = renameDraft.trim();
    if (!next) {
      onToast("重命名失败：标题不能为空");
      return;
    }
    if (busyId) return;
    setBusyId(f.id);
    try {
      const token = await getToken();
      await patchDataObject(token, f.id, { title: next });
      setRenamingId("");
      setRenameDraft("");
      await doRefresh(false);
      onToast(`已重命名为 ${next}`);
    } catch (e) {
      onToast(`重命名失败：${errText(e)}`);
    } finally {
      setBusyId("");
    }
  };

  const removeFromSession = async (f: DataObjectInfo) => {
    if (busyId) return;
    setBusyId(f.id);
    try {
      await onUnbind(f.id);
    } catch (e) {
      onToast(`从会话移除失败：${errText(e)}`);
    } finally {
      setBusyId("");
    }
  };

  const deleteFile = async (f: DataObjectInfo) => {
    if (busyId) return;
    setBusyId(f.id);
    try {
      const token = await getToken();
      await deleteDataObject(token, f.id);
      setConfirmDeleteId("");
      setRenamingId("");
      await doRefresh(false);
      onToast(`已删除 ${f.title || f.id}`);
    } catch (e) {
      onToast(`删除文件失败：${errText(e)}`);
    } finally {
      setBusyId("");
    }
  };

  return (
    <>
      <div className="pane-h rhead sf-head">
        <button
          type="button"
          className="rb gray"
          title="返回快捷入口"
          aria-label="返回快捷入口"
          onClick={onBack}
        >
          <IconChevronLeft size={17} />
        </button>
        <span className="rt">会话文件</span>
        <span className="sf-count" data-testid="right-files-count">
          {sorted.length}
        </span>
        <button
          type="button"
          className="rb gray"
          title="刷新"
          aria-label="刷新会话文件"
          disabled={refreshing || !sessionId}
          onClick={() => void doRefresh(true)}
        >
          <span className="sf-refresh-ico" aria-hidden="true">
            {refreshing ? "…" : "↻"}
          </span>
        </button>
      </div>

      <div className="rlist sf-list" data-testid="right-session-files">
        {!sessionId ? (
          <div className="sf-empty">当前还没有真实会话；发送消息创建会话后，这里会展示该会话的全部文件。</div>
        ) : sorted.length === 0 ? (
          <div className="sf-empty">
            本会话暂无文件。在输入框「文件」弹层点击「＋ 上传文件」上传后会自动绑定到当前会话。
            <button type="button" className="sf-inline-btn" onClick={() => void doRefresh(true)}>
              刷新
            </button>
          </div>
        ) : (
          <>
            <div className="sf-tip">本会话全部文件（{sorted.length} 个），不受最近 10 条限制</div>
            {sorted.map((f) => {
              const busy = busyId === f.id;
              const title = f.title || f.filename || f.id;
              return (
                <div key={f.id} className="sf-item" data-testid="right-file-row" data-file-id={f.id}>
                  <div className="sf-item-top">
                    <span className="sf-ico" aria-hidden="true">
                      {extOf(f).slice(0, 4)}
                    </span>
                    {renamingId === f.id ? (
                      <div className="sf-rename">
                        <input
                          className="sf-rename-input"
                          data-testid="right-file-rename-input"
                          autoFocus
                          value={renameDraft}
                          aria-label={`重命名 ${title}`}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void saveRename(f);
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              setRenamingId("");
                              setRenameDraft("");
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="sf-btn"
                          data-testid="right-file-rename-save"
                          disabled={busy}
                          onClick={() => void saveRename(f)}
                        >
                          保存
                        </button>
                        <button
                          type="button"
                          className="sf-btn"
                          onClick={() => {
                            setRenamingId("");
                            setRenameDraft("");
                          }}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <div className="sf-title" title={title}>
                        {title}
                      </div>
                    )}
                  </div>
                  <div className="sf-meta">
                    {extOf(f)} · {fmtBytes(f.size_bytes ?? f.size)} · {fmtTime(f.updated_at || f.created_at)}
                  </div>
                  {confirmDeleteId === f.id ? (
                    <div className="sf-actions sf-confirm">
                      <span>确认永久删除该文件？</span>
                      <button
                        type="button"
                        className="sf-btn danger"
                        data-testid="right-file-delete-confirm"
                        disabled={busy}
                        onClick={() => void deleteFile(f)}
                      >
                        {busy ? "删除中…" : "确认删除"}
                      </button>
                      <button type="button" className="sf-btn" onClick={() => setConfirmDeleteId("")}>
                        取消
                      </button>
                    </div>
                  ) : (
                    <div className="sf-actions">
                      <button
                        type="button"
                        className="sf-btn"
                        data-testid="right-file-copy"
                        disabled={busy || copyingId === f.id}
                        onClick={() => void copyText(f)}
                      >
                        {copyingId === f.id ? "复制中…" : "复制"}
                      </button>
                      <button
                        type="button"
                        className="sf-btn"
                        data-testid="right-file-download"
                        disabled={busy}
                        onClick={() => void download(f)}
                      >
                        下载
                      </button>
                      <button
                        type="button"
                        className="sf-btn"
                        data-testid="right-file-rename"
                        disabled={busy}
                        onClick={() => {
                          setConfirmDeleteId("");
                          setRenamingId(f.id);
                          setRenameDraft(title);
                        }}
                      >
                        重命名
                      </button>
                      <button
                        type="button"
                        className="sf-btn"
                        data-testid="right-file-remove"
                        disabled={busy}
                        onClick={() => void removeFromSession(f)}
                      >
                        移出
                      </button>
                      <button
                        type="button"
                        className="sf-btn danger"
                        data-testid="right-file-delete"
                        disabled={busy}
                        onClick={() => {
                          setRenamingId("");
                          setConfirmDeleteId(f.id);
                        }}
                      >
                        删除
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </>
        )}
      </div>
    </>
  );
}