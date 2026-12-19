import { useEffect, useRef, useState, type ChangeEvent } from "react";
import AvatarImage from "./AvatarImage";
import { IconCheck } from "./Icons";
import { AVATAR_ACCEPT, validateAvatarFile, type AvatarActionResult } from "../lib/avatar";

interface Props {
  variant: "account" | "settings";
  name: string;
  avatarUrl: string;
  busy: "" | "uploading" | "deleting";
  /** 头像资料同步版本：外部端修改/轮询/焦点刷新后重置图片失败态并重新加载 */
  avatarSyncKey?: number;
  plan?: string;
  onUpload: (file: File) => Promise<AvatarActionResult>;
  onDelete: () => Promise<AvatarActionResult>;
}

function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * 账号头像管理：展示当前头像 + 「更换头像」面板（选择/校验/预览/上传/恢复默认）。
 * 账号面板与设置-账号区共用同一实现，所有上传/删除请求由 App 统一调用真实接口并同步全局状态。
 */
export default function AvatarControl({
  variant,
  name,
  avatarUrl,
  busy,
  avatarSyncKey = 0,
  plan,
  onUpload,
  onDelete,
}: Props) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previewRef = useRef("");
  const submittingRef = useRef(false);

  const working = busy !== "" || submitting;
  const uploading = busy === "uploading";
  const deleting = busy === "deleting";

  const releasePreview = () => {
    if (previewRef.current) {
      URL.revokeObjectURL(previewRef.current);
      previewRef.current = "";
    }
  };

  useEffect(() => {
    return () => {
      releasePreview();
    };
  }, []);

  const clearSelection = () => {
    releasePreview();
    setFile(null);
    setPreviewUrl("");
  };

  const closePanel = () => {
    if (working) return;
    setOpen(false);
    setError("");
    clearSelection();
  };

  const togglePanel = () => {
    if (working) return;
    if (open) {
      closePanel();
      return;
    }
    setError("");
    setOpen(true);
  };

  const pickFile = () => {
    if (working) return;
    inputRef.current?.click();
  };

  const onFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files?.[0] ?? null;
    // 清空 value，保证再次选择同一文件也能触发 change
    e.target.value = "";
    if (!picked) return;
    const invalid = validateAvatarFile(picked);
    if (invalid) {
      clearSelection();
      setError(invalid);
      return;
    }
    releasePreview();
    const url = URL.createObjectURL(picked);
    previewRef.current = url;
    setPreviewUrl(url);
    setFile(picked);
    setError("");
  };

  const finishSuccess = () => {
    setOpen(false);
    setError("");
    clearSelection();
  };

  const submitUpload = async () => {
    if (!file || working || submittingRef.current) return;
    const invalid = validateAvatarFile(file);
    if (invalid) {
      setError(invalid);
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setError("");
    try {
      const res = await onUpload(file);
      if (!res.ok) {
        setError(res.error || "头像上传失败，请稍后重试");
        return;
      }
      finishSuccess();
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const submitDelete = async () => {
    if (working || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError("");
    try {
      const res = await onDelete();
      if (!res.ok) {
        setError(res.error || "恢复默认头像失败，请稍后重试");
        return;
      }
      finishSuccess();
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const panel = open ? (
    <div
      className="avatar-panel"
      role="region"
      aria-label="更换头像"
      aria-busy={working}
      data-testid={`avatar-panel-${variant}`}
    >
      <div className="avatar-panel-main">
        <div className={`avatar-preview ${uploading ? "is-busy" : ""}`} aria-hidden="true">
          {previewUrl ? (
            <img src={previewUrl} alt="" draggable={false} />
          ) : (
            <AvatarImage name={name} avatarUrl={avatarUrl} syncKey={avatarSyncKey} />
          )}
          {uploading ? <span className="avatar-spinner" data-testid="avatar-spinner" /> : null}
        </div>
        <div className="avatar-panel-info">
          {file ? (
            <>
              <b data-testid="avatar-file-name">{file.name}</b>
              <i>{formatFileSize(file.size)} · 待上传</i>
            </>
          ) : (
            <>
              <b>{avatarUrl ? "当前头像" : "默认头像（首字）"}</b>
              <i>支持 JPG、PNG、WebP，最大 2MB</i>
            </>
          )}
        </div>
      </div>

      <input
        ref={inputRef}
        className="avatar-file-input"
        type="file"
        accept={AVATAR_ACCEPT}
        data-testid={`avatar-file-input-${variant}`}
        onChange={onFileChange}
        disabled={working}
        tabIndex={-1}
        aria-hidden="true"
      />

      <div className="avatar-panel-actions">
        <button
          type="button"
          className="btn-sm"
          data-testid={`avatar-pick-${variant}`}
          onClick={pickFile}
          disabled={working}
        >
          选择图片
        </button>
        <button
          type="button"
          className="btn-sm btn-primary"
          data-testid={`avatar-upload-${variant}`}
          onClick={() => void submitUpload()}
          disabled={!file || working}
        >
          {uploading ? "上传中…" : "上传头像"}
        </button>
        <button
          type="button"
          className="btn-sm avatar-danger"
          data-testid={`avatar-delete-${variant}`}
          onClick={() => void submitDelete()}
          disabled={!avatarUrl || working}
        >
          {deleting ? "删除中…" : "恢复默认头像"}
        </button>
        <button
          type="button"
          className="btn-sm"
          data-testid={`avatar-cancel-${variant}`}
          onClick={closePanel}
          disabled={working}
        >
          取消
        </button>
      </div>

      {error ? (
        <div className="avatar-error" role="alert" data-testid={`avatar-error-${variant}`}>
          {error}
        </div>
      ) : null}
    </div>
  ) : null;

  if (variant === "account") {
    return (
      <div className="acc-block">
        <div className="acc" aria-label={`当前账号 ${name}`}>
          <button
            type="button"
            className="big acc-avatar-trigger"
            aria-label="更换头像"
            aria-haspopup="dialog"
            aria-expanded={open}
            title="更换头像"
            onClick={togglePanel}
            disabled={working}
          >
            <AvatarImage name={name} avatarUrl={avatarUrl} syncKey={avatarSyncKey} />
          </button>
          <div className="nm">
            <b>{name}</b>
            <div className="nm-sub">
              <i data-testid="account-plan">{plan}</i>
              <button
                type="button"
                className="avatar-change-link"
                data-testid="account-avatar-trigger"
                aria-haspopup="dialog"
                aria-expanded={open}
                onClick={togglePanel}
                disabled={working}
              >
                更换头像
              </button>
            </div>
          </div>
          <div className="dot-sel is-on" aria-label="当前账号">
            <IconCheck size={11} />
          </div>
        </div>
        {panel}
      </div>
    );
  }

  return (
    <div className="avatar-setting">
      <div className="avatar-setting-row">
        <span className="set-avatar" aria-hidden="true">
          <AvatarImage name={name} avatarUrl={avatarUrl} syncKey={avatarSyncKey} />
        </span>
        <div className="set-avatar-meta">
          <b>账号头像</b>
          <i>显示在账号入口、账号面板和设置里</i>
        </div>
        <button
          type="button"
          className="btn-sm"
          data-testid="settings-avatar-trigger"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={togglePanel}
          disabled={working}
        >
          更换头像
        </button>
      </div>
      {panel}
    </div>
  );
}