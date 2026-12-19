import { useState } from "react";

/** 红色标注规范（用户口径）：只在「接口未就绪 / 无权限 / 确实做不了」三种情况使用。
 *  - RedFlag：行内徽标，文案固定「未实现 · 需要 <接口>」
 *  - RedBlock：整块提示，含接口名、HTTP 状态、重试次数与重试按钮，role=alert
 *  配色：前景 #D92D20 / 底 #FEF3F2 / 边 #FDA29B，圆角 8，字号 12。 */

const RED_FG = "#D92D20";
const RED_BG = "#FEF3F2";
const RED_BD = "#FDA29B";

const baseStyle: React.CSSProperties = {
  color: RED_FG,
  background: RED_BG,
  borderColor: RED_BD
};

export function RedFlag({ endpoint, reason }: { endpoint: string; reason?: string }) {
  return (
    <span
      data-testid="red-flag"
      title={reason ?? `需要接口 ${endpoint}`}
      className="inline-flex items-center whitespace-nowrap rounded-[8px] border px-1.5 py-0.5 text-[12px] leading-4"
      style={baseStyle}
    >
      未实现 · 需要 {endpoint}
    </span>
  );
}

export function RedBlock({
  title = "本页数据暂不可用（接口未就绪）",
  endpoint,
  status,
  detail,
  onRetry,
  attempts,
  reason
}: {
  title?: string;
  endpoint: string;
  status?: number | null;
  detail?: string;
  onRetry?: () => void | Promise<void>;
  attempts?: number;
  reason?: string;
}) {
  const [tries, setTries] = useState(attempts ?? 0);
  const [busy, setBusy] = useState(false);

  return (
    <div
      role="alert"
      data-testid="red-block"
      data-endpoint={endpoint}
      className="rounded-[8px] border px-3 py-2 text-[12px] leading-5"
      style={baseStyle}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <span className="font-medium">{title}</span>
          <div className="mt-0.5 break-all opacity-90">
            {endpoint}
            {status != null ? ` 返回 ${status}` : ""}
            {` · 已重试 ${tries} 次`}
            {detail ? ` · ${detail}` : ""}
          </div>
          {reason ? <div className="mt-0.5 opacity-90">{reason}</div> : null}
        </div>
        {onRetry ? (
          <button
            type="button"
            className="shrink-0 rounded-[8px] border px-2 py-0.5 text-[12px]"
            style={{ borderColor: RED_BD, color: RED_FG, background: "#fff" }}
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setTries((n) => n + 1);
              try {
                await onRetry();
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "重试中…" : "重试"}
          </button>
        ) : null}
      </div>
    </div>
  );
}
