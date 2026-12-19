"""会话级对话接口：SSE 流式回答、消息历史、Agent 列表/详情。

- POST /api/v1/chat             流式对话（meta/delta/done/error 四种帧）
- GET  /api/v1/chat/messages    会话消息历史（升序）
- GET  /api/v1/agents           启用中的 Agent 列表
- GET  /api/v1/agents/{id}      Agent 详情
"""
import asyncio
import json
import re
import secrets
import time
from pathlib import Path
from typing import Any, Optional

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from .. import acl, config, db, session_access, session_files, session_lineage, wecom_plugin
from ..chat_render import OutputSanitizer, normalize_markdown_outer_fence, sanitize_model_output
from ..device_context import DeviceSelectionError, build_chat_system_prompt, resolve_selected_device
from ..reasoning import apply_reasoning_effort, validate_reasoning_effort
from ..security import current_principal

router = APIRouter(prefix="/api/v1", tags=["chat"])

_CONTEXT_LIMIT = 20
# 纯对话模式下模型偶发输出 DSML/XML 工具调用协议时，服务端清洗后最多补全重试一次。
_CHAT_TOOL_RETRY_LIMIT = 1
_CHAT_TOOL_RETRY_INSTRUCTION = (
    "【系统纠正】上一轮回复尝试调用电脑/shell 工具，但当前是纯对话模式，没有也禁止使用任何工具，"
    "该工具调用不会被执行。请忽略工具调用，不要输出 DSML/XML 或任何 tool_calls/function_call 标记，"
    "也不要说“先确认工作目录/可用工具”。请立即直接回答用户：如果用户要文档、表格或代码文件，"
    "首行单独输出“文件名: 文档名.md”，随后直接输出完整、可直接保存的正文（Markdown/HTML/CSV 等）；"
    "不要只反问需求或只给提纲。"
)
_CHAT_TOOL_FALLBACK_NOTICE = (
    "当前为纯对话模式，无法访问电脑、shell 或其他工具，因此不能直接在电脑上创建文件。"
    "请切换到「设备模式」并选择在线设备以保存文件；若只需要文档内容，请直接告诉我主题，"
    "我会在对话中输出完整正文，你可以使用回复的导出/下载功能保存为文件。"
)

# QA BUG-R1-02 / BUG-R1-03：纯对话文档生成请求的硬约束、质量校验、重试与兜底。
_CHAT_DOC_RETRY_LIMIT = 1
_CHAT_DOC_INTENT_GUARD = (
    "【文档生成硬约束】用户本次明确要求生成文档或文件。当前是纯对话模式：禁止反问主题、用途或确认需求；"
    "即使用户没有指定主题，也必须自选一个通用、实用的主题，直接输出完整文档。第一行必须单独输出"
    "“文件名: 文档名.md”，随后直接输出完整正文（不少于 300 字）。若用代码块包裹整篇文档，外层围栏"
    "必须使用 4 个反引号（````markdown ... ````）或 ~~~，文档内部代码块使用 ```，严禁内外层都用 3 个反引号。"
    "禁止输出 DSML/XML、tool_calls 或任何工具调用标记，也不要回复“先确认工具/工作目录”之类的准备动作。"
)
_CHAT_DOC_RETRY_INSTRUCTION = (
    "【系统纠正】上一轮回复没有交付可保存的完整文档（缺少“文件名: ...”行、正文不足 300 字，或只是在反问主题）。"
    "当前是纯对话模式，没有电脑、shell 或任何工具。请立即自选一个通用、实用的主题，直接输出完整文档："
    "第一行必须是“文件名: 文档名.md”，随后是不少于 300 字的完整正文；外层围栏必须使用 4 个反引号"
    "（````markdown ... ````）或 ~~~，文档内部代码块使用 ```。禁止反问主题或确认需求，禁止只给提纲，"
    "禁止输出 DSML/XML 或任何工具调用标记。"
)
_CHAT_DOC_FALLBACK_TEMPLATE = """文件名: 通用工作文档模板.md

````markdown
# 通用工作文档模板

## 一、文档说明

本模板适用于日常工作中的方案、计划、总结、会议纪要、项目汇报等场景。你可以根据实际业务直接替换标题、背景、目标、计划与验收标准中的示例内容。文档默认包含背景与目标、范围与交付物、执行计划、分工与协作、风险与应对、验收标准六个部分，便于直接保存为 Markdown 文件后继续编辑。

## 二、背景与目标

**背景**：当前需要围绕一项明确的工作任务形成统一文档，确保相关成员对目标、范围、时间节点和交付标准有一致理解。

**目标**：
1. 明确本阶段要解决的核心问题与预期结果。
2. 拆解可执行的任务、负责人和完成时间。
3. 建立可检查的验收标准，降低沟通与返工成本。

## 三、范围与交付物

**范围内**：需求梳理、任务拆分、执行推进、进度同步、结果验收与复盘记录。

**范围外**：与本项目无关的临时需求、未确认预算的扩展事项。

**主要交付物**：需求说明、执行计划表、进度周报、验收记录、复盘总结。

## 四、执行计划

| 阶段 | 关键动作 | 产出物 | 建议周期 |
| --- | --- | --- | --- |
| 启动 | 对齐目标、范围与负责人 | 项目说明 | 第 1 周 |
| 执行 | 按任务清单推进并同步风险 | 周报与任务记录 | 第 2-3 周 |
| 验收 | 对照标准检查并确认结果 | 验收记录 | 第 4 周 |
| 复盘 | 总结问题与改进项 | 复盘总结 | 验收后 3 天内 |

## 五、分工与职责

- **项目负责人**：统筹目标、范围、进度与最终验收。
- **执行成员**：按计划完成任务，及时同步阻塞项与风险。
- **协作成员**：提供必要资料与评审意见，按时反馈结论。

## 六、风险与应对

1. **需求变更**：新增需求先记录影响范围，再评估时间与资源。
2. **进度延误**：提前同步阻塞原因，调整优先级并给出补救计划。
3. **信息不一致**：以本文档和确认后的会议纪要作为统一口径。

## 七、验收标准

- 交付物齐全，内容与目标一致。
- 关键任务均有负责人、完成时间和状态记录。
- 风险与待办事项已同步，验收结论明确。

## 八、使用建议

保存本文件后，先将标题替换为实际项目名称，再补充具体日期、人员与数据。每次更新时保留版本号，例如“v1.0、v1.1”，方便追溯修改记录。
````

文档内容已完整给出，可使用回复的导出/下载按钮保存为 `.md` 文件。
说明：当前为纯对话模式，无法直接把文件写入你的电脑；如需保存到本机目录，请切换到「设备模式」并选择在线设备。"""

_DOC_OBJECT_PAT = (
    r"(?:文档|文件|报告|周报|日报|月报|工作总结|计划书?|方案|策划案?|合同|简历|PPT|演示文稿|幻灯片|"
    r"表格|清单|指南|手册|笔记|代码文件?|脚本|HTML|CSV|Markdown|Word|Excel|"
    r"\.(?:md|docx?|xlsx?|csv|pptx?|txt|html?|py|json))"
)
_DOC_REQUEST_RE = re.compile(
    rf"(?:生成|撰写|起草|写|做|制作|整理|创建|新建|输出|导出|提供|发我|发给我|给我|来一份|来一个|来个)"
    rf"[^。！？\n]{{0,18}}{_DOC_OBJECT_PAT}"
    rf"|{_DOC_OBJECT_PAT}[^。！？\n]{{0,12}}(?:发我|发给我|发来|给我|下载)"
    rf"|(?:来|要|需要|想要)(?:一份|一个|个)?{_DOC_OBJECT_PAT}",
    re.IGNORECASE,
)
_DOC_FILENAME_LINE_RE = re.compile(
    r"^[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*|__)?[ \t]*文件名[ \t]*[:：][ \t]*(?:\*\*|__)?[ \t]*(?P<name>[^\n]+?)[ \t]*$"
)
_DOC_REFUSAL_RE = re.compile(
    r"(?:你还没说|没有说(?:主题|内容|用途)|未指定(?:主题|内容|用途)|还没指定|先确认|确认一下|"
    r"什么主题|主题是什么|内容是什么|用途是什么|你想要什么|需要什么(?:主题|内容|用途|文档)|"
    r"你想写什么|要写什么|告诉我[^。！？\n]{0,12}(?:主题|内容|用途|需求)|"
    r"请提供[^。！？\n]{0,12}(?:主题|内容)|内容、主题|主题或用途|还没告诉我|不知道你要)",
    re.IGNORECASE,
)


def _is_doc_request(text: str) -> bool:
    """判断用户消息是否是明确的文档/文件生成请求。"""
    return bool(_DOC_REQUEST_RE.search(text or ""))


def _extract_doc_filename(text: str) -> str:
    """提取“文件名: xxx.md”行的文件名，支持全半角冒号与加粗/标题包装。"""
    for line in (text or "").splitlines():
        m = _DOC_FILENAME_LINE_RE.match(line)
        if not m:
            continue
        name = (m.group("name") or "").strip().strip("`*_ ")
        if name:
            return name
    return ""


def _doc_body_len(text: str) -> int:
    """统计去掉文件名行、围栏行和空白后的正文字符数。"""
    cleaned = re.sub(r"(?m)^[ \t]*(?:`{3,}|~{3,}).*$", "", text or "")
    cleaned = re.sub(r"(?m)^[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*|__)?[ \t]*文件名[ \t]*[:：].*$", "", cleaned)
    return len(re.sub(r"\s+", "", cleaned))


def _normalize_doc_reply(text: str) -> str:
    """规范纯对话文档回复：文件名置首行，并修复外层嵌套围栏。"""
    raw = (text or "").strip()
    if not raw:
        return raw
    lines = raw.splitlines()
    fname_idx = None
    fname_name = ""
    for i, line in enumerate(lines):
        m = _DOC_FILENAME_LINE_RE.match(line)
        if not m:
            continue
        name = (m.group("name") or "").strip().strip("`*_ ")
        if name:
            fname_idx = i
            fname_name = name
            break
    if fname_idx is not None:
        canonical = f"文件名: {fname_name}"
        if fname_idx == 0:
            lines[0] = canonical
        else:
            rest = lines[:fname_idx] + lines[fname_idx + 1:]
            while rest and not rest[0].strip():
                rest.pop(0)
            lines = [canonical, ""] + rest
        raw = "\n".join(lines).strip()
    return normalize_markdown_outer_fence(raw).strip()


def _is_valid_doc_reply(text: str) -> bool:
    """QA BUG-R1-02 验收：必须有文件名、正文 >=300 字，且不是反问/拒绝。"""
    if not text or not text.strip():
        return False
    if not _extract_doc_filename(text):
        return False
    body_len = _doc_body_len(text)
    if body_len < 300:
        return False
    if _DOC_REFUSAL_RE.search(text) and not re.search(
            r"(?m)^(?:#{1,6}[ \t]+\S|`{3,}|~{3,})", text):
        # 匹配到“还没说主题/告诉我主题”等反问话术，且没有章节标题或围栏结构：
        # 即使凑够了字数也视为未交付完整文档。
        return False
    return True


def _split_doc_delta(text: str, size: int = 700) -> list[str]:
    return [text[i:i + size] for i in range(0, len(text), size)] or [""]

# 进行中的生成注册表：session_id → 停止事件/落库结果。进程内内存态，
# 用于跨请求取消正在跑的 SSE 流；服务重启后内存态清空，归属由僵尸回收兜底。
_GENERATIONS: dict[str, dict] = {}


def _register_generation(session_id: str, owner: str, device_id: str, user_id: str) -> dict:
    entry = {
        "owner": owner,
        "device_id": device_id,
        "user_id": user_id,
        "event": asyncio.Event(),
        "assistant_msg": None,
        "stopped": False,
        "finished": False,
    }
    _GENERATIONS[session_id] = entry
    return entry


def _unregister_generation(session_id: str) -> None:
    _GENERATIONS.pop(session_id, None)


class ChatIn(BaseModel):
    session_id: str
    content: str
    # 可选：当前查看/操作来源会话；用于按 parent_id 推导可见性（子会话不可访问父会话；主会话对子会话只读）
    viewer_session_id: Optional[str] = None
    # 兼容前端透传的父子会话标识（只读校验）：必须与 session.parent_id 持久化值一致
    parent_id: Optional[str] = None
    parent_session_id: Optional[str] = None
    model: Optional[str] = None
    agent_id: Optional[str] = None
    device_id: Optional[str] = None
    file_ids: Optional[list[str]] = Field(
        default=None,
        description="本次请求要绑定到当前会话并参与回答的文件（data 对象）id 列表",
    )
    reasoning_effort: Optional[str] = Field(
        default=None,
        description="推理强度，可选值：low、medium、high；未传时保持模型默认行为",
        json_schema_extra={"enum": ["low", "medium", "high"]},
    )
    plugin_ids: Optional[list[str]] = Field(
        default=None,
        description="当前会话启用的内置插件（当前支持 wecom）；传入时写回会话供后续任务编排继承",
    )


class StopIn(BaseModel):
    session_id: str
    # 调用方设备标识；用于与生成归属设备前缀比对，缺省取 principal.user_id
    device_id: Optional[str] = None


def _frame(ev_type: str, payload: dict) -> str:
    return (
        f"event: {ev_type}\n"
        f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"
    )


# ---------- 内置企业微信插件（chat 运行时） ----------
_PLUGIN_MARKER_RE = re.compile(r"\[使用插件\s*[:：]\s*([^\]]+)\]")
_WECOM_MARKER_ALIASES = {
    "wecom": "wecom",
    "builtin_wecom": "wecom",
    "企业微信": "wecom",
}
_WECOM_CHAT_MAX_TOOL_ROUNDS = 3
_WECOM_CHAT_MAX_TOOLS = 28
_WECOM_CHAT_MAX_TOOL_BYTES = 36000
_WECOM_CHAT_TOOL_RESULT_LIMIT = 16000
_WECOM_MODULE_KEYWORDS = {
    "calendar": ("日程", "日历", "行程", "空闲", "schedule", "calendar"),
    "meeting": ("会议", "开会", "meeting"),
    "message": ("发消息", "发送消息", "通知", "message"),
    "chat": ("群聊", "会话", "聊天记录", "chat", "group"),
    "contact": ("通讯录", "联系人", "同事", "成员", "contact", "user"),
    "doc": ("文档", "云文档", "doc"),
    "sheet": ("在线表格", "表格", "sheet"),
    "smartsheet": ("智能表格", "smartsheet"),
    "smartpage": ("智能主页", "智能页面", "smartpage"),
    "todo": ("待办", "todo"),
    "disk": ("微盘", "网盘", "disk"),
    "mail": ("邮件", "邮箱", "mail"),
    "media": ("媒体", "media"),
    "slide": ("演示文稿", "幻灯片", "slide", "ppt"),
}
_DEFAULT_WECOM_TOOL_NAMES = (
    "wecom_calendar_schedules_list",
    "wecom_calendar_schedules_get",
    "wecom_contact_users_search",
    "wecom_chat_groups_list",
    "wecom_chat_messages_list",
    "wecom_message_send",
    "wecom_doc_search",
    "wecom_doc_contents_get",
    "wecom_smartsheet_get",
    "wecom_smartsheet_sheets_list",
    "wecom_smartsheet_records_list",
    "wecom_smartsheet_fields_list",
    "wecom_sheet_get",
    "wecom_sheet_info_get",
    "wecom_meeting_list",
    "wecom_meeting_get",
    "wecom_todo_list",
    "wecom_todo_get",
    "wecom_disk_files_list",
    "wecom_disk_files_search",
    "wecom_mail_search",
    "wecom_slide_get",
)
_SENSITIVE_KEY_RE = re.compile(
    r"(?i)(secret|access[_-]?token|refresh[_-]?token|password|authorization|api[_-]?key|credential|^token$)"
)
_BEARER_VALUE_RE = re.compile(r"(?i)(bearer\s+)[A-Za-z0-9._\-]+")
WECOM_CHAT_AUTH_GUIDE = (
    "你已选择企业微信插件，但当前账号尚未连接企业微信。"
    "请先在插件入口连接企业微信：点击会话输入区/插件面板的「企业微信」入口，"
    "在连接弹窗中扫码完成企业微信官方授权；连接成功后重新发送消息即可使用企业微信工具"
    "（日程、消息、文档、智能表格、会议、待办、微盘、通讯录等）。"
)


def _extract_plugin_markers(text: str) -> tuple[list[str], str]:
    """解析聊天正文中的 [使用插件：企业微信] 标记，返回插件列表与清理后的正文。"""
    plugins: list[str] = []
    for match in _PLUGIN_MARKER_RE.finditer(text or ""):
        for raw in re.split(r"[,，、/+&\s]+", match.group(1)):
            key = raw.strip()
            if not key:
                continue
            plugin_id = _WECOM_MARKER_ALIASES.get(key) or _WECOM_MARKER_ALIASES.get(key.lower())
            if plugin_id and plugin_id not in plugins:
                plugins.append(plugin_id)
    cleaned = _PLUGIN_MARKER_RE.sub("", text or "")
    cleaned = re.sub(r"[ \t]{2,}", " ", cleaned).strip()
    return plugins, cleaned


def _strip_plugin_markers(text: str) -> str:
    return _PLUGIN_MARKER_RE.sub("", text or "").strip()


# ---------- 已安装技能（[使用技能：name]）聊天运行时注入 ----------
_SKILL_MARKER_RE = re.compile(r"\[使用技能\s*[:：]\s*([^\]]+)\]")


def _extract_skill_markers(text: str) -> list[str]:
    names: list[str] = []
    for match in _SKILL_MARKER_RE.finditer(text or ""):
        for raw in re.split(r"[,，、/+&\s]+", match.group(1)):
            key = raw.strip()
            if key and key not in names:
                names.append(key)
    return names


def _strip_skill_markers(text: str) -> str:
    cleaned = _SKILL_MARKER_RE.sub("", text or "")
    return re.sub(r"[ \t]{2,}", " ", cleaned).strip()


def _read_skill_manifest(install_path: Optional[str]) -> str:
    if not install_path:
        return ""
    p = Path(install_path)
    candidates = [p] if p.is_file() else [p / "SKILL.md", p / "skill.md"]
    for path in candidates:
        if path.is_file():
            try:
                return path.read_text(encoding="utf-8", errors="replace").strip()
            except OSError:
                return ""
    return ""


def _build_selected_skills_prompt(tenant_id: Optional[str], text: str) -> tuple[str, list[str]]:
    """按 [使用技能：name] 从 DB 启用技能中查找并加载真实 SKILL.md；找不到/读不到直接报错。"""
    names = _extract_skill_markers(text or "")
    if not names:
        return "", []
    enabled = db.list_enabled_skills(tenant_id or config.DEFAULT_TENANT)
    by_name: dict[str, dict] = {}
    for skill in enabled or []:
        for key in (skill.get("name"), skill.get("id")):
            if key:
                by_name.setdefault(str(key).strip().lower(), skill)
    blocks: list[str] = []
    resolved: list[str] = []
    for raw in names:
        skill = by_name.get(raw.strip().lower())
        if not skill:
            raise HTTPException(404, detail={
                "code": "skill_not_found",
                "message": f"技能不存在或未启用：{raw}",
            })
        body = _read_skill_manifest(skill.get("install_path"))
        if not body:
            raise HTTPException(500, detail={
                "code": "skill_manifest_missing",
                "message": f"技能 {raw} 的 SKILL.md 无法读取",
            })
        skill_name = str(skill.get("name") or raw)
        blocks.append(f"### 已选技能：{skill_name}\n{body}")
        resolved.append(skill_name)
    prompt = (
        "用户显式选择了以下技能，请严格按技能说明执行，不得跳过步骤或伪造执行结果：\n\n"
        + "\n\n".join(blocks)
    )
    if len(prompt) > 14000:
        prompt = prompt[:14000] + "\n…（已选技能内容已截断）"
    return prompt, resolved


def _select_wecom_chat_tools(user_text: str) -> list[dict]:
    """按用户本轮需求从官方工具快照中挑选可注入 chat tools 的工具（保持官方 schema）。"""
    all_tools = wecom_plugin.list_tools()
    by_name = {t["name"]: t for t in all_tools}
    query = (user_text or "").lower()
    matched_services = {
        svc for svc, keywords in _WECOM_MODULE_KEYWORDS.items()
        if any(k.lower() in query for k in keywords)
    }
    if matched_services:
        candidates = [t for t in all_tools if t.get("service") in matched_services]
        if len(candidates) > _WECOM_CHAT_MAX_TOOLS:
            # 单模块工具过多时优先注入查询/读取类工具，避免 payload 超过模型上下文限制
            read_words = ("list", "get", "search", "query", "find", "info", "contents_get")
            order = {t["name"]: i for i, t in enumerate(all_tools)}
            candidates = sorted(
                candidates,
                key=lambda t: (
                    0 if any(w in t["name"] for w in read_words) else 1,
                    order.get(t["name"], 0),
                ),
            )
    else:
        candidates = [by_name[n] for n in _DEFAULT_WECOM_TOOL_NAMES if n in by_name]

    selected: list[dict] = []
    used_bytes = 0
    for tool in candidates:
        schema = tool.get("inputSchema") or {"type": "object"}
        desc = str(tool.get("description") or "")[:600]
        blob = json.dumps(
            {"name": tool["name"], "description": desc, "parameters": schema},
            ensure_ascii=False,
        )
        if selected and (len(selected) >= _WECOM_CHAT_MAX_TOOLS
                         or used_bytes + len(blob.encode("utf-8")) > _WECOM_CHAT_MAX_TOOL_BYTES):
            break
        selected.append({
            "type": "function",
            "function": {
                "name": tool["name"],
                "description": desc,
                "parameters": schema,
            },
        })
        used_bytes += len(blob.encode("utf-8"))
    return selected


def _build_wecom_chat_prompt(tools: list[dict]) -> str:
    version = wecom_plugin.load_snapshot().get("cli_version") or "@wecom/cli@1.3.6"
    names = [t["function"]["name"] for t in tools]
    modules = "、".join(
        str(m.get("label") or m.get("service"))
        for m in wecom_plugin.list_modules()
    )
    return (
        f"当前用户已在本次会话启用内置「企业微信」插件，并已通过企业微信官方 {version} "
        "完成个人账号授权。\n"
        "你可以直接调用请求中 tools 字段提供的企业微信官方工具，读取或操作用户真实企业微信数据；"
        "必须依据工具返回的真实结果回答，不得编造数据，不得声称看不到企业微信工具或凭证。\n"
        f"可用办公模块（官方）：{modules}。\n"
        f"本轮注入的官方工具：{', '.join(names)}。\n"
        "调用约定：工具参数使用 {\"request\": {...}} 对象（与官方 CLI 字段一致），"
        "可选参数 output_dir/page_count；若工具返回错误或未授权提示，请如实转述中文信息并给出处理建议。"
    )


def _redact_sensitive(value: Any) -> Any:
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            if _SENSITIVE_KEY_RE.search(str(k)):
                out[k] = "***"
            else:
                out[k] = _redact_sensitive(v)
        return out
    if isinstance(value, list):
        return [_redact_sensitive(v) for v in value]
    if isinstance(value, str):
        return _BEARER_VALUE_RE.sub(r"\1***", value)
    return value


async def _execute_chat_wecom_tool(tenant_id: str, user_id: str,
                                   allowed_names: set[str], tool_name: str,
                                   raw_args: Any) -> dict:
    if tool_name not in allowed_names:
        return {
            "ok": False,
            "error": "wecom_tool_not_allowed",
            "message": f"本轮未注入企业微信工具：{wecom_plugin.sanitize_text(tool_name, 80)}",
        }
    if isinstance(raw_args, str):
        if raw_args.strip():
            try:
                args = json.loads(raw_args)
            except (TypeError, ValueError):
                return {"ok": False, "error": "wecom_invalid_args",
                        "message": "企业微信工具参数不是有效的 JSON 对象"}
        else:
            args = {}
    elif raw_args is None:
        args = {}
    else:
        args = raw_args
    if not isinstance(args, dict):
        return {"ok": False, "error": "wecom_invalid_args",
                "message": "企业微信工具参数必须是 JSON 对象"}
    res = await wecom_plugin.call_tool(tenant_id, user_id, tool_name, args)
    return _redact_sensitive(res)


def _resolve_agent(agent_id: Optional[str], session: dict) -> dict:
    """解析 Agent：入参 agent_id → 会话绑定 Agent → 内置默认助手。"""
    if agent_id:
        agent = db.get_agent(agent_id)
        if not agent or not agent.get("enabled"):
            raise HTTPException(404, "Agent 不存在或已停用")
        return agent
    bound = session.get("agent_id")
    if bound:
        agent = db.get_agent(bound)
        if agent and agent.get("enabled"):
            return agent
    default = db.get_default_agent()
    if default:
        return default
    return {
        "id": "default",
        "tenant_id": session.get("tenant_id") or config.DEFAULT_TENANT,
        "name": "默认助手",
        "model": None,
        "system_prompt": "你是 RepaceClaw 智能助手，回答简洁、准确。",
        "skills": "[]",
        "enabled": 1,
        "is_default": 1,
    }


@router.post("/chat")
async def chat(body: ChatIn, principal: dict = Depends(current_principal)):
    content = (body.content or "").strip()
    if not body.session_id:
        raise HTTPException(400, "缺少 session_id")
    if not content:
        raise HTTPException(400, "消息内容不能为空")
    marker_plugins, cleaned_content = _extract_plugin_markers(content)
    try:
        reasoning_effort = validate_reasoning_effort(body.reasoning_effort)
    except ValueError as exc:
        raise HTTPException(400, str(exc))

    session = db.get_session(body.session_id)
    if not session:
        raise HTTPException(404, "会话不存在")
    # 沿用 ACL：归属校验，越权 403（默认拒绝并落审计）
    acl.enforce_read(principal, session, "session")
    # 层级可见性：子会话不能向父会话发消息；主会话查看子会话为只读，不能代其发言
    if body.viewer_session_id:
        session_access.enforce_visibility(principal, session, body.viewer_session_id, write=True)
    # 归档会话不可直接发消息：避免过期页面/重试请求把已归档会话重新激活为 running/active
    if session.get("status") == "archived":
        raise HTTPException(409, "会话已归档，请先取消归档后再发送消息")
    # 父子会话关系以服务端持久化为准：请求若带 parent 字段，只允许与 DB 一致
    if (body.parent_id is not None and body.parent_session_id is not None
            and body.parent_id != body.parent_session_id):
        raise HTTPException(400, "parent_id 与 parent_session_id 不一致")
    requested_parent = (body.parent_session_id if body.parent_session_id is not None
                        else body.parent_id)
    if requested_parent is not None and requested_parent != (session.get("parent_id") or None):
        raise HTTPException(400, "parent_session_id 必须等于当前会话持久化的 parent_id")
    # 会话输入区选中/取消内置插件（如 wecom）时同步到会话，供后续任务规划器读取。
    # 兼容前端直接在正文插入「[使用插件：企业微信]」但不传 plugin_ids 的情况：
    # 解析到标记时同样写回会话插件选择；正文发送给模型前会去掉标记。
    existing_plugins = wecom_plugin.parse_plugin_ids(session.get("plugin_ids"))
    if body.plugin_ids is not None:
        try:
            selected_plugins = wecom_plugin.normalize_plugin_ids(body.plugin_ids)
        except ValueError as exc:
            raise HTTPException(400, str(exc))
        if marker_plugins:
            for pid in marker_plugins:
                if pid not in selected_plugins:
                    selected_plugins.append(pid)
    else:
        selected_plugins = list(existing_plugins)
        for pid in marker_plugins:
            if pid not in selected_plugins:
                selected_plugins.append(pid)
    if selected_plugins != existing_plugins:
        db.update_session(session["id"], plugin_ids=(
            json.dumps(selected_plugins, ensure_ascii=False) if selected_plugins else None))
        session = db.get_session(session["id"]) or session
    model_user_content = _strip_skill_markers(cleaned_content or (
        "请使用我启用的企业微信插件。" if marker_plugins else content
    ))
    if not model_user_content:
        model_user_content = content

    # 模式判定：请求带 device_id = 设备模式，先校验设备存在/权限/在线；
    # 否则为纯对话模式。校验必须在更新会话状态、落用户消息之前完成，避免假执行或卡 running。
    selected_device_id = (body.device_id or "").strip() or None
    selected_device = None
    if selected_device_id:
        try:
            selected_device = resolve_selected_device(principal, selected_device_id, action="chat")
        except DeviceSelectionError as exc:
            raise HTTPException(exc.status_code, exc.message)

    agent = _resolve_agent(body.agent_id, session)
    # 模型取值优先级：入参 → Agent 模型 → 配置默认模型
    model = (body.model or "").strip() or agent.get("model") or db.default_model_id() or config.LLM_MODEL
    if not model:
        raise HTTPException(400, "未配置可用模型")

    # 生成归属：<device_id>:<conn_id>，conn_id 为本次请求随机 8 位
    device_id = (body.device_id or principal.get("user_id") or "web").strip() or "web"
    conn_id = secrets.token_hex(4)[:8]
    owner = f"{device_id}:{conn_id}"

    # 并发约束：已有 running 且占用设备不同 → 409，回传占用方与起始时间。
    # owner 格式 <device_id>:<conn_id>；conn_id 每次请求随机，幂等判定按设备前缀比较，
    # 同一设备重连/重发允许（覆盖旧归属）。
    stored_owner = session.get("generation_owner")
    stored_device = stored_owner.split(":", 1)[0] if stored_owner else None
    if session.get("status") == "running" and stored_device and stored_device != device_id:
        raise HTTPException(409, detail={
            "code": "generation_conflict",
            "generation_owner": stored_owner,
            "started_at": session.get("generation_started_at"),
        })
    # 同一 owner 重复请求允许（幂等，覆盖旧归属）

    # 本次请求 file_ids：严格绑定到当前会话（跨会话归属返回 409）后再注入文件内容；
    # 校验/绑定在任何会话状态更新与消息落库之前完成，失败不产生副作用。
    if body.file_ids:
        session_files.bind_files_to_session(principal, session["id"], body.file_ids)
    file_context = session_files.build_session_file_context(session["id"])
    # 用户显式 [使用技能：name]：从 DB 启用技能读取真实 SKILL.md，失败直接 404/500，不静默跳过
    skill_tenant_id = session.get("tenant_id") or principal.get("tenant_id") or config.DEFAULT_TENANT
    skill_context, selected_skills = _build_selected_skills_prompt(skill_tenant_id, content)

    db.update_session(session["id"], status="running",
                       generation_owner=owner, generation_started_at=db.now_iso())
    session = db.get_session(session["id"])
    entry = _register_generation(session["id"], owner, device_id, principal["user_id"])

    # 历史上下文：最近 20 条 user/assistant 消息（升序截取尾部）；旧 assistant
    # 消息里的工具协议文本回灌给模型前也先清洗，避免继续污染后续回答；
    # user 消息里的插件标记文本不进入模型上下文（插件选择走结构化 tools）。
    history = []
    for m in db.list_chat_messages(session["id"], limit=500):
        if m["role"] not in ("user", "assistant"):
            continue
        if m["role"] == "assistant":
            # 历史里的工具占位文案不再回灌给模型，避免继续诱导它输出工具调用协议。
            h_content = sanitize_model_output(m["content"], suppress_placeholder=True)
        else:
            h_content = _strip_skill_markers(_strip_plugin_markers(m["content"])) or m["content"]
        history.append({"role": m["role"], "content": h_content})
    history = history[-_CONTEXT_LIMIT:]

    user_id = principal.get("user_id")
    tenant_id = session.get("tenant_id") or principal.get("tenant_id") or config.DEFAULT_TENANT
    wecom_selected = wecom_plugin.is_selected(selected_plugins)
    wecom_connected = False
    wecom_tools: list[dict] = []
    if wecom_selected:
        try:
            wstatus = await wecom_plugin.get_status(tenant_id, user_id)
            wecom_connected = bool(wstatus.get("connected"))
        except Exception as exc:
            print(f"[chat] 检查企业微信连接状态失败: {type(exc).__name__}: {wecom_plugin.sanitize_text(exc, 200)}")
            wecom_connected = False
        if wecom_connected:
            wecom_tools = _select_wecom_chat_tools(model_user_content)

    system_prompt = build_chat_system_prompt(agent.get("system_prompt"), selected_device, online=True)
    doc_intent_active = bool(
        selected_device is None
        and not wecom_selected
        and _is_doc_request(model_user_content)
    )
    if doc_intent_active:
        system_prompt = system_prompt + "\n\n" + _CHAT_DOC_INTENT_GUARD
    lineage_context = session_lineage.build_lineage_context(session)
    if lineage_context:
        system_prompt = system_prompt + "\n\n" + lineage_context
    if wecom_tools:
        system_prompt = system_prompt + "\n\n" + _build_wecom_chat_prompt(wecom_tools)
    if file_context:
        system_prompt = system_prompt + "\n\n" + file_context
    if skill_context:
        system_prompt = system_prompt + "\n\n" + skill_context
    messages = [{"role": "system", "content": system_prompt}, *history,
                {"role": "user", "content": model_user_content}]
    lineage = session_lineage.lineage_meta(session)

    # 先落用户消息，消息 id 随 meta 帧下发
    user_msg = db.create_chat_message(
        session_id=session["id"],
        tenant_id=session.get("tenant_id") or config.DEFAULT_TENANT,
        owner_dept_id=session.get("owner_dept_id"),
        role="user", content=content, model=model, agent_id=agent.get("id"),
        reasoning_effort=reasoning_effort,
    )

    async def gen():
        def release_generation():
            # 流结束 / 出错 / 客户端断开：仅 running 回落 active 并清空归属，绝不覆盖 archived
            db.finish_session_generation(session["id"])

        try:
            yield _frame("meta", {
                "session_id": session["id"],
                "title": session.get("title") or "",
                "title_manual": bool(session.get("title_manual") or 0),
                "message_id": user_msg["id"],
                "agent_id": agent.get("id"),
                "model": model,
                "parent_id": lineage["parent_id"],
                "parent_session_id": lineage["parent_session_id"],
                "parent_title": lineage["parent_title"],
                "children_count": lineage["children_count"],
                "depth": lineage["depth"],
                "plugin_ids": selected_plugins,
                "wecom_selected": wecom_selected,
                "wecom_connected": wecom_connected,
                "wecom_tools": [t["function"]["name"] for t in wecom_tools],
                "plugin_auth_required": bool(wecom_selected and not wecom_connected),
                "skills": selected_skills,
            })

            # 上游尚未发起就被停止：直接落一条 stopped 占位 assistant 并收尾
            if entry["event"].is_set():
                entry["assistant_msg"] = db.create_chat_message(
                    session_id=session["id"],
                    tenant_id=session.get("tenant_id") or config.DEFAULT_TENANT,
                    owner_dept_id=session.get("owner_dept_id"),
                    role="assistant", content="", model=model, agent_id=agent.get("id"),
                    tokens_in=0, tokens_out=0, stopped=1,
                    reasoning_effort=reasoning_effort,
                )
                entry["stopped"] = True
                yield _frame("done", {"finish_reason": "stopped", "stopped": True, "tokens_out": 0})
                return

            # 选中企业微信但当前用户尚未连接/授权失效：不调用模型、不伪造工具，
            # 直接返回可操作的授权引导（仍走 SSE delta + done，前端可正常渲染）。
            if wecom_selected and not wecom_connected:
                entry["assistant_msg"] = db.create_chat_message(
                    session_id=session["id"],
                    tenant_id=session.get("tenant_id") or config.DEFAULT_TENANT,
                    owner_dept_id=session.get("owner_dept_id"),
                    role="assistant", content=WECOM_CHAT_AUTH_GUIDE, model=model,
                    agent_id=agent.get("id"), tokens_in=0, tokens_out=0,
                    reasoning_effort=reasoning_effort,
                )
                yield _frame("delta", {"text": WECOM_CHAT_AUTH_GUIDE})
                yield _frame("done", {
                    "finish_reason": "plugin_not_connected",
                    "tokens_out": 0,
                    "plugin_id": wecom_plugin.PLUGIN_ID,
                    "plugin_auth_required": True,
                    "connect_url": "/api/v1/plugins/wecom/connect",
                })
                return

            # 模型白名单校验：以模型目录启用项为准（表为空时回落配置白名单）
            allowed_models = db.enabled_model_ids()
            if allowed_models and model not in allowed_models:
                yield _frame("error", {
                    "code": "invalid_model",
                    "message": f"不支持的模型 {model}；允许值：{', '.join(allowed_models)}",
                })
                yield _frame("done", {"finish_reason": "error", "tokens_out": 0})
                return

            if not config.LLM_BASE_URL:
                yield _frame("error", {
                    "code": "llm_not_configured",
                    "message": "服务端未配置 LLM_BASE_URL，无法调用模型",
                })
                yield _frame("done", {"finish_reason": "error", "tokens_out": 0})
                return

            url = config.LLM_BASE_URL.rstrip("/") + "/chat/completions"
            headers = {"Content-Type": "application/json"}
            if config.LLM_API_KEY:
                headers["Authorization"] = f"Bearer {config.LLM_API_KEY}"

            chunks: list[str] = []
            tokens_in = tokens_out = 0
            finish_reason: Optional[str] = None
            err_code: Optional[str] = None
            err_message: Optional[str] = None
            wecom_tool_names = {t["function"]["name"] for t in wecom_tools}
            tool_trace: list[dict] = []
            tool_rounds = 0
            auth_lost = False
            tool_retry_count = 0
            last_tool_attempt = False
            doc_retry_count = 0
            doc_fallback_used = False

            client = httpx.AsyncClient(timeout=config.LLM_TIMEOUT)
            entry["client"] = client
            try:
                while True:
                    if entry["event"].is_set():
                        break
                    round_tools_active = bool(
                        wecom_tools and tool_rounds < _WECOM_CHAT_MAX_TOOL_ROUNDS
                    )
                    payload = {
                        "model": model,
                        "messages": messages,
                        "stream": True,
                        "max_tokens": config.LLM_MAX_TOKENS,
                        "stream_options": {"include_usage": True},
                    }
                    if round_tools_active:
                        payload["tools"] = wecom_tools
                        payload["tool_choice"] = "auto"
                    apply_reasoning_effort(payload, reasoning_effort)

                    tool_calls_acc: dict[int, dict] = {}
                    round_text_parts: list[str] = []
                    round_tokens_in = round_tokens_out = 0
                    round_finish: Optional[str] = None
                    err_code = None
                    err_message = None
                    # 对话流式清洗：不把“模型尝试调用工具…未执行”占位文案发给前端，
                    # 只记录 tool_attempted 由本函数统一做补全重试/真实兜底。
                    round_sanitizer = OutputSanitizer(suppress_placeholder=True)

                    try:
                        async with client.stream("POST", url, json=payload, headers=headers) as resp:
                            if resp.status_code >= 400:
                                upstream_body = (await resp.aread()).decode("utf-8", "ignore")[:300]
                                err_code = "upstream_error"
                                err_message = f"上游模型服务返回 {resp.status_code}：{upstream_body}"
                            else:
                                queue = asyncio.Queue(maxsize=512)

                                async def _pump(stream):
                                    try:
                                        async for ln in stream:
                                            await queue.put(ln)
                                    except Exception as exc:  # surface upstream read errors to the consumer
                                        await queue.put(exc)
                                    finally:
                                        await queue.put(None)

                                pump = asyncio.create_task(_pump(resp.aiter_lines()))
                                try:
                                    while True:
                                        # check stop signal every 0.2s so a silent upstream can still be aborted
                                        if entry["event"].is_set():
                                            break
                                        try:
                                            line = await asyncio.wait_for(queue.get(), timeout=0.2)
                                        except asyncio.TimeoutError:
                                            continue
                                        if line is None:
                                            break
                                        if isinstance(line, BaseException):
                                            raise line
                                        if not line or not line.startswith("data:"):
                                            continue
                                        data = line[5:].strip()
                                        if data == "[DONE]":
                                            break
                                        try:
                                            obj = json.loads(data)
                                        except json.JSONDecodeError:
                                            continue
                                        usage = obj.get("usage")
                                        if usage:
                                            round_tokens_in = usage.get("prompt_tokens") or 0
                                            round_tokens_out = usage.get("completion_tokens") or 0
                                        choices = obj.get("choices") or []
                                        if choices:
                                            choice = choices[0] or {}
                                            delta = choice.get("delta") or choice.get("message") or {}
                                            text = delta.get("content") or ""
                                            if text:
                                                # DSML/工具调用协议标记可能跨多个 delta
                                                # 分片，必须经过流式清洗后再下发与落库。
                                                safe_text = round_sanitizer.feed(text)
                                                if safe_text:
                                                    if doc_intent_active:
                                                        # 文档请求先缓冲，通过质量校验后再统一下发；
                                                        # 反问/过短回复不污染前端和落库内容。
                                                        round_text_parts.append(safe_text)
                                                    else:
                                                        chunks.append(safe_text)
                                                        round_text_parts.append(safe_text)
                                                        yield _frame("delta", {"text": safe_text})
                                            # 累计 OpenAI 兼容流式 tool_calls（arguments 可能被逐字切分）
                                            for pos, tc_delta in enumerate(delta.get("tool_calls") or []):
                                                if not isinstance(tc_delta, dict):
                                                    continue
                                                idx = tc_delta.get("index")
                                                if idx is None:
                                                    idx = pos
                                                slot = tool_calls_acc.setdefault(idx, {
                                                    "id": "",
                                                    "type": "function",
                                                    "function": {"name": "", "arguments": ""},
                                                })
                                                if tc_delta.get("id"):
                                                    slot["id"] = str(tc_delta["id"])
                                                if tc_delta.get("type"):
                                                    slot["type"] = str(tc_delta["type"])
                                                fn_delta = tc_delta.get("function") or {}
                                                if fn_delta.get("name"):
                                                    slot["function"]["name"] += str(fn_delta["name"])
                                                if fn_delta.get("arguments"):
                                                    slot["function"]["arguments"] += str(fn_delta["arguments"])
                                            fr = choice.get("finish_reason")
                                            if fr:
                                                round_finish = fr
                                finally:
                                    pump.cancel()
                                    try:
                                        await pump
                                    except asyncio.CancelledError:
                                        pass

                    except httpx.TimeoutException:
                        if not entry["event"].is_set():
                            err_code = "upstream_timeout"
                            err_message = f"上游模型响应超时（{config.LLM_TIMEOUT}s）"
                    except httpx.HTTPError as exc:
                        if not entry["event"].is_set():
                            err_code = "upstream_error"
                            err_message = f"上游模型请求失败：{type(exc).__name__}: {exc}"

                    tokens_in += round_tokens_in
                    tokens_out += round_tokens_out
                    if err_code:
                        break

                    tail = round_sanitizer.flush()
                    if tail:
                        if doc_intent_active:
                            round_text_parts.append(tail)
                        else:
                            chunks.append(tail)
                            round_text_parts.append(tail)
                            yield _frame("delta", {"text": tail})

                    ordered_calls = [tool_calls_acc[k] for k in sorted(tool_calls_acc)]
                    round_tool_attempted = bool(round_sanitizer.tool_attempted or ordered_calls)
                    last_tool_attempt = round_tool_attempted
                    if ordered_calls and round_tools_active:
                        norm_calls = []
                        for i, tc in enumerate(ordered_calls):
                            fn = tc.get("function") or {}
                            norm_calls.append({
                                "id": tc.get("id") or f"call_wecom_{tool_rounds}_{i}",
                                "type": "function",
                                "function": {
                                    "name": (fn.get("name") or "").strip(),
                                    "arguments": fn.get("arguments") or "",
                                },
                            })
                        messages.append({
                            "role": "assistant",
                            "content": "".join(round_text_parts) or None,
                            "tool_calls": norm_calls,
                        })
                        for tc in norm_calls:
                            if entry["event"].is_set():
                                break
                            tc_id = tc["id"]
                            tool_name = tc["function"]["name"]
                            raw_args = tc["function"]["arguments"]
                            yield _frame("tool_call", {
                                "id": tc_id,
                                "name": tool_name,
                                "arguments": raw_args,
                            })
                            result = await _execute_chat_wecom_tool(
                                tenant_id, user_id, wecom_tool_names, tool_name, raw_args,
                            )
                            tool_trace.append({
                                "id": tc_id,
                                "name": tool_name,
                                "ok": bool(result.get("ok")),
                                "error": result.get("error"),
                            })
                            preview = result
                            try:
                                preview_blob = json.dumps(preview, ensure_ascii=False)
                                if len(preview_blob) > 4000:
                                    preview = {"truncated_json": preview_blob[:4000]}
                            except (TypeError, ValueError):
                                preview = {"result": str(preview)[:4000]}
                            yield _frame("tool_result", {
                                "id": tc_id,
                                "name": tool_name,
                                "ok": bool(result.get("ok")),
                                "error": result.get("error"),
                                "message": result.get("message"),
                                "result": preview,
                            })
                            result_text = json.dumps(result, ensure_ascii=False)
                            if len(result_text) > _WECOM_CHAT_TOOL_RESULT_LIMIT:
                                result_text = result_text[:_WECOM_CHAT_TOOL_RESULT_LIMIT] + "…(truncated)"
                            messages.append({
                                "role": "tool",
                                "tool_call_id": tc_id,
                                "content": result_text,
                            })
                            if not result.get("ok") and result.get("error") == "wecom_not_connected":
                                auth_lost = True
                                break
                        tool_rounds += 1
                        if auth_lost:
                            break
                        if entry["event"].is_set():
                            break
                        continue

                    # 纯对话模式没有工具也不执行工具调用：模型偶发输出 DSML/XML
                    # 工具调用协议时，清洗丢弃协议块后补全重试一次，要求直接给正文。
                    if (round_tool_attempted and not round_tools_active
                            and not entry["event"].is_set()
                            and tool_retry_count < _CHAT_TOOL_RETRY_LIMIT):
                        tool_retry_count += 1
                        last_tool_attempt = False
                        if messages and messages[-1].get("role") == "user":
                            messages[-1]["content"] = (
                                str(messages[-1].get("content") or "")
                                + "\n\n" + _CHAT_TOOL_RETRY_INSTRUCTION
                            )
                        else:
                            messages.append({"role": "user", "content": _CHAT_TOOL_RETRY_INSTRUCTION})
                        continue

                    # 纯对话文档请求兜底：模型可能仍反问主题、只给提纲或正文过短。
                    # 先校验；不合格则纠正重试 1 次，仍不合格输出完整通用文档模板。
                    if doc_intent_active and not round_tools_active:
                        if entry["event"].is_set():
                            partial = "".join(round_text_parts)
                            if partial:
                                chunks.append(partial)
                            break
                        candidate = "".join(round_text_parts).strip()
                        if _is_valid_doc_reply(candidate):
                            normalized = _normalize_doc_reply(candidate)
                            for part in _split_doc_delta(normalized):
                                chunks.append(part)
                                yield _frame("delta", {"text": part})
                            finish_reason = round_finish or "stop"
                            last_tool_attempt = False
                            break
                        if (doc_retry_count < _CHAT_DOC_RETRY_LIMIT
                                and not entry["event"].is_set()):
                            doc_retry_count += 1
                            last_tool_attempt = False
                            if candidate:
                                messages.append({"role": "assistant", "content": candidate})
                            messages.append({"role": "user", "content": _CHAT_DOC_RETRY_INSTRUCTION})
                            continue
                        normalized = _normalize_doc_reply(_CHAT_DOC_FALLBACK_TEMPLATE)
                        for part in _split_doc_delta(normalized):
                            chunks.append(part)
                            yield _frame("delta", {"text": part})
                        doc_fallback_used = True
                        finish_reason = "stop"
                        last_tool_attempt = False
                        break

                    finish_reason = round_finish or "stop"
                    break

            except httpx.TimeoutException:
                if not entry["event"].is_set():
                    err_code = "upstream_timeout"
                    err_message = f"上游模型响应超时（{config.LLM_TIMEOUT}s）"
            except httpx.HTTPError as exc:
                if not entry["event"].is_set():
                    err_code = "upstream_error"
                    err_message = f"上游模型请求失败：{type(exc).__name__}: {exc}"
            finally:
                await client.aclose()

            if auth_lost and not err_code:
                guide = (("\n\n" if chunks else "") + WECOM_CHAT_AUTH_GUIDE)
                chunks.append(guide)
                yield _frame("delta", {"text": guide})
                finish_reason = "plugin_not_connected"

            # 重试后模型仍输出工具调用协议且没有可交付正文：给出真实、可操作的说明，
            # 绝不把内部协议占位当作最终答案卡死。
            if last_tool_attempt and not err_code and not entry["event"].is_set():
                notice = ("\n\n" if chunks else "") + _CHAT_TOOL_FALLBACK_NOTICE
                chunks.append(notice)
                yield _frame("delta", {"text": notice})

            answer = "".join(chunks)
            if not err_code and not answer:
                # 推理型模型把输出预算全花在 reasoning_content 上时 content 为空：
                # 不落空 assistant 消息，改发 error 帧让前端提示并允许重试
                err_code = "empty_reply"
                if finish_reason == "length":
                    err_message = "模型思考用尽了输出上限（max_tokens），没有返回正文；请重试或把问题问得更具体"
                else:
                    err_message = "模型没有返回内容，请重试"
            if err_code:
                # 上游失败：不落空 assistant 消息，error 帧后以 done 收尾
                yield _frame("error", {"code": err_code, "message": err_message})
                yield _frame("done", {"finish_reason": "error", "tokens_out": tokens_out})
                return

            # 被停止：保留已生成的 partial，assistant 行打 stopped=1，done 带 stopped=true
            if entry["event"].is_set():
                entry["assistant_msg"] = db.create_chat_message(
                    session_id=session["id"],
                    tenant_id=session.get("tenant_id") or config.DEFAULT_TENANT,
                    owner_dept_id=session.get("owner_dept_id"),
                    role="assistant", content=answer, model=model,
                    agent_id=agent.get("id"), tokens_in=tokens_in,
                    tokens_out=tokens_out, stopped=1,
                    reasoning_effort=reasoning_effort,
                )
                entry["stopped"] = True
                yield _frame("done", {"finish_reason": "stopped", "stopped": True,
                                      "tokens_out": tokens_out})
                return

            db.create_chat_message(
                session_id=session["id"],
                tenant_id=session.get("tenant_id") or config.DEFAULT_TENANT,
                owner_dept_id=session.get("owner_dept_id"),
                role="assistant", content=answer, model=model, agent_id=agent.get("id"),
                tokens_in=tokens_in, tokens_out=tokens_out,
                reasoning_effort=reasoning_effort,
            )
            done_payload = {
                "finish_reason": finish_reason or "stop",
                "tokens_out": tokens_out,
                "tool_calls_made": len(tool_trace),
            }
            if tool_retry_count:
                done_payload["tool_fallback_retries"] = tool_retry_count
            if doc_retry_count:
                done_payload["doc_retries"] = doc_retry_count
            if doc_fallback_used:
                done_payload["doc_fallback"] = True
            if tool_trace:
                done_payload["tools_used"] = [t["name"] for t in tool_trace]
            if auth_lost:
                done_payload.update({
                    "plugin_id": wecom_plugin.PLUGIN_ID,
                    "plugin_auth_required": True,
                    "connect_url": "/api/v1/plugins/wecom/connect",
                })
            yield _frame("done", done_payload)
        finally:
            entry["finished"] = True
            release_generation()
            _unregister_generation(session["id"])

    return StreamingResponse(gen(), media_type="text/event-stream", headers={
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
        "Connection": "keep-alive",
    })


@router.post("/chat/stop")
async def stop_chat(body: StopIn, principal: dict = Depends(current_principal)):
    if not body.session_id:
        raise HTTPException(400, "缺少 session_id")
    session = db.get_session(body.session_id)
    if not session:
        raise HTTPException(404, "会话不存在")
    # 沿用 ACL：跨部门越权 403（先于 owner 判定）
    acl.enforce_read(principal, session, "session")

    entry = _GENERATIONS.get(body.session_id)
    running = session.get("status") == "running" and session.get("generation_owner")
    if not entry or entry.get("finished") or not running:
        return {"stopped": False, "message_id": None, "tokens_out": 0}

    caller_device = (body.device_id or principal.get("user_id") or "web").strip() or "web"
    if entry["device_id"] != caller_device:
        raise HTTPException(409, detail={
            "code": "not_owner",
            "message": f"当前由 {entry['owner']} 正在生成",
            "generation_owner": entry["owner"],
        })

    # 通知生成器取消上游流；归属立刻清空（仅 running 回落 active，不覆盖 archived）
    db.finish_session_generation(session["id"])
    entry["event"].set()
    # 显式关闭上游客户端，强制打断阻塞中的读取
    client = entry.get("client")
    if client:
        try:
            await client.aclose()
        except Exception:
            pass
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline and not entry["assistant_msg"] and not entry["finished"]:
        await asyncio.sleep(0.05)
    msg = entry.get("assistant_msg")
    return {"stopped": True, "message_id": msg["id"] if msg else None,
            "tokens_out": msg["tokens_out"] if msg else 0}


@router.get("/chat/messages")
async def chat_messages(session_id: str, limit: int = 200,
                        since: Optional[str] = None,
                        viewer_session_id: Optional[str] = None,
                        request: Request = None,
                        principal: dict = Depends(current_principal)):
    if not session_id:
        raise HTTPException(400, "缺少 session_id")
    session = db.get_session(session_id)
    if not session:
        raise HTTPException(404, "会话不存在")
    acl.enforce_read(principal, session, "session")
    viewer = session_access.viewer_id_from_request(request, viewer_session_id)
    session_access.enforce_visibility(principal, session, viewer, write=False)

    rows = db.list_chat_messages(session_id, limit=limit, since=since)
    lineage = session_lineage.lineage_meta(session)
    return {"title": (session.get("title") or "").strip() or "新会话",
            "title_manual": bool(session.get("title_manual") or 0),
            "title_source": (
                "manual" if (session.get("title_manual") or 0)
                else ("inherited" if session.get("parent_id") else "auto")
            ),
            "messages": [{
        "message_id": m["id"],
        "session_id": m["session_id"],
        "role": m["role"],
        "content": sanitize_model_output(m["content"])
        if m["role"] == "assistant" else m["content"],
        "model": m["model"],
        "agent_id": m["agent_id"],
        "reasoning_effort": m.get("reasoning_effort"),
        "created_at": m["created_at"],
    } for m in rows],
        "session_id": session_id,
        "parent_id": lineage["parent_id"],
        "parent_session_id": lineage["parent_session_id"],
        "parent_title": lineage["parent_title"],
        "children_count": lineage["children_count"],
        "depth": lineage["depth"],
    }


@router.get("/agents")
async def list_agents(principal: dict = Depends(current_principal)):
    if principal.get("role") == acl.PLATFORM_ADMIN:
        tenant_id = None
    else:
        tenant_id = principal.get("tenant_id")
    return {"agents": db.list_agents(tenant_id)}


@router.get("/agents/{agent_id}")
async def get_agent(agent_id: str, principal: dict = Depends(current_principal)):
    agent = db.get_agent(agent_id)
    if not agent or not agent.get("enabled"):
        raise HTTPException(404, "Agent 不存在或已停用")
    if principal.get("role") != acl.PLATFORM_ADMIN and agent.get("tenant_id") \
            and agent["tenant_id"] != principal.get("tenant_id"):
        raise HTTPException(403, "无权访问该 Agent")
    return agent
