import { useEffect, useState } from "react";
import type { MeResponse } from "./types";

/** 头像前端限制（与服务端契约一致：JPEG / PNG / WebP，≤ 2MB） */
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const AVATAR_ACCEPT = "image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp";
const AVATAR_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

/** 账号资料与服务端 /auth/me、/auth/password 对齐的校验规则 */
export const NICKNAME_MAX_LENGTH = 24;
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 64;

export function validateNickname(raw: string): string | null {
  const value = (raw ?? "").trim();
  if (!value) return "昵称不能为空";
  if (value.length > NICKNAME_MAX_LENGTH) return `昵称长度不能超过 ${NICKNAME_MAX_LENGTH} 个字符`;
  return null;
}

export function validatePasswordChange(
  oldPassword: string,
  newPassword: string,
  confirmPassword: string
): string | null {
  if (!oldPassword) return "请输入原密码";
  if (newPassword !== confirmPassword) return "两次输入的新密码不一致";
  if (newPassword.length < PASSWORD_MIN_LENGTH || newPassword.length > PASSWORD_MAX_LENGTH) {
    return `新密码需为 ${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} 位`;
  }
  if (!/[A-Za-z]/.test(newPassword) || !/\d/.test(newPassword)) {
    return "新密码需同时包含字母和数字";
  }
  if (newPassword === oldPassword) return "新密码不能与原密码相同";
  return null;
}

export interface EditedNickname {
  value: string;
  changed: boolean;
  error: string | null;
}

/**
 * 资料编辑昵称提交决策：
 * - 用户未手动修改（dirty=false）时只采用服务端最新昵称，绝不把旧草稿/兜底值提交覆盖；
 * - 用户手动修改（dirty=true）时才校验并计算是否变化。
 */
export function resolveEditedNickname(draft: string, dirty: boolean, serverName: string): EditedNickname {
  const authoritative = (serverName ?? "").trim();
  if (!dirty) return { value: authoritative, changed: false, error: null };
  const value = (draft ?? "").trim();
  const error = validateNickname(value);
  if (error) return { value, changed: false, error };
  return { value, changed: value !== authoritative, error: null };
}

/**
 * 丢弃 /auth/me 过期响应时的安全回退：
 * 仅当当前仍处于同一账号且有该账号的 lastMe 时才回退到本端权威状态，否则返回 null，
 * 由调用方保留当前页面状态，禁止把携带旧头像的响应写回缓存/页面。
 */
export function resolveStaleMeResponse(
  uid: string,
  activeUserId: string | null,
  lastMe: MeResponse | null
): MeResponse | null {
  if (activeUserId === uid && lastMe && (lastMe.user_id || uid) === uid) return lastMe;
  return null;
}

/** 服务端只返回同源相对路径或完整 URL；空值/异常值统一回退首字 */
export function normalizeAvatarUrl(value: unknown): string {
  if (typeof value !== "string") return "";
  const url = value.trim();
  if (!url) return "";
  if (url.startsWith("/") && !url.startsWith("//")) return url;
  if (/^https?:\/\//i.test(url)) return url;
  return "";
}

export function validateAvatarFile(file: File | null | undefined): string | null {
  if (!file) return "请选择图片文件";
  const mime = (file.type || "").toLowerCase();
  const name = file.name || "";
  const hasAllowedExt = /\.(jpe?g|png|webp)$/i.test(name);
  const hasAnyExt = /\.[A-Za-z0-9]+$/.test(name);
  if (mime) {
    /* 浏览器给出了 MIME 时必须以 MIME 白名单为准，禁止改扩展名伪装（text/html → evil.jpg） */
    if (!AVATAR_MIME_TYPES.has(mime)) return "仅支持 JPG、PNG、WebP 格式的图片";
    if (hasAnyExt && !hasAllowedExt) return "仅支持 JPG、PNG、WebP 格式的图片";
  } else if (!hasAllowedExt) {
    /* 部分环境 MIME 为空，此时才允许按扩展名判定；服务端仍以文件头魔数兜底 */
    return "仅支持 JPG、PNG、WebP 格式的图片";
  }
  if (file.size <= 0) return "图片文件为空，请重新选择";
  if (file.size > AVATAR_MAX_BYTES) return "图片大小不能超过 2MB";
  return null;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** 账号资料本地缓存（按 user_id 命名空间）：先秒显，再用 /auth/me 真实值覆盖 */
export interface ProfileCache {
  display_name: string;
  avatar_url: string;
  updated_at: number;
}

const PROFILE_CACHE_PREFIX = "repace_profile_v1:";

function cacheKey(userId: string | null | undefined): string {
  const id = (userId ?? "").trim();
  return id ? `${PROFILE_CACHE_PREFIX}${id}` : "";
}

export function readProfileCache(userId: string | null | undefined): ProfileCache | null {
  const key = cacheKey(userId);
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { display_name?: unknown; avatar_url?: unknown; updated_at?: unknown };
    return {
      display_name: typeof parsed.display_name === "string" ? parsed.display_name : "",
      avatar_url: normalizeAvatarUrl(parsed.avatar_url),
      updated_at: typeof parsed.updated_at === "number" ? parsed.updated_at : 0
    };
  } catch {
    return null;
  }
}

export function writeProfileCache(
  userId: string | null | undefined,
  patch: Partial<Pick<ProfileCache, "display_name" | "avatar_url">>
): ProfileCache | null {
  const key = cacheKey(userId);
  if (!key) return null;
  const prev = readProfileCache(userId) ?? { display_name: "", avatar_url: "", updated_at: 0 };
  const next: ProfileCache = {
    display_name: patch.display_name !== undefined ? String(patch.display_name ?? "") : prev.display_name,
    avatar_url: patch.avatar_url !== undefined ? normalizeAvatarUrl(patch.avatar_url) : prev.avatar_url,
    updated_at: Date.now()
  };
  try {
    localStorage.setItem(key, JSON.stringify(next));
  } catch {
    /* 隐私模式忽略本地缓存失败 */
  }
  return next;
}

export function clearProfileCache(userId: string | null | undefined): void {
  const key = cacheKey(userId);
  if (!key) return;
  try {
    localStorage.removeItem(key);
  } catch {
    /* 忽略 */
  }
}

/** 图片加载失败（旧缓存/被删除文件）时自动回退首字 */
export function useAvatarFallback(avatarUrl: string | null | undefined): {
  src: string;
  onError: () => void;
  reset: () => void;
} {
  const normalized = normalizeAvatarUrl(avatarUrl);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [normalized]);
  return {
    src: normalized && !failed ? normalized : "",
    onError: () => setFailed(true),
    reset: () => setFailed(false)
  };
}