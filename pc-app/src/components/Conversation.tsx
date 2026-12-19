import { useEffect, useMemo, useRef, useState } from "react";
import { IconCheck, IconChevronDown, IconLayers, IconRetry, IconSend } from "./Icons";
import { ComposerEntryChips, ComposerEntryTags } from "./ComposerEntries";
import ArtifactCards from "./ArtifactCards";
import Markdown, { stripToolProtocol } from "./Markdown";
import { normalizeForRender } from "../lib/dedup";
import { stripLocalPaths } from "../lib/pathSanitize";
import type { ConnectorInfo, DataObjectInfo, ReasoningEffort, SkillInfo } from "../lib/api";
import type { ArtifactView, ChatMsg } from "./types";

interface ModelOption {
  id: string;
  name: string;
  context?: number | string | null;
  priceIn?: number | null;
  priceOut?: number | null;
}

function msgTimeText(at: number): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function CopyIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="8" y="8" width="11" height="11" rx="2" />
      <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
    </svg>
  );
}

const REASONING_OPTIONS: { id: ReasoningEffort; name: string }[] = [
  { id: "low", name: "低" },
  { id: "medium", name: "中" },
  { id: "high", name: "高" },
];

interface Props {
  messages: ChatMsg[];
  input: string;
  onInput: (v: string) => void;
  /** 主按钮：发送（对话，走 /api/v1/chat） */
  onSend: () => void;
  /** 对话失败/未就绪的红字提示（空串不显示） */
  chatNote: string;
  /** 点推荐问题：填进输入框 */
  onPick: (text: string) => void;
  deviceName: string;
  chipOnline: boolean;
  onOpenDeviceSheet: () => void;
  /** 底部设备/账号弹层打开时关闭技能/插件/文件入口面板，避免双层遮挡 */
  sheetOpen?: boolean;
  /** 模型胶囊：当前模型短名 + 可选清单（与设备胶囊并列，同一套视觉） */
  modelName: string;
  models: ModelOption[];
  modelId: string;
  modelOpen: boolean;
  onToggleModel: () => void;
  onPickModel: (id: string) => void;
  /** 推理强度：低/中/高，默认中，按会话记忆 */
  reasoningEffort: ReasoningEffort;
  reasoningOpen: boolean;
  onToggleReasoning: () => void;
  onPickReasoning: (id: ReasoningEffort) => void;
  /** 有任务在跑：发送键变成停止键（v8.6：停止由发送键承担） */
  running: boolean;
  onStop: () => void;
  /** 重试挂在最后一条回复下面，沿用原「重试=重连通道」语义 */
  onRetry: () => void;
  canRetry: boolean;
  /** 递增信号：每次变化把焦点送进输入框（点左栏「随手问」用） */
  focusToken: number;
  /** 当前会话 id：切换会话时滚动引擎把跟随状态重置为「跟随」并立刻贴底 */
  sessionKey: string;
  /** 本端是否正在生成（用于「已切到另一台设备」的提示样式） */
  generating?: boolean;
  /** 另一台设备正在生成本会话：发送键置灰 */
  sendBlocked?: boolean;
  /** 输入区技能 / 插件 / 文件：真实接口令牌与已选上下文（状态由 App 持有，发送后统一清空） */
  getToken: () => Promise<string>;
  selectedSkills: SkillInfo[];
  onChangeSkills: (next: SkillInfo[]) => void;
  selectedPlugins: ConnectorInfo[];
  onChangePlugins: (next: ConnectorInfo[]) => void;
  selectedFiles: DataObjectInfo[];
  onChangeFiles: (next: DataObjectInfo[]) => void;
  /** 当前真实会话 id（空串 / casual 时为 ""）与当前会话已关联文件（严格单会话） */
  sessionId: string;
  sessionFiles: DataObjectInfo[];
  onEnsureSessionForFiles: (titleHint?: string) => Promise<string | null>;
  onBindSessionFiles: (
    sid: string,
    dataIds: string[]
  ) => Promise<{ ok: boolean; error?: string; files?: DataObjectInfo[] }>;
  onRefreshSessionFiles: (sid?: string) => Promise<DataObjectInfo[]>;
  onUnbindSessionFile: (dataId: string) => Promise<void>;
  onBeforeEntryOpen: () => void;
  onManagePlugins: () => void;
  /** 通知外层已从入口弹层触发统一操作提示 */
  onToast: (msg: string) => void;
  /** 当前会话的产物卡片（三态 + 已存云端）；只展示文件名/来源设备/大小/时间，绝不展示绝对路径 */
  artifacts: ArtifactView[];
  onDownloadArtifact: (a: ArtifactView) => void;
  onUploadArtifact: (a: ArtifactView) => void;
}

const RECOMMEND = [
  "设计一个独特的修仙世界观",
  "多个 AI agent 如何实现跨任务自主协作？",
  "创作一份高质量的短视频脚本",
  "和 work buddy 相处有哪些注意事项？",
];

function dayText(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `今天 ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 中栏（v8.6 #pcScroll + composer）：没有会话时是「为你推荐」，有会话时只有对话气泡。
 * 底部输入条：设备 chip 在左、状态文字在右；任务执行中发送键兼作停止键；
 * 重试挂在最后一条回复下方（消息操作条），右栏不再放停止/重试。
 */
export default function Conversation({
  messages,
  input,
  onInput,
  onSend,
  chatNote,
  onPick,
  deviceName,
  chipOnline,
  onOpenDeviceSheet,
  sheetOpen = false,
  modelName,
  models,
  modelId,
  modelOpen,
  onToggleModel,
  onPickModel,
  reasoningEffort,
  reasoningOpen,
  onToggleReasoning,
  onPickReasoning,
  running,
  onStop,
  onRetry,
  canRetry,
  focusToken,
  sessionKey,
  sendBlocked,
  getToken,
  selectedSkills,
  onChangeSkills,
  selectedPlugins,
  onChangePlugins,
  selectedFiles,
  onChangeFiles,
  sessionId,
  sessionFiles,
  onEnsureSessionForFiles,
  onBindSessionFiles,
  onRefreshSessionFiles,
  onUnbindSessionFile,
  onBeforeEntryOpen,
  onManagePlugins,
  onToast,
  artifacts,
  onDownloadArtifact,
  onUploadArtifact,
}: Props) {
  const [seg, setSeg] = useState<0 | 1>(0);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  /** 输入容器内部顶部槽位：技能/插件/文件展开面板渲染到这里（不再固定悬浮在输入区上方） */
  const entryPanelHostRef = useRef<HTMLDivElement | null>(null);
  const reasoningName = REASONING_OPTIONS.find((o) => o.id === reasoningEffort)?.name ?? "中";
  /** 消息区就是唯一滚动容器（#pcScroll） */
  const scrollRef = useRef<HTMLElement | null>(null);
  /** 距底 80px 内算「在底部」：只作「是否脱离跟随」的判据，不再当贴底合格线 */
  const BOTTOM_GAP = 80;
  /** 精确贴底容差：滚动位置与底部差值必须 ≤2，才算真的到底 */
  const PIN_TOLERANCE = 2;
  const followRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [unread, setUnread] = useState(0);
  const lastCountRef = useRef(0);
  /** 最新一屏消息：切换会话时用它把未读游标对齐，避免把历史算成新消息 */
  const msgsRef = useRef(messages);
  msgsRef.current = messages;
  /** 贴底校正的定时器：卸载时统一清掉，避免对已卸载的容器写 scrollTop */
  const pinTimers = useRef<number[]>([]);

  /**
   * 把滚动位置钉到底：`scrollTop = scrollHeight - clientHeight`，
   * 再在两帧 rAF 与 0/60/200/400ms 各校正一次 —— 图片、字体、代码块异步撑高后仍能吸到 gap ≤2，
   * 不依赖一次 scrollIntoView（它会残留十几像素）。
   */
  const pinBottom = () => {
    const apply = () => {
      const box = scrollRef.current;
      if (!box) return;
      const max = box.scrollHeight - box.clientHeight;
      if (Math.abs(box.scrollTop - max) > 0) box.scrollTop = max;
    };
    apply();
    const raf = (left: number) => {
      window.requestAnimationFrame(() => {
        apply();
        if (left > 0) raf(left - 1);
      });
    };
    raf(2);
    for (const d of [0, 60, 200, 400]) pinTimers.current.push(window.setTimeout(apply, d));
  };

  useEffect(() => {
    const timers = pinTimers.current;
    return () => {
      timers.forEach((t) => window.clearTimeout(t));
      timers.length = 0;
    };
  }, []);

  /**
   * 跟随态下每帧末尾再校正一次：气泡插入、markdown 重排、图片解码都发生在帧内，
   * 只在事件里贴底会漏掉「帧结束后才撑高」的那一次，实测会残留 20px 级偏差。
   * 不在跟随态时一帧都不写，用户上滑不会被抢回去。
   */
  useEffect(() => {
    let raf = 0;
    let alive = true;
    const tick = () => {
      if (!alive) return;
      if (followRef.current) {
        const el = scrollRef.current;
        if (el) {
          const max = el.scrollHeight - el.clientHeight;
          if (Math.abs(el.scrollTop - max) > 0) el.scrollTop = max;
        }
      }
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => {
      alive = false;
      window.cancelAnimationFrame(raf);
    };
  }, []);

  const jumpToBottom = () => {
    pinBottom();
    followRef.current = true;
    setAtBottom(true);
    setUnread(0);
  };

  /** 自己发的消息一定回底并恢复跟随（最新一条是用户） */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const lastMsg = messages[messages.length - 1];
    const grew = messages.length > lastCountRef.current;
    // 增量条数必须在更新游标之前算，否则恒为 0，另一端的消息不会累加进计数
    const delta = Math.max(1, messages.length - lastCountRef.current);
    lastCountRef.current = messages.length;
    if (lastMsg && lastMsg.role === "user" && lastMsg.self) {
      jumpToBottom();
      return;
    }
    if (!grew) return;
    if (followRef.current) {
      pinBottom();
    } else {
      setUnread((n) => n + delta);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length, messages[messages.length - 1]?.text]);

  /** 进入 / 切换会话：jump（不是长动画）贴底，跟随状态重置 */
  useEffect(() => {
    // 游标对齐到「切换后这一屏已有的条数」，不能写 0：
    // 否则下一个增量会把整段历史都算成未读（回底按钮出现「55 条新消息」那种错）
    lastCountRef.current = msgsRef.current.length;
    followRef.current = true;
    setUnread(0);
    pinBottom();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey]);

  /** 代码块 / 图片异步撑高后补一次贴底（内容尺寸变化，跟随中才贴） */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (followRef.current) pinBottom();
    });
    const inner = el.firstElementChild;
    if (inner) ro.observe(inner);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 图片 / iframe 等子元素加载完会再撑高一次，跟随态时补贴一次 */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onLoad = () => {
      if (followRef.current) pinBottom();
    };
    el.addEventListener("load", onLoad, true);
    return () => el.removeEventListener("load", onLoad, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = gap <= BOTTOM_GAP;
    followRef.current = near;
    setAtBottom(gap <= PIN_TOLERANCE);
    if (near) setUnread(0);
  };

  useEffect(() => {
    // 只在跟随态贴底；用户上滑离开底部后，新消息不得把位置拉回
    if (followRef.current) pinBottom();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length]);

  useEffect(() => {
    if (focusToken > 0) inputRef.current?.focus();
  }, [focusToken]);

  /** 输入框自适应高度：单行 44px 起，最多 7 行（212px），超出内部滚动且隐藏滚动条 */
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    const maxH = 212;
    const next = Math.min(el.scrollHeight, maxH);
    el.style.height = `${Math.max(next, 44)}px`;
    el.style.overflowY = el.scrollHeight > maxH ? "auto" : "hidden";
  }, [input, sessionKey]);

  /** 模型浮层：Esc 关闭（点遮罩关闭由遮罩按钮负责） */
  useEffect(() => {
    if (!modelOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onToggleModel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modelOpen, onToggleModel]);

  /** 推理强度浮层：Esc 关闭 */
  useEffect(() => {
    if (!reasoningOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onToggleReasoning();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [reasoningOpen, onToggleReasoning]);

  /**
   * 渲染前整表去重 + 按 at 稳定排序。
   * 三条写入路径（本地乐观/流式、5s 回放、ws 结果帧）在上游已经按 mid 归并，
   * 这里再兜一次：同 mid 留最早 → ai 的「半截 vs 完整」按前缀合并（120s 内，文本取更长、mid 取有值的）
   * → 同 role 同文本 5 秒内留一条 → 没有 mid 的 ai 60 秒内留一条；
   * 排序用 at 稳定序（at 相同保持原始插入顺序），保证同一条回复不会一上一下。
   */
  const view = useMemo(
    () => normalizeForRender(messages, { windowMs: 5_000, assistantWindowMs: 60_000 }),
    [messages]
  );
  const hasChat = view.length > 0;
  const last = view[view.length - 1];
  const showRetry = Boolean(last && last.role === "ai");

  return (
    <>
      <main className="card-main" id="pcScroll" ref={scrollRef} onScroll={onScroll}>
        {!hasChat ? (
          <>
            <div className="seg" role="tablist" aria-label="对话与工作">
              <button className={seg === 0 ? "on" : ""} role="tab" aria-selected={seg === 0} onClick={() => setSeg(0)}>
                对话
              </button>
              <button className={seg === 1 ? "on" : ""} role="tab" aria-selected={seg === 1} onClick={() => setSeg(1)}>
                工作
              </button>
            </div>
            <div className="label">为你推荐</div>
            {RECOMMEND.map((r) => (
              <button key={r} className="rec" onClick={() => onPick(r)} aria-label={`推荐 ${r}`}>
                {r}
              </button>
            ))}
          </>
        ) : (
          <div className="chat">
            <div className="chat-day">{dayText(view[0].at)}</div>
            {view.map((m, i) => (
              <div
                key={m.id}
                className={`msg ${m.role === "user" ? "user" : "ai"}`}
                data-testid={m.role === "user" ? "msg-user" : "msg-ai"}
                data-mid={m.mid ?? ""}
              >
                <div className="msg-head">
                  <span className="who">{m.role === "user" ? "我" : "中控"}</span>
                  <span className="msg-time">{msgTimeText(m.at)}</span>
                </div>
                <Markdown text={stripLocalPaths(stripToolProtocol(m.text))} />
                {m.role === "ai" && (
                  <div className="msgacts">
                    <button
                      type="button"
                      className="redo"
                      onClick={() => {
                        const value = stripLocalPaths(stripToolProtocol(m.text));
                        void navigator.clipboard
                          ?.writeText(value)
                          .then(() => {
                            setCopiedId(m.id);
                            window.setTimeout(() => setCopiedId((cur) => (cur === m.id ? null : cur)), 1500);
                          })
                          .catch(() => undefined);
                      }}
                      aria-label="复制回复"
                    >
                      <CopyIcon size={13} />
                      <span>{copiedId === m.id ? "已复制" : "复制"}</span>
                    </button>
                    {i === view.length - 1 && showRetry && (
                      <button
                        type="button"
                        className="redo"
                        onClick={onRetry}
                        disabled={!canRetry || running}
                        aria-label="重试"
                      >
                        <IconRetry size={13} />
                        <span>重试</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            ))}
            <div ref={endRef} />
          </div>
        )}
        <ArtifactCards artifacts={artifacts} onDownload={onDownloadArtifact} onUploadCloud={onUploadArtifact} />
      </main>

      {/* 离开底部后出现：回到底部 + 新消息计数（点击回底并恢复跟随） */}
      {!atBottom && (
        <button
          type="button"
          className="scroll-fab"
          onClick={jumpToBottom}
          aria-label={unread > 0 ? `回到底部，${unread} 条新消息` : "回到底部"}
          title="回到底部"
        >
          <IconChevronDown size={16} />
          {unread > 0 && <span className="fab-badge">{unread}</span>}
        </button>
      )}

      <footer className="composer">
        <div className="inputbar">
          {/* 展开的技能/插件/文件面板统一渲染在输入容器内部顶部（与参考 B 一致） */}
          <div className="entry-panel-host" ref={entryPanelHostRef} />
          <ComposerEntryTags
            getToken={getToken}
            selectedSkills={selectedSkills}
            onChangeSkills={onChangeSkills}
            selectedPlugins={selectedPlugins}
            onChangePlugins={onChangePlugins}
            selectedFiles={selectedFiles}
            onChangeFiles={onChangeFiles}
            sessionFiles={sessionFiles}
            onUnbindSessionFile={onUnbindSessionFile}
          />
          <textarea
            ref={inputRef}
            rows={1}
            className="composer-input"
            value={input}
            placeholder="发消息（Enter 发送）"
            aria-label="对话输入框"
            onChange={(e) => onInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                // 长按连发与输入法回车上屏都会再触发一次 keydown：这两类一律不发送
                if (e.repeat || e.nativeEvent.isComposing) return;
                onSend();
              }
            }}
          />
          <div className="composer-bar">
            <div className={`chip-group${modelOpen || reasoningOpen ? " pop-open" : ""}`}>
              <button
                type="button"
                className="chip device-chip"
                onClick={onOpenDeviceSheet}
                aria-haspopup="dialog"
                aria-label="选择设备"
                title={deviceName}
              >
                <span className={`st ${chipOnline ? "is-online" : ""}`} />
                <span className="chip-name">{deviceName}</span>
                <span className="cv">
                  <IconChevronDown size={13} />
                </span>
              </button>

              <div className="model-wrap">
                <button
                  type="button"
                  className={`chip model-chip ${modelOpen ? "is-open" : ""}`}
                  onClick={onToggleModel}
                  aria-haspopup="dialog"
                  aria-expanded={modelOpen}
                  aria-label="切换模型"
                  title={modelName}
                >
                  <span className="mi">
                    <IconLayers size={13} />
                  </span>
                  <span className="chip-name">{modelName}</span>
                  <span className="cv">
                    <IconChevronDown size={13} />
                  </span>
                </button>
                {modelOpen && (
                  <>
                    <button type="button" className="model-scrim" aria-label="关闭模型浮层" onClick={onToggleModel} />
                    <div className="model-sheet" role="dialog" aria-label="选择模型">
                      <div className="ms-title">选择模型</div>
                      <div className="ms-note">本会话（切换只影响当前会话后续发送）</div>
                      <div className="ms-list">
                        {models.map((m) => {
                          const free = m.priceIn === 0 && m.priceOut === 0;
                          const hasPrice = m.priceIn != null;
                          const badge = free ? "免费" : hasPrice ? `¥${m.priceIn}/千` : "";
                          return (
                            <button
                              key={m.id}
                              type="button"
                              className={`ms-item${m.id === modelId ? " is-selected" : ""}`}
                              onClick={() => onPickModel(m.id)}
                              aria-label={`选择模型 ${m.name}`}
                            >
                              <span className="ms-ico" aria-hidden="true">
                                <IconLayers size={16} />
                              </span>
                              <span className="ms-name">{m.name}</span>
                              {badge && (
                                <span className={`ms-badge${free ? " is-free" : ""}`} title={hasPrice ? `输入 ¥${m.priceIn}/千 tokens，输出 ¥${m.priceOut ?? "—"}/千 tokens` : undefined}>
                                  {badge}
                                </span>
                              )}
                              {m.id === modelId && (
                                <span className="ms-check">
                                  <IconCheck size={15} />
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                      <button
                        type="button"
                        className="ms-reason"
                        data-testid="model-reasoning-entry"
                        onClick={onToggleReasoning}
                        aria-label={`打开推理强度设置，当前${reasoningName}`}
                      >
                        <span>推理强度：{reasoningName}</span>
                        <span className="ms-reason-arrow" aria-hidden="true">›</span>
                      </button>
                    </div>
                  </>
                )}
              </div>

              <div className="model-wrap reason-wrap">
                <button
                  type="button"
                  className={`chip reason-chip ${reasoningOpen ? "is-open" : ""}`}
                  onClick={onToggleReasoning}
                  aria-haspopup="dialog"
                  aria-expanded={reasoningOpen}
                  aria-label="切换推理强度"
                  title={`推理强度：${reasoningName}`}
                >
                  <span className="chip-name">推理强度：{reasoningName}</span>
                  <span className="cv">
                    <IconChevronDown size={13} />
                  </span>
                </button>
                {reasoningOpen && (
                  <>
                    <button
                      type="button"
                      className="model-scrim"
                      aria-label="关闭推理强度浮层"
                      onClick={onToggleReasoning}
                    />
                    <div className="model-sheet reason-sheet" role="dialog" aria-label="选择推理强度">
                      <div className="ms-title">推理强度</div>
                      <div className="ms-note">本会话（切换只影响当前会话后续发送）</div>
                      {REASONING_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          className={`ms-item${opt.id === reasoningEffort ? " is-selected" : ""}`}
                          onClick={() => onPickReasoning(opt.id)}
                          aria-label={`选择推理强度 ${opt.name}`}
                        >
                          <span className="ms-name">{opt.name}</span>
                          {opt.id === reasoningEffort && (
                            <span className="ms-check">
                              <IconCheck size={15} />
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>

              <ComposerEntryChips
                getToken={getToken}
                selectedSkills={selectedSkills}
                onChangeSkills={onChangeSkills}
                selectedPlugins={selectedPlugins}
                onChangePlugins={onChangePlugins}
                selectedFiles={selectedFiles}
                onChangeFiles={onChangeFiles}
                sessionId={sessionId}
                sessionFiles={sessionFiles}
                onEnsureSessionForFiles={onEnsureSessionForFiles}
                onBindSessionFiles={onBindSessionFiles}
                onRefreshSessionFiles={onRefreshSessionFiles}
                modelOpen={modelOpen}
                reasoningOpen={reasoningOpen}
                sheetOpen={sheetOpen}
                onBeforeOpen={onBeforeEntryOpen}
                onManagePlugins={onManagePlugins}
                onToast={onToast}
                getPanelHost={() => entryPanelHostRef.current}
              />
            </div>
            <div className="input-actions">
              <div className="actions-right">
                {running ? (
                  <button type="button" className="send stop" onClick={onStop} aria-label="停止" title="停止">
                    <span className="stop-square" aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="button"
                    className={`send ${input.trim() === "" || sendBlocked ? "is-off" : ""}`}
                    onClick={onSend}
                    disabled={input.trim() === "" || sendBlocked}
                    aria-label={sendBlocked ? "发送（另一台设备正在生成）" : "发送"}
                    title={sendBlocked ? "另一台设备正在生成，稍候再发" : "发送"}
                  >
                    <IconSend size={18} />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
        {chatNote && (
          <div className="chat-note" role="alert">
            {chatNote}
          </div>
        )}
      </footer>
    </>
  );
}
