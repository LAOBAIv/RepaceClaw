import { useEffect, useRef } from "react";
import { api as sharedApi } from "./api";
import { normalizeAvatarUrl, resolveStaleMeResponse, writeProfileCache } from "./profile";
import type { MeResponse } from "./types";

/**
 * 四端头像同步（Web / H5 共用）：
 * - 唯一事实源：GET /api/v1/auth/me；本地 profile 缓存只用于首屏秒显。
 * - 启动、进入设置/账号管理/头像面板时强制刷新；
 * - 页面重新可见 / focus / pageshow 时刷新（2 秒内合并重复请求）；
 * - 页面可见且已登录时每 30 秒 single-flight 轮询，隐藏时暂停；
 * - 本端上传/删除与其它标签页通过 BroadcastChannel + localStorage 事件同步。
 */
export const AVATAR_CHANGED_KEY = "repace_avatar_changed_v1";
export const AVATAR_SYNC_POLL_MS = 30_000;
export const AVATAR_SYNC_COALESCE_MS = 2_000;

export interface AvatarChangePayload {
  user_id: string;
  avatar_url: string;
  ts: number;
}

type MeFetcher = () => Promise<MeResponse>;
type MeSubscriber = (me: MeResponse) => void;
type AvatarSubscriber = (payload: AvatarChangePayload) => void;

const meSubscribers = new Set<MeSubscriber>();
const avatarSubscribers = new Set<AvatarSubscriber>();

let activeUserId: string | null = null;
let activeEnabled = false;
let activeFetcher: MeFetcher | null = null;
let meInflight: { userId: string; revision: number; promise: Promise<MeResponse | null> } | null = null;
let lastStartedAt = 0;
let lastMe: MeResponse | null = null;
/**
 * 本地权威版本号：本端上传/删除头像、或收到其它标签页头像广播时递增。
 * 每次 GET /auth/me 记录发起时的版本；若响应回来时版本已变化，说明这份响应携带旧头像，
 * 必须丢弃，禁止写回 lastMe / profile 缓存 / 页面状态（防止旧头像回退或已删除文件 404 破图）。
 */
let dataRevision = 0;
/** 单测/调试可观测：被丢弃的过期 /auth/me 响应次数 */
let staleMeResponsesDropped = 0;
export function getAvatarSyncDebugState(): { revision: number; staleMeResponsesDropped: number } {
  return { revision: dataRevision, staleMeResponsesDropped };
}

let domListenersBound = false;
let broadcastChannel: BroadcastChannel | null = null;
const seenPayloadKeys: string[] = [];

function rememberPayloadKey(key: string): void {
  seenPayloadKeys.push(key);
  if (seenPayloadKeys.length > 24) seenPayloadKeys.shift();
}

function payloadKey(payload: AvatarChangePayload): string {
  return `${payload.user_id}|${payload.avatar_url}|${payload.ts}`;
}

function normalizePayload(raw: unknown): AvatarChangePayload | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as { user_id?: unknown; avatar_url?: unknown; ts?: unknown };
  const userId = typeof value.user_id === "string" ? value.user_id.trim() : "";
  if (!userId) return null;
  return {
    user_id: userId,
    avatar_url: normalizeAvatarUrl(value.avatar_url),
    ts: typeof value.ts === "number" && Number.isFinite(value.ts) ? value.ts : Date.now()
  };
}

function notifyMe(me: MeResponse): void {
  lastMe = me;
  meSubscribers.forEach((listener) => {
    try {
      listener(me);
    } catch {
      /* 单个订阅方异常不影响其它头像位置更新 */
    }
  });
}

function notifyAvatarChange(payload: AvatarChangePayload): void {
  avatarSubscribers.forEach((listener) => {
    try {
      listener(payload);
    } catch {
      /* 忽略 */
    }
  });
}

/** 收到本端广播或其它标签页的 storage/BroadcastChannel 事件后，更新当前用户状态 */
function handleIncomingPayload(raw: unknown): void {
  const payload = normalizePayload(raw);
  if (!payload) return;
  const key = payloadKey(payload);
  if (seenPayloadKeys.includes(key)) return;
  rememberPayloadKey(key);
  if (!activeEnabled || !activeUserId || payload.user_id !== activeUserId) return;
  dataRevision += 1;
  writeProfileCache(payload.user_id, { avatar_url: payload.avatar_url });
  if (lastMe && lastMe.user_id === payload.user_id) {
    lastMe = { ...lastMe, avatar_url: payload.avatar_url };
  }
  notifyAvatarChange(payload);
}

function ensureBroadcastChannel(): void {
  if (broadcastChannel || typeof BroadcastChannel === "undefined") return;
  try {
    broadcastChannel = new BroadcastChannel(AVATAR_CHANGED_KEY);
    broadcastChannel.onmessage = (event: MessageEvent) => handleIncomingPayload(event.data);
  } catch {
    broadcastChannel = null;
  }
}

function bindCrossTabListeners(): void {
  if (domListenersBound || typeof window === "undefined") return;
  domListenersBound = true;
  window.addEventListener("storage", (event: StorageEvent) => {
    if (event.key !== AVATAR_CHANGED_KEY || !event.newValue) return;
    try {
      handleIncomingPayload(JSON.parse(event.newValue));
    } catch {
      /* 忽略损坏的 localStorage 数据 */
    }
  });
  ensureBroadcastChannel();
}

/** 强制刷新当前账号信息（不受 2 秒合并窗口限制；在途请求仍保持 single-flight） */
export async function forceMeRefresh(): Promise<MeResponse | null> {
  return refreshMe(true);
}

export async function refreshMe(force = false): Promise<MeResponse | null> {
  if (!activeEnabled || !activeUserId) return null;
  const uid = activeUserId;
  if (meInflight && meInflight.userId === uid && meInflight.revision === dataRevision) return meInflight.promise;
  if (typeof document !== "undefined" && document.visibilityState === "hidden" && !force) return lastMe;
  const now = Date.now();
  if (!force && now - lastStartedAt < AVATAR_SYNC_COALESCE_MS) return lastMe;
  lastStartedAt = now;
  const revAtStart = dataRevision;
  const fetcher = activeFetcher ?? (() => sharedApi.getMe());
  let promise: Promise<MeResponse | null>;
  promise = fetcher()
    .then((res) => {
      if (!res) throw new Error("账号信息为空");
      const nextAvatar = normalizeAvatarUrl(res.avatar_url);
      const next: MeResponse = {
        ...res,
        user_id: res.user_id || uid,
        avatar_url: nextAvatar
      };
      // 请求期间本端上传/删除或收到跨标签广播：本地结果更新，丢弃旧的 /auth/me 响应
      if (revAtStart !== dataRevision) {
        staleMeResponsesDropped += 1;
        return resolveStaleMeResponse(uid, activeUserId, lastMe);
      }
      if (activeUserId !== uid) return null;
      writeProfileCache(next.user_id || uid, {
        display_name: (next.display_name ?? "").trim(),
        avatar_url: nextAvatar
      });
      notifyMe(next);
      return next;
    })
    .finally(() => {
      if (meInflight && meInflight.promise === promise) meInflight = null;
    });
  meInflight = { userId: uid, revision: revAtStart, promise };
  return promise;
}

/**
 * 本端上传/删除成功后调用：
 * 1) 写当前用户 profile 缓存并立即通知当前页所有头像位置；
 * 2) 通过 BroadcastChannel + localStorage 事件广播给其它标签页。
 */
export function publishAvatarChanged(
  userId: string | null | undefined,
  avatarUrl: string | null | undefined
): AvatarChangePayload | null {
  const uid = (userId ?? "").trim();
  if (!uid) return null;
  const url = normalizeAvatarUrl(avatarUrl);
  const payload: AvatarChangePayload = { user_id: uid, avatar_url: url, ts: Date.now() };
  bindCrossTabListeners();
  // 先递增版本再更新状态：在途的旧 /auth/me 响应（携带旧头像）返回时会被丢弃
  dataRevision += 1;
  writeProfileCache(uid, { avatar_url: url });
  rememberPayloadKey(payloadKey(payload));
  if (lastMe && lastMe.user_id === uid) {
    lastMe = { ...lastMe, avatar_url: url };
  }
  notifyAvatarChange(payload);
  try {
    localStorage.setItem(AVATAR_CHANGED_KEY, JSON.stringify(payload));
  } catch {
    /* 隐私模式下 localStorage 不可用时仍通过 BroadcastChannel 通知 */
  }
  try {
    broadcastChannel?.postMessage(payload);
  } catch {
    /* 忽略通道异常 */
  }
  return payload;
}

export interface UseAvatarSyncOptions {
  userId: string | null | undefined;
  enabled: boolean;
  fetcher: () => Promise<MeResponse>;
  onMe?: (me: MeResponse) => void;
  onAvatar?: (payload: AvatarChangePayload) => void;
  /** 仅首次进入/启动时上报错误；焦点恢复与 30s 轮询失败静默，不打断使用 */
  onError?: (err: unknown) => void;
  immediate?: boolean;
}

/** 页面主账号状态订阅 + 同步调度（Web/H5 各在最外层调用一次） */
export function useAvatarSync({
  userId,
  enabled,
  fetcher,
  onMe,
  onAvatar,
  onError,
  immediate = true
}: UseAvatarSyncOptions): void {
  const uid = (userId ?? "").trim();
  const onMeRef = useRef(onMe);
  onMeRef.current = onMe;
  const onAvatarRef = useRef(onAvatar);
  onAvatarRef.current = onAvatar;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  useEffect(() => {
    const nextUid = uid || null;
    if (activeUserId !== nextUid) {
      dataRevision += 1;
      lastMe = null;
      lastStartedAt = 0;
      meInflight = null;
    }
    activeUserId = nextUid;
    activeEnabled = Boolean(enabled && nextUid);
    activeFetcher = () => fetcherRef.current();
    bindCrossTabListeners();
    return () => {
      if (activeUserId === nextUid) {
        dataRevision += 1;
        activeUserId = null;
        activeEnabled = false;
        activeFetcher = null;
        lastMe = null;
        lastStartedAt = 0;
        meInflight = null;
      }
    };
  }, [uid, enabled]);

  useEffect(() => {
    if (!enabled || !uid) return;
    const meListener: MeSubscriber = (me) => onMeRef.current?.(me);
    const avatarListener: AvatarSubscriber = (payload) => onAvatarRef.current?.(payload);
    meSubscribers.add(meListener);
    avatarSubscribers.add(avatarListener);
    return () => {
      meSubscribers.delete(meListener);
      avatarSubscribers.delete(avatarListener);
    };
  }, [uid, enabled]);

  /* 启动/恢复登录后立即强制刷新一次，绕过旧的 5 秒缓存 */
  useEffect(() => {
    if (!enabled || !uid) return;
    if (!immediate) return;
    let alive = true;
    refreshMe(true).catch((err) => {
      if (alive) onErrorRef.current?.(err);
    });
    return () => {
      alive = false;
    };
  }, [uid, enabled, immediate]);

  /* 可见性恢复 / focus / pageshow（2 秒合并）与可见时 30 秒轮询，隐藏暂停 */
  useEffect(() => {
    if (!enabled || !uid || typeof window === "undefined") return;
    let pollTimer: number | null = null;

    const requestIfVisible = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      refreshMe(false).catch(() => {
        /* 静默失败：保留当前头像，等待下一次焦点恢复/轮询或 401 处理 */
      });
    };
    const startPolling = () => {
      if (pollTimer != null) return;
      pollTimer = window.setInterval(requestIfVisible, AVATAR_SYNC_POLL_MS);
    };
    const stopPolling = () => {
      if (pollTimer != null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        requestIfVisible();
        startPolling();
      } else {
        stopPolling();
      }
    };
    const onFocus = () => requestIfVisible();
    const onPageShow = () => requestIfVisible();

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onFocus);
    window.addEventListener("pageshow", onPageShow);
    if (document.visibilityState !== "hidden") startPolling();
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("pageshow", onPageShow);
      stopPolling();
    };
  }, [uid, enabled]);
}

/** 只订阅 /auth/me 最新完整结果（设置面板等同步展示处使用） */
export function useMeUpdates(callback: MeSubscriber): void {
  const ref = useRef(callback);
  ref.current = callback;
  useEffect(() => {
    bindCrossTabListeners();
    const listener: MeSubscriber = (me) => ref.current(me);
    meSubscribers.add(listener);
    return () => {
      meSubscribers.delete(listener);
    };
  }, []);
}

/** 只订阅头像变化广播（本端或其它标签页） */
export function useAvatarUpdates(callback: AvatarSubscriber): void {
  const ref = useRef(callback);
  ref.current = callback;
  useEffect(() => {
    bindCrossTabListeners();
    const listener: AvatarSubscriber = (payload) => ref.current(payload);
    avatarSubscribers.add(listener);
    return () => {
      avatarSubscribers.delete(listener);
    };
  }, []);
}