import { SERVER_HTTP_BASE } from "./config";

export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const AVATAR_ACCEPT = "image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp";

export interface AvatarActionResult {
  ok: boolean;
  error?: string;
}

export interface UserProfileCache {
  display_name?: string;
  avatar_url?: string;
  updated_at?: string;
}

const PROFILE_PREFIX = "repaceclaw.profile.v1:";
/** 跨标签页/同浏览器本地头像同步事件（规范要求：localStorage + BroadcastChannel） */
export const AVATAR_CHANGED_EVENT_KEY = "repace_avatar_changed_v1";
const AVATAR_CHANGED_DOM_EVENT = "repaceclaw:avatar-changed";
const AVATAR_CHANGED_CHANNEL = "repaceclaw.avatar.sync.v1";

export interface AvatarChangedPayload {
  user_id: string;
  avatar_url: string;
  ts: number;
  source?: string;
}

function parseAvatarChangedPayload(value: unknown): AvatarChangedPayload | null {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (typeof rec.user_id !== "string" || !rec.user_id.trim()) return null;
  if (typeof rec.avatar_url !== "string") return null;
  return {
    user_id: rec.user_id.trim(),
    avatar_url: rec.avatar_url.trim(),
    ts: typeof rec.ts === "number" && Number.isFinite(rec.ts) ? rec.ts : Date.now(),
    source: typeof rec.source === "string" ? rec.source : "",
  };
}

/** 本端头像变化后广播：localStorage 事件 + 同文档 CustomEvent + BroadcastChannel */
export function publishAvatarChanged(userId: string, avatarUrl: string, source = ""): AvatarChangedPayload | null {
  const uid = typeof userId === "string" ? userId.trim() : "";
  if (!uid) return null;
  const payload: AvatarChangedPayload = {
    user_id: uid,
    avatar_url: typeof avatarUrl === "string" ? avatarUrl.trim() : "",
    ts: Date.now(),
    source,
  };
  try {
    window.localStorage.setItem(AVATAR_CHANGED_EVENT_KEY, JSON.stringify(payload));
  } catch {
    /* localStorage 不可用时仍尝试其它通道 */
  }
  try {
    window.dispatchEvent(new CustomEvent<AvatarChangedPayload>(AVATAR_CHANGED_DOM_EVENT, { detail: payload }));
  } catch {
    /* ignore */
  }
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(AVATAR_CHANGED_CHANNEL);
      channel.postMessage(payload);
      window.setTimeout(() => {
        try {
          channel.close();
        } catch {
          /* ignore */
        }
      }, 80);
    }
  } catch {
    /* ignore */
  }
  return payload;
}

/** 订阅本地头像同步事件（其它标签页/窗口的头像变更），返回取消订阅函数 */
export function subscribeAvatarChanged(listener: (payload: AvatarChangedPayload) => void): () => void {
  const emit = (raw: unknown) => {
    const payload = parseAvatarChangedPayload(raw);
    if (payload) listener(payload);
  };
  const onDom = (ev: Event) => emit((ev as CustomEvent).detail);
  const onStorage = (ev: StorageEvent) => {
    if (ev.key !== AVATAR_CHANGED_EVENT_KEY || !ev.newValue) return;
    emit(ev.newValue);
  };
  let channel: BroadcastChannel | null = null;
  try {
    if (typeof BroadcastChannel !== "undefined") {
      channel = new BroadcastChannel(AVATAR_CHANGED_CHANNEL);
      channel.onmessage = (ev: MessageEvent) => emit(ev.data);
    }
  } catch {
    channel = null;
  }
  window.addEventListener(AVATAR_CHANGED_DOM_EVENT, onDom as EventListener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(AVATAR_CHANGED_DOM_EVENT, onDom as EventListener);
    window.removeEventListener("storage", onStorage);
    try {
      channel?.close();
    } catch {
      /* ignore */
    }
  };
}

/** 前端预检（最终仍以服务端文件头/尺寸/存储校验为准） */
export function validateAvatarFile(file: File | null | undefined): string {
  if (!file) return "请选择图片";
  const name = typeof file.name === "string" ? file.name.toLowerCase() : "";
  const mime = typeof file.type === "string" ? file.type.toLowerCase() : "";
  const allowedMime = mime === "image/jpeg" || mime === "image/png" || mime === "image/webp";
  const allowedExt = /\.(jpe?g|png|webp)$/.test(name);
  // 浏览器提供 MIME 时以 MIME 为准（防止伪装扩展名）；MIME 缺失时才看扩展名
  const typeOk = mime ? allowedMime : allowedExt;
  if (!typeOk) return "仅支持 JPG、PNG、WebP 格式的图片";
  if (file.size <= 0) return "文件为空";
  if (file.size > AVATAR_MAX_BYTES) return "图片大小不能超过 2MB";
  return "";
}

/** 服务端返回同源相对路径；展示时拼成完整 URL，只接受 /... 或 http(s) */
export function normalizeAvatarUrl(raw?: string | null): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return "";
  if (value.startsWith("/") && !value.startsWith("//")) {
    return `${SERVER_HTTP_BASE.replace(/\/$/, "")}${value}`;
  }
  if (/^https?:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return value;
    } catch {
      return "";
    }
  }
  return "";
}

/** 失败文案：优先原样展示服务端中文 error.message，只有网络/非 JSON 等才用状态兜底 */
export function avatarErrorText(err: unknown): string {
  const status =
    err && typeof err === "object" && typeof (err as { status?: unknown }).status === "number"
      ? (err as { status: number }).status
      : 0;
  const raw = err instanceof Error ? err.message.trim() : typeof err === "string" ? err.trim() : "";
  if (raw && !/^HTTP \d+\b/.test(raw) && !/^Failed to fetch\b/i.test(raw)) return raw;
  const byStatus: Record<number, string> = {
    400: "图片文件无效，请更换图片后重试",
    401: "登录状态已失效，请重新登录",
    404: "头像不存在",
    413: "图片大小不能超过 2MB",
    415: "仅支持 JPG、PNG、WebP 格式的图片",
    500: "头像保存失败，请稍后重试",
    501: "当前服务端暂不支持头像功能",
  };
  if (status && byStatus[status]) return byStatus[status];
  if (/^Failed to fetch\b/i.test(raw)) return "网络异常，请检查网络后重试";
  if (raw) return raw;
  return "头像操作失败，请稍后重试";
}

export function profileCacheKey(uid: string): string {
  return `${PROFILE_PREFIX}${uid || "default"}`;
}

export function readProfileCache(uid: string): UserProfileCache | null {
  if (!uid) return null;
  try {
    const raw = localStorage.getItem(profileCacheKey(uid));
    if (!raw) return null;
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const out: UserProfileCache = {};
    if (typeof rec.display_name === "string") out.display_name = rec.display_name;
    if (typeof rec.avatar_url === "string") out.avatar_url = rec.avatar_url;
    if (typeof rec.updated_at === "string") out.updated_at = rec.updated_at;
    return out;
  } catch {
    return null;
  }
}

export function writeProfileCache(uid: string, patch: Partial<UserProfileCache>): void {
  if (!uid) return;
  try {
    const prev = readProfileCache(uid) ?? {};
    const next: UserProfileCache = {
      ...prev,
      ...patch,
      updated_at: new Date().toISOString(),
    };
    localStorage.setItem(profileCacheKey(uid), JSON.stringify(next));
  } catch {
    /* localStorage 不可用时保持内存态 */
  }
}

export function clearProfileCache(uid: string): void {
  if (!uid) return;
  try {
    localStorage.removeItem(profileCacheKey(uid));
  } catch {
    /* ignore */
  }
}