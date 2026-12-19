"""平台 / 租户侧 RBAC 依赖与统一响应封装。

角色：
- platform_admin  平台管理员（读写）
- platform_ops    平台只读（仅 GET 类平台接口）
- tenant_admin    企业管理员（仅本租户）
- member          普通成员（无管理面）
"""
from typing import Any, Optional

from fastapi import Depends, HTTPException, status

from . import db
from .security import current_principal


def ok(data: Any = None) -> dict:
    return {"ok": True, "data": data, "error": None}


def err(code: str, message: str, http: int = 400) -> None:
    raise HTTPException(status_code=http, detail={"code": code, "message": message})


async def require_platform_admin(principal: dict = Depends(current_principal)) -> dict:
    if principal.get("role") != "platform_admin":
        err("forbidden", "需要平台管理员权限", status.HTTP_403_FORBIDDEN)
    return principal


async def require_platform_read(principal: dict = Depends(current_principal)) -> dict:
    if principal.get("role") not in {"platform_admin", "platform_ops"}:
        err("forbidden", "需要平台只读或管理权限", status.HTTP_403_FORBIDDEN)
    return principal


async def require_tenant_admin(principal: dict = Depends(current_principal)) -> dict:
    if principal.get("role") != "tenant_admin":
        err("forbidden", "需要企业管理员权限", status.HTTP_403_FORBIDDEN)
    if not principal.get("tenant_id"):
        err("forbidden", "当前账号未归属任何企业", status.HTTP_403_FORBIDDEN)
    return principal


def audit(principal: dict, action: str, object_type: Optional[str],
          object_id: Optional[str], result: str = "allowed",
          detail: Optional[str] = None, ip: Optional[str] = None) -> None:
    db.log_audit(
        principal["user_id"], principal.get("dept_id"), action, object_type, object_id,
        result, detail, tenant_id=principal.get("tenant_id"), ip=ip,
    )
