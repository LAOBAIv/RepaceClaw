import { Fragment, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";

/* ------------------------------------------------------------------ *
 * DSML / XML tool-call fallback filter
 * Server-side cleaning is the main fix; this is the client safety net
 * so raw protocol tags never leak into rendered assistant messages.
 * ------------------------------------------------------------------ */

const TOOL_TAG_NAMES = [
  "function_calls",
  "function_call",
  "tool_calls",
  "tool_call",
  "invoke",
  "iterate",
  "tool_use",
  "tool_result",
  "parameter"
];

const COMPLETE_BLOCK_RE = new RegExp(
  `<[^<>]*\\b(function_calls|function_call|tool_calls|tool_call|invoke|tool_use)\\b[^<>]*>[\\s\\S]*?<\\/[^<>]*\\b\\1\\b[^<>]*>`,
  "gi"
);
const COMPLETE_PARAM_BLOCK_RE = /<[^<>]*\bparameter\b[^<>]*>[\s\S]*?<\/[^<>]*\bparameter\b[^<>]*>/gi;
const OPEN_BLOCK_RE = /<[^<>]*\b(function_calls|function_call|tool_calls|tool_call|invoke|tool_use)\b[^<>]*>/i;
const SPECIAL_TOKEN_RE = /<\/?\s*[|｜][^<>]*[|｜]\s*>/g;
const DSML_OR_TOOL_TAG_RE = new RegExp(
  `<\/?[^<>]*(?:DSML|${TOOL_TAG_NAMES.join("|")}|calls|call)[^<>]*>`,
  "gi"
);
const INVOKE_NAME_RE = /<\s*(?:[^<>]*\b(?:invoke|tool_call|tool_use)\b)[^<>]*\bname\s*=\s*(?:"([^"]+)"|'([^']+)')[^<>]*>/gi;

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toolNamesIn(block: string): string[] {
  const names: string[] = [];
  INVOKE_NAME_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INVOKE_NAME_RE.exec(block))) {
    const name = (match[1] || match[2] || "").trim();
    if (name) names.push(name);
  }
  return names;
}

function stripPartialTail(line: string): { text: string; removed: boolean } {
  const idx = line.lastIndexOf("<");
  if (idx < 0) return { text: line, removed: false };
  const tail = line.slice(idx);
  if (tail.includes(">")) return { text: line, removed: false };
  let body = tail.slice(1).trimStart();
  if (body.startsWith("/")) body = body.slice(1).trimStart();
  if (!body) return { text: line.slice(0, idx), removed: true };
  const lower = body.toLowerCase();
  const looksPipe = body.startsWith("|") || body.startsWith("｜");
  const firstToken = lower.split(/[\s|｜<>/]+/).filter(Boolean)[0] ?? "";
  const known = ["dsml", ...TOOL_TAG_NAMES, "calls", "call"];
  const looksKnown =
    lower.includes("dsml") ||
    known.some((key) => key.startsWith(firstToken) || firstToken.startsWith(key));
  if (looksPipe || looksKnown) return { text: line.slice(0, idx), removed: true };
  return { text: line, removed: false };
}

export interface SanitizedAssistant {
  text: string;
  tools: string[];
  pending: boolean;
  stripped: boolean;
}

const LOCAL_DRIVE_PATH_RE =
  /(?<![A-Za-z0-9_])[A-Za-z]:[\\/](?:[^\\/:*?"<>|\r\n，。；：！？、（）【】《》\u3000]+[\\/])*[^\\/:*?"<>|\s\r\n，。；：！？、（）【】《》\u3000)\]}>,;]*/g;
const LOCAL_FILE_URL_RE = /file:\/{2,}[^\s"'<>]+/gi;

function baseNameOfLocalPath(raw: string): string {
  const cleaned = raw
    .replace(/^file:\/{2,}/i, "")
    .replace(/[.,;:!?)\]}]+$/g, "")
    .trim();
  const parts = cleaned.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "文件";
}

/**
 * 消息正文不得出现本机绝对路径（如 C:\... / D:\...）；统一只保留文件名。
 * 覆盖助手正文、用户消息、任务块与代码块，避免来源电脑路径在各端泄漏。
 */
export function scrubLocalPaths(input: string | null | undefined): string {
  const src = input ?? "";
  if (!src) return src;
  let out = src.replace(LOCAL_FILE_URL_RE, (match) => baseNameOfLocalPath(match));
  out = out.replace(LOCAL_DRIVE_PATH_RE, (match) => baseNameOfLocalPath(match));
  return out;
}

/** Remove DSML/XML tool-call protocol markup from assistant text.
 *  Fenced code blocks are preserved untouched; unclosed tags at the tail are
 *  hidden too so streaming never flashes raw protocol text. */
export function sanitizeAssistant(raw: string | null | undefined, _streaming = false): SanitizedAssistant {
  const src = (raw ?? "").replace(/\r\n/g, "\n");
  if (!src) return { text: "", tools: [], pending: false, stripped: false };

  const lines = src.split("\n");
  const out: string[] = [];
  const tools: string[] = [];
  let stripped = false;
  let pending = false;
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let activeTag: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];

    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (!activeTag && fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceChar = fenceMatch[1][0];
        fenceLen = fenceMatch[1].length;
        out.push(line);
        continue;
      }
      if (fenceMatch[1][0] === fenceChar && fenceMatch[1].length >= fenceLen && line.trim().replace(/[`~]/g, "") === "") {
        inFence = false;
        out.push(line);
        continue;
      }
    }
    if (inFence && !activeTag) {
      out.push(line);
      continue;
    }

    if (activeTag) {
      const names = toolNamesIn(line);
      if (names.length) tools.push(...names);
      const closeRe = new RegExp(`</[^<>]*\\b${escapeRe(activeTag)}\\b[^<>]*>`, "i");
      const closeMatch = closeRe.exec(line);
      if (closeMatch) {
        activeTag = null;
        pending = false;
        let rest = line.slice(closeMatch.index + closeMatch[0].length);
        rest = rest
          .replace(SPECIAL_TOKEN_RE, "")
          .replace(DSML_OR_TOOL_TAG_RE, "")
          .replace(COMPLETE_PARAM_BLOCK_RE, "");
        if (rest.trim()) out.push(rest);
        else if (line.trim()) {
          /* the line was purely protocol markup; keep it hidden */
        }
      }
      stripped = true;
      continue;
    }

    let work = line;

    // 1) Complete blocks on one line: <function_calls>...<invoke>...</invoke>...</function_calls>
    work = work.replace(COMPLETE_BLOCK_RE, (block) => {
      stripped = true;
      const names = toolNamesIn(block);
      if (names.length) tools.push(...names);
      else tools.push("tool");
      return "";
    });
    work = work.replace(COMPLETE_PARAM_BLOCK_RE, () => {
      stripped = true;
      return "";
    });

    // 2) Unclosed opening tag on this line: hide from tag onward and wait for close.
    const openMatch = OPEN_BLOCK_RE.exec(work);
    if (openMatch) {
      stripped = true;
      const tagName = openMatch[1].toLowerCase();
      const names = toolNamesIn(work.slice(openMatch.index));
      if (names.length) tools.push(...names);
      else if (!tools.length) tools.push("tool");
      const afterOpen = work.slice(openMatch.index + openMatch[0].length);
      const closeRe = new RegExp(`</[^<>]*\\b${escapeRe(tagName)}\\b[^<>]*>`, "i");
      const closeMatch = closeRe.exec(afterOpen);
      if (closeMatch) {
        const rest = afterOpen
          .slice(closeMatch.index + closeMatch[0].length)
          .replace(SPECIAL_TOKEN_RE, "")
          .replace(DSML_OR_TOOL_TAG_RE, "")
          .replace(COMPLETE_PARAM_BLOCK_RE, "");
        work = work.slice(0, openMatch.index) + (rest.trim() ? rest : "");
      } else {
        work = work.slice(0, openMatch.index);
        activeTag = tagName;
        pending = true;
      }
    }

    // 3) Remaining standalone protocol tags / special tokens.
    const before = work;
    work = work.replace(SPECIAL_TOKEN_RE, "").replace(DSML_OR_TOOL_TAG_RE, "");
    if (work !== before) stripped = true;

    // 4) Partial tag at the very end of the message (streaming chunk boundary).
    if (i === lines.length - 1) {
      const partial = stripPartialTail(work);
      if (partial.removed) {
        stripped = true;
        pending = true;
        work = partial.text;
      }
    }

    out.push(work);
  }

  return {
    text: scrubLocalPaths(out.join("\n").replace(/\n{3,}/g, "\n\n").trim()),
    tools: Array.from(new Set(tools)),
    pending: pending || Boolean(activeTag),
    stripped
  };
}

/* ------------------------------------------------------------------ *
 * Markdown renderer (safe React nodes, no dangerouslySetInnerHTML)
 * ------------------------------------------------------------------ */

type Align = "left" | "center" | "right";

type Block =
  | { type: "paragraph"; text: string }
  | { type: "heading"; level: number; text: string }
  | { type: "code"; lang: string; code: string; closed: boolean }
  | { type: "quote"; blocks: Block[] }
  | { type: "hr" }
  | { type: "table"; align: Align[]; header: string[]; rows: string[][] }
  | { type: "list"; nodes: ListItemNode[] };

interface ListItemNode {
  ordered: boolean;
  start: number;
  text: string;
  children: ListItemNode[];
}

function isSafeUrl(url: string): boolean {
  const value = url.trim();
  return /^(https?:\/\/|mailto:|tel:|\/|#)/i.test(value);
}

function renderInline(text: string, keyPrefix = "i"): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern =
    /(`+)([\s\S]*?)\1|\*\*\*([\s\S]+?)\*\*\*|\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|~~([\s\S]+?)~~|\*([^*\n]+?)\*|_([^_\n]+?)_|!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|<(https?:\/\/[^>\s]+)>|(https?:\/\/[^\s<]+)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let n = 0;
  const pushText = (value: string) => {
    if (!value) return;
    const parts = value.split("\n");
    parts.forEach((part, index) => {
      if (part) nodes.push(<Fragment key={`${keyPrefix}-t-${n++}`}>{part}</Fragment>);
      if (index < parts.length - 1) nodes.push(<br key={`${keyPrefix}-br-${n++}`} />);
    });
  };

  while ((match = pattern.exec(text))) {
    if (match.index > last) pushText(text.slice(last, match.index));
    const raw = match[0];
    if (match[2] !== undefined) {
      nodes.push(
        <code key={`${keyPrefix}-code-${n++}`} className="md-inline-code">
          {match[2].trim()}
        </code>
      );
    } else if (match[3] !== undefined) {
      nodes.push(
        <strong key={`${keyPrefix}-bi-${n++}`}>
          <em>{renderInline(match[3], `${keyPrefix}-bi${n}`)}</em>
        </strong>
      );
    } else if (match[4] !== undefined) {
      nodes.push(<strong key={`${keyPrefix}-b-${n++}`}>{renderInline(match[4], `${keyPrefix}-b${n}`)}</strong>);
    } else if (match[5] !== undefined) {
      nodes.push(<strong key={`${keyPrefix}-b2-${n++}`}>{renderInline(match[5], `${keyPrefix}-b2${n}`)}</strong>);
    } else if (match[6] !== undefined) {
      nodes.push(<del key={`${keyPrefix}-s-${n++}`}>{renderInline(match[6], `${keyPrefix}-s${n}`)}</del>);
    } else if (match[7] !== undefined) {
      nodes.push(<em key={`${keyPrefix}-i-${n++}`}>{renderInline(match[7], `${keyPrefix}-i${n}`)}</em>);
    } else if (match[8] !== undefined) {
      nodes.push(<em key={`${keyPrefix}-i2-${n++}`}>{renderInline(match[8], `${keyPrefix}-i2${n}`)}</em>);
    } else if (match[9] !== undefined && match[10] !== undefined) {
      const label = match[9] || match[10];
      const url = match[10];
      if (isSafeUrl(url)) {
        nodes.push(
          <a key={`${keyPrefix}-a-${n++}`} href={url} target="_blank" rel="noopener noreferrer">
            {label}
          </a>
        );
      } else {
        pushText(raw);
      }
    } else if (match[11] !== undefined) {
      const url = match[11];
      if (isSafeUrl(url)) {
        nodes.push(
          <a key={`${keyPrefix}-a-${n++}`} href={url} target="_blank" rel="noopener noreferrer">
            {url}
          </a>
        );
      } else {
        pushText(raw);
      }
    } else if (match[12] !== undefined) {
      let url = match[12];
      let tail = "";
      const mTrail = /[.,;:!?，。；：、）)\]]+$/.exec(url);
      if (mTrail) {
        tail = mTrail[0];
        url = url.slice(0, -tail.length);
      }
      nodes.push(
        <a key={`${keyPrefix}-a-${n++}`} href={url} target="_blank" rel="noopener noreferrer">
          {url}
        </a>
      );
      if (tail) pushText(tail);
    } else {
      pushText(raw);
    }
    last = match.index + raw.length;
  }
  if (last < text.length) pushText(text.slice(last));
  return nodes;
}

function fenceStart(line: string): { char: string; len: number; lang: string } | null {
  const m = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)/.exec(line);
  if (!m) return null;
  return { char: m[1][0], len: m[1].length, lang: (m[2] || "").trim() };
}

function isFenceClose(line: string, char: string, len: number): boolean {
  const m = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
  return Boolean(m && m[1][0] === char && m[1].length >= len);
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-") || !trimmed.includes("|")) return false;
  return /^[\s|:|-]+$/.test(trimmed);
}

function splitTableRow(line: string): string[] {
  let value = line.trim();
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|")) value = value.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  let escaped = false;
  for (const ch of value) {
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      cur += ch;
      continue;
    }
    if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells.map((c) => c.replace(/\\\|/g, "|"));
}

function parseAlign(sep: string): Align[] {
  return splitTableRow(sep).map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

function isListItem(line: string): boolean {
  return LIST_RE.test(line);
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index];
  if (!line || !line.trim()) return true;
  if (fenceStart(line)) return true;
  if (/^\s{0,3}#{1,6}\s+/.test(line)) return true;
  if (/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) return true;
  if (/^\s*>/.test(line)) return true;
  if (isListItem(line)) return true;
  if (line.includes("|") && isTableSeparator(lines[index + 1] ?? "")) return true;
  return false;
}

function parseList(lines: string[], startIndex: number, streaming: boolean): { block: Block; next: number } {
  const rawItems: { indent: number; ordered: boolean; start: number; text: string }[] = [];
  let i = startIndex;
  while (i < lines.length) {
    const line = lines[i];
    const m = LIST_RE.exec(line);
    if (m) {
      const indent = m[1].replace(/\t/g, "  ").length;
      const marker = m[2];
      const ordered = /\d/.test(marker);
      const start = ordered ? parseInt(marker.replace(/[^\d]/g, ""), 10) || 1 : 1;
      rawItems.push({ indent, ordered, start, text: m[3].trim() });
      i += 1;
      continue;
    }
    if (!line.trim()) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j += 1;
      if (j < lines.length && isListItem(lines[j])) {
        i = j;
        continue;
      }
      break;
    }
    if (rawItems.length && /^\s{2,}\S/.test(line) && !isBlockStart(lines, i)) {
      rawItems[rawItems.length - 1].text += `\n${line.trim()}`;
      i += 1;
      continue;
    }
    if (streaming && rawItems.length && !isBlockStart(lines, i)) {
      rawItems[rawItems.length - 1].text += `\n${line.trim()}`;
      i += 1;
      continue;
    }
    break;
  }

  let cursor = 0;
  const build = (baseIndent: number): ListItemNode[] => {
    const nodes: ListItemNode[] = [];
    while (cursor < rawItems.length && rawItems[cursor].indent >= baseIndent) {
      const item = rawItems[cursor];
      if (item.indent > baseIndent && nodes.length) {
        nodes[nodes.length - 1].children.push(...build(item.indent));
        continue;
      }
      const node: ListItemNode = { ordered: item.ordered, start: item.start, text: item.text, children: [] };
      cursor += 1;
      if (cursor < rawItems.length && rawItems[cursor].indent > item.indent) {
        node.children = build(rawItems[cursor].indent);
      }
      nodes.push(node);
      if (cursor < rawItems.length && rawItems[cursor].indent < baseIndent) break;
    }
    return nodes;
  };
  const nodes = build(rawItems[0]?.indent ?? 0);
  return { block: { type: "list", nodes }, next: i };
}

function parseBlocks(lines: string[], streaming: boolean): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fence = fenceStart(line);
    if (fence) {
      const codeLines: string[] = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        if (isFenceClose(lines[i], fence.char, fence.len)) {
          closed = true;
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: "code", lang: fence.lang, code: codeLines.join("\n"), closed });
      continue;
    }

    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2] });
      i += 1;
      continue;
    }

    if (/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      blocks.push({ type: "quote", blocks: parseBlocks(quoteLines, streaming) });
      continue;
    }

    const nextLine = lines[i + 1] ?? "";
    const tableCandidate =
      line.includes("|") &&
      (isTableSeparator(nextLine) ||
        (streaming && /^\s*\|?[\s:|-]+$/.test(nextLine) && nextLine.includes("-")));
    if (tableCandidate) {
      const header = splitTableRow(line);
      const align = parseAlign(nextLine);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        if (isTableSeparator(lines[i])) {
          i += 1;
          continue;
        }
        const cells = splitTableRow(lines[i]);
        while (cells.length < header.length) cells.push("");
        rows.push(cells.slice(0, header.length));
        i += 1;
      }
      blocks.push({ type: "table", align, header, rows });
      continue;
    }

    if (isListItem(line)) {
      const parsed = parseList(lines, i, streaming);
      blocks.push(parsed.block);
      i = parsed.next;
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length && lines[i].trim() && !(paraLines.length > 0 && isBlockStart(lines, i))) {
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length === 0) {
      paraLines.push(line);
      i += 1;
    }
    blocks.push({ type: "paragraph", text: paraLines.join("\n") });
  }
  return blocks;
}

/* ------------------------------------------------------------------ *
 * Export helpers: code block download + full-reply export
 * ------------------------------------------------------------------ */

export interface ExportFile {
  filename: string;
  mime: string;
  content: string;
}

interface LangFileInfo {
  filename: string;
  ext: string;
}

const LANG_FILES: Record<string, LangFileInfo> = {
  html: { filename: "index.html", ext: "html" },
  htm: { filename: "index.html", ext: "html" },
  xhtml: { filename: "index.xhtml", ext: "xhtml" },
  css: { filename: "style.css", ext: "css" },
  js: { filename: "script.js", ext: "js" },
  javascript: { filename: "script.js", ext: "js" },
  mjs: { filename: "script.mjs", ext: "mjs" },
  cjs: { filename: "script.cjs", ext: "cjs" },
  jsx: { filename: "App.jsx", ext: "jsx" },
  ts: { filename: "script.ts", ext: "ts" },
  typescript: { filename: "script.ts", ext: "ts" },
  tsx: { filename: "App.tsx", ext: "tsx" },
  json: { filename: "data.json", ext: "json" },
  jsonc: { filename: "data.json", ext: "json" },
  md: { filename: "README.md", ext: "md" },
  markdown: { filename: "README.md", ext: "md" },
  txt: { filename: "code.txt", ext: "txt" },
  text: { filename: "code.txt", ext: "txt" },
  plaintext: { filename: "code.txt", ext: "txt" },
  xml: { filename: "data.xml", ext: "xml" },
  svg: { filename: "image.svg", ext: "svg" },
  vue: { filename: "App.vue", ext: "vue" },
  svelte: { filename: "App.svelte", ext: "svelte" },
  py: { filename: "script.py", ext: "py" },
  python: { filename: "script.py", ext: "py" },
  sh: { filename: "script.sh", ext: "sh" },
  bash: { filename: "script.sh", ext: "sh" },
  shell: { filename: "script.sh", ext: "sh" },
  zsh: { filename: "script.sh", ext: "sh" },
  ps1: { filename: "script.ps1", ext: "ps1" },
  powershell: { filename: "script.ps1", ext: "ps1" },
  sql: { filename: "query.sql", ext: "sql" },
  yaml: { filename: "config.yaml", ext: "yaml" },
  yml: { filename: "config.yaml", ext: "yaml" },
  toml: { filename: "config.toml", ext: "toml" },
  ini: { filename: "config.ini", ext: "ini" },
  csv: { filename: "data.csv", ext: "csv" },
  java: { filename: "Main.java", ext: "java" },
  c: { filename: "main.c", ext: "c" },
  cpp: { filename: "main.cpp", ext: "cpp" },
  "c++": { filename: "main.cpp", ext: "cpp" },
  cs: { filename: "Program.cs", ext: "cs" },
  csharp: { filename: "Program.cs", ext: "cs" },
  go: { filename: "main.go", ext: "go" },
  golang: { filename: "main.go", ext: "go" },
  rs: { filename: "main.rs", ext: "rs" },
  rust: { filename: "main.rs", ext: "rs" },
  rb: { filename: "script.rb", ext: "rb" },
  ruby: { filename: "script.rb", ext: "rb" },
  php: { filename: "index.php", ext: "php" },
  swift: { filename: "main.swift", ext: "swift" },
  kt: { filename: "Main.kt", ext: "kt" },
  kotlin: { filename: "Main.kt", ext: "kt" },
  dart: { filename: "main.dart", ext: "dart" },
  lua: { filename: "script.lua", ext: "lua" },
  r: { filename: "script.r", ext: "r" }
};

const MIME_BY_EXT: Record<string, string> = {
  html: "text/html;charset=utf-8",
  htm: "text/html;charset=utf-8",
  xhtml: "application/xhtml+xml;charset=utf-8",
  css: "text/css;charset=utf-8",
  js: "text/javascript;charset=utf-8",
  mjs: "text/javascript;charset=utf-8",
  cjs: "text/javascript;charset=utf-8",
  jsx: "text/javascript;charset=utf-8",
  ts: "text/plain;charset=utf-8",
  tsx: "text/plain;charset=utf-8",
  json: "application/json;charset=utf-8",
  md: "text/markdown;charset=utf-8",
  markdown: "text/markdown;charset=utf-8",
  txt: "text/plain;charset=utf-8",
  xml: "application/xml;charset=utf-8",
  svg: "image/svg+xml;charset=utf-8",
  csv: "text/csv;charset=utf-8",
  yaml: "text/yaml;charset=utf-8",
  yml: "text/yaml;charset=utf-8",
  py: "text/x-python;charset=utf-8",
  sh: "application/x-sh;charset=utf-8",
  sql: "application/sql;charset=utf-8"
};

const GENERIC_LANGS = new Set(["", "text", "plain", "plaintext", "output", "console"]);

function normalizeLang(lang: string): string {
  return (lang || "")
    .trim()
    .toLowerCase()
    .replace(/^language-/, "")
    .split(/[\s,{]/)[0]
    .trim();
}

function sniffCodeFormat(code: string): string {
  const trimmed = code.trim();
  if (!trimmed) return "txt";
  if (
    /^<!doctype\s+html/i.test(trimmed) ||
    /<html(?:\s[^>]*)?>/i.test(trimmed) ||
    (/<body(?:\s[^>]*)?>/i.test(trimmed) && /<\/body\s*>/i.test(trimmed))
  ) {
    return "html";
  }
  if (/^<\?xml/i.test(trimmed)) return "xml";
  if (/^<svg(?:\s[^>]*)?>/i.test(trimmed)) return "svg";
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      /* not strict JSON; keep sniffing */
    }
  }
  if (/<style(?:\s[^>]*)?>/i.test(trimmed)) return "css";
  if (!trimmed.includes("<") && /^[.#]?[\w-]+[^{}]*\{[^{}]*:[^{}]*\}/m.test(trimmed)) return "css";
  if (/^\s*(?:def\s+\w+\s*\(|import\s+\w+|from\s+\w+\s+import\s+)/m.test(trimmed)) return "py";
  if (/\b(?:function|const|let|var|=>|console\.log|document\.|window\.)\b/.test(trimmed)) return "js";
  if (/^#{1,6}\s+\S/m.test(trimmed)) return "md";
  return "txt";
}

function filenameHintFromCode(code: string): string {
  const lines = code.replace(/\r\n/g, "\n").split("\n").slice(0, 8);
  for (const line of lines) {
    const match = /^\s*(?:<!--|\/\/|\/\*|#|--|;)\s*(?:filename|file\s*name|file|文件名)\s*[:：]\s*([^\s*<>]+)/i.exec(line);
    if (!match) continue;
    const raw = match[1].trim().replace(/^["']|["']$/g, "");
    const base = raw.split(/[\\/]/).pop() || "";
    const safe = base.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "").replace(/^\.+/, "").trim();
    if (safe) return safe;
  }
  return "";
}

function safeExportFilename(name: string, fallback: string): string {
  const base = (name || "").split(/[\\/]/).pop() || "";
  const safe = base.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "").replace(/^\.+/, "").trim();
  return safe || fallback;
}

function mimeForFilename(filename: string, fallbackExt: string): string {
  const ext = /\.([a-zA-Z0-9]{1,10})$/.exec(filename)?.[1]?.toLowerCase() || fallbackExt;
  return MIME_BY_EXT[ext] || "text/plain;charset=utf-8";
}

export function inferCodeFile(lang: string, code: string): ExportFile {
  const norm = normalizeLang(lang);
  let key = norm;
  if (GENERIC_LANGS.has(norm) || !LANG_FILES[norm]) {
    key = sniffCodeFormat(code);
  }
  const info = LANG_FILES[key] || LANG_FILES.txt;
  const hint = filenameHintFromCode(code);
  let filename = info.filename;
  if (hint) {
    filename = /\.[a-zA-Z0-9]{1,10}$/.test(hint) ? hint : `${hint}.${info.ext}`;
  }
  filename = safeExportFilename(filename, info.filename);
  return {
    filename,
    mime: mimeForFilename(filename, info.ext),
    content: code
  };
}

function isCompleteHtmlDocument(code: string): boolean {
  const trimmed = code.trim();
  if (!trimmed) return false;
  if (/<html(?:\s[^>]*)?>/i.test(trimmed) && /<\/html\s*>/i.test(trimmed)) return true;
  return (
    /<!doctype\s+html/i.test(trimmed) &&
    /<body(?:\s[^>]*)?>/i.test(trimmed) &&
    /<\/body\s*>/i.test(trimmed)
  );
}

function collectCodeBlocks(blocks: Block[], out: Extract<Block, { type: "code" }>[]): void {
  for (const block of blocks) {
    if (block.type === "code") out.push(block);
    else if (block.type === "quote") collectCodeBlocks(block.blocks, out);
  }
}

export function buildReplyExportFile(content: string | null | undefined): ExportFile {
  const raw = (content ?? "").replace(/\r\n/g, "\n");
  const cleaned = sanitizeAssistant(raw, false).text || raw;
  const blocks = parseBlocks(cleaned.split("\n"), false);
  const codeBlocks: Extract<Block, { type: "code" }>[] = [];
  collectCodeBlocks(blocks, codeBlocks);

  const htmlBlocks = codeBlocks.filter((block) => block.closed && isCompleteHtmlDocument(block.code));
  if (htmlBlocks.length > 0) {
    const block = htmlBlocks[htmlBlocks.length - 1];
    const hint = filenameHintFromCode(block.code);
    let filename = "index.html";
    if (hint) {
      filename = /\.html?$/i.test(hint) ? hint : `${hint.replace(/\.[a-zA-Z0-9]{1,10}$/, "")}.html`;
    }
    return {
      filename: safeExportFilename(filename, "index.html"),
      mime: "text/html;charset=utf-8",
      content: block.code
    };
  }

  return {
    filename: "reply.md",
    mime: "text/markdown;charset=utf-8",
    content: cleaned
  };
}

export function triggerFileDownload(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function downloadCodeBlock(lang: string, code: string): ExportFile {
  const file = inferCodeFile(lang, code);
  triggerFileDownload(file.filename, file.content, file.mime);
  return file;
}

export function exportReplyAsFile(content: string | null | undefined): ExportFile {
  const file = buildReplyExportFile(content);
  triggerFileDownload(file.filename, file.content, file.mime);
  return file;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const file = useMemo(() => inferCodeFile(lang, code), [lang, code]);
  const copy = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
      } else {
        const area = document.createElement("textarea");
        area.value = code;
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        document.body.removeChild(area);
      }
      setCopied(true);
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      /* clipboard unavailable */
    }
  };
  const download = () => {
    triggerFileDownload(file.filename, code, file.mime);
  };
  return (
    <div className="md-code" data-lang={lang || "text"}>
      <div className="md-code-hd">
        <span className="md-code-lang">{lang || "代码"}</span>
        <div className="md-code-actions">
          <button
            type="button"
            className="md-code-copy"
            data-testid="code-copy"
            onClick={() => void copy()}
            title="复制代码"
          >
            {copied ? "已复制" : "复制"}
          </button>
          <button
            type="button"
            className="md-code-download"
            data-testid="code-download"
            data-filename={file.filename}
            onClick={download}
            title={`下载代码（${file.filename}）`}
            aria-label={`下载代码（${file.filename}）`}
          >
            下载
          </button>
        </div>
      </div>
      <pre className="md-pre">
        <code className={lang ? `language-${lang}` : undefined}>{code}</code>
      </pre>
    </div>
  );
}

function renderListNodes(nodes: ListItemNode[], keyPrefix: string): ReactNode[] {
  const groups: ListItemNode[][] = [];
  for (const node of nodes) {
    const last = groups[groups.length - 1];
    if (last && last[0].ordered === node.ordered) last.push(node);
    else groups.push([node]);
  }
  return groups.map((group, gi) => {
    const ordered = group[0].ordered;
    const children = group.map((node, ni) => (
      <li key={`${keyPrefix}-li-${gi}-${ni}`}>
        {renderInline(node.text, `${keyPrefix}-li-${gi}-${ni}`)}
        {node.children.length > 0 && <>{renderListNodes(node.children, `${keyPrefix}-sub-${gi}-${ni}`)}</>}
      </li>
    ));
    if (ordered) {
      return (
        <ol key={`${keyPrefix}-ol-${gi}`} start={group[0].start !== 1 ? group[0].start : undefined}>
          {children}
        </ol>
      );
    }
    return <ul key={`${keyPrefix}-ul-${gi}`}>{children}</ul>;
  });
}

function renderBlocks(blocks: Block[], prefix: string): ReactNode[] {
  return blocks.map((block, index) => {
    const key = `${prefix}-${index}`;
    switch (block.type) {
      case "paragraph":
        return <p key={key}>{renderInline(block.text, key)}</p>;
      case "heading": {
        const level = Math.min(6, Math.max(1, block.level));
        const Tag = `h${level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
        return <Tag key={key}>{renderInline(block.text, key)}</Tag>;
      }
      case "code":
        return <CodeBlock key={key} lang={block.lang} code={block.code} />;
      case "quote":
        return <blockquote key={key}>{renderBlocks(block.blocks, key)}</blockquote>;
      case "hr":
        return <hr key={key} />;
      case "table":
        return (
          <div className="md-table-wrap" key={key}>
            <table className="md-table">
              <thead>
                <tr>
                  {block.header.map((cell, ci) => (
                    <th key={ci} style={{ textAlign: block.align[ci] ?? "left" }}>
                      {renderInline(cell, `${key}-h-${ci}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, ri) => (
                  <tr key={ri}>
                    {row.map((cell, ci) => (
                      <td key={ci} style={{ textAlign: block.align[ci] ?? "left" }}>
                        {renderInline(cell, `${key}-r-${ri}-${ci}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "list":
        return <Fragment key={key}>{renderListNodes(block.nodes, key)}</Fragment>;
      default:
        return null;
    }
  });
}

export function Markdown({ text }: { text: string }) {
  const safeText = useMemo(() => scrubLocalPaths(text), [text]);
  const blocks = useMemo(() => parseBlocks(safeText.replace(/\r\n/g, "\n").split("\n"), false), [safeText]);
  return <div className="md">{renderBlocks(blocks, "md")}</div>;
}

function MarkdownStreaming({ text }: { text: string }) {
  const safeText = useMemo(() => scrubLocalPaths(text), [text]);
  const blocks = useMemo(() => parseBlocks(safeText.replace(/\r\n/g, "\n").split("\n"), true), [safeText]);
  return <div className="md">{renderBlocks(blocks, "md")}</div>;
}

export function AssistantContent({
  content,
  streaming = false
}: {
  content: string | null | undefined;
  streaming?: boolean;
}) {
  const parsed = useMemo(() => sanitizeAssistant(content, streaming), [content, streaming]);
  const hasText = parsed.text.trim().length > 0;
  const hasTool = parsed.tools.length > 0 || parsed.pending;

  if (!hasText && !hasTool) return null;

  return (
    <>
      {hasTool && (
        <details className="tool-trace" data-testid="tool-trace">
          <summary>
            {parsed.pending ? "正在执行" : "工具调用"}
            {parsed.tools.length > 0 ? ` · ${parsed.tools.length} 项` : ""}
            <span className="tool-trace-caret" aria-hidden="true">
              ▸
            </span>
          </summary>
          <div className="tool-trace-body">
            {parsed.tools.length > 0
              ? parsed.tools.map((name, idx) => (
                  <span className="tool-trace-item" key={`${name}-${idx}`}>
                    {name === "tool" ? "工具调用" : name}
                  </span>
                ))
              : "正在解析工具调用…"}
          </div>
        </details>
      )}
      {hasText && (streaming ? <MarkdownStreaming text={parsed.text} /> : <Markdown text={parsed.text} />)}
    </>
  );
}