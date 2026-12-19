import { useEffect, useMemo, useRef } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";

/** 轻量 Markdown → 安全 HTML。
 *  - 先做前端兜底：过滤 DSML / XML 工具调用协议（包括流式未闭合半标签），不把内部协议当正文
 *  - marked 解析（GFM：表格、删除线、自动链接；breaks=true 让单个换行算软换行）
 *  - DOMPurify 净化：禁掉 style / 事件属性 / 非安全 URI，绝不把原样 HTML 塞进 DOM
 *  - 每次文本变化后对 DOM 做增量增强：代码块语言标识 + 复制按钮、表格横向滚动容器、链接新窗口打开
 */
marked.use({ gfm: true, breaks: true });

const SANITIZE = {
  FORBID_TAGS: ["style", "script", "iframe", "object", "embed", "form", "input", "button", "textarea", "select"],
  FORBID_ATTR: ["style", "srcset", "formaction"],
  ALLOW_DATA_ATTR: false,
};

const PROTOCOL_TAGS = ["invoke", "parameter", "function_call", "function_calls", "tool_call", "tool_calls"];

/** 尾部可能是流式中的协议半标签（例如 "<", "<|", "<invo" 或 "<| | DSML"），只裁掉明确的协议前缀 */
const PARTIAL_TAIL_PATTERNS = [
  /<\s*(?:\||｜)[^>\n]*$/i,
  /<\s*\/?\s*(?:D|DS|DSM|DSML|i|in|inv|invo|invok|invoke|p|pa|par|para|param|paramet|parameter|f|fu|fun|func|funct|function|t|to|too|tool|c|ca|cal|call|calls?)$/i,
];

function trimPartialProtocolTail(s: string): string {
  let out = s;
  let changed = true;
  while (changed) {
    changed = false;
    for (const re of PARTIAL_TAIL_PATTERNS) {
      const m = re.exec(out);
      if (m && m.index !== undefined && m[0].length > 0) {
        out = out.slice(0, m.index);
        changed = true;
      }
    }
  }
  return out;
}

/**
 * 前端兜底清洗工具调用协议标记：
 * 1) 完整成对 XML 工具块整体移除；
 * 2) 完整 DSML 包裹块移除；
 * 3) 仍存在的协议开头（含流式未闭合）从开头位置截断到末尾，避免把协议参数当正文显示；
 * 4) 清理残留特殊 token 与流式半标签。
 */
export function stripToolProtocol(input: string): string {
  let s = String(input ?? "");

  // 1) 完整成对的 XML 工具调用块
  for (const tag of PROTOCOL_TAGS) {
    const paired = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, "gi");
    s = s.replace(paired, "");
  }

  // 2) 完整 DSML 包裹块（尖括号 / 全角竖线 / 竖线混用均覆盖）
  const dsmlPair =
    /<\s*[|｜][^>\n]*(?:DSML|tool|function|parameter|invoke|call)[^>\n]*>[\s\S]*?<\s*\/\s*[|｜]?[^>\n]*>/gi;
  s = s.replace(dsmlPair, "");

  // 3) 未闭合的 XML 工具调用块：从协议开头到末尾都不作为正文
  s = s.replace(/<(invoke|parameter|function_calls?|tool_calls?)\b[\s\S]*$/i, "");

  // 4) 未闭合 / 残留的 DSML 或特殊协议 token：从最早出现处截断
  const opener =
    /<\s*(?:[|｜][^>\n]*(?:DSML|tool|function|parameter|invoke|call)|(?:invoke|parameter|function_calls?|tool_calls?)\b)|\|\s*\|?\s*DSML\s*\|/i.exec(
      s
    );
  if (opener && opener.index !== undefined) {
    s = s.slice(0, opener.index);
  }

  // 5) 独立特殊 token（如 <｜tool▁calls▁begin｜>）与孤立闭合协议标签
  s = s.replace(/<\s*[|｜][^>\n]{0,160}[|｜]\s*>/g, "");
  s = s.replace(/<\/\s*(?:invoke|parameter|function_calls?|tool_calls?|DSML)[^>]*>/gi, "");

  // 6) 流式输出中尚未闭合的半个协议标签
  s = trimPartialProtocolTail(s);
  return s;
}

/** 流式容错：未闭合代码块自动补闭合 fence，避免半截代码把后续正文吞进代码块 */
function balanceStreamingMarkdown(text: string): string {
  const fenceLines = text.match(/^\s*```/gm);
  const fenceCount = fenceLines ? fenceLines.length : 0;
  if (fenceCount % 2 === 1) return `${text}\n\`\`\``;
  return text;
}

export function renderMarkdown(text: string): string {
  const clean = balanceStreamingMarkdown(stripToolProtocol(text ?? ""));
  const raw = marked.parse(clean, { async: false }) as string;
  return DOMPurify.sanitize(raw, SANITIZE);
}

function enhanceMarkdownDom(root: HTMLElement): () => void {
  const timers: number[] = [];

  root.querySelectorAll("pre").forEach((pre) => {
    if (pre.parentElement?.classList.contains("md-code")) return;
    const code = pre.querySelector("code");
    const cls = code?.className ?? "";
    const langMatch = /language-([a-z0-9_+-]+)/i.exec(cls);
    const lang = (langMatch?.[1] || pre.getAttribute("data-language") || "代码").toUpperCase();

    const wrap = document.createElement("div");
    wrap.className = "md-code";
    const head = document.createElement("div");
    head.className = "md-code-head";
    const label = document.createElement("span");
    label.className = "md-code-lang";
    label.textContent = lang;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "md-copy";
    copy.setAttribute("aria-label", "复制代码");
    copy.textContent = "复制";
    copy.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const value = code?.textContent ?? "";
      const done = (ok: boolean) => {
        copy.textContent = ok ? "已复制" : "复制失败";
        copy.classList.toggle("is-copied", ok);
        const t = window.setTimeout(() => {
          copy.textContent = "复制";
          copy.classList.remove("is-copied");
        }, 1600);
        timers.push(t);
      };
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(value).then(() => done(true)).catch(() => done(false));
      } else {
        try {
          const ta = document.createElement("textarea");
          ta.value = value;
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          const ok = document.execCommand("copy");
          ta.remove();
          done(ok);
        } catch {
          done(false);
        }
      }
    });
    head.appendChild(label);
    head.appendChild(copy);
    wrap.appendChild(head);
    pre.parentNode?.insertBefore(wrap, pre);
    wrap.appendChild(pre);
  });

  root.querySelectorAll("table").forEach((table) => {
    if (table.parentElement?.classList.contains("md-table-wrap")) return;
    const wrap = document.createElement("div");
    wrap.className = "md-table-wrap";
    wrap.setAttribute("tabindex", "0");
    table.parentNode?.insertBefore(wrap, table);
    wrap.appendChild(table);
  });

  root.querySelectorAll("a").forEach((a) => {
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noopener noreferrer");
  });

  return () => timers.forEach((t) => window.clearTimeout(t));
}

export default function Markdown({ text }: { text: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const cleaned = useMemo(() => stripToolProtocol(text), [text]);
  const html = useMemo(() => renderMarkdown(cleaned), [cleaned]);

  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    return enhanceMarkdownDom(root);
  }, [html]);

  return <div className="md" ref={ref} dangerouslySetInnerHTML={{ __html: html }} />;
}