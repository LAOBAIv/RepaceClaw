"""会话层级可见性：由 sessions.parent_id 推导（不依赖前端推断）。

规则：
- 子会话看自己：可见范围仅自身，看不到父会话/兄弟会话；
- 主会话看自己 + 直属子会话（只读）：读允许，写（改名/归档/发送消息/上传产物等）拒绝；
- 主会话向自己的子会话下发任务属于显式例外（由 tasks 路由单独放行）；
- 不传 viewer_session_id 时保持原有 ACL 访问语义（等价于当前会话看自己）。
"""
from __future__ import annotations

from typing import Optional

from fastapi import HTTPException, Request

from . import acl, db


def viewer_id_from_request(request: Optional[Request], viewer_session_id: Optional[str] = None) -> Optional[str]:
    if viewer_session_id:
        return str(viewer_session_id).strip() or None
    if request is not None:
        for header in ("x-viewer-session", "x-session-id"):
            val = request.headers.get(header)
            if val and val.strip():
                return val.strip()
    return None


def get_session_checked(principal: dict, session_id: str) -> dict:
    session = db.get_session(session_id)
    if not session:
        raise HTTPException(404, "会话不存在")
    acl.enforce_read(principal, session, "session")
    return session


def resolve_viewer(principal: dict, viewer_session_id: Optional[str]) -> Optional[dict]:
    if not viewer_session_id:
        return None
    viewer = db.get_session(viewer_session_id)
    if not viewer:
        raise HTTPException(404, "当前查看会话不存在")
    acl.enforce_read(principal, viewer, "session")
    return viewer


def enforce_visibility(principal: dict, target: dict, viewer_session_id: Optional[str] = None,
                       *, write: bool = False, allow_parent_to_child_task: bool = False) -> str:
    """返回访问模式：'owner'（会话自身）或 'read_only'（主会话只读查看子会话）。"""
    viewer = resolve_viewer(principal, viewer_session_id)
    if viewer is None:
        return "owner"
    if viewer["id"] == target["id"]:
        return "owner"
    target_parent = target.get("parent_id")
    viewer_parent = viewer.get("parent_id")
    # 主会话 -> 自己的直属子会话：只读（任务下发例外）
    if target_parent and target_parent == viewer["id"]:
        if write and not allow_parent_to_child_task:
            raise HTTPException(403, {
                "code": "child_read_only",
                "message": "主会话只能只读查看子会话，不能修改子会话内容",
            })
        return "read_only"
    # 子会话 -> 父会话：不可见
    if viewer_parent and viewer_parent == target["id"]:
        raise HTTPException(403, {
            "code": "parent_hidden_from_child",
            "message": "子会话不能访问父会话",
        })
    raise HTTPException(403, {
        "code": "session_out_of_scope",
        "message": "当前会话不可见该目标会话",
    })


def visible_session_ids(session: dict) -> list[str]:
    """会话可访问的会话 id 集合：子会话仅自己；主会话自己 + 直属子会话。"""
    sid = str(session.get("id") or "")
    if not sid:
        return []
    if session.get("parent_id"):
        return [sid]
    ids = [sid]
    for ch in db.list_child_sessions(sid, limit=200):
        cid = str(ch.get("id") or "")
        if cid:
            ids.append(cid)
    return ids


def visible_sessions_from_viewer(principal: dict, viewer_session_id: str) -> list[dict]:
    viewer = get_session_checked(principal, viewer_session_id)
    if viewer.get("parent_id"):
        return [viewer]
    out = [viewer]
    out.extend(db.list_child_sessions(viewer["id"], limit=200))
    return out