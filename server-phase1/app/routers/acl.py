"""部门、成员、授权单与审计查询接口（平台管理后台口径，本轮不做任何前端页面）。"""
import uuid
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from .. import acl, db
from ..security import current_principal

router = APIRouter(prefix="/api/v1", tags=["acl"])

VALID_OBJECT_TYPE = {"session", "task", "data"}


class DeptIn(BaseModel):
    name: str
    parent_id: Optional[str] = None


class MemberIn(BaseModel):
    user_id: str
    role: str = "member"
    is_primary: bool = True


class GrantIn(BaseModel):
    object_type: str
    object_id: str
    grantee_type: str
    grantee_id: str
    level: str = "read"
    expires_at: Optional[str] = None


def _require_admin(principal: dict) -> None:
    if not acl.is_admin(principal):
        db.log_audit(
            principal.get("user_id"), principal.get("dept_id"), "manage_dept",
            None, None, "denied", "非平台管理员操作被拒",
        )
        raise HTTPException(403, "仅平台管理员可操作")


def _require_dept_admin(principal: dict, dept_id: str) -> None:
    """平台管理员，或本部门 manager，可增删成员；其他人 403 并写审计。"""
    if acl.is_admin(principal):
        return
    member = db.get_member(principal["user_id"], dept_id)
    if member and member.get("role") == "manager":
        return
    db.log_audit(
        principal.get("user_id"), principal.get("dept_id"), "manage_member",
        "dept_member", dept_id, "denied", "非本部门 manager 操作被拒",
    )
    raise HTTPException(403, "仅平台管理员或本部门 manager 可操作")


def _require_grant_admin(principal: dict, object_type: str, object_id: str, action: str) -> dict:
    """授权单操作准入：平台管理员放行；否则必须是授权对象所属部门的 manager。

    对象不存在 404；非管理员且非所属部门 manager 时 403 并写 denied 审计。
    """
    obj = db.get_grant_object(object_type, object_id)
    if obj is None:
        raise HTTPException(404, "授权对象不存在")
    if acl.is_admin(principal):
        return obj
    owner_dept = obj.get("owner_dept_id")
    member = db.get_member(principal["user_id"], owner_dept) if owner_dept else None
    if member and member.get("role") == "manager":
        return obj
    db.log_audit(
        principal.get("user_id"), principal.get("dept_id"), action,
        object_type, object_id, "denied", "非对象所属部门 manager，授权单操作被拒",
    )
    raise HTTPException(403, "仅平台管理员或对象所属部门 manager 可操作授权单")


def _require_dept_member(principal: dict, dept_id: str) -> None:
    """平台管理员放行；否则请求者必须是该部门成员（含 manager）；跨部门读成员名单 403 并写审计。"""
    if acl.is_admin(principal):
        return
    if db.get_member(principal["user_id"], dept_id):
        return
    db.log_audit(
        principal.get("user_id"), principal.get("dept_id"), "read",
        "dept_members", dept_id, "denied", "跨部门读取成员名单被拒",
    )
    raise HTTPException(403, "无权读取该部门成员名单")


@router.post("/departments")
async def create_dept(body: DeptIn, principal: dict = Depends(current_principal)):
    _require_admin(principal)
    if body.parent_id and not db.get_dept(body.parent_id):
        raise HTTPException(404, "父部门不存在")
    dept_id = "dept_" + uuid.uuid4().hex[:16]
    dept = db.create_dept(dept_id, body.name, body.parent_id, tenant_id=principal["tenant_id"])
    db.log_audit(
        principal["user_id"], principal["dept_id"], "create_dept",
        "department", dept_id, "allowed", body.name,
    )
    return dept


@router.get("/departments")
async def list_depts(principal: dict = Depends(current_principal)):
    return {"departments": db.list_departments(principal["tenant_id"])}


class AssignDeptIn(BaseModel):
    dept_id: str
    is_primary: bool = True
    role: str = "member"


@router.put("/users/{user_id}/departments")
async def put_member(user_id: str, body: AssignDeptIn, principal: dict = Depends(current_principal)):
    _require_admin(principal)
    if not db.get_dept(body.dept_id):
        raise HTTPException(404, "部门不存在")
    db.add_member(user_id, body.dept_id, body.is_primary, body.role)
    db.log_audit(
        principal["user_id"], principal["dept_id"], "assign_member",
        "dept_member", user_id, "allowed", body.dept_id,
    )
    return {"user_id": user_id, "dept_id": body.dept_id, "is_primary": body.is_primary, "role": body.role}


@router.post("/departments/{dept_id}/members")
async def add_member_route(dept_id: str, body: MemberIn, principal: dict = Depends(current_principal)):
    _require_dept_admin(principal, dept_id)
    if not db.get_dept(dept_id):
        raise HTTPException(404, "部门不存在")
    if body.role not in db.VALID_MEMBER_ROLE:
        raise HTTPException(400, "role 只能是 manager / member")
    db.add_member(body.user_id, dept_id, body.is_primary, body.role)
    db.log_audit(
        principal["user_id"], principal["dept_id"], "add_member",
        "dept_member", body.user_id, "allowed", dept_id,
    )
    return {"user_id": body.user_id, "dept_id": dept_id, "role": body.role, "is_primary": body.is_primary}


@router.get("/departments/{dept_id}/members")
async def list_members_route(dept_id: str, principal: dict = Depends(current_principal)):
    if not db.get_dept(dept_id):
        raise HTTPException(404, "部门不存在")
    _require_dept_member(principal, dept_id)
    return {"members": db.list_members(dept_id)}


@router.delete("/departments/{dept_id}/members/{user_id}")
async def remove_member_route(dept_id: str, user_id: str, principal: dict = Depends(current_principal)):
    _require_dept_admin(principal, dept_id)
    if not db.get_dept(dept_id):
        raise HTTPException(404, "部门不存在")
    db.remove_member(user_id, dept_id)
    db.log_audit(
        principal["user_id"], principal["dept_id"], "remove_member",
        "dept_member", user_id, "allowed", dept_id,
    )
    return {"user_id": user_id, "dept_id": dept_id, "status": "removed"}


@router.post("/grants")
async def create_grant(body: GrantIn, principal: dict = Depends(current_principal)):
    if body.object_type not in VALID_OBJECT_TYPE:
        raise HTTPException(400, "object_type 只能是 session / task / data")
    if body.grantee_type not in db.VALID_GRANTEE_TYPE:
        raise HTTPException(400, "grantee_type 只能是 dept / user")
    if body.level not in db.VALID_GRANT_LEVEL:
        raise HTTPException(400, "level 只能是 read / write")
    _require_grant_admin(principal, body.object_type, body.object_id, "grant")
    g = db.create_grant(
        body.object_type, body.object_id, body.grantee_type, body.grantee_id,
        body.level, body.expires_at, granted_by=principal["user_id"],
    )
    db.log_audit(
        principal["user_id"], principal["dept_id"], "grant",
        body.object_type, body.object_id, "allowed",
        f"{body.grantee_type}:{body.grantee_id} {body.level}",
    )
    return g


@router.get("/grants")
async def list_grants(object_type: Optional[str] = None,
                      object_id: Optional[str] = None,
                      grantee_type: Optional[str] = None,
                      grantee_id: Optional[str] = None,
                      principal: dict = Depends(current_principal)):
    grants = db.list_grants(object_type, object_id, grantee_type, grantee_id)
    if acl.is_admin(principal):
        rows = grants
    else:
        manager_depts = {
            m["dept_id"] for m in db.list_memberships(principal["user_id"])
            if m.get("role") == "manager"
        }
        rows = []
        for g in grants:
            obj = db.get_grant_object(g["object_type"], g["object_id"])
            owner_dept = obj["owner_dept_id"] if obj else None
            if owner_dept in manager_depts:
                rows.append(g)
            elif g.get("grantee_type") == "user" and g.get("grantee_id") == principal["user_id"]:
                rows.append(g)
            elif g.get("grantee_type") == "dept" and g.get("grantee_id") == principal.get("dept_id"):
                rows.append(g)
    out = []
    for g in rows:
        obj = db.get_grant_object(g["object_type"], g["object_id"])
        row = dict(g)
        row["object_title"] = obj["title"] if obj else ""
        row["owner_dept_id"] = obj["owner_dept_id"] if obj else ""
        out.append(row)
    return {"grants": out}


@router.delete("/grants/{grant_id}")
async def revoke_grant(grant_id: str, principal: dict = Depends(current_principal)):
    g = db.get_grant(grant_id)
    if not g:
        raise HTTPException(404, "授权单不存在")
    _require_grant_admin(principal, g["object_type"], g["object_id"], "revoke_grant")
    db.delete_grant(grant_id)
    db.log_audit(
        principal["user_id"], principal["dept_id"], "revoke_grant",
        g["object_type"], g["object_id"], "allowed", grant_id,
    )
    return {"id": grant_id, "status": "revoked"}


@router.get("/audit")
async def list_audit(object_type: Optional[str] = None,
                     object_id: Optional[str] = None,
                     user_id: Optional[str] = None,
                     principal: dict = Depends(current_principal)):
    _require_admin(principal)
    return {"audit": db.list_audit(object_type, object_id, user_id)}
