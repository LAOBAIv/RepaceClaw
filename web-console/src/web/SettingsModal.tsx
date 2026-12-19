import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError, api, type AuthMeResponse } from "../api/client";
import { api as sharedApi } from "../shared/api";
import { DEFAULT_MODEL_KEY, readModelMap, setDefaultModel } from "../shared/modelPrefs";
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
import {
  forceMeRefresh,
  publishAvatarChanged,
  useAvatarUpdates,
  useMeUpdates
} from "../shared/avatarSync";
import { useApp } from "../shared/store";
import { usePrefs, type Prefs } from "../shared/prefs";
import {
  AppearanceSection,
  ArchivedSection,
  BillingSection,
  ConnectorsSection,
  DataSection,
  DevicesSection,
  NoticeSection,
  PlansSection,
  PrivacySection,
  SecuritySection,
  ShortcutSection,
  WorkModeSection
} from "./SettingsPages";

/** 开关与选项状态：刷新后保留 */
export const SETTINGS_KEY = "repace_settings_v1";

/** 14 项导航：文案、顺序、图标字与配色全部取自确认版-PC端.html 527 行起 */
interface NavItem {
  t: string;
  ic: string;
  bg: string;
  fg: string;
}

const NAV: NavItem[] = [
  { t: "账号管理", ic: "人", bg: "#EAF1FF", fg: "#2F6BFF" },
  { t: "标准套餐", ic: "星", bg: "#EDEAFF", fg: "#6B5BFF" },
  { t: "订阅与额度管理", ic: "费", bg: "#E8F3FF", fg: "#2E8CFF" },
  { t: "通用", ic: "设", bg: "#EDEFF3", fg: "#4A4A55" },
  { t: "插件·技能·连接器", ic: "接", bg: "#E6F6EF", fg: "#12A66A" },
  { t: "外观", ic: "色", bg: "#E9F8EC", fg: "#2FAE4B" },
  { t: "通知设置", ic: "铃", bg: "#F1EBFF", fg: "#7B57E0" },
  { t: "工作模式设置", ic: "工", bg: "#E8F0FF", fg: "#3B7BFF" },
  { t: "快捷键设置", ic: "键", bg: "#EEF0F4", fg: "#5A5A63" },
  { t: "数据管理", ic: "库", bg: "#E7F4FF", fg: "#1E8FD6" },
  { t: "已归档内容", ic: "档", bg: "#EAF7EE", fg: "#2FAE4B" },
  { t: "隐私与权限", ic: "锁", bg: "#E9EEFF", fg: "#4B6BE0" },
  { t: "可用设备", ic: "机", bg: "#E9F1FF", fg: "#2F6BFF" },
  { t: "安全中心", ic: "盾", bg: "#E8F2FF", fg: "#1E8FD6" }
];

const DEFAULT_NAV = "通用";
const PROFILE_EDIT_NAV = "资料编辑";

/** 设置导航按管理员/用户心智分组；保留原有 14 项与顺序，避免破坏既有书签与自动化选择器 */
const NAV_GROUPS: { label: string; items: string[] }[] = [
  { label: "账号与订阅", items: ["账号管理", "标准套餐", "订阅与额度管理"] },
  { label: "偏好设置", items: ["通用", "插件·技能·连接器", "外观", "通知设置", "工作模式设置", "快捷键设置"] },
  { label: "数据、设备与安全", items: ["数据管理", "已归档内容", "隐私与权限", "可用设备", "安全中心"] }
];

/** 开关默认态（存储键与文案解耦，改文案不会让旧数据错位）：
 *  sw1 开机自动启动 开 / sw2 回答附带相关视频 开 / sw3 打开本地文件 开 / sw4 打开网页链接 关 */
const SWITCH_DEFAULTS: Record<string, boolean> = {
  sw1: true,
  sw2: true,
  sw3: true,
  sw4: false
};

/** 旧版本把开关文案当存储键，这里只按「行名后缀」认旧键做一次迁移——
 *  不写死旧文案，也就不会把第三方品牌名带进产物 */
const LEGACY_SUFFIX: Record<string, string> = {
  开机自动启动: "sw1",
  回答附带相关视频: "sw2",
  工作内打开本地文件: "sw3",
  工作内打开网页链接: "sw4"
};

type SelectRowId = "voice" | "send_key" | "default_model";

interface SelectRow {
  kind: "select";
  id: SelectRowId;
  ic: string;
  bg: string;
  fg: string;
  lb: string;
}

interface SwitchRow {
  kind: "switch";
  /** 存储键：与文案无关的固定 id */
  id: string;
  ic: string;
  bg: string;
  fg: string;
  lb: string;
}

type Row = SelectRow | SwitchRow;

const FALLBACK_MODELS: { id: string; name: string }[] = [
  { id: "deepseek-flash", name: "DeepSeek Flash" },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" }
];

const GROUPS: { label: string; rows: Row[] }[] = [
  {
    label: "偏好设置",
    rows: [
      { kind: "select", id: "voice", ic: "声", bg: "#F1EBFF", fg: "#7B57E0", lb: "声音选择" },
      { kind: "switch", id: "sw1", ic: "启", bg: "#E9F8EC", fg: "#2FAE4B", lb: "开机自动启动" }
    ]
  },
  {
    label: "问答",
    rows: [
      { kind: "select", id: "default_model", ic: "模", bg: "#F1EBFF", fg: "#7B57E0", lb: "新对话默认模型" },
      { kind: "select", id: "send_key", ic: "发", bg: "#EAF1FF", fg: "#2F6BFF", lb: "发送按键设置" },
      { kind: "switch", id: "sw2", ic: "播", bg: "#EAF1FF", fg: "#2F6BFF", lb: "回答附带相关视频" }
    ]
  },
  {
    label: "文件与产物",
    rows: [
      { kind: "switch", id: "sw3", ic: "夹", bg: "#FFF0E6", fg: "#E2833A", lb: "在 RepaceClaw 内打开本地文件" },
      { kind: "switch", id: "sw4", ic: "链", bg: "#E6F4FF", fg: "#1E8FD6", lb: "在 RepaceClaw 内打开网页链接" }
    ]
  }
];

type SwitchState = Record<string, boolean>;

function readSwitches(): SwitchState {
  const base: SwitchState = { ...SWITCH_DEFAULTS };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as { switches?: Record<string, unknown> };
    const saved = parsed?.switches ?? {};
    for (const [key, value] of Object.entries(saved)) {
      if (typeof value !== "boolean") continue;
      if (key in base) {
        /* 新键（sw1..sw4）直接用 */
        base[key] = value;
        continue;
      }
      /* 旧数据：键是当年的行文案，按后缀认出是哪一项，值照搬 */
      const suffix = Object.keys(LEGACY_SUFFIX).find((s) => key.endsWith(s));
      if (suffix) base[LEGACY_SUFFIX[suffix]] = value;
    }
  } catch {
    /* 坏数据按默认处理 */
  }
  return base;
}

function writeSwitches(next: SwitchState): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ switches: next }));
  } catch {
    /* 隐私模式下写不进去，不影响使用 */
  }
}

function detailOf(err: unknown): string {
  if (err instanceof ApiError) {
    const body = err.body?.trim() ?? "";
    if (body) {
      try {
        const parsed = JSON.parse(body) as { detail?: unknown; message?: unknown; error?: { message?: unknown; detail?: unknown } };
        if (typeof parsed.detail === "string" && parsed.detail.trim()) return parsed.detail.trim();
        if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim();
        if (typeof parsed.error?.message === "string" && parsed.error.message.trim()) return parsed.error.message.trim();
        if (typeof parsed.error?.detail === "string" && parsed.error.detail.trim()) return parsed.error.detail.trim();
      } catch {
        /* 非 JSON 原样返回 */
      }
      if (body.length <= 120) return body;
    }
    return `接口返回 ${err.status}`;
  }
  return (err as Error)?.message ?? "请求失败";
}

function apiGone(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 501);
}

function msgOf(err: unknown): string {
  if (apiGone(err)) return "服务端尚未启用该接口";
  if (err instanceof ApiError && err.status === 401) return "登录已失效，请重新登录";
  return detailOf(err);
}

function avatarErrorText(err: unknown): string {
  if (apiGone(err)) return "服务端尚未启用头像接口";
  if (err instanceof ApiError) {
    if (err.status === 401) return "登录已失效，请重新登录";
    if (err.status === 413) return "图片大小不能超过 2MB";
    if (err.status === 415) return "仅支持 JPG、PNG、WebP 格式的图片";
    if (err.status === 400) return detailOf(err) || "图片不符合要求，请重新选择";
  }
  return detailOf(err);
}

const IcSearch = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <circle cx="11" cy="11" r="7" />
    <path d="M20 20l-3.6-3.6" />
  </svg>
);

const IcClose = () => (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <path d="M6 6l12 12M18 6L6 18" />
  </svg>
);

const IcBackArrow = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M15 5l-7 7 7 7" />
  </svg>
);

interface Props {
  open: boolean;
  onClose: () => void;
  /** 关闭后焦点回到头像 */
  returnFocusRef: React.RefObject<HTMLElement | null>;
  /** 昵称/头像保存后回传，顶栏头像、账号卡与底部账号卡就地更新 */
  onProfileSaved: (displayName: string, avatarUrl: string) => void;
}

export function SettingsModal({ open, onClose, returnFocusRef, onProfileSaved }: Props) {
  const userId = useApp((s) => s.userId);
  const logout = useApp((s) => s.logout);

  const [nav, setNav] = useState<string>(DEFAULT_NAV);
  const [query, setQuery] = useState("");
  const [switches, setSwitches] = useState<SwitchState>(() => readSwitches());
  const [models, setModels] = useState<{ id: string; name: string }[]>(FALLBACK_MODELS);
  const [defaultModel, setDefaultModelState] = useState<string>(() => readModelMap()[DEFAULT_MODEL_KEY] ?? "");
  const [me, setMe] = useState<AuthMeResponse | null>(null);
  const [apiMissing, setApiMissing] = useState(false);
  const [meError, setMeError] = useState<string | null>(null);
  /* 偏好统一走后端 /prefs，本地只做缓存（通用页的四个开关也写这里） */
  const { prefs, setPref } = usePrefs(open);
  const SWITCH_PREF: Record<string, keyof Prefs> = {
    sw1: "autostart",
    sw2: "answer_video",
    sw3: "open_local_file",
    sw4: "open_web_link"
  };

  const [nickname, setNickname] = useState("");
  const [profileMsg, setProfileMsg] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);

  const [pwd, setPwd] = useState({ old: "", next: "", confirm: "" });
  const [pwdMsg, setPwdMsg] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [savingPwd, setSavingPwd] = useState(false);

  /* 头像：资料编辑页草稿 / 预览 / 结果提示（账号页不再内联编辑） */
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [pendingAvatarRemove, setPendingAvatarRemove] = useState(false);
  const [avatarPreview, setAvatarPreview] = useState("");
  const [avatarErr, setAvatarErr] = useState<string | null>(null);
  const [avatarMsg, setAvatarMsg] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

  const searchRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const pwdSectionRef = useRef<HTMLDivElement>(null);
  const oldPwdRef = useRef<HTMLInputElement>(null);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const avatarBusyRef = useRef(false);
  /** 用户是否手动编辑过昵称草稿：未编辑时服务端 /auth/me 晚到必须同步草稿而不是提交旧值 */
  const nicknameDirtyRef = useRef(false);
  const [focusPwdRequest, setFocusPwdRequest] = useState(false);
  const savedCb = useRef(onProfileSaved);
  savedCb.current = onProfileSaved;
  const avatar = useAvatarFallback(me?.avatar_url);

  /* 订阅全局 /auth/me 刷新结果与头像广播，保证其它标签页或轮询更新时设置页同步 */
  useMeUpdates((next) => {
    setMe(next);
    setApiMissing(false);
    avatar.reset();
  });
  useAvatarUpdates((payload) => {
    setMe((prev) => ({ ...(prev ?? { user_id: payload.user_id }), avatar_url: payload.avatar_url }));
    avatar.reset();
  });

  const loadAccountMe = useCallback(
    (notifyProfile: boolean) => {
      let alive = true;
      setMeError(null);
      forceMeRefresh()
        .then((res) => {
          if (!alive || !res) return;
          setMe(res);
          setApiMissing(false);
          const name = (res.display_name ?? "").trim() || res.user_id || userId || "";
          const nextAvatar = normalizeAvatarUrl(res.avatar_url);
          if (notifyProfile && name) savedCb.current(name, nextAvatar);
          if (res.user_id || userId) {
            writeProfileCache(res.user_id || userId, { display_name: name, avatar_url: nextAvatar });
          }
        })
        .catch((err) => {
          if (!alive) return;
          if (apiGone(err)) {
            setApiMissing(true);
            return;
          }
          setMeError(msgOf(err));
        });
      return () => {
        alive = false;
      };
    },
    [userId]
  );

  /* 真实账号信息：每次进入设置 / 账号管理 / 资料编辑时强制刷新 /auth/me；404/501 不白屏 */
  useEffect(() => {
    if (!open) return;
    return loadAccountMe(true);
  }, [open, loadAccountMe]);

  useEffect(() => {
    if (!open || (nav !== "账号管理" && nav !== PROFILE_EDIT_NAV)) return;
    return loadAccountMe(true);
  }, [open, nav, loadAccountMe]);

  /* 新对话默认模型：模型清单取自真实 /models，值与聊天页共用 localStorage；已选的可见生效 */
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const stored = readModelMap()[DEFAULT_MODEL_KEY];
    if (stored) setDefaultModelState(stored);
    sharedApi
      .listModelsDetailed()
      .then((res) => {
        if (!alive) return;
        const list = (res.models ?? [])
          .filter((m) => m.enabled !== false)
          .map((m) => ({ id: m.id, name: m.name || m.id }));
        if (list.length) setModels(list);
        const fallbackId = res.default_id ?? res.default ?? list[0]?.id ?? FALLBACK_MODELS[0].id;
        const current = stored || readModelMap()[DEFAULT_MODEL_KEY];
        const valid = current && (!list.length || list.some((m) => m.id === current));
        setDefaultModelState(valid ? current : fallbackId);
      })
      .catch(() => {
        if (!alive) return;
        const current = stored || readModelMap()[DEFAULT_MODEL_KEY];
        setDefaultModelState(current || FALLBACK_MODELS[0].id);
      });
    return () => {
      alive = false;
    };
  }, [open]);

  const displayNameRaw = (me?.display_name ?? "").trim();
  const accountId = (me?.user_id ?? userId ?? "").trim();
  const profileName = displayNameRaw || accountId;
  const displayName = profileName || "未登录";
  const avatarUrl = normalizeAvatarUrl(me?.avatar_url);
  const initial = (displayName.trim().charAt(0) || "A").toUpperCase();
  const dept = (me?.dept_name ?? me?.dept_id ?? "").trim() || (apiMissing ? "服务端尚未启用该接口" : "—");

  /* 关闭时重置一次性消息与编辑草稿，下次打开不复现旧提示 */
  useEffect(() => {
    if (open) return;
    nicknameDirtyRef.current = false;
    setProfileMsg(null);
    setPwdMsg(null);
    setPwd({ old: "", next: "", confirm: "" });
    setFocusPwdRequest(false);
    setAvatarFile(null);
    setPendingAvatarRemove(false);
    setAvatarErr(null);
    setAvatarMsg(null);
    setNav((prev) => (prev === PROFILE_EDIT_NAV ? "账号管理" : prev));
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

  /* 离开资料编辑页时丢弃未提交草稿，避免残留预览/错误 */
  useEffect(() => {
    if (nav === PROFILE_EDIT_NAV) return;
    nicknameDirtyRef.current = false;
    setAvatarFile(null);
    setPendingAvatarRemove(false);
    setAvatarErr(null);
    setProfileMsg(null);
  }, [nav]);

  /* 资料编辑页：用户未手动改动昵称时，服务端 /auth/me 晚到后同步草稿，避免提交旧昵称覆盖新值 */
  useEffect(() => {
    if (!open || nav !== PROFILE_EDIT_NAV || nicknameDirtyRef.current) return;
    setNickname(profileName);
  }, [open, nav, profileName]);

  /* 从「安全中心 → 修改密码」跳回账号管理时，滚动到密码卡片并聚焦原密码 */
  useEffect(() => {
    if (!open || nav !== "账号管理" || !focusPwdRequest) return;
    const timer = window.setTimeout(() => {
      pwdSectionRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
      oldPwdRef.current?.focus();
      setFocusPwdRequest(false);
    }, 60);
    return () => window.clearTimeout(timer);
  }, [open, nav, focusPwdRequest]);

  /* 打开时：锁背景滚动、焦点进搜索框、Esc 关闭、Tab 不跑出面板；关闭时回焦头像 */
  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const active = document.activeElement as HTMLElement | null;
    if (active && active !== document.body && !boxRef.current?.contains(active)) {
      /* 先把正在输入的会话焦点收走（草稿在 React state 里，不丢），再进搜索框 */
      active.blur();
    }
    const timer = window.setTimeout(() => searchRef.current?.focus(), 0);

    const focusables = (): HTMLElement[] => {
      const box = boxRef.current;
      if (!box) return [];
      return Array.from(
        box.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.offsetParent !== null);
    };

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (avatarBusyRef.current) return;
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const list = focusables();
      if (!list.length) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      }
    };

    document.addEventListener("keydown", onKey, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("keydown", onKey, true);
      document.body.style.overflow = prevOverflow;
      returnFocusRef.current?.focus();
    };
  }, [open, onClose, returnFocusRef]);

  const toggleSwitch = useCallback(
    (id: string) => {
      const key = SWITCH_PREF[id];
      const nextOn = key ? !prefs[key] : !switches[id];
      if (key) setPref(key, nextOn as never);
      setSwitches((prev) => {
        const next = { ...prev, [id]: nextOn };
        /* 本地缓存继续维护：断网时设置页读的还是这份 */
        writeSwitches(next);
        return next;
      });
    },
    [prefs, setPref, SWITCH_PREF] // eslint-disable-line react-hooks/exhaustive-deps
  );

  const navGroupsShown = useMemo(() => {
    const q = query.trim();
    return NAV_GROUPS.map((group) => ({
      label: group.label,
      items: group.items
        .map((title) => NAV.find((item) => item.t === title))
        .filter((item): item is NavItem => !!item && (!q || item.t.includes(q)))
    })).filter((group) => group.items.length > 0);
  }, [query]);

  const enterProfileEdit = () => {
    if (avatarBusyRef.current) return;
    nicknameDirtyRef.current = false;
    setNickname(profileName);
    setAvatarFile(null);
    setPendingAvatarRemove(false);
    setAvatarErr(null);
    setProfileMsg(null);
    setAvatarMsg(null);
    setNav(PROFILE_EDIT_NAV);
  };

  const cancelProfileEdit = () => {
    if (avatarBusyRef.current) return;
    nicknameDirtyRef.current = false;
    setNickname(profileName);
    setAvatarFile(null);
    setPendingAvatarRemove(false);
    setAvatarErr(null);
    setProfileMsg(null);
    setNav("账号管理");
  };

  const togglePendingAvatarRemove = () => {
    if (avatarBusyRef.current) return;
    setAvatarErr(null);
    setProfileMsg(null);
    setPendingAvatarRemove((prev) => {
      const next = !prev;
      if (next) setAvatarFile(null);
      return next;
    });
  };

  const onAvatarPick = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    /* 允许再次选择同一文件 */
    event.target.value = "";
    if (!file) return;
    const invalid = validateAvatarFile(file);
    if (invalid) {
      setAvatarErr(invalid);
      return;
    }
    setAvatarErr(null);
    setProfileMsg(null);
    setPendingAvatarRemove(false);
    setAvatarFile(file);
  };

  const confirmProfileEdit = async () => {
    if (avatarBusyRef.current) return;
    const editedName = resolveEditedNickname(nickname, nicknameDirtyRef.current, profileName);
    if (editedName.error) {
      setProfileMsg({ tone: "err", text: editedName.error });
      return;
    }
    const nextName = editedName.value;
    const hasNameChange = editedName.changed;
    const hasAvatarChange = pendingAvatarRemove || !!avatarFile;
    if (!hasNameChange && !hasAvatarChange) {
      setProfileMsg(null);
      nicknameDirtyRef.current = false;
      setNickname(profileName);
      setNav("账号管理");
      return;
    }
    if (avatarFile) {
      const invalid = validateAvatarFile(avatarFile);
      if (invalid) {
        setAvatarErr(invalid);
        return;
      }
    }
    avatarBusyRef.current = true;
    setSavingProfile(true);
    setProfileMsg(null);
    setAvatarErr(null);
    setAvatarMsg(null);
    let savedName = profileName || nextName;
    let savedAvatar = avatarUrl;
    let touchedAvatar = false;
    try {
      if (hasNameChange) {
        try {
          const res = await api.updateMe(nextName);
          savedName = (res?.display_name ?? "").trim() || nextName;
          setMe((prev) => ({
            ...(prev ?? { user_id: accountId }),
            ...res,
            display_name: savedName,
            avatar_url: normalizeAvatarUrl(prev?.avatar_url)
          }));
          setApiMissing(false);
          setNickname(savedName);
        } catch (err) {
          if (apiGone(err)) setApiMissing(true);
          setProfileMsg({
            tone: "err",
            text: apiGone(err) ? "服务端尚未启用该接口" : msgOf(err)
          });
          return;
        }
      }
      if (hasAvatarChange) {
        if (pendingAvatarRemove) {
          try {
            const res = await api.deleteAvatar();
            savedAvatar = normalizeAvatarUrl(res?.avatar_url);
            touchedAvatar = true;
          } catch (err) {
            setAvatarErr(avatarErrorText(err));
            return;
          }
        } else if (avatarFile) {
          try {
            const res = await api.uploadAvatar(avatarFile);
            const nextUrl = normalizeAvatarUrl(res?.avatar_url);
            if (!nextUrl) throw new Error("服务端未返回头像地址");
            savedAvatar = nextUrl;
            touchedAvatar = true;
          } catch (err) {
            setAvatarErr(avatarErrorText(err));
            return;
          }
        }
      }
      const uid = accountId || me?.user_id || userId || "";
      setMe((prev) => ({
        ...(prev ?? { user_id: uid }),
        display_name: savedName,
        avatar_url: savedAvatar
      }));
      setApiMissing(false);
      if (touchedAvatar) avatar.reset();
      writeProfileCache(uid, { display_name: savedName, avatar_url: savedAvatar });
      if (touchedAvatar) publishAvatarChanged(uid, savedAvatar);
      savedCb.current(savedName, savedAvatar);
      nicknameDirtyRef.current = false;
      setNickname(savedName);
      setAvatarFile(null);
      setPendingAvatarRemove(false);
      setAvatarErr(null);
      setAvatarMsg({ tone: "ok", text: "资料已保存" });
      setNav("账号管理");
    } finally {
      avatarBusyRef.current = false;
      setSavingProfile(false);
    }
  };

  const submitPassword = async () => {
    const pwdError = validatePasswordChange(pwd.old, pwd.next, pwd.confirm);
    if (pwdError) {
      setPwdMsg({ tone: "err", text: pwdError });
      return;
    }
    setSavingPwd(true);
    setPwdMsg(null);
    try {
      await api.changePassword({ old_password: pwd.old, new_password: pwd.next });
      setPwd({ old: "", next: "", confirm: "" });
      setPwdMsg({ tone: "ok", text: "密码已更新" });
    } catch (err) {
      let text = msgOf(err);
      if (err instanceof ApiError && err.status === 401) text = "原密码不正确";
      else if (err instanceof ApiError && err.status === 400) text = detailOf(err);
      if (apiGone(err)) setApiMissing(true);
      setPwdMsg({ tone: "err", text });
    } finally {
      setSavingPwd(false);
    }
  };

  const renderRow = (row: Row) => {
    const icon = (
      <span className="ic" style={{ background: row.bg, color: row.fg }}>
        {row.ic}
      </span>
    );
    if (row.kind === "switch") {
      const prefKey = SWITCH_PREF[row.id];
      const on = prefKey ? Boolean(prefs[prefKey]) : Boolean(switches[row.id]);
      return (
        <div className="sgrow" key={row.id} data-lb={row.lb} data-sw={row.id}>
          {icon}
          <span className="lb">{row.lb}</span>
          <span
            className={`sw${on ? " on" : ""}`}
            role="switch"
            aria-checked={on}
            aria-label={row.lb}
            tabIndex={0}
            onClick={() => toggleSwitch(row.id)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                toggleSwitch(row.id);
              }
            }}
          />
        </div>
      );
    }
    let value = "";
    let options: { value: string; label: string }[] = [];
    let onChange: (next: string) => void = () => {};
    if (row.id === "voice") {
      value = prefs.voice;
      options = [
        { value: "gentle", label: "温柔桃子" },
        { value: "clear", label: "清亮" },
        { value: "calm", label: "沉稳" }
      ];
      onChange = (next) => setPref("voice", next as Prefs["voice"]);
    } else if (row.id === "send_key") {
      value = prefs.shortcuts.send || "Enter";
      options = [
        { value: "Enter", label: "Enter 发送" },
        { value: "Ctrl+Enter", label: "Ctrl+Enter 发送" }
      ];
      if (!options.some((o) => o.value === value)) options.push({ value, label: `${value} 发送` });
      onChange = (next) => setPref("shortcuts", { ...prefs.shortcuts, send: next });
    } else {
      value = defaultModel;
      options = models.map((m) => ({ value: m.id, label: m.name }));
      if (value && !options.some((o) => o.value === value)) options.unshift({ value, label: value });
      onChange = (next) => {
        const map = setDefaultModel(next);
        setDefaultModelState(map[DEFAULT_MODEL_KEY] ?? next);
      };
    }
    return (
      <div className="sgrow" key={row.id} data-lb={row.lb} data-setting={row.id}>
        {icon}
        <span className="lb">{row.lb}</span>
        <select
          className="svsel"
          aria-label={row.lb}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
    );
  };

  const editBusy = savingProfile;

  const generalBody = (
    <>
      {GROUPS.map((group) => (
        <div key={group.label}>
          <div className="sglabel">{group.label}</div>
          <div className="sgroup">{group.rows.map(renderRow)}</div>
        </div>
      ))}
    </>
  );

  const profileEditBody = (
    <>
      <div className="profile-edit-page" data-testid="profile-edit-page" aria-busy={editBusy}>
        <div className="sglabel">头像</div>
        <div className="avatar-panel profile-edit-avatar-panel" data-testid="profile-edit-avatar-panel">
          <div className="avatar-panel-main">
            <div className={`avatar-preview${editBusy ? " is-loading" : ""}`} data-testid="profile-edit-avatar-preview">
              {avatarFile && avatarPreview ? (
                <img src={avatarPreview} alt="头像预览" />
              ) : !pendingAvatarRemove && avatar.src ? (
                <img key={avatar.src} src={avatar.src} alt="当前头像" onError={avatar.onError} />
              ) : (
                <span>{initial}</span>
              )}
              {editBusy && <span className="avatar-spinner" aria-hidden="true" />}
            </div>
            <div className="avatar-panel-body">
              <span className="avatar-panel-tip">
                支持 JPG、PNG、WebP 格式，文件大小不超过 2MB。页面内同时编辑头像与昵称，点击底部「确认」一次保存。
              </span>
              <input
                ref={avatarInputRef}
                className="avatar-file-input"
                type="file"
                accept={AVATAR_ACCEPT}
                data-testid="profile-edit-avatar-input"
                aria-label="选择头像图片"
                onChange={onAvatarPick}
                disabled={editBusy}
                hidden
              />
              <div className="avatar-panel-actions">
                <button
                  type="button"
                  className="sbtn ghost"
                  data-testid="profile-edit-avatar-choose"
                  disabled={editBusy}
                  onClick={() => avatarInputRef.current?.click()}
                >
                  {avatarFile ? "重新选择" : "选择图片"}
                </button>
                {(avatarUrl || pendingAvatarRemove) && (
                  <button
                    type="button"
                    className="sbtn ghost"
                    data-testid="profile-edit-avatar-remove"
                    disabled={editBusy}
                    onClick={togglePendingAvatarRemove}
                  >
                    {pendingAvatarRemove ? "取消移除" : "恢复默认头像"}
                  </button>
                )}
              </div>
              {avatarFile && (
                <div className="avatar-file-meta" data-testid="profile-edit-avatar-file-meta">
                  {avatarFile.name} · {formatFileSize(avatarFile.size)}
                </div>
              )}
              {pendingAvatarRemove && (
                <div className="smsg note" data-testid="profile-edit-remove-hint">
                  确认后将恢复默认头像。
                </div>
              )}
              {avatarErr && (
                <div className="smsg err" role="alert" data-testid="profile-edit-avatar-error">
                  {avatarErr}
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="sglabel">昵称</div>
        <div className="sgroup">
          <div className="sgrow field">
            <label className="lb w" htmlFor="web-profile-edit-nickname">
              昵称
            </label>
            <input
              id="web-profile-edit-nickname"
              className="sin"
              value={nickname}
              maxLength={24}
              onChange={(event) => {
                nicknameDirtyRef.current = true;
                setNickname(event.target.value);
                if (profileMsg) setProfileMsg(null);
              }}
              placeholder={profileName || "请输入昵称"}
              aria-label="昵称"
              data-testid="profile-edit-nickname"
              disabled={editBusy}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void confirmProfileEdit();
                }
              }}
            />
          </div>
          <div className="sgrow acct-help">
            <span className="vl">昵称与头像保存后会同步显示在顶部账号、侧栏账号卡片与账号管理页中。</span>
          </div>
          {profileMsg && (
            <div
              className={`smsg ${profileMsg.tone}`}
              role="alert"
              aria-live="polite"
              data-testid="profile-edit-error"
            >
              {profileMsg.text}
            </div>
          )}
        </div>
      </div>
      <div className="profile-edit-actions" data-testid="profile-edit-actions">
        <button
          type="button"
          className="sbtn ghost"
          data-testid="profile-edit-cancel"
          disabled={editBusy}
          onClick={cancelProfileEdit}
        >
          取消
        </button>
        <button
          type="button"
          className="sbtn"
          data-testid="profile-edit-confirm"
          disabled={editBusy}
          onClick={() => void confirmProfileEdit()}
        >
          {savingProfile ? "保存中…" : "确认"}
        </button>
      </div>
    </>
  );

  const accountBody = (
    <>
      <div className="acct-summary" data-testid="account-summary">
        <div className="setuser acct">
          <button
            type="button"
            className="acct-avatar-btn"
            data-testid="account-avatar-trigger"
            aria-label="编辑资料"
            title="编辑资料"
            onClick={enterProfileEdit}
          >
            <span className="ua acct-ua">
              {avatar.src ? (
                <img className="avatar-img" src={avatar.src} alt="" onError={avatar.onError} />
              ) : (
                initial
              )}
            </span>
          </button>
          <button
            type="button"
            className="acct-name-btn"
            data-testid="account-name-trigger"
            aria-label={`编辑资料：${displayName}`}
            title="编辑资料"
            onClick={enterProfileEdit}
          >
            <b>{displayName}</b>
            <i>账号：{accountId || "未登录"}</i>
            <em className="acct-meta">部门：{dept}</em>
          </button>
        </div>
        <div className="acct-summary-actions">
          <button
            type="button"
            className="sbtn ghost"
            data-testid="account-to-security"
            onClick={() => setNav("安全中心")}
          >
            安全中心
          </button>
        </div>
      </div>
      {(apiMissing || meError) && (
        <div className="smsg note acct-banner" role="status">
          {apiMissing ? "服务端尚未启用该接口，当前显示本地登录信息" : meError}
        </div>
      )}
      {avatarMsg && (
        <div
          className={`smsg ${avatarMsg.tone} avatar-result`}
          role="status"
          aria-live="polite"
          data-testid="account-avatar-msg"
        >
          {avatarMsg.text}
        </div>
      )}

      <div className="sglabel">密码</div>
      <div className="sgroup" ref={pwdSectionRef} data-testid="account-password-group">
        <div className="sgrow field">
          <label className="lb w" htmlFor="web-account-old-pwd">
            原密码
          </label>
          <input
            id="web-account-old-pwd"
            ref={oldPwdRef}
            className="sin"
            type="password"
            autoComplete="current-password"
            value={pwd.old}
            onChange={(event) => {
              setPwd((prev) => ({ ...prev, old: event.target.value }));
              if (pwdMsg) setPwdMsg(null);
            }}
            aria-label="原密码"
            data-testid="account-old-password"
          />
        </div>
        <div className="sgrow field">
          <label className="lb w" htmlFor="web-account-new-pwd">
            新密码
          </label>
          <input
            id="web-account-new-pwd"
            className="sin"
            type="password"
            autoComplete="new-password"
            value={pwd.next}
            onChange={(event) => {
              setPwd((prev) => ({ ...prev, next: event.target.value }));
              if (pwdMsg) setPwdMsg(null);
            }}
            aria-label="新密码"
            data-testid="account-new-password"
          />
        </div>
        <div className="sgrow field">
          <label className="lb w" htmlFor="web-account-confirm-pwd">
            确认新密码
          </label>
          <input
            id="web-account-confirm-pwd"
            className="sin"
            type="password"
            autoComplete="new-password"
            value={pwd.confirm}
            onChange={(event) => {
              setPwd((prev) => ({ ...prev, confirm: event.target.value }));
              if (pwdMsg) setPwdMsg(null);
            }}
            aria-label="确认新密码"
            data-testid="account-confirm-password"
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void submitPassword();
              }
            }}
          />
          <button
            type="button"
            className="sbtn"
            data-testid="account-password-submit"
            disabled={savingPwd}
            onClick={() => void submitPassword()}
          >
            {savingPwd ? "提交中" : "修改密码"}
          </button>
        </div>
        <div className="sgrow acct-help">
          <span className="vl">新密码需为 8-64 位，且同时包含字母和数字；修改成功后当前登录状态保持有效。</span>
        </div>
        {pwdMsg && (
          <div className={`smsg ${pwdMsg.tone}`} role="status" aria-live="polite" data-testid="account-password-msg">
            {pwdMsg.text}
          </div>
        )}
      </div>

      <div className="sglabel">账号会话</div>
      <div className="sgroup">
        <button
          type="button"
          className="slogout"
          data-testid="account-logout"
          onClick={logout}
        >
          <b>退出登录 / 切换账号</b>
          <i>退出后返回登录页，可使用其他账号登录</i>
        </button>
      </div>
    </>
  );

  /* 14 项一律有真内容：接口没就绪时给「接口未就绪 + 接口名 + 重试」，不再落到空态 */
  const body = (() => {
    switch (nav) {
      case "账号管理":
        return accountBody;
      case PROFILE_EDIT_NAV:
        return profileEditBody;
      case "安全中心":
        return (
          <SecuritySection
            active={open}
            accountId={accountId}
            dept={dept}
            onChangePassword={() => {
              setFocusPwdRequest(true);
              setNav("账号管理");
            }}
          />
        );
      case "标准套餐":
        return <PlansSection active={open} />;
      case "订阅与额度管理":
        return <BillingSection active={open} />;
      case "插件·技能·连接器":
        return <ConnectorsSection active={open} />;
      case "外观":
        return <AppearanceSection prefs={prefs} setPref={setPref} />;
      case "通知设置":
        return <NoticeSection prefs={prefs} setPref={setPref} />;
      case "工作模式设置":
        return <WorkModeSection prefs={prefs} setPref={setPref} />;
      case "快捷键设置":
        return <ShortcutSection prefs={prefs} setPref={setPref} />;
      case "数据管理":
        return <DataSection active={open} prefs={prefs} setPref={setPref} />;
      case "已归档内容":
        return <ArchivedSection active={open} />;
      case "隐私与权限":
        return <PrivacySection prefs={prefs} setPref={setPref} />;
      case "可用设备":
        return <DevicesSection active={open} />;
      default:
        return generalBody;
    }
  })();

  return createPortal(
    <div
      className={`setmask${open ? " on" : ""}`}
      aria-hidden={!open}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !avatarBusyRef.current) onClose();
      }}
    >
      <div className="setbox" ref={boxRef} role="dialog" aria-modal="true" aria-label="设置">
        <div className="setnav">
          <div className="setsearch">
            <IcSearch />
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索"
              aria-label="搜索设置项"
            />
          </div>
          <button
            type="button"
            className="setuser setuser-btn"
            data-testid="settings-profile-entry"
            onClick={enterProfileEdit}
            title="打开资料编辑"
            aria-label={`打开资料编辑：${displayName}`}
          >
            <span className="ua">
              {avatar.src ? (
                <img className="avatar-img" src={avatar.src} alt="" onError={avatar.onError} />
              ) : (
                initial
              )}
            </span>
            <span>
              <b>{displayName}</b>
              <i>账号：{accountId || "未登录"}</i>
            </span>
          </button>
          <div className="setlist" role="tablist" aria-label="设置导航">
            {navGroupsShown.map((group) => (
              <div className="setgroup" key={group.label} role="group" aria-label={group.label}>
                <div className="setgroup-label">{group.label}</div>
                {group.items.map((item) => (
                  <button
                    key={item.t}
                    type="button"
                    role="tab"
                    aria-selected={nav === item.t}
                    className={`srow${nav === item.t ? " on" : ""}`}
                    data-t={item.t}
                    onClick={() => setNav(item.t)}
                  >
                    <span className="ic" style={{ background: item.bg, color: item.fg }}>
                      {item.ic}
                    </span>
                    <span>{item.t}</span>
                  </button>
                ))}
              </div>
            ))}
            {navGroupsShown.length === 0 && (
              <div className="setempty" role="status">
                没有匹配「{query.trim()}」的设置项
              </div>
            )}
          </div>
        </div>

        <div className="setmain">
          <div className="sethead">
            {nav === PROFILE_EDIT_NAV && (
              <button
                type="button"
                className="back"
                data-testid="profile-edit-back"
                onClick={cancelProfileEdit}
                disabled={savingProfile}
                aria-label="取消编辑并返回"
                title="取消编辑并返回"
              >
                <IcBackArrow />
              </button>
            )}
            <b className="st" id="setTitle">
              {nav}
            </b>
            <button
              type="button"
              className="x"
              onClick={() => {
                if (savingProfile) return;
                onClose();
              }}
              disabled={savingProfile}
              aria-label="关闭"
            >
              <IcClose />
            </button>
          </div>
          <div className="setbody">{body}</div>
        </div>
      </div>
    </div>,
    document.body
  );
}
