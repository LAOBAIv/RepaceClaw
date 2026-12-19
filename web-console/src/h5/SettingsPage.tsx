/** 全屏设置页（照「确认版-移动端.html」CSS 与结构逐值复刻）
 *  - 文案口径：全页不出现旧品牌字样，副行写「账号：<user_id>」，按钮写「账号管理」，形象行写「形象」
 *  - 二级页全部为真内容：数据取自 /api/v1 契约接口，接口未就绪时给「接口未就绪 + 接口名 + 重试」
 *  - 账号管理二级页：资料（昵称）/ 密码 / 会话（退出登录），接 /auth/me 与 /auth/password
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, ApiError } from "../shared/api";
import type { MeResponse } from "../shared/types";
import { usePrefs } from "../shared/prefs";
import {
  AVATAR_ACCEPT,
  formatFileSize,
  normalizeAvatarUrl,
  resolveEditedNickname,
  useAvatarFallback,
  validateAvatarFile,
  validatePasswordChange,
  writeProfileCache
} from "../shared/profile";
import { forceMeRefresh, publishAvatarChanged } from "../shared/avatarSync";
import {
  H5Appearance,
  H5Archived,
  H5Billing,
  H5Connectors,
  H5Data,
  H5Devices,
  H5Memory,
  H5Notice,
  H5Plans,
  H5Privacy,
  H5Profile,
  H5Security,
  H5Shortcuts,
  H5Voice,
  H5WorkMode
} from "./SettingsSections";
import {
  IcArrowRight,
  IcBack,
  IcBell,
  IcBubble,
  IcClockFill,
  IcPuzzle,
  IcSpeaker,
  IcStarFill
} from "./icons";

export const MODEL_STORAGE_KEY = "repace_model_v1";

interface Props {
  open: boolean;
  onClose: () => void;
  onNewTopic: () => void;
  onLogout: () => void;
  me: MeResponse | null;
  meError: string | null;
  /** 资料保存成功后把最新 me 回写给页面层（头像首字 / 昵称就地更新） */
  onMeUpdated: (next: MeResponse) => void;
  /** store 里已登录的 user_id，接口未就绪时兜底显示 */
  userId: string | null;
}

/** 接口未启用（404/501）时的统一口径 */
function isNotReady(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 501);
}

function messageOf(err: unknown): string {
  if (err instanceof ApiError) return err.detail || err.message;
  return (err as Error)?.message ?? String(err);
}

function avatarErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return "登录已失效，请重新登录";
    if (err.status === 413) return "图片大小不能超过 2MB";
    if (err.status === 415) return "仅支持 JPG、PNG、WebP 格式的图片";
    if (err.status === 404 || err.status === 501) return "服务端尚未启用头像接口";
    if (err.status === 400) return err.detail || "图片不符合要求，请重新选择";
    return err.detail || err.message;
  }
  return (err as Error)?.message ?? String(err);
}

type View =
  | "root"
  | "account"
  | "security"
  | "plans"
  | "billing"
  | "connectors"
  | "appearance"
  | "notice"
  | "workmode"
  | "shortcuts"
  | "data"
  | "archived"
  | "privacy"
  | "devices"
  | "profile"
  | "voice"
  | "memory"
  | "profileEdit";

const VIEW_TITLE: Partial<Record<View, string>> = {
  account: "账号管理",
  security: "安全中心",
  plans: "标准套餐",
  billing: "订阅与额度管理",
  connectors: "插件·技能·连接器",
  appearance: "字号与背景",
  notice: "通知设置",
  workmode: "工作模式设置",
  shortcuts: "快捷键设置",
  data: "数据管理",
  archived: "已归档内容",
  privacy: "隐私与权限",
  devices: "可用设备",
  profile: "形象",
  voice: "声音",
  memory: "记忆",
  profileEdit: "资料编辑"
};

export function SettingsPage({ open, onClose, onNewTopic, onLogout, me, meError, onMeUpdated, userId }: Props) {
  const [view, setView] = useState<View>("root");
  const [switchConfirmOpen, setSwitchConfirmOpen] = useState(false);
  const switchConfirmRef = useRef<HTMLDivElement>(null);

  /* 资料编辑独立页：同时编辑头像与昵称，取消丢弃草稿，确认时按改动提交 */
  const [editFrom, setEditFrom] = useState<"root" | "account">("root");
  const [nickname, setNickname] = useState("");
  const [pendingAvatarRemove, setPendingAvatarRemove] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editErr, setEditErr] = useState<string | null>(null);
  const editSavingRef = useRef(false);
  /** 用户是否手动改过昵称草稿：未改时 /auth/me 晚到应同步草稿而不是提交旧值 */
  const nicknameDirtyRef = useRef(false);

  const [oldPwd, setOldPwd] = useState("");
  const [newPwd, setNewPwd] = useState("");
  const [confirmPwd, setConfirmPwd] = useState("");
  const [savingPwd, setSavingPwd] = useState(false);
  const [pwdNote, setPwdNote] = useState<{ text: string; err: boolean } | null>(null);
  const [focusPwdRequest, setFocusPwdRequest] = useState(false);
  const pwdSectionRef = useRef<HTMLDivElement>(null);
  const oldPwdRef = useRef<HTMLInputElement>(null);

  /* 头像：待上传文件与预览 / 加载态 / 结果提示 */
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [avatarPreview, setAvatarPreview] = useState("");
  const [avatarErr, setAvatarErr] = useState<string | null>(null);
  const [avatarMsg, setAvatarMsg] = useState<{ text: string; err: boolean } | null>(null);
  const avatarInputRef = useRef<HTMLInputElement>(null);

  /* 外观 / 通知 / 工作模式 / 快捷键 / 隐私等统一走后端 /prefs（本地缓存） */
  const { prefs, setPref } = usePrefs(open);

  const accountName = ((me?.display_name ?? "").trim() || me?.user_id || userId || "").trim();
  const initial = accountName ? accountName.charAt(0).toUpperCase() : "·";
  const shownId = me?.user_id || userId || "—";
  const deptText = (me?.dept_name ?? me?.dept_id ?? "").trim() || "—";
  const avatarUrl = normalizeAvatarUrl(me?.avatar_url);
  const avatar = useAvatarFallback(avatarUrl);
  const editBusy = savingEdit;

  /* 进入设置 / 账号管理 / 资料编辑时强制刷新 /auth/me，确保其它端最新头像立即可见 */
  useEffect(() => {
    if (!open) return;
    void forceMeRefresh().catch(() => {});
  }, [open, userId]);

  /* 切换账号确认区展开后滚入可视区，避免位于会话卡底部被视口裁掉 */
  useEffect(() => {
    if (!switchConfirmOpen) return;
    const t = window.setTimeout(() => {
      switchConfirmRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 60);
    return () => window.clearTimeout(t);
  }, [switchConfirmOpen]);

  useEffect(() => {
    if (!open || (view !== "account" && view !== "profileEdit")) return;
    void forceMeRefresh().catch(() => {});
  }, [open, view, userId]);

  // 关闭后回到设置首页，下次打开仍是主页面
  useEffect(() => {
    if (!open) {
      nicknameDirtyRef.current = false;
      setView("root");
      setPwdNote(null);
      setOldPwd("");
      setNewPwd("");
      setConfirmPwd("");
      setFocusPwdRequest(false);
      setAvatarFile(null);
      setPendingAvatarRemove(false);
      setAvatarErr(null);
      setEditErr(null);
      setAvatarMsg(null);
      setSwitchConfirmOpen(false);
    }
  }, [open]);

  /* 头像选择后生成本地预览 URL，切换/关闭时释放 */
  useEffect(() => {
    if (!avatarFile) {
      setAvatarPreview("");
      return;
    }
    const url = URL.createObjectURL(avatarFile);
    setAvatarPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [avatarFile]);

  /* 进入账号管理时清掉上一次的提示；离开资料编辑时丢弃未提交草稿 */
  useEffect(() => {
    if (view === "account") {
      setPwdNote(null);
      setSwitchConfirmOpen(false);
    }
    if (view !== "profileEdit") {
      nicknameDirtyRef.current = false;
      setAvatarFile(null);
      setPendingAvatarRemove(false);
      setAvatarErr(null);
      setEditErr(null);
    }
  }, [view]);

  /* 资料编辑页：未手动修改昵称时，服务端 /auth/me 晚到后同步草稿，避免旧昵称覆盖新值 */
  useEffect(() => {
    if (!open || view !== "profileEdit" || nicknameDirtyRef.current) return;
    setNickname(accountName);
  }, [open, view, accountName]);

  // 从「安全中心 → 修改密码」跳回账号管理时，滚动到密码卡片并聚焦原密码
  useEffect(() => {
    if (view !== "account" || !focusPwdRequest) return;
    const timer = window.setTimeout(() => {
      pwdSectionRef.current?.scrollIntoView({ block: "center" });
      oldPwdRef.current?.focus();
      setFocusPwdRequest(false);
    }, 60);
    return () => window.clearTimeout(timer);
  }, [view, focusPwdRequest]);

  const savePwd = async () => {
    const pwdError = validatePasswordChange(oldPwd, newPwd, confirmPwd);
    if (pwdError) {
      setPwdNote({ text: pwdError, err: true });
      return;
    }
    setSavingPwd(true);
    setPwdNote(null);
    try {
      await api.changePassword({ old_password: oldPwd, new_password: newPwd });
      setOldPwd("");
      setNewPwd("");
      setConfirmPwd("");
      setPwdNote({ text: "密码已更新", err: false });
    } catch (err) {
      const text =
        err instanceof ApiError && err.status === 401
          ? "原密码不正确"
          : isNotReady(err)
            ? "服务端尚未启用该接口"
            : messageOf(err);
      setPwdNote({ text, err: true });
    } finally {
      setSavingPwd(false);
    }
  };

  const go = (next: View) => {
    if (next !== "account") setFocusPwdRequest(false);
    if (next === "account" && view !== "profileEdit") setAvatarMsg(null);
    setView(next);
  };
  const openAccountToPassword = () => {
    setFocusPwdRequest(true);
    setAvatarMsg(null);
    setView("account");
  };

  const enterProfileEdit = (from: "root" | "account") => {
    if (editSavingRef.current) return;
    setEditFrom(from);
    nicknameDirtyRef.current = false;
    setNickname(accountName);
    setAvatarFile(null);
    setPendingAvatarRemove(false);
    setAvatarErr(null);
    setEditErr(null);
    setAvatarMsg(null);
    setView("profileEdit");
  };

  const cancelProfileEdit = () => {
    if (editSavingRef.current) return;
    nicknameDirtyRef.current = false;
    setNickname(accountName);
    setAvatarFile(null);
    setPendingAvatarRemove(false);
    setAvatarErr(null);
    setEditErr(null);
    setView(editFrom);
  };

  const applyAvatar = (nextUrl: string, nameOverride?: string) => {
    const finalName = (nameOverride ?? accountName).trim();
    const nextMe: MeResponse = {
      ...(me ?? { user_id: shownId, display_name: finalName || null }),
      display_name: finalName || me?.display_name || null,
      avatar_url: nextUrl
    };
    onMeUpdated(nextMe);
    avatar.reset();
    writeProfileCache(nextMe.user_id || shownId, {
      display_name: finalName,
      avatar_url: nextUrl
    });
    publishAvatarChanged(nextMe.user_id || shownId, nextUrl);
  };

  const onAvatarPick = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    event.target.value = "";
    if (!file) return;
    const invalid = validateAvatarFile(file);
    if (invalid) {
      setAvatarErr(invalid);
      return;
    }
    setAvatarErr(null);
    setEditErr(null);
    setPendingAvatarRemove(false);
    setAvatarFile(file);
  };

  const togglePendingAvatarRemove = () => {
    if (editBusy) return;
    setAvatarErr(null);
    setEditErr(null);
    if (pendingAvatarRemove) {
      setPendingAvatarRemove(false);
      return;
    }
    setPendingAvatarRemove(true);
    setAvatarFile(null);
  };

  const confirmProfileEdit = async () => {
    if (editSavingRef.current) return;
    const editedName = resolveEditedNickname(nickname, nicknameDirtyRef.current, accountName);
    if (editedName.error) {
      setEditErr(editedName.error);
      return;
    }
    const nextName = editedName.value;
    const hasNameChange = editedName.changed;
    const hasAvatarChange = pendingAvatarRemove || !!avatarFile;
    if (!hasNameChange && !hasAvatarChange) {
      nicknameDirtyRef.current = false;
      setNickname(accountName);
      setView(editFrom);
      return;
    }
    editSavingRef.current = true;
    setSavingEdit(true);
    setEditErr(null);
    setAvatarErr(null);
    let savedName = accountName || nextName;
    try {
      if (hasNameChange) {
        try {
          const res = await api.updateMe(nextName);
          savedName = (res?.display_name ?? "").trim() || nextName;
          const nextMe: MeResponse = {
            ...(me ?? { user_id: shownId }),
            ...(res ?? {}),
            display_name: savedName
          };
          onMeUpdated(nextMe);
          setNickname(savedName);
        } catch (err) {
          setEditErr(isNotReady(err) ? "服务端尚未启用该接口" : messageOf(err));
          return;
        }
      }
      if (hasAvatarChange) {
        try {
          let nextUrl = "";
          if (pendingAvatarRemove) {
            const res = await api.deleteAvatar();
            nextUrl = normalizeAvatarUrl(res?.avatar_url);
          } else if (avatarFile) {
            const invalid = validateAvatarFile(avatarFile);
            if (invalid) {
              setAvatarErr(invalid);
              return;
            }
            const res = await api.uploadAvatar(avatarFile);
            nextUrl = normalizeAvatarUrl(res?.avatar_url);
            if (!nextUrl) throw new Error("服务端未返回头像地址");
          }
          applyAvatar(nextUrl, savedName);
          setAvatarFile(null);
          setPendingAvatarRemove(false);
        } catch (err) {
          setEditErr(avatarErrorText(err));
          return;
        }
      }
      nicknameDirtyRef.current = false;
      setNickname(savedName);
      setAvatarMsg({ text: "资料已保存", err: false });
      setView(editFrom);
    } finally {
      editSavingRef.current = false;
      setSavingEdit(false);
    }
  };

  const row = (label: string, view: View, icon: ReactNode, value?: string) => (
    <button type="button" className="sr" data-set-item={label} onClick={() => go(view)}>
      {icon}
      <b>{label}</b>
      {value ? <span className="sv">{value}</span> : null}
      <span className="chev" />
    </button>
  );

  const sectionBody = () => {
    switch (view) {
      case "security":
        return (
          <H5Security
            accountId={shownId}
            accountName={accountName}
            dept={deptText}
            onChangePassword={openAccountToPassword}
          />
        );
      case "plans":
        return <H5Plans />;
      case "billing":
        return <H5Billing />;
      case "connectors":
        return <H5Connectors />;
      case "appearance":
        return <H5Appearance prefs={prefs} setPref={setPref} />;
      case "notice":
        return <H5Notice prefs={prefs} setPref={setPref} />;
      case "workmode":
        return <H5WorkMode prefs={prefs} setPref={setPref} />;
      case "shortcuts":
        return <H5Shortcuts prefs={prefs} setPref={setPref} />;
      case "data":
        return <H5Data prefs={prefs} setPref={setPref} />;
      case "archived":
        return <H5Archived />;
      case "privacy":
        return <H5Privacy prefs={prefs} setPref={setPref} />;
      case "devices":
        return <H5Devices />;
      case "profile":
        return <H5Profile prefs={prefs} setPref={setPref} />;
      case "voice":
        return <H5Voice prefs={prefs} setPref={setPref} />;
      case "memory":
        return <H5Memory prefs={prefs} setPref={setPref} />;
      default:
        return null;
    }
  };

  return (
    <section className={`settings${open ? " on" : ""}`} aria-label="设置" aria-hidden={!open}>
      <div className="st-top">
        <button
          type="button"
          className="icon-btn"
          data-testid="h5-settings-back"
          aria-label={view === "root" ? "关闭设置" : view === "profileEdit" ? "取消编辑并返回" : "返回"}
          onClick={() => {
            if (view === "root") onClose();
            else if (view === "profileEdit") cancelProfileEdit();
            else go("root");
          }}
        >
          <IcBack />
        </button>
        <h1 className="st-title" data-testid="h5-settings-title">
          {view === "root" ? "设置" : (VIEW_TITLE[view] ?? "")}
        </h1>
      </div>

      <div className="st-body">
        {view === "root" ? (
          <>
            <div className="pf">
              <div className="pf-cover">
                <button
                  type="button"
                  className="pf-avatar-btn"
                  data-testid="h5-settings-avatar-trigger"
                  aria-label="编辑资料"
                  title="编辑资料"
                  onClick={() => enterProfileEdit("root")}
                >
                  <span className="cov cov-c">
                    {avatar.src ? (
                      <img key={avatar.src} className="avatar-img" src={avatar.src} alt="" onError={avatar.onError} />
                    ) : (
                      initial
                    )}
                  </span>
                </button>
              </div>
              <button
                type="button"
                className="pf-name pf-name-btn"
                data-testid="h5-profile-entry"
                aria-label={`编辑资料：${accountName || "未设置昵称"}`}
                onClick={() => enterProfileEdit("root")}
              >
                {accountName || "—"}
                <IcArrowRight />
              </button>
              <div className="pf-id">账号：{shownId}</div>
              <button type="button" className="pf-btn" onClick={() => go("account")}>
                账号管理
              </button>
            </div>
            {avatarMsg && (
              <div
                className={`acc-note avatar-result${avatarMsg.err ? " is-err" : ""}`}
                role="status"
                aria-live="polite"
                data-testid="h5-profile-saved-msg"
              >
                {avatarMsg.text}
              </div>
            )}

            <div className="st-card">
              {row(
                "标准套餐",
                "plans",
                <span className="si si-blue">
                  <IcStarFill />
                </span>
              )}
              {row(
                "订阅与额度管理",
                "billing",
                <span className="si si-blue">
                  <IcClockFill />
                </span>
              )}
              {row(
                "插件·技能·连接器",
                "connectors",
                <span className="si si-purple">
                  <IcPuzzle />
                </span>
              )}
            </div>

            <div className="st-card">
              {row("形象", "profile", <span className="si si-face">🧑</span>)}
              {row(
                "声音",
                "voice",
                <span className="si si-purple">
                  <IcSpeaker />
                </span>
              )}
              {row("字号与背景", "appearance", <span className="si si-gray">AA</span>)}
              {row(
                "记忆",
                "memory",
                <span className="si si-blue">
                  <IcPuzzle />
                </span>,
                prefs.memory_enabled ? "已开启" : "已关闭"
              )}
              {row(
                "通知设置",
                "notice",
                <span className="si si-purple">
                  <IcBell />
                </span>
              )}
            </div>

            <div className="st-card">
              {row(
                "安全中心",
                "security",
                <span className="si si-gray">🔒</span>
              )}
              {row(
                "工作模式设置",
                "workmode",
                <span className="si si-blue">⚙</span>,
                prefs.work_mode === "auto" ? "自动执行" : prefs.work_mode === "confirm" ? "每步确认" : "只读"
              )}
              {row(
                "快捷键设置",
                "shortcuts",
                <span className="si si-gray">⌨</span>
              )}
            </div>

            <div className="st-card">
              {row(
                "数据管理",
                "data",
                <span className="si si-blue">▤</span>
              )}
              {row(
                "已归档内容",
                "archived",
                <span className="si si-purple">▥</span>
              )}
              {row(
                "隐私与权限",
                "privacy",
                <span className="si si-gray">◍</span>
              )}
              {row(
                "可用设备",
                "devices",
                <span className="si si-blue">▭</span>
              )}
            </div>

            <div className="st-card">
              <button type="button" className="sr" onClick={onNewTopic}>
                <span className="si si-blue">
                  <IcBubble />
                </span>
                <b>开启新话题</b>
                <span className="chev" />
              </button>
            </div>
          </>
        ) : view === "profileEdit" ? (
          <>
            <div className="st-card profile-edit-card" data-testid="h5-profile-edit" aria-busy={editBusy}>
              <div className="acc-block">
                <div className="avatar-panel-title">头像</div>
                <div className="profile-edit-avatar-row">
                  <div
                    className={`avatar-preview${editBusy ? " is-loading" : ""}`}
                    data-testid="h5-profile-edit-avatar-preview"
                  >
                    {avatarFile && avatarPreview ? (
                      <img src={avatarPreview} alt="头像预览" />
                    ) : !pendingAvatarRemove && avatar.src ? (
                      <img key={avatar.src} src={avatar.src} alt="当前头像" onError={avatar.onError} />
                    ) : (
                      <span>{initial}</span>
                    )}
                    {editBusy && <span className="avatar-spinner" aria-hidden="true" />}
                  </div>
                  <div className="profile-edit-avatar-body">
                    <span className="avatar-panel-tip">
                      支持 JPG、PNG、WebP，不超过 2MB。选择图片后可预览，点击底部「确认」保存。
                    </span>
                    <input
                      ref={avatarInputRef}
                      className="avatar-file-input"
                      type="file"
                      accept={AVATAR_ACCEPT}
                      data-testid="h5-profile-edit-avatar-input"
                      aria-label="选择头像图片"
                      onChange={onAvatarPick}
                      disabled={editBusy}
                      hidden
                    />
                    <div className="profile-edit-avatar-actions">
                      <button
                        type="button"
                        className="acc-btn ghost"
                        data-testid="h5-profile-edit-avatar-choose"
                        disabled={editBusy}
                        onClick={() => avatarInputRef.current?.click()}
                      >
                        {avatarFile ? "重新选择" : "选择图片"}
                      </button>
                      {(avatarUrl || pendingAvatarRemove) && (
                        <button
                          type="button"
                          className="acc-btn ghost"
                          data-testid="h5-profile-edit-avatar-remove"
                          disabled={editBusy}
                          onClick={togglePendingAvatarRemove}
                        >
                          {pendingAvatarRemove ? "取消移除" : "恢复默认头像"}
                        </button>
                      )}
                    </div>
                    {avatarFile && (
                      <div className="avatar-file-meta" data-testid="h5-profile-edit-avatar-file-meta">
                        {avatarFile.name} · {formatFileSize(avatarFile.size)}
                      </div>
                    )}
                    {pendingAvatarRemove && (
                      <div className="acc-note" data-testid="h5-profile-edit-remove-hint">
                        确认后将恢复默认头像。
                      </div>
                    )}
                    {avatarErr && (
                      <div
                        className="acc-note is-err"
                        role="alert"
                        data-testid="h5-profile-edit-avatar-error"
                      >
                        {avatarErr}
                      </div>
                    )}
                  </div>
                </div>
              </div>
              <div className="acc-block profile-edit-name-block">
                <label className="acc-label" htmlFor="h5-profile-edit-nickname">
                  昵称
                </label>
                <input
                  id="h5-profile-edit-nickname"
                  className="acc-input"
                  value={nickname}
                  maxLength={24}
                  onChange={(event) => {
                    nicknameDirtyRef.current = true;
                    setNickname(event.target.value);
                    if (editErr) setEditErr(null);
                  }}
                  placeholder={accountName || "昵称"}
                  aria-label="昵称"
                  data-testid="h5-profile-edit-nickname"
                  disabled={editBusy}
                />
                <div className="acc-help">昵称与头像将同步显示在顶栏、侧栏与账号卡片中。</div>
                {editErr && (
                  <div
                    className="acc-note is-err"
                    role="alert"
                    data-testid="h5-profile-edit-error"
                  >
                    {editErr}
                  </div>
                )}
              </div>
            </div>
            <div className="profile-edit-actions" data-testid="h5-profile-edit-actions">
              <button
                type="button"
                className="acc-btn ghost"
                data-testid="h5-profile-edit-cancel"
                disabled={editBusy}
                onClick={cancelProfileEdit}
              >
                取消
              </button>
              <button
                type="button"
                className="acc-btn"
                data-testid="h5-profile-edit-confirm"
                disabled={editBusy}
                onClick={() => void confirmProfileEdit()}
              >
                {savingEdit ? "保存中…" : "确认"}
              </button>
            </div>
          </>
        ) : (
          <>
            {view === "account" ? (
              <>
                {meError && <div className="set-hint">{meError}</div>}

                <div className="st-card acc-summary" data-testid="h5-account-summary">
                  <div className="acc-summary-main">
                    <button
                      type="button"
                      className="acc-avatar-btn"
                      data-testid="h5-account-avatar-trigger"
                      aria-label="编辑资料"
                      title="编辑资料"
                      onClick={() => enterProfileEdit("account")}
                    >
                      <span className="acc-avatar">
                        {avatar.src ? (
                          <img key={avatar.src} className="avatar-img" src={avatar.src} alt="" onError={avatar.onError} />
                        ) : (
                          initial
                        )}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="acc-summary-text acc-name-btn"
                      data-testid="h5-account-name-trigger"
                      aria-label={`编辑资料：${accountName || "未设置昵称"}`}
                      onClick={() => enterProfileEdit("account")}
                    >
                      <b>{accountName || "未设置昵称"}</b>
                      <i>账号：{shownId}</i>
                      <em>部门：{deptText}</em>
                    </button>
                    <span className="chev acc-entry-chev" aria-hidden="true" />
                  </div>
                  <button
                    type="button"
                    className="acc-link"
                    data-testid="h5-account-security"
                    onClick={() => go("security")}
                  >
                    <span>
                      <b>安全中心</b>
                      <i>管理登录设备与账号安全</i>
                    </span>
                    <span className="chev" />
                  </button>
                </div>
                {avatarMsg && (
                  <div
                    className={`acc-note avatar-result${avatarMsg.err ? " is-err" : ""}`}
                    role="status"
                    aria-live="polite"
                    data-testid="h5-account-avatar-msg"
                  >
                    {avatarMsg.text}
                  </div>
                )}

                <div className="st-card" ref={pwdSectionRef} data-testid="h5-account-password">
                  <div className="acc-block">
                    <div className="acc-title">密码</div>
                    <label className="acc-label" htmlFor="h5-acc-old-pwd">
                      原密码
                    </label>
                    <input
                      id="h5-acc-old-pwd"
                      ref={oldPwdRef}
                      className="acc-input"
                      type="password"
                      autoComplete="current-password"
                      value={oldPwd}
                      onChange={(event) => {
                        setOldPwd(event.target.value);
                        if (pwdNote) setPwdNote(null);
                      }}
                      placeholder="原密码"
                      aria-label="原密码"
                      data-testid="h5-account-old-password"
                    />
                    <label className="acc-label" htmlFor="h5-acc-new-pwd">
                      新密码
                    </label>
                    <input
                      id="h5-acc-new-pwd"
                      className="acc-input"
                      type="password"
                      autoComplete="new-password"
                      value={newPwd}
                      onChange={(event) => {
                        setNewPwd(event.target.value);
                        if (pwdNote) setPwdNote(null);
                      }}
                      placeholder="新密码（8-64 位，含字母和数字）"
                      aria-label="新密码"
                      data-testid="h5-account-new-password"
                    />
                    <label className="acc-label" htmlFor="h5-acc-confirm-pwd">
                      确认新密码
                    </label>
                    <input
                      id="h5-acc-confirm-pwd"
                      className="acc-input"
                      type="password"
                      autoComplete="new-password"
                      value={confirmPwd}
                      onChange={(event) => {
                        setConfirmPwd(event.target.value);
                        if (pwdNote) setPwdNote(null);
                      }}
                      placeholder="确认新密码"
                      aria-label="确认新密码"
                      data-testid="h5-account-confirm-password"
                    />
                    <button
                      type="button"
                      className="acc-btn"
                      data-testid="h5-account-save-password"
                      onClick={() => void savePwd()}
                      disabled={savingPwd}
                    >
                      {savingPwd ? "修改中…" : "修改密码"}
                    </button>
                    <div className="acc-help">新密码需为 8-64 位，且同时包含字母和数字；修改成功后当前登录状态保持有效。</div>
                    {pwdNote && (
                      <div
                        className={`acc-note${pwdNote.err ? " is-err" : ""}`}
                        role="status"
                        aria-live="polite"
                        data-testid="h5-account-password-msg"
                      >
                        {pwdNote.text}
                      </div>
                    )}
                  </div>
                </div>

                <div className="st-card">
                  <div className="acc-title">会话</div>
                  <button
                    type="button"
                    className="sr acc-switch"
                    data-testid="h5-account-switch"
                    onClick={() => setSwitchConfirmOpen((v) => !v)}
                  >
                    <span className="acc-logout-text">
                      <b>切换账号</b>
                      <i>退出当前账号并返回登录页，登录其他账号</i>
                    </span>
                    <span className="chev" />
                  </button>
                  {switchConfirmOpen && (
                    <div className="acc-switch-confirm" data-testid="h5-account-switch-confirm" ref={switchConfirmRef}>
                      <div className="acc-switch-warn">
                        切换账号将退出当前账号 {shownId}；取消不会影响当前登录状态。
                      </div>
                      <div className="acc-switch-actions">
                        <button
                          type="button"
                          className="acc-btn ghost"
                          data-testid="h5-account-switch-cancel"
                          onClick={() => setSwitchConfirmOpen(false)}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="acc-btn danger"
                          data-testid="h5-account-switch-confirm-yes"
                          onClick={() => {
                            setSwitchConfirmOpen(false);
                            onLogout();
                          }}
                        >
                          确认切换
                        </button>
                      </div>
                    </div>
                  )}
                  <button
                    type="button"
                    className="sr sr-danger acc-logout"
                    data-testid="h5-account-logout"
                    onClick={onLogout}
                  >
                    <span className="acc-logout-text">
                      <b>退出登录</b>
                      <i>退出后返回登录页，可使用其他账号登录</i>
                    </span>
                    <span className="chev" />
                  </button>
                </div>
              </>
            ) : (
              sectionBody()
            )}
          </>
        )}
      </div>
    </section>
  );
}
