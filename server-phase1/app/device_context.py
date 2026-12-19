"""设备模式上下文：校验所选设备，并生成注入系统提示词的真实设备信息块。

只读设备登记记录与在线状态，不执行任何设备命令。
"""
from typing import Optional

from . import acl, db
from .hub import hub

DEFAULT_ASSISTANT_PROMPT = "你是 RepaceClaw 智能助手，回答简洁、准确。"

PURE_CHAT_NOTICE = """【当前模式：纯对话（未选择目标设备）】
当前为纯对话模式，没有连接任何电脑，也没有 shell、文件系统、浏览器或其他设备工具，不能执行命令，也不能把文件保存到用户电脑上。请直接回答用户问题；不要假装能执行电脑操作，不要声称已连接本地设备或正在操作电脑。
【工具调用禁令】当前请求没有提供任何 tools，禁止尝试调用工具，禁止输出 DSML、XML、`tool_calls`、`function_call` 等内部工具调用协议，也不要回复“我先确认工作目录/可用工具”这类准备调用工具的话。
【文件/文档生成】当用户要求生成文档、表格、报告、PPT 大纲/文稿、代码文件或其它可保存文件时：
1. 不要反问主题、用途或确认需求，也不要只给提纲、占位模板；即使用户没有指定主题，也必须自行选择一个通用、实用的主题，直接产出一份完整、可直接保存使用的正文（不少于 300 字）。
2. 第一行必须单独输出“文件名: 文档名.md”（按实际类型使用 .md/.html/.csv/.py/.json 等扩展名），随后直接输出完整正文；不要先寒暄或解释。
3. 若用代码块包裹整篇文档，外层围栏必须使用 4 个反引号（````markdown ... ````）或 `~~~`，文档内部代码块使用 3 个反引号（``` ... ```），严禁外层和内部都用 3 个反引号导致嵌套围栏被提前截断。
4. 明确说明“文档内容已完整给出，可使用回复的导出/下载按钮保存”，不要谎称已在用户电脑上创建文件或已发送附件。
5. 如果用户需要把文件实际保存到电脑，再提示用户切换到「设备模式」并选择在线设备。"""


class DeviceSelectionError(Exception):
    """所选设备不可用（不存在/无权限/离线），直接映射为清晰中文 HTTP 错误。"""

    def __init__(self, status_code: int, message: str):
        super().__init__(message)
        self.status_code = status_code
        self.message = message


def normalize_platform(dev: Optional[dict]) -> Optional[str]:
    """按 platform/os 前缀归一平台：windows* -> windows；linux*/darwin* -> linux。"""
    values = []
    if dev:
        values.extend([dev.get("platform"), dev.get("os")])
    for value in values:
        norm = (value or "").lower()
        if norm.startswith("windows"):
            return "windows"
        if norm.startswith("linux") or norm.startswith("darwin"):
            return "linux"
    return None


def device_display_name(dev: Optional[dict]) -> str:
    if not dev:
        return "未上报设备"
    return str(dev.get("display_name") or dev.get("hostname") or dev.get("device_id") or "未命名设备")


def _capabilities_text(dev: dict) -> str:
    caps = dev.get("capabilities")
    if isinstance(caps, str):
        try:
            import json
            caps = json.loads(caps)
        except Exception:
            caps = [caps] if caps.strip() else []
    if isinstance(caps, list) and caps:
        return "、".join(str(c) for c in caps[:20])
    return "未上报"


def _work_env_text(dev: dict) -> str:
    """可得的工作目录/环境信息；未上报时如实写明，不编造路径。"""
    parts = []
    for key, label in (
        ("working_dir", "工作目录"),
        ("cwd", "当前目录"),
        ("home_dir", "用户主目录"),
        ("workspace_dir", "工作区目录"),
        ("environment", "环境"),
        ("env", "环境"),
    ):
        value = dev.get(key)
        if value:
            parts.append(f"{label}({key})={value}")
    if parts:
        return "；".join(parts)
    return "设备尚未上报工作目录/环境信息（如生成命令需要路径，请先执行只读命令确认当前目录）"


def build_device_context(dev: Optional[dict], online: Optional[bool] = None,
                         source: str = "chat") -> str:
    """把目标电脑真实信息拼成 system prompt 段落。"""
    dev = dev or {}
    device_id = str(dev.get("device_id") or "")
    if online is None:
        online = hub.is_online(device_id) if device_id else None
    display_name = device_display_name(dev)
    platform = normalize_platform(dev)
    if platform == "windows":
        platform_label = "Windows"
    elif platform == "linux":
        platform_label = "Linux"
    else:
        platform_label = "未明确上报"
    raw_platform = dev.get("platform") or dev.get("os") or "未上报"
    raw_os = dev.get("os") or "未上报"
    os_version = dev.get("os_version") or "未上报"
    arch = dev.get("arch") or "未上报"
    shell = dev.get("shell") or ("powershell" if platform == "windows" else "bash" if platform == "linux" else "未上报")
    shell_version = dev.get("shell_version") or "未上报"
    if online is True:
        online_text = "在线（online，执行客户端已连接）"
    elif online is False:
        online_text = "离线（offline，执行客户端未连接）"
    else:
        online_text = "未上报"

    lines = [
        "【当前模式：设备模式（目标电脑已连接）】",
        "你的指令会由该设备上的执行客户端执行，你正在操作该目标电脑。不得声称没有接入本地执行能力、没有接入本地执行组件或不能操作电脑。",
        "目标电脑真实信息（来自服务端设备登记记录，必须以此为准，禁止忽略或编造）：",
        f"- 设备 ID（device_id）：{device_id or '未上报'}",
        f"- 主机名/显示名（display_name）：{display_name}",
        f"- 平台/操作系统：{platform_label}（platform={raw_platform}，os={raw_os}，版本={os_version}）",
        f"- 架构（arch）：{arch}",
        f"- Shell：{shell}（版本={shell_version}）",
        f"- 在线状态：{online_text}",
        f"- 设备类型/客户端：{dev.get('kind') or '未上报'}；版本={dev.get('agent_version') or '未上报'}；最近上报={dev.get('last_seen_at') or '未上报'}",
        f"- 设备能力：{_capabilities_text(dev)}",
        f"- 工作目录/环境：{_work_env_text(dev)}",
    ]
    if platform == "windows":
        lines.append("- Shell 规范：目标电脑是 Windows，命令与操作必须使用 PowerShell 语法（PowerShell 5.1 不支持 &&/||，多条命令用分号 `;`；路径含空格时用单引号）。")
    elif platform == "linux":
        lines.append("- Shell 规范：目标电脑是 Linux，命令与操作必须使用 bash 语法（不要使用 PowerShell cmdlet 或 powershell -Command 包装）。")
    else:
        lines.append(f"- Shell 规范：目标电脑平台未明确上报；请以设备实际 Shell（{shell}）为准，不要臆造平台专属命令。")
    if online is False:
        lines.append("- 注意：该设备当前离线，执行客户端未连接，不能假装已执行任何操作。")
    if source == "task":
        lines.append("- 任务要求：下一步生成的工具步骤会由上述目标电脑上的执行客户端执行，请按该电脑的系统与 Shell 约束规划。")
    return "\n".join(lines)


def build_chat_system_prompt(base_prompt: Optional[str], dev: Optional[dict],
                             online: bool = True) -> str:
    """聊天模式 system prompt：保留 Agent 原有提示词，再追加设备模式/纯对话模式说明。"""
    base = (base_prompt or "").strip() or DEFAULT_ASSISTANT_PROMPT
    if dev:
        return f"{base}\n\n{build_device_context(dev, online=online, source='chat')}"
    return f"{base}\n\n{PURE_CHAT_NOTICE}"


def device_allowed(principal: dict, dev: Optional[dict]) -> bool:
    """与 tasks.py 原设备权限口径一致：本人设备、管理员、或同租户设备。"""
    if not dev:
        return False
    if dev.get("owner_id") == principal.get("user_id"):
        return True
    if acl.is_admin(principal):
        return True
    owner = db.get_user(dev.get("owner_id") or "")
    owner_tenant = (owner or {}).get("tenant_id")
    principal_tenant = principal.get("tenant_id")
    return bool(owner_tenant and principal_tenant and owner_tenant == principal_tenant)


def _known_devices_for_principal(principal: dict) -> list[dict]:
    seen: dict[str, dict] = {}
    uid = principal.get("user_id") or ""
    for d in db.list_devices(uid):
        seen[d["device_id"]] = d
    tenant_id = principal.get("tenant_id")
    if tenant_id:
        for d in db.tenant_devices(tenant_id):
            seen.setdefault(d["device_id"], d)
    return list(seen.values())


def available_online_devices(principal: dict) -> list[dict]:
    items = [
        d for d in _known_devices_for_principal(principal)
        if device_allowed(principal, d) and hub.is_online(d["device_id"])
    ]
    items.sort(key=lambda d: (str(d.get("display_name") or ""), d["device_id"]))
    return items


def available_online_text(principal: dict) -> str:
    items = available_online_devices(principal)
    if not items:
        return "暂无（请先在目标电脑上连接设备客户端）"
    return "、".join(
        f"{device_display_name(d)}（{d['device_id']}）" for d in items[:10]
    )


def offline_device_message(principal: dict, dev: dict) -> str:
    return (
        f"所选设备「{device_display_name(dev)}」（{dev.get('device_id')}）当前离线，无法执行电脑操作。"
        f"当前可选在线设备：{available_online_text(principal)}。"
        "请改选在线设备，或改用纯对话模式（聊天请求不传 device_id；任务请改用 /api/v1/chat）继续。"
    )


def forbidden_device_message(principal: dict, dev: dict) -> str:
    return (
        f"无权使用设备「{device_display_name(dev)}」（{dev.get('device_id')}）：设备不属于当前用户或同租户。"
        f"当前可选在线设备：{available_online_text(principal)}。"
        "请改选有权限的在线设备，或改用纯对话模式（聊天请求不传 device_id；任务请改用 /api/v1/chat）继续。"
    )


def missing_device_message(principal: dict, device_id: str) -> str:
    return (
        f"设备不存在：{device_id}。"
        f"当前可选在线设备：{available_online_text(principal)}。"
        "请改选在线设备，或改用纯对话模式（聊天请求不传 device_id；任务请改用 /api/v1/chat）继续。"
    )


def resolve_selected_device(principal: dict, device_id: str, *,
                            action: str = "chat", audit: bool = True) -> dict:
    """校验所选设备存在、有权限且在线；否则抛出带中文提示的 DeviceSelectionError。"""
    dev = db.get_device(device_id)
    if not dev:
        raise DeviceSelectionError(404, missing_device_message(principal, device_id))
    if not device_allowed(principal, dev):
        if audit:
            db.log_audit(
                principal.get("user_id"), principal.get("dept_id"), f"{action}_device",
                "device", device_id, "denied", "设备不属于当前用户或同租户",
            )
        raise DeviceSelectionError(403, forbidden_device_message(principal, dev))
    if not hub.is_online(device_id):
        raise DeviceSelectionError(409, offline_device_message(principal, dev))
    return dev