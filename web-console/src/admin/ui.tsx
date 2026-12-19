import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ApiError } from "../api/client";

/** 统一的失败信息：HTTP 状态码 + 后端 detail，绝不吞掉 */
export interface ErrInfo {
  status: number | null;
  detail: string;
  raw?: string;
}

export function toErrInfo(err: unknown): ErrInfo {
  if (err instanceof ApiError) {
    let detail = err.body;
    try {
      const parsed = JSON.parse(err.body) as {
        detail?: unknown;
        message?: unknown;
        error?: { message?: unknown } | null;
      };
      const candidate =
        parsed.detail ??
        parsed.message ??
        (parsed.error && typeof parsed.error === "object" ? parsed.error.message : parsed.error);
      if (typeof candidate === "string") detail = candidate;
      else if (candidate != null) detail = JSON.stringify(candidate);
    } catch {
      /* body 不是 JSON，原样展示 */
    }
    return { status: err.status, detail: detail || "(空响应体)", raw: err.body };
  }
  return { status: null, detail: (err as Error)?.message ?? String(err) };
}

export function errText(err: ErrInfo): string {
  return err.status == null ? err.detail : `HTTP ${err.status} · ${err.detail}`;
}

/* ---------- 设计令牌（对齐用户端确认版） ---------- */
export const C = {
  page: "mx-auto w-full max-w-[1440px] px-6 py-6",
  stack: "space-y-4",
  card: "rounded-xl border border-[#E7E7EC] bg-white",
  cardHead:
    "flex flex-wrap items-center justify-between gap-3 border-b border-[#EDEDF1] px-4 py-3",
  cardPad: "p-4",
  h1: "text-[17px] font-semibold leading-6 text-[#111114]",
  sub: "admin-page-sub mt-1 text-[12.5px] leading-5 text-[#6B6B73]",
  label: "text-[11px] font-medium tracking-[0.04em] text-[#9A9AA3]",
  th: "px-4 py-2.5 text-left text-[12px] font-normal text-[#6B6B73]",
  td: "px-4 py-2.5 text-[13.5px] leading-5 text-[#111114] align-middle",
  row: "border-b border-[#EDEDF1] last:border-0 transition-colors hover:bg-[#F7F8FA]",
  mono: "font-mono text-[12px] text-[#6B6B73]",
  input:
    "h-9 w-full rounded-lg border border-[#D6D6E0] bg-white px-3 text-[13.5px] text-[#111114] outline-none placeholder:text-[#9A9AA3] focus:border-[#111114]",
  select:
    "h-9 w-full rounded-lg border border-[#D6D6E0] bg-white px-2 text-[13.5px] text-[#111114] outline-none focus:border-[#111114]",
  btnPrimary:
    "inline-flex h-9 shrink-0 items-center justify-center rounded-lg bg-[#111114] px-4 text-[13.5px] font-medium text-white transition-colors hover:bg-black disabled:cursor-not-allowed disabled:opacity-40",
  btnGhost:
    "inline-flex h-9 shrink-0 items-center justify-center rounded-lg border border-[#D6D6E0] bg-white px-3 text-[13.5px] text-[#111114] transition-colors hover:bg-[#F7F8FA] disabled:cursor-not-allowed disabled:opacity-40",
  btnDanger:
    "text-[13px] font-medium text-[#B42318] transition-opacity hover:opacity-70 disabled:opacity-40",
  empty: "px-4 py-10 text-center text-[13px] text-[#6B6B73]",
  hint: "text-[11.5px] leading-5 text-[#9A9AA3]"
};

/* ---------- 时间：一律 Asia/Shanghai，输出 YYYY-MM-DD HH:mm ---------- */

const TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,3}))?(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * 后端时间串有三种形态：2026-12-15T08:15:44+0800 / …Z / 无时区墙钟。
 * 无时区一律按 Asia/Shanghai 墙钟解释（后端就按本地时间写库），
 * 绝不交给 Date.parse 按浏览器本地时区猜——那正是「到期早于创建」的成因。
 */
export function parseTs(value: string | null | undefined): number | null {
  if (!value) return null;
  const raw = value.trim();
  const m = TS_RE.exec(raw);
  if (m) {
    const [, y, mo, d, h, mi, sec, ms, tz] = m;
    let offsetMinutes = 480; // 无时区 = 东八区墙钟
    if (tz === "Z") offsetMinutes = 0;
    else if (tz) {
      const sign = tz[0] === "-" ? -1 : 1;
      const hh = Number(tz.slice(1, 3));
      const mm = Number(tz.slice(-2));
      offsetMinutes = sign * (hh * 60 + mm);
    }
    const utc = Date.UTC(
      Number(y),
      Number(mo) - 1,
      Number(d),
      Number(h),
      Number(mi),
      Number(sec ?? 0),
      Number((ms ?? "0").padEnd(3, "0"))
    );
    return utc - offsetMinutes * 60_000;
  }
  const fallback = Date.parse(raw);
  return Number.isNaN(fallback) ? null : fallback;
}

/** 固定按东八区渲染，不跟随浏览器时区 */
export function fmtTime(value: string | null | undefined): string {
  if (!value) return "-";
  const ts = parseTs(value);
  if (ts == null) return value;
  const d = new Date(ts + 8 * 3_600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(
    d.getUTCHours()
  )}:${p(d.getUTCMinutes())}`;
}

/** 到期时间：空 = 长期有效 */
export function fmtExpiry(value: string | null | undefined): string {
  return value ? fmtTime(value) : "长期";
}

export function isExpired(value: string | null | undefined): boolean {
  const ts = parseTs(value);
  return ts != null && ts < Date.now();
}

/** 任务耗时：ended_at - started_at */
export function fmtDuration(start: string | null, end: string | null): string {
  const a = parseTs(start);
  const b = parseTs(end);
  if (a == null || b == null) return "-";
  const ms = Math.max(0, b - a);
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} 秒`;
}

/** 相对时间：12 秒前 / 3 分钟前 / 2 小时前 / 4 天前 */
export function fmtAgo(value: string | null | undefined): string {
  const ts = parseTs(value);
  if (ts == null) return "-";
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60_000) return `${Math.floor(diff / 1000)} 秒前`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

/* ---------- 状态文案 ---------- */

export const TASK_STATUS: Record<string, string> = {
  pending: "排队中",
  working: "运行中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  canceled: "已取消",
  timeout: "超时"
};

export const DEVICE_STATUS: Record<string, string> = { online: "在线", offline: "离线" };
export const AUDIT_RESULT: Record<string, string> = { allowed: "放行", denied: "拒绝" };
export const GRANT_LEVEL: Record<string, string> = { read: "只读", write: "可写" };
export const DATA_KIND: Record<string, string> = {
  file: "文件",
  knowledge: "知识",
  tool_output: "工具产物"
};
export const VISIBILITY: Record<string, string> = {
  private: "仅本人",
  dept: "本部门",
  dept_tree: "部门树",
  custom: "自定义授权",
  tenant: "全租户"
};
export const ROLE_LABEL: Record<string, string> = {
  manager: "管理员",
  member: "成员",
  owner: "负责人"
};
export const OBJECT_TYPE: Record<string, string> = {
  session: "会话",
  task: "任务",
  data: "数据"
};
export const GRANTEE_TYPE: Record<string, string> = { dept: "部门", user: "用户" };
export const AUDIT_ACTION: Record<string, string> = {
  read: "读取",
  create: "创建",
  delete: "删除",
  grant: "创建授权",
  revoke_grant: "撤销授权",
  create_dept: "创建部门",
  manage_dept: "管理部门",
  add_member: "添加成员",
  remove_member: "移除成员",
  manage_member: "管理成员"
};

/** 状态标签：中性灰为主，失败/拒绝用红字，不用绿蓝实心块 */
export function Pill({
  text,
  tone = "neutral"
}: {
  text: string;
  tone?: "neutral" | "danger" | "strong";
}) {
  const cls =
    tone === "danger"
      ? "border-[#FECDCA] bg-[#FEF3F2] text-[#B42318]"
      : tone === "strong"
        ? "border-[#D6D6E0] bg-white text-[#111114]"
        : "border-[#E7E7EC] bg-[#F5F5F7] text-[#4B4B55]";
  return (
    <span
      className={`inline-flex items-center whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[11.5px] leading-4 ${cls}`}
    >
      {text}
    </span>
  );
}

export function StatusPill({ status }: { status: string }) {
  const danger = status === "failed" || status === "denied" || status === "timeout";
  return <Pill text={TASK_STATUS[status] ?? AUDIT_RESULT[status] ?? status} tone={danger ? "danger" : "neutral"} />;
}

/** 页面里的错误条：状态码 + detail 必显 */
export function ErrorBanner({
  title,
  err,
  onRetry
}: {
  title: string;
  err: ErrInfo;
  onRetry?: () => void;
}) {
  const denied = err.status === 403;
  return (
    <div
      data-testid="admin-error"
      className={[
        "rounded-xl border px-3 py-2 text-[13px]",
        denied
          ? "border-[#FDE7C7] bg-[#FFFBF2] text-[#8A5A00]"
          : "border-[#FECDCA] bg-[#FEF3F2] text-[#B42318]"
      ].join(" ")}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <span className="font-medium">{title}</span>
          <span className="ml-2 break-all text-[12px] opacity-80">{errText(err)}</span>
        </div>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="shrink-0 rounded-md border border-current px-2 py-0.5 text-[12px] opacity-80 hover:opacity-100"
          >
            重试
          </button>
        )}
      </div>
    </div>
  );
}

/** 概览数字卡：可点击，跳到对应页面 */
export function StatCard({
  label,
  value,
  hint,
  to,
  error
}: {
  label: string;
  value: string;
  hint: string;
  to: string;
  error?: ErrInfo | null;
}) {
  return (
    <Link
      to={to}
      data-stat={label}
      className="group block rounded-xl border border-[#E7E7EC] bg-white p-4 transition-colors hover:border-[#D6D6E0] hover:bg-[#F7F8FA]"
    >
      <div className="flex items-center justify-between">
        <span className="text-[12.5px] text-[#6B6B73]">{label}</span>
        <span className="text-[12px] text-[#9A9AA3] transition-colors group-hover:text-[#111114]">
          查看 →
        </span>
      </div>
      <div data-stat-value className="mt-2 text-[28px] font-semibold leading-8 text-[#111114]">
        {value}
      </div>
      {error ? (
        <div className="mt-2 truncate text-[11.5px] text-[#B42318]" title={errText(error)}>
          读取失败
        </div>
      ) : (
        <div className="mt-2 text-[11.5px] text-[#9A9AA3]">{hint}</div>
      )}
    </Link>
  );
}

/** 空态卡：标题 + 一行说明 + 灰显字段占位 */
export function EmptyCard({
  title,
  note,
  fields,
  testId
}: {
  title: string;
  note: string;
  fields: string[];
  testId?: string;
}) {
  return (
    <section data-testid={testId} className={C.card}>
      <div className={C.cardHead}>
        <h2 className="text-[14px] font-semibold text-[#111114]">{title}</h2>
      </div>
      <div className="px-4 py-3">
        <p className="text-[12.5px] text-[#6B6B73]">{note}</p>
        <dl className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
          {fields.map((f) => (
            <div key={f} className="rounded-lg border border-dashed border-[#E7E7EC] px-3 py-2">
              <dt className="text-[11.5px] text-[#9A9AA3]">{f}</dt>
              <dd className="mt-1 text-[13.5px] text-[#C7C7CE]">—</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}

/** 通用拉取：一次请求，暴露 loading / error(状态码+detail) / reload */
export function useResource<T>(loader: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ErrInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const res = await loaderRef.current();
      setData(res);
      setError(null);
    } catch (err) {
      setError(toErrInfo(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { data, error, loading, reload };
}
