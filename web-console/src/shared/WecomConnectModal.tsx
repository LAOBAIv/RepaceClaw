import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, ApiError } from "./api";
import type {
  WecomAuthSession,
  WecomCapabilities,
  WecomStatus,
  WecomTestResult
} from "./types";
import "./WecomConnectModal.css";

function detailOf(err: unknown): string {
  if (err instanceof ApiError) return err.detail || err.message;
  if (err instanceof Error && err.message) return err.message;
  return String(err ?? "未知错误");
}

function fmtTime(raw?: string | null): string {
  if (!raw) return "";
  const date = new Date(raw.includes("T") ? raw : raw.replace(" ", "T"));
  if (Number.isNaN(date.getTime())) return raw.slice(0, 16);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

function modulesOf(capabilities?: WecomCapabilities) {
  return Array.isArray(capabilities?.modules) ? capabilities!.modules! : [];
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** 连接/测试/断开后刷新 GET /connectors 与状态（真实接口） */
  onChanged?: () => void | Promise<void>;
}

/**
 * 企业微信账号级内置插件连接弹窗（Web / H5 共用，样式按视口适配）。
 * - 二维码接口需要 Authorization，必须带 token fetch 成 blob 后用 object URL 渲染；
 * - 不提供任何 secret / 凭证输入框；
 * - 所有状态来自真实 /api/v1/plugins/wecom/* 接口，不伪造已连接。
 */
export function WecomConnectModal({ open, onClose, onChanged }: Props) {
  const [status, setStatus] = useState<WecomStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [auth, setAuth] = useState<WecomAuthSession | null>(null);
  const [qrObjectUrl, setQrObjectUrl] = useState<string | null>(null);
  const [qrError, setQrError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [connectMessage, setConnectMessage] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<WecomTestResult | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);

  const openRef = useRef(open);
  openRef.current = open;
  const pendingAuthRef = useRef<string | null>(null);
  const qrUrlRef = useRef<string | null>(null);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  const replaceQrUrl = useCallback((next: string | null) => {
    if (qrUrlRef.current) {
      URL.revokeObjectURL(qrUrlRef.current);
      qrUrlRef.current = null;
    }
    if (next) qrUrlRef.current = next;
    setQrObjectUrl(next);
  }, []);

  const refreshStatus = useCallback(async (): Promise<WecomStatus | null> => {
    try {
      const next = await api.getWecomStatus();
      if (openRef.current) setStatus(next);
      return next;
    } catch (err) {
      if (openRef.current) setError(`读取企业微信状态失败：${detailOf(err)}`);
      return null;
    }
  }, []);

  // 打开时读取真实 status；关闭/卸载时取消仍在 pending 的授权并释放二维码 object URL
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    setError(null);
    setNotice(null);
    setConnectMessage(null);
    setAuth(null);
    setQrError(null);
    setTestResult(null);
    setConfirmDisconnect(false);
    replaceQrUrl(null);
    setStatus(null);

    (async () => {
      try {
        const st = await api.getWecomStatus();
        if (!alive || !openRef.current) return;
        setStatus(st);
      } catch (err) {
        if (alive && openRef.current) setError(`读取企业微信状态失败：${detailOf(err)}`);
      } finally {
        if (alive) setLoading(false);
      }
    })();

    return () => {
      alive = false;
      const pending = pendingAuthRef.current;
      pendingAuthRef.current = null;
      if (pending) {
        // 关闭弹窗时取消 pending 授权；失败忽略，不阻塞关闭
        void api.cancelWecomConnect(pending).catch(() => undefined);
      }
      replaceQrUrl(null);
    };
  }, [open, replaceQrUrl]);

  // 按后端 poll_interval_ms 轮询授权会话；pending 继续，authorized 刷新并收起二维码，失败/过期/取消停止并提示重新连接
  useEffect(() => {
    if (!open || !auth || auth.status !== "pending" || !auth.auth_id) return;
    let cancelled = false;
    let timer: number | undefined;
    const initialInterval = Math.max(500, Number(auth.poll_interval_ms) || 1500);

    const tick = async () => {
      if (cancelled || !openRef.current) return;
      try {
        const next = await api.getWecomConnect(auth.auth_id);
        if (cancelled || !openRef.current) return;
        if (next.status === "pending") {
          timer = window.setTimeout(
            tick,
            Math.max(500, Number(next.poll_interval_ms) || initialInterval)
          );
          return;
        }
        pendingAuthRef.current = null;
        replaceQrUrl(null);
        setAuth(null);
        if (next.status === "authorized") {
          setConnectMessage(null);
          setNotice(
            next.account?.display_name
              ? `企业微信连接成功（${next.account.display_name}）`
              : "企业微信连接成功"
          );
          await refreshStatus();
          await onChangedRef.current?.();
        } else {
          const fallback =
            next.status === "expired"
              ? "授权二维码已过期，请重新连接"
              : next.status === "cancelled"
                ? "授权已取消，可重新连接"
                : "企业微信授权失败，请重新连接";
          setConnectMessage(next.message || fallback);
          await refreshStatus();
          await onChangedRef.current?.();
        }
      } catch (err) {
        if (cancelled || !openRef.current) return;
        pendingAuthRef.current = null;
        replaceQrUrl(null);
        setAuth(null);
        setError(`查询授权状态失败：${detailOf(err)}`);
        setConnectMessage("授权状态查询失败，请重新连接");
      }
    };

    timer = window.setTimeout(tick, initialInterval);
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [open, auth?.auth_id, auth?.status, auth?.poll_interval_ms, refreshStatus, replaceQrUrl]);

  const startConnect = async () => {
    if (busy) return;
    setBusy("connect");
    setError(null);
    setNotice(null);
    setConnectMessage(null);
    setQrError(null);
    replaceQrUrl(null);
    try {
      const session = await api.connectWecom();
      if (!openRef.current) {
        // 请求返回前弹窗已关闭：立即取消刚创建的 pending 授权
        if (session.auth_id) void api.cancelWecomConnect(session.auth_id).catch(() => undefined);
        return;
      }
      if (session.status !== "pending") {
        if (session.status === "authorized") {
          setNotice("企业微信连接成功");
          await refreshStatus();
          await onChangedRef.current?.();
        } else {
          setConnectMessage(session.message || "企业微信授权未完成，请重新连接");
          await refreshStatus();
        }
        return;
      }
      pendingAuthRef.current = session.auth_id;
      setAuth(session);
      if (session.qr_url) {
        try {
          const blob = await api.fetchWecomQrBlob(session.qr_url);
          if (!openRef.current || pendingAuthRef.current !== session.auth_id) return;
          replaceQrUrl(URL.createObjectURL(blob));
        } catch (err) {
          if (openRef.current && pendingAuthRef.current === session.auth_id) {
            setQrError(detailOf(err));
          }
        }
      } else {
        setQrError("未返回二维码地址");
      }
    } catch (err) {
      if (openRef.current) setError(`发起企业微信授权失败：${detailOf(err)}`);
    } finally {
      if (openRef.current) setBusy(null);
    }
  };

  const cancelCurrent = async () => {
    const authId = pendingAuthRef.current || auth?.auth_id || null;
    if (!authId) {
      setAuth(null);
      replaceQrUrl(null);
      return;
    }
    setBusy("cancel");
    try {
      await api.cancelWecomConnect(authId);
    } catch {
      // 契约：失败忽略
    } finally {
      pendingAuthRef.current = null;
      replaceQrUrl(null);
      setAuth(null);
      setConnectMessage("已取消授权，可重新连接");
      setBusy(null);
    }
  };

  const handleTest = async () => {
    if (busy) return;
    setBusy("test");
    setError(null);
    setNotice(null);
    try {
      const res = await api.testWecom();
      setTestResult(res);
      setNotice(res.message || (res.ok ? "企业微信连接正常" : "连接测试失败"));
      await refreshStatus();
      await onChangedRef.current?.();
    } catch (err) {
      setError(`测试连接失败：${detailOf(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const handleDisconnect = async () => {
    if (busy) return;
    setBusy("disconnect");
    setError(null);
    setNotice(null);
    try {
      const res = await api.disconnectWecom();
      setConfirmDisconnect(false);
      setTestResult(null);
      setNotice(res.message || "已断开企业微信连接");
      await refreshStatus();
      await onChangedRef.current?.();
    } catch (err) {
      setError(`断开连接失败：${detailOf(err)}`);
    } finally {
      setBusy(null);
    }
  };

  if (!open) return null;

  const modules = modulesOf(status?.capabilities);
  const capTotal = status?.capabilities?.total ?? 0;
  const connected = Boolean(status?.connected);
  const cliUnavailable = status ? status.cli_available === false : false;

  return createPortal(
    <div
      className="wecom-mask"
      data-testid="wecom-modal"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="wecom-modal"
        role="dialog"
        aria-modal="true"
        aria-label="企业微信插件"
      >
        <div className="wecom-head">
          <div className="wecom-title-wrap">
            <span className="wecom-logo" aria-hidden="true">
              企
            </span>
            <div className="wecom-title-text">
              <b>企业微信</b>
              <i>账号级内置插件 · 官方 CLI</i>
            </div>
          </div>
          <button
            type="button"
            className="wecom-close"
            data-testid="wecom-modal-close"
            aria-label="关闭企业微信弹窗"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="wecom-body">
          {loading && !status && (
            <div className="wecom-state" data-testid="wecom-status-loading">
              读取企业微信状态…
            </div>
          )}
          {error && (
            <div className="wecom-error" role="alert" data-testid="wecom-error">
              {error}
            </div>
          )}

          {status && (
            <div
              className="wecom-status-card"
              data-testid="wecom-status-card"
              data-connected={connected ? "1" : "0"}
              data-connection-status={status.connection_status ?? ""}
            >
              <div className="wecom-status-main">
                <span className={`wecom-dot${connected ? " on" : ""}`} aria-hidden="true" />
                <b data-testid="wecom-status-label">{connected ? "已连接" : "未连接"}</b>
                <span className="wecom-status-msg" data-testid="wecom-status-message">
                  {connected
                    ? status.account?.display_name
                      ? `账号：${status.account.display_name}`
                      : "企业微信账号已授权"
                    : status.message || "未连接企业微信"}
                </span>
              </div>
              <div className="wecom-meta" data-testid="wecom-capabilities">
                <span>
                  可用能力 <b>{capTotal}</b> 项
                </span>
                <span>
                  模块 <b>{modules.length}</b> 个
                </span>
                {status.cli_version && <span className="wecom-ver">{status.cli_version}</span>}
              </div>
              {modules.length > 0 && (
                <div className="wecom-mods" data-testid="wecom-modules">
                  {modules.map((mod) => (
                    <span key={mod.service} title={mod.description || mod.label}>
                      {mod.label}
                      {typeof mod.tool_count === "number" && <i>{mod.tool_count}</i>}
                    </span>
                  ))}
                </div>
              )}
              {cliUnavailable && (
                <div className="wecom-warn" data-testid="wecom-cli-warning">
                  {status.message || "企业微信官方 CLI 不可用"}
                  <br />
                  请联系管理员检查官方企业微信 CLI 后重试。
                </div>
              )}
            </div>
          )}

          {notice && (
            <div className="wecom-notice" role="status" data-testid="wecom-notice">
              {notice}
            </div>
          )}
          {connectMessage && (
            <div className="wecom-fail" role="alert" data-testid="wecom-connect-message">
              {connectMessage}
            </div>
          )}

          {status && connected && (
            <div className="wecom-connected" data-testid="wecom-connected-panel">
              <div className="wecom-info-grid">
                <div>
                  <span>账号</span>
                  <b data-testid="wecom-account">
                    {status.account?.display_name || "已授权账号"}
                  </b>
                </div>
                <div>
                  <span>连接时间</span>
                  <b data-testid="wecom-connected-at">
                    {fmtTime(status.connected_at) || "—"}
                  </b>
                </div>
                <div>
                  <span>最近测试</span>
                  <b data-testid="wecom-last-test">
                    {status.last_test_at
                      ? `${status.last_test_ok === false ? "失败" : status.last_test_ok === true ? "成功" : "已测试"} · ${fmtTime(status.last_test_at)}`
                      : "尚未测试"}
                  </b>
                </div>
              </div>
              {testResult && (
                <div
                  className={`wecom-testres${testResult.ok ? " ok" : " fail"}`}
                  data-testid="wecom-test-result"
                >
                  {testResult.message || (testResult.ok ? "企业微信连接正常" : "连接测试失败")}
                  {testResult.tested_tool ? ` · ${testResult.tested_tool}` : ""}
                </div>
              )}
              <div className="wecom-actions">
                <button
                  type="button"
                  className="wecom-btn primary"
                  data-testid="wecom-test-btn"
                  disabled={busy != null}
                  onClick={() => void handleTest()}
                >
                  {busy === "test" ? "测试中…" : "测试连接"}
                </button>
                <button
                  type="button"
                  className="wecom-btn danger-ghost"
                  data-testid="wecom-disconnect-btn"
                  disabled={busy != null}
                  onClick={() => setConfirmDisconnect(true)}
                >
                  断开连接
                </button>
              </div>
              {confirmDisconnect && (
                <div className="wecom-confirm" data-testid="wecom-disconnect-confirm">
                  <span>确认断开企业微信连接？断开后需重新扫码授权。</span>
                  <div className="wecom-confirm-actions">
                    <button
                      type="button"
                      className="wecom-btn ghost sm"
                      data-testid="wecom-disconnect-cancel"
                      disabled={busy != null}
                      onClick={() => setConfirmDisconnect(false)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="wecom-btn danger sm"
                      data-testid="wecom-disconnect-confirm-btn"
                      disabled={busy != null}
                      onClick={() => void handleDisconnect()}
                    >
                      {busy === "disconnect" ? "断开中…" : "确认断开"}
                    </button>
                  </div>
                </div>
              )}
              <div className="wecom-note">
                仅作用于当前登录账号；凭证由官方 CLI 管理，页面不展示或收集任何 secret/凭证。
              </div>
            </div>
          )}

          {status && !connected && (
            <div className="wecom-connect" data-testid="wecom-connect-panel">
              {auth ? (
                <div className="wecom-auth" data-testid="wecom-auth-panel">
                  <div className="wecom-auth-head">
                    <b>{auth.message || "请使用企业微信扫描二维码完成授权"}</b>
                    {auth.expires_at && <span>有效期至 {fmtTime(auth.expires_at)}</span>}
                  </div>
                  <div className="wecom-qr-wrap">
                    {qrObjectUrl ? (
                      <img
                        className="wecom-qr"
                        data-testid="wecom-qr-img"
                        src={qrObjectUrl}
                        alt="企业微信授权二维码"
                      />
                    ) : qrError ? (
                      <div className="wecom-qr-fallback" data-testid="wecom-qr-error">
                        二维码加载失败：{qrError}
                        <br />
                        请使用下方「在浏览器打开授权页」
                      </div>
                    ) : (
                      <div className="wecom-qr-loading" data-testid="wecom-qr-loading">
                        二维码加载中…
                      </div>
                    )}
                  </div>
                  <div className="wecom-scan-tip">
                    使用企业微信扫描二维码，或点击下方授权页链接完成授权
                  </div>
                  <div className="wecom-actions">
                    <a
                      className="wecom-btn primary"
                      data-testid="wecom-authorize-link"
                      href={auth.authorize_url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      在浏览器打开授权页
                    </a>
                    <button
                      type="button"
                      className="wecom-btn ghost"
                      data-testid="wecom-connect-cancel-btn"
                      disabled={busy === "cancel"}
                      onClick={() => void cancelCurrent()}
                    >
                      {busy === "cancel" ? "取消中…" : "取消授权"}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  {!cliUnavailable && (
                    <button
                      type="button"
                      className="wecom-btn primary block"
                      data-testid={connectMessage ? "wecom-reconnect-btn" : "wecom-connect-btn"}
                      disabled={busy === "connect"}
                      onClick={() => void startConnect()}
                    >
                      {busy === "connect"
                        ? "正在发起企业微信授权…"
                        : connectMessage
                          ? "重新连接"
                          : "连接企业微信"}
                    </button>
                  )}
                  {cliUnavailable && (
                    <div className="wecom-note" data-testid="wecom-cli-disabled-note">
                      官方 CLI 不可用时无法发起授权，请联系管理员处理。
                    </div>
                  )}
                  <div className="wecom-note">
                    点击连接后将生成一次性授权二维码，并轮询授权结果；关闭弹窗会取消未完成的授权。
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}