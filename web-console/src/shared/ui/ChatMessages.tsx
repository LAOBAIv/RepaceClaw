import { useEffect, useRef } from "react";
import type { LiveTask } from "../store";
import type { Task } from "../types";
import { fmtClock, lineOfFrame, replyOfDone, replyOfTask } from "../util";

function Turn({
  instruction,
  text,
  tone,
  meta
}: {
  instruction: string;
  text: string;
  tone: "ok" | "error" | "muted";
  meta: string;
}) {
  return (
    <div className="turn">
      <div className="turn-user">
        <div className="bubble">{instruction}</div>
      </div>
      <div className="turn-ai">
        <div className={`ai-text tone-${tone}`}>{text}</div>
        {meta && <div className="ai-meta">{meta}</div>}
      </div>
    </div>
  );
}

function LiveTurn({ live }: { live: LiveTask }) {
  const lines = live.frames
    .map((frame, index) => lineOfFrame(frame, index))
    .filter((line): line is NonNullable<typeof line> => line !== null);

  const doneFrame = live.frames.find((f) => f.event === "done");
  const reply = doneFrame ? replyOfDone(doneFrame) : null;
  const errorFrame = live.frames.find((f) => f.event === "error");

  return (
    <div className="turn" data-live="1">
      <div className="turn-user">
        <div className="bubble">{live.instruction}</div>
      </div>
      <div className="turn-ai">
        {lines.length > 0 && (
          <ol className="activity">
            {lines.map((line) => (
              <li key={line.key} className={`act act-${line.tone}`}>
                <span className="act-label">{line.label}</span>
                <span className="act-detail">{line.detail}</span>
              </li>
            ))}
          </ol>
        )}
        {!lines.length && !reply && (
          <div className="ai-thinking">
            <span className="dot" />
            <span className="dot" />
            <span className="dot" />
            <span className="thinking-text">正在下发到设备…</span>
          </div>
        )}
        {reply && (
          <div className={`ai-text tone-${reply.tone}`}>
            {reply.text}
            <span className="ai-meta">{reply.extra}</span>
          </div>
        )}
        {errorFrame && (
          <div className="ai-text tone-error" data-live-error="1">
            {String((() => {
              try {
                return (JSON.parse(errorFrame.data) as { message?: string }).message ?? errorFrame.data;
              } catch {
                return errorFrame.data;
              }
            })())}
          </div>
        )}
        {live.error && (
          <div className="ai-text tone-error" data-live-error="1">
            {live.error}
          </div>
        )}
        {live.phase === "running" && <div className="caret" />}
      </div>
    </div>
  );
}

export function ChatMessages({
  tasks,
  live,
  loading,
  error,
  emptyTitle,
  emptyHint
}: {
  tasks: Task[];
  live: LiveTask | null;
  loading: boolean;
  error: string | null;
  emptyTitle: string;
  emptyHint: string;
}) {
  const endRef = useRef<HTMLDivElement | null>(null);
  const liveLen = live?.frames.length ?? 0;

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [tasks.length, liveLen, live?.phase]);

  return (
    <div className="chat-scroll" data-testid="chat-scroll">
      {error && <div className="chat-error">{error}</div>}

      {!error && !loading && tasks.length === 0 && !live && (
        <div className="chat-empty">
          <div className="empty-title">{emptyTitle}</div>
          <div className="empty-hint">{emptyHint}</div>
        </div>
      )}

      {loading && tasks.length === 0 && !live && <div className="chat-hint">正在加载历史消息…</div>}

      {tasks.map((task) => {
        const reply = replyOfTask(task);
        const meta = [
          task.status,
          fmtClock(task.started_at ?? task.created_at),
          reply.extra,
          task.device_id ? task.device_id.slice(0, 8) : ""
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <Turn
            key={task.task_id}
            instruction={task.instruction}
            text={reply.text}
            tone={reply.tone}
            meta={meta}
          />
        );
      })}

      {live && <LiveTurn live={live} />}
      <div ref={endRef} />
    </div>
  );
}
