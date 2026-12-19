"""会话父子层级（真实持久化关系）的校验、元数据与运行时上下文。

规则（与 sessions 表 parent_id 对齐）：
- 最多两级：主会话（parent_id IS NULL）→ 子会话（parent_id=主会话 id）；
- 父会话必须存在、与子会话属于同一 tenant_id + owner_user_id；
- 禁止自己作为自己的父级，禁止把已有子会话的会话再挂到别的父会话下（防环/防三级）；
- 父会话已归档时禁止新建/挂载子会话；父会话归档时由 db.archive_session 级联归档子会话。

运行时上下文由 backend 从 DB 读取真实记录拼装，注入 chat 的 system prompt 与
planner 的 system prompt，避免模型回答“不知道子会话关系”。
"""
from __future__ import annotations

from typing import Any, Optional

from . import db

MAX_SESSION_CHILDREN_IN_PROMPT = 12
LINEAGE_PROMPT_MAX_CHARS = 5000


class SessionLineageError(Exception):
    """父子会话关系校验失败，由路由层映射为 HTTP 状态码与中文消息。"""

    def __init__(self, status_code: int, message: str):
        super().__init__(message)
        self.status_code = status_code
        self.message = message


def _clean_text(value: Any, limit: int) -> str:
    text = " ".join(str(value or "").split())
    if len(text) > limit:
        text = text[:limit] + "…（已截断）"
    return text


def validate_parent(principal: Optional[dict], parent_id: Optional[str], *,
                    child: Optional[dict] = None,
                    child_id: Optional[str] = None) -> Optional[dict]:
    """校验 parent_id 是否可作为当前用户/当前会话的父会话；返回父会话记录。

    parent_id=None 表示主会话（提升/保持根会话），直接返回 None。
    """
    if parent_id is None:
        return None
    parent_id = str(parent_id).strip()
    if not parent_id:
        raise SessionLineageError(400, "parent_id 不能为空字符串；主会话请传 null")

    current_child_id = child_id or (child or {}).get("id")
    if child_id and parent_id == str(child_id):
        raise SessionLineageError(400, "会话不能将自己设为父会话")
    if parent_id == db.CASUAL_SESSION_ID:
        raise SessionLineageError(403, "随手问是系统会话，不能作为父会话/主会话")

    parent = db.get_session(parent_id)
    if not parent:
        raise SessionLineageError(404, "父会话不存在")
    if parent.get("is_system"):
        raise SessionLineageError(403, "系统会话不能作为父会话/主会话")

    user_id = (principal or {}).get("user_id")
    tenant_id = (principal or {}).get("tenant_id")
    parent_owner = parent.get("owner_user_id")
    # 父会话必须属于同一 owner_user_id（按用户严格隔离，跨用户拒绝）
    if user_id and parent_owner != user_id:
        raise SessionLineageError(403, "父会话不属于当前用户，不能建立父子会话关系")
    # 同一租户（历史数据 owner 缺失时也要求租户一致，防止跨企业串树）
    if tenant_id and parent.get("tenant_id") and parent["tenant_id"] != tenant_id:
        raise SessionLineageError(403, "父会话不属于当前租户，不能建立父子会话关系")

    if parent.get("parent_id"):
        raise SessionLineageError(400, "仅支持两级会话嵌套，不能挂到子会话下（禁止形成环）")
    if parent.get("status") == "archived":
        raise SessionLineageError(409, "父会话已归档，不能挂载子会话；请先取消父会话归档")

    if child:
        if current_child_id and parent_id == str(current_child_id):
            raise SessionLineageError(400, "会话不能将自己设为父会话")
        child_kids = db.count_children(str(current_child_id)) if current_child_id else 0
        if child_kids > 0:
            raise SessionLineageError(400, "当前会话已有子会话，不能再改为子会话（最多两级，禁止成环）")
        # 防御性沿父链检查环（即便未来放开层级也能拦住）
        seen = {str(current_child_id)} if current_child_id else set()
        cursor: Optional[str] = parent.get("parent_id")
        guard = 0
        while cursor and guard < 32:
            if cursor in seen:
                raise SessionLineageError(400, "父子会话关系会形成环，已拒绝")
            seen.add(cursor)
            anc = db.get_session(cursor)
            cursor = (anc or {}).get("parent_id")
            guard += 1
    return parent


def lineage_meta(session: Optional[dict]) -> dict:
    """会话层级元数据（供接口/聊天 meta 返回，不依赖前端计算）。"""
    if not session:
        return {"parent_id": None, "parent_session_id": None, "parent_title": None,
                "children_count": 0, "depth": 0}
    sid = session.get("id")
    parent_id = session.get("parent_id")
    parent = db.get_session(parent_id) if parent_id else None
    children_count = session.get("children_count")
    if children_count is None:
        children_count = db.count_children(sid)
    return {
        "parent_id": parent_id,
        "parent_session_id": parent_id,
        "parent_title": parent.get("title") if parent else None,
        "children_count": int(children_count or 0),
        "depth": 1 if parent_id else 0,
    }


def build_lineage_context(session: Optional[dict]) -> str:
    """从 DB 真实父子关系生成注入模型 system prompt 的层级上下文。

    规则（2026-12-18 更新）：
    - 子会话**不得感知父会话**：不注入父会话标题/id、更不注入父会话消息摘录，直接返回空字符串；
    - 主会话且有未归档子会话：只列出自己的子会话标题/id（供主会话向子会话下发任务）；
    - 独立主会话且无子会话：返回空字符串，避免无意义提示词膨胀。
    """
    if not session:
        return ""
    sid = str(session.get("id") or "")
    if not sid:
        return ""
    # 子会话看自己：父会话存在与否、内容是什么都不进入子会话上下文，避免泄漏父会话消息
    if session.get("parent_id"):
        return ""
    title = _clean_text(session.get("title") or "未命名会话", 160)
    lines: list[str] = []
    children = db.list_child_sessions(sid, limit=MAX_SESSION_CHILDREN_IN_PROMPT, active_only=True)
    if children:
        lines.append("【会话层级关系（来自服务端持久化的真实数据，不是推测）】")
        lines.append(
            f"- 当前会话《{title}》（id: {sid}）是主会话/父会话，"
            f"当前有 {len(children)} 个未归档子会话："
        )
        for ch in children:
            ctitle = _clean_text(ch.get("title") or "未命名会话", 100)
            lines.append(f"  - 子会话《{ctitle}》（id: {ch.get('id')}）")
        lines.append(
            "- 回答用户关于父子会话关系的问题时，以上述真实子会话为准；"
            "父会话可向自己的子会话下发任务，子会话各自有独立消息记录。"
        )
    if not lines:
        return ""
    text = "\n".join(lines)
    if len(text) > LINEAGE_PROMPT_MAX_CHARS:
        text = text[:LINEAGE_PROMPT_MAX_CHARS] + "\n…（会话层级上下文已截断）"
    return text