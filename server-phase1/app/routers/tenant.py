"""租户侧：本企业成员 / 部门 / 席位 / 用量 / 审计。

强制 tenant_id = 当前登录用户所属租户，忽略入参中的 tenant_id。
"""
import hashlib
import secrets
import string
from typing import Optional

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel

from .. import db
from ..rbac import audit, err, ok, require_tenant_admin

router = APIRouter(prefix="/api/v1/tenant", tags=["tenant"])

_DIGITS = string.digits
_LETTERS = string.ascii_letters


def _hash_password(password: str) -> str:
    return hashlib.sha256(password.encode("utf-8")).hexdigest()


def _public_user(u: dict) -> dict:
    return {k: v for k, v in u.items() if k != "password_hash"}


def _require_member_in_tenant(user_id: str, principal: dict) -> dict:
    u = db.admin_get_user(user_id)
    if not u or u.get("tenant_id") != principal["tenant_id"]:
        err("not_found", "成员不在本企业", 404)
    return u


# ---------------- 成员 ----------------

class MemberIn(BaseModel):
    account: str
    display_name: Optional[str] = None
    password: str
    role: str = "member"


class MemberPatch(BaseModel):
    display_name: Optional[str] = None
    role: Optional[str] = None
    status: Optional[str] = None


@router.get("/members")
async def list_members(principal: dict = Depends(require_tenant_admin)):
    members = [_public_user(u) for u in db.list_tenant_users(principal["tenant_id"])]
    return ok(members)


@router.post("/members")
async def add_member(body: MemberIn, request: Request,
                     principal: dict = Depends(require_tenant_admin)):
    account = (body.account or "").strip()
    if not account:
        err("invalid_argument", "账号不能为空")
    if db.admin_get_user(account):
        err("invalid_argument", "账号已存在", 400)
    pwd = body.password or ""
    if not (8 <= len(pwd) <= 64 and any(c in _LETTERS for c in pwd)
            and any(c in _DIGITS for c in pwd)):
        err("invalid_argument", "密码需 8-64 位且同时包含字母和数字")
    role = body.role or "member"
    if role not in {"tenant_admin", "member"}:
        err("invalid_argument", "role 非法")
    tenant = db.get_tenant(principal["tenant_id"])
    active = db.count_tenant_active_users(principal["tenant_id"])
    if active >= tenant["seats"]:
        err("seat_limit", "成员数已达到企业席位上限", 409)
    display_name = (body.display_name or account).strip()
    u = db.admin_create_user(account, display_name, _hash_password(pwd), role,
                             principal["tenant_id"])
    audit(principal, "add_member", "user", account, detail=f"role={role}",
          ip=request.client.host if request.client else None)
    return ok(_public_user(u))


@router.patch("/members/{user_id}")
async def patch_member(user_id: str, body: MemberPatch, request: Request,
                       principal: dict = Depends(require_tenant_admin)):
    u = _require_member_in_tenant(user_id, principal)
    fields = body.model_dump(exclude_none=True)
    if "role" in fields and fields["role"] not in {"tenant_admin", "member"}:
        err("invalid_argument", "role 非法")
    if "status" in fields and fields["status"] not in db.VALID_USER_STATUS:
        err("invalid_argument", "status 只能是 active 或 disabled")
    db.admin_update_user(user_id, fields)
    db.recompute_seats(principal["tenant_id"])
    audit(principal, "update_member", "user", user_id, detail=str(fields),
          ip=request.client.host if request.client else None)
    return ok(_public_user(db.admin_get_user(user_id)))


@router.delete("/members/{user_id}")
async def remove_member(user_id: str, request: Request,
                        principal: dict = Depends(require_tenant_admin)):
    u = _require_member_in_tenant(user_id, principal)
    if u.get("role") == "tenant_admin":
        err("invalid_argument", "不能移除企业管理员")
    db.admin_update_user(user_id, {"status": "disabled"})
    db.recompute_seats(principal["tenant_id"])
    audit(principal, "remove_member", "user", user_id,
          ip=request.client.host if request.client else None)
    return ok({"disabled": user_id})


# ---------------- 部门 ----------------

class TenantDeptIn(BaseModel):
    name: str
    parent_id: Optional[str] = None


@router.get("/departments")
async def list_departments(principal: dict = Depends(require_tenant_admin)):
    return ok(db.admin_list_departments(principal["tenant_id"]))


@router.post("/departments")
async def create_department(body: TenantDeptIn, request: Request,
                            principal: dict = Depends(require_tenant_admin)):
    name = (body.name or "").strip()
    if not name:
        err("invalid_argument", "部门名称不能为空")
    dept = db.admin_create_department(name, body.parent_id, principal["tenant_id"])
    audit(principal, "create_department", "department", dept["id"], detail=name,
          ip=request.client.host if request.client else None)
    return ok(dept)


@router.patch("/departments/{dept_id}")
async def patch_department(dept_id: str, body: dict, request: Request,
                           principal: dict = Depends(require_tenant_admin)):
    dept = db.get_dept(dept_id)
    if not dept or dept.get("tenant_id") != principal["tenant_id"]:
        err("not_found", "部门不在本企业", 404)
    fields = {k: v for k, v in (body or {}).items() if k in {"name", "parent_id"}}
    with db.conn() as c:
        sets, params = [], []
        if "name" in fields:
            sets.append("name=?"); params.append(fields["name"])
        if "parent_id" in fields:
            sets.append("parent_id=?"); params.append(fields["parent_id"])
        if sets:
            params.append(dept_id)
            c.execute(f"UPDATE departments SET {', '.join(sets)} WHERE id=?", params)
    audit(principal, "update_department", "department", dept_id, detail=str(fields),
          ip=request.client.host if request.client else None)
    return ok(db.get_dept(dept_id))


@router.delete("/departments/{dept_id}")
async def delete_department(dept_id: str, request: Request,
                            principal: dict = Depends(require_tenant_admin)):
    dept = db.get_dept(dept_id)
    if not dept or dept.get("tenant_id") != principal["tenant_id"]:
        err("not_found", "部门不在本企业", 404)
    db.admin_delete_department(dept_id)
    audit(principal, "delete_department", "department", dept_id,
          ip=request.client.host if request.client else None)
    return ok({"deleted": dept_id})


# ---------------- 席位 / 用量 / 审计 ----------------

@router.get("/seats")
async def seats(principal: dict = Depends(require_tenant_admin)):
    t = db.get_tenant(principal["tenant_id"])
    members = [_public_user(u) for u in db.list_tenant_users(principal["tenant_id"])]
    return ok({"tenant_id": t["id"], "seats": t["seats"],
               "used_seats": t["used_seats"], "members": members})


@router.get("/usage")
async def usage(range: str = Query("30d"), principal: dict = Depends(require_tenant_admin)):
    days = 7 if range == "7d" else 30
    return ok({"range": range, **db.tenant_task_stats(principal["tenant_id"], days)})


@router.get("/audit")
async def audit_list(principal: dict = Depends(require_tenant_admin),
                     action: Optional[str] = None, page: int = 1, size: int = 20):
    rows = db.admin_list_audit(principal["tenant_id"], None, action, None, None, page, size)
    return ok(rows)
