"""模型输出渲染清洗：识别并隐藏 DSML / 工具调用协议文本。

部分模型（例如 deepseek-flash）会把内部工具调用协议直接当正文输出，例如：

    <｜｜DSML｜｜ calls>
    <｜｜DSML｜｜ invoke name="shell">
    <｜｜DSML｜｜ parameter name="command" string="true">...</｜｜DSML｜｜ parameter>
    </｜｜DSML｜｜ invoke>
    </｜｜DSML｜｜ calls>

这些内容属于模型与运行时之间的内部协议，不能进入 SSE 前端，也不能写入
assistant 消息正文。本模块负责：

1. 完整文本清洗 ``sanitize_model_output``；
2. 流式增量清洗 ``OutputSanitizer``，支持协议标记被任意切分到多个 SSE
   delta 分片的情况；
3. 把工具调用降级为一句可读的执行状态（当前对话模式不执行工具调用），
   同时保留正常 Markdown、代码块、表格与行内 HTML。
"""
from __future__ import annotations

import re

_BAR = r"[|｜]"
_TOOL_TAGS_PAT = r"(?:tool_calls|tool_call|function_calls|function_call|tool_use)"

# DSML 标签：兼容半角 | 与全角 ｜，以及标记内部的任意空白。
_DSML_CALLS_OPEN_PAT = (
    rf"<\s*(?:{_BAR}\s*)*DSML\s*(?:{_BAR}\s*)*(?:calls|tool_calls)\b[^<>\n]*>"
)
_DSML_INVOKE_OPEN_PAT = (
    rf"<\s*(?:{_BAR}\s*)*DSML\s*(?:{_BAR}\s*)*invoke\b[^<>\n]*>"
)
_DSML_PARAM_OPEN_PAT = (
    rf"<\s*(?:{_BAR}\s*)*DSML\s*(?:{_BAR}\s*)*parameter\b[^<>\n]*>"
)
_DSML_GENERIC_PAT = (
    rf"<\s*/?\s*(?:{_BAR}\s*)*DSML\s*(?:{_BAR}\s*)*[^<>\n]*>"
)

_DSML_CALLS_CLOSE_RE = re.compile(
    rf"<\s*/\s*(?:{_BAR}\s*)*DSML\s*(?:{_BAR}\s*)*(?:calls|tool_calls)\s*>",
    re.IGNORECASE,
)
_DSML_INVOKE_CLOSE_RE = re.compile(
    rf"<\s*/\s*(?:{_BAR}\s*)*DSML\s*(?:{_BAR}\s*)*invoke\s*>",
    re.IGNORECASE,
)
_DSML_PARAM_CLOSE_RE = re.compile(
    rf"<\s*/\s*(?:{_BAR}\s*)*DSML\s*(?:{_BAR}\s*)*parameter\s*>",
    re.IGNORECASE,
)

_SPECIAL_BEGIN_PAT = (
    rf"<\s*(?:{_BAR}\s*)+tool(?:_|▁)calls?(?:_|▁)begin\s*(?:{_BAR}\s*)+>"
)
_SPECIAL_END_RE = re.compile(
    rf"<\s*(?:{_BAR}\s*)+tool(?:_|▁)calls?(?:_|▁)end\s*(?:{_BAR}\s*)+>",
    re.IGNORECASE,
)
# OpenAI/DeepSeek 等特殊 token：<|...|>、<｜...｜>。只匹配尖括号 + 竖线包裹的
# 协议 token，不会碰 Markdown 表格、普通 HTML 或比较运算符。
_SPECIAL_LOOSE_PAT = r"<\s*(?:[|｜]\s*)+[^<>\n]{1,120}?(?:[|｜]\s*)+>"

_MASTER_RE = re.compile(
    rf"(?P<dsml_calls_open>{_DSML_CALLS_OPEN_PAT})"
    rf"|(?P<dsml_invoke_open>{_DSML_INVOKE_OPEN_PAT})"
    rf"|(?P<dsml_parameter_open>{_DSML_PARAM_OPEN_PAT})"
    rf"|(?P<dsml_tag>{_DSML_GENERIC_PAT})"
    rf"|(?P<tool_open><\s*(?P<tool_tag>{_TOOL_TAGS_PAT})\b[^<>\n]*>)"
    rf"|(?P<tool_close></\s*{_TOOL_TAGS_PAT}\s*>)"
    rf"|(?P<special_begin>{_SPECIAL_BEGIN_PAT})"
    rf"|(?P<special_token>{_SPECIAL_LOOSE_PAT})",
    re.IGNORECASE,
)

_TOOL_OPEN_GROUPS = (
    "dsml_calls_open",
    "dsml_invoke_open",
    "dsml_parameter_open",
    "dsml_tag",
    "tool_open",
    "tool_close",
    "special_begin",
    "special_token",
)
_BLOCK_KINDS = {
    "dsml_calls_open",
    "dsml_invoke_open",
    "dsml_parameter_open",
    "tool_open",
    "special_begin",
}

_INVOKE_NAME_RE = re.compile(
    rf"<\s*(?:{_BAR}\s*)*DSML\s*(?:{_BAR}\s*)*invoke\b[^<>\n]*?"
    r"\bname\s*=\s*[\"']([^\"']+)[\"']",
    re.IGNORECASE,
)
_JSON_NAME_RE = re.compile(r'"name"\s*:\s*"([^"]+)"')

_MARKER_WORDS = (
    "dsml",
    "tool_call",
    "tool_calls",
    "function_call",
    "function_calls",
    "tool_use",
)


def _tool_placeholder(names: list[str]) -> str:
    cleaned: list[str] = []
    for raw in names:
        name = (raw or "").strip()
        if name and name not in cleaned:
            cleaned.append(name)
    if cleaned:
        shown = "、".join(f"`{name}`" for name in cleaned[:3])
        if len(cleaned) > 3:
            shown += f" 等 {len(cleaned)} 个工具"
        return (
            f"（模型尝试调用工具 {shown}，当前对话模式未执行该调用；"
            "内部协议标记已隐藏）"
        )
    return "（模型尝试发起工具调用，当前对话模式未执行；内部协议标记已隐藏）"


def _extract_tool_names(fragment: str) -> list[str]:
    names: list[str] = []
    if not fragment:
        return names
    for match in _INVOKE_NAME_RE.finditer(fragment):
        name = (match.group(1) or "").strip()
        if name and name not in names:
            names.append(name)
    for match in _JSON_NAME_RE.finditer(fragment):
        name = (match.group(1) or "").strip()
        if name and name not in names:
            names.append(name)
    return names


def _marker_kind(match: re.Match) -> str:
    for group in _TOOL_OPEN_GROUPS:
        if match.group(group) is not None:
            return group
    return "dsml_tag"


def _partial_marker_suffix_len(text: str) -> int:
    """返回末尾可能是协议标记前缀的起始位置长度；0 表示没有需要保留的后缀。"""
    idx = text.rfind("<")
    if idx < 0:
        return 0
    tail = text[idx:]
    if len(tail) > 200:
        return 0
    # 已出现 > 视为完整标签，交由 _MASTER_RE 判定；不是协议标记就会正常输出。
    if ">" in tail:
        return 0
    rest = tail[1:].lstrip()
    if rest.startswith("/"):
        rest = rest[1:].lstrip()
    if not rest:
        return len(tail)

    if rest[0] in "|｜":
        core = re.sub(r"^[\s|｜]+", "", rest).lower()
        core = re.sub(r"\s+", "", core)
        if not core:
            return len(tail)
        for word in ("dsml", "tool", "end", "begin"):
            if word.startswith(core) or core.startswith(word):
                return len(tail)
        return 0

    compact = re.sub(r"\s+", "", rest).lower()
    if not compact:
        return len(tail)
    for word in _MARKER_WORDS:
        if word.startswith(compact):
            return len(tail)
    return 0


def _sanitize_inline(text: str) -> str:
    """清理未成对残留的协议标签（正常文本不应包含这些标记）。"""
    if not text or "<" not in text:
        return text
    text = re.sub(_DSML_GENERIC_PAT, "", text, flags=re.IGNORECASE)
    text = re.sub(_SPECIAL_LOOSE_PAT, "", text)
    return text


class OutputSanitizer:
    """流式输出清洗器：feed() 返回当前可安全发送的文本，flush() 收尾。"""

    def __init__(self, suppress_placeholder: bool = False) -> None:
        self._buf = ""
        self._in_block = False
        self._block_kind: str | None = None
        self._block_tag: str | None = None
        self._names: list[str] = []
        # True 时不把「模型尝试调用工具…」占位文案发给前端/落库，
        # 只记录 tool_attempted，由上层对话链路重试或给出真实兜底说明。
        self.suppress_placeholder = bool(suppress_placeholder)
        self.tool_attempted = False

    def _reset_block(self) -> None:
        self._in_block = False
        self._block_kind = None
        self._block_tag = None
        self._names = []

    def _collect_names(self, fragment: str) -> None:
        for name in _extract_tool_names(fragment):
            if name not in self._names:
                self._names.append(name)

    def _find_block_end(self) -> int | None:
        if self._block_kind == "dsml_calls_open":
            match = _DSML_CALLS_CLOSE_RE.search(self._buf)
        elif self._block_kind == "dsml_invoke_open":
            match = _DSML_INVOKE_CLOSE_RE.search(self._buf)
        elif self._block_kind == "dsml_parameter_open":
            match = _DSML_PARAM_CLOSE_RE.search(self._buf)
        elif self._block_kind == "special_begin":
            match = _SPECIAL_END_RE.search(self._buf)
        elif self._block_kind == "tool_open" and self._block_tag:
            close_re = re.compile(
                rf"</\s*{re.escape(self._block_tag)}\s*>", re.IGNORECASE
            )
            match = close_re.search(self._buf)
        else:
            match = None
        return match.end() if match else None

    def feed(self, chunk: str) -> str:
        if not chunk:
            return ""
        self._buf += chunk
        out: list[str] = []
        while True:
            if self._in_block:
                end_idx = self._find_block_end()
                if end_idx is None:
                    self._collect_names(self._buf)
                    # 协议块很长时只保留可能属于结束标签的尾部；已提取的工具名
                    # 保存在 self._names 中不会丢。
                    keep = _partial_marker_suffix_len(self._buf)
                    if len(self._buf) > 8192:
                        self._buf = self._buf[-keep:] if keep else ""
                    break
                segment = self._buf[:end_idx]
                self._collect_names(segment)
                if not self.suppress_placeholder:
                    out.append(_tool_placeholder(self._names))
                self._buf = self._buf[end_idx:]
                self._reset_block()
                continue

            match = _MASTER_RE.search(self._buf)
            if not match:
                hold = _partial_marker_suffix_len(self._buf)
                if hold:
                    emit = self._buf[:-hold]
                    self._buf = self._buf[-hold:]
                else:
                    emit = self._buf
                    self._buf = ""
                if emit:
                    cleaned = _sanitize_inline(emit)
                    if cleaned != emit:
                        self.tool_attempted = True
                    out.append(cleaned)
                break

            start, end = match.span()
            if start > 0:
                head = self._buf[:start]
                cleaned = _sanitize_inline(head)
                if cleaned != head:
                    self.tool_attempted = True
                out.append(cleaned)
                self._buf = self._buf[start:]
                continue

            self.tool_attempted = True
            kind = _marker_kind(match)
            matched = match.group(0)
            if kind in _BLOCK_KINDS:
                self._buf = self._buf[end:]
                self._in_block = True
                self._block_kind = kind
                self._block_tag = (
                    match.group("tool_tag").lower() if kind == "tool_open" else None
                )
                self._names = []
                self._collect_names(matched)
                continue

            # 归一化之外的标签/特殊 token（含孤立的闭合标签）直接移除。
            self._buf = self._buf[end:]
        return "".join(out)

    def flush(self) -> str:
        out: list[str] = []
        if self._in_block:
            self._collect_names(self._buf)
            if not self.suppress_placeholder:
                out.append(_tool_placeholder(self._names))
            self._buf = ""
            self._reset_block()
            return "".join(out)
        if self._buf:
            # 流在协议标记中途截断：该后缀本身也是内部协议前缀，直接丢弃。
            if _partial_marker_suffix_len(self._buf) != len(self._buf):
                cleaned = _sanitize_inline(self._buf)
                if cleaned != self._buf:
                    self.tool_attempted = True
                out.append(cleaned)
            self._buf = ""
        return "".join(out)


def sanitize_model_output(text: str, suppress_placeholder: bool = False) -> str:
    """清洗完整模型输出：隐藏协议标记并转为可读状态，保留正常 Markdown。"""
    if not text:
        return text or ""
    sanitizer = OutputSanitizer(suppress_placeholder=suppress_placeholder)
    return sanitizer.feed(text) + sanitizer.flush()


_FENCE_LINE_RE = re.compile(r"^[ \t]{0,3}(?P<fence>`{3,}|~{3,})(?P<info>[^`]*)$")


def normalize_markdown_outer_fence(text: str) -> str:
    """修复文档外层 3 反引号围栏与内部代码块冲突（BUG-R1-03）。

    只针对回复中的首个代码围栏，且仅当：
      - 它是 markdown/md 文档围栏；或
      - 围栏内部出现了同字符、长度不小于外层的围栏（会被 CommonMark 提前闭合）。
    升级后的外层围栏至少 4 个反引号（或与内层不冲突的更多反引号/波浪线）；
    普通代码块（如 ```python、```json、```bash 且内部无嵌套）保持原样。
    """
    if not text or ("```" not in text and "~~~" not in text):
        return text
    ends_with_newline = text.endswith("\n")
    lines = text.splitlines()
    open_idx = None
    open_match = None
    for i, line in enumerate(lines):
        m = _FENCE_LINE_RE.match(line)
        if m:
            open_idx = i
            open_match = m
            break
    if open_idx is None or open_match is None:
        return text

    open_fence = open_match.group("fence")
    open_char = open_fence[0]
    open_len = len(open_fence)
    info = (open_match.group("info") or "").strip()
    lang = info.split()[0].lower() if info else ""

    # 找最后一个同字符闭合围栏（文档外层一般包裹到文档结束；内部代码块在前）。
    close_idx = None
    for j in range(len(lines) - 1, open_idx, -1):
        m = _FENCE_LINE_RE.match(lines[j])
        if not m:
            continue
        fence = m.group("fence")
        line_info = (m.group("info") or "").strip()
        if fence and fence[0] == open_char and len(fence) >= open_len and not line_info:
            close_idx = j
            break
    if close_idx is None:
        return text

    inner_max = 0
    for k in range(open_idx + 1, close_idx):
        m = _FENCE_LINE_RE.match(lines[k])
        if not m:
            continue
        fence = m.group("fence")
        if fence and fence[0] == open_char:
            inner_max = max(inner_max, len(fence))

    needs_upgrade = inner_max >= open_len
    if open_char == "`" and lang in ("markdown", "md"):
        needs_upgrade = True
    if not needs_upgrade:
        return text

    if open_char == "`":
        target_len = max(4, inner_max + 1)
        new_fence = "`" * target_len
    else:
        target_len = max(open_len, inner_max + 1)
        new_fence = "~" * target_len
    lines[open_idx] = new_fence + info
    lines[close_idx] = new_fence
    result = "\n".join(lines)
    if ends_with_newline:
        result += "\n"
    return result