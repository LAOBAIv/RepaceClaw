"""数据权限校验层（账号隔离：仅本人或显式授权单，默认拒绝）。

平台管理员（role=platform_admin）不受限；跨租户一律拒绝。
普通用户只能读取自己拥有的对象（owner_user_id == 当前用户），
或持有未过期的显式授权单（data_grants）；同租户/同部门不再隐式放行。
"""
from typing import Optional

from fastapi import HTTPException

from . import db

PLATFORM_ADMIN = "platform_admin"


def is_admin(principal: dict) -> bool:
    return principal.get("role") == PLATFORM_ADMIN


def visible_scope(principal: Optional[dict]) -> dict:
    """返回主体可见范围：部门 id 集合（dept_tree 口径）与是否全租户可见。"""
    if not principal:
        return {"dept_ids": [], "tenant": False}
    if is_admin(principal):
        return {"dept_ids": "*", "tenant": True}
    return {
        "dept_ids": db.subtree_dept_ids(principal.get("dept_id")),
        "tenant": False,
    }


def can_read(principal: dict, obj: Optional[dict], object_type: str) -> bool:
    if not obj:
        return False
    if is_admin(principal):
        return True
    # 跨租户一律拒绝
    if obj.get("tenant_id") and obj["tenant_id"] != principal.get("tenant_id"):
        return False

    # 未过期授权单视为显式放行（唯一允许跨账号读取的例外）
    object_id = obj.get("id") or obj.get("task_id") or obj.get("object_id")
    if db.grant_active_for(object_type, object_id, principal):
        return True

    # 账号隔离：普通用户默认只能访问自己名下的对象，与 visibility / 部门无关
    owner_user_id = obj.get("owner_user_id")
    return bool(owner_user_id) and owner_user_id == principal.get("user_id")


def enforce_read(principal: dict, obj: Optional[dict], object_type: str, action: str = "read") -> None:
    """详情/单次访问强制校验；越权写 audit_log 并抛 403。"""
    if can_read(principal, obj, object_type):
        return
    object_id = obj.get("id") if obj else None
    db.log_audit(
        principal.get("user_id"), principal.get("dept_id"), action,
        object_type, object_id, "denied", "数据权限校验未通过（默认拒绝）",
    )
    raise HTTPException(403, "无权访问该数据")
