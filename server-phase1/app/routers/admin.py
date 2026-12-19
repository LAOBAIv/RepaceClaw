"""平台后台：企业管理 / 用户管理 / 概览 / 授权 / 审计。

平台侧接口：platform_admin 可读写；platform_ops 仅可读。
响应统一 {ok, data, error:{code,message}}。
"""
import hashlib
import secrets
import string
from typing import Optional

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel

from .. import db
from ..hub import hub
from ..rbac import (audit, err, ok, require_platform_admin, require_platform_read)

router = APIRouter(prefix="/api/v1/admin", tags=["admin"])

_DIGITS = string.digits
_LETTERS = string.ascii_letters


def _paginate(rows: list, page: int, size: int) -> dict:
    total = len(rows)
    page = max(1, page)
    size = max(1, min(100, size))
    start = (page - 1) * size
    return {"total": total, "page": page, "size": size, "items": rows[start:start + size]}


def _tenant_detail(t: dict) -> dict:
    uids = db.tenant_active_user_ids(t["id"])
    devices = db.tenant_devices(t["id"])
    usage = db.tenant_task_stats(t["id"])
    return {**t, "member_count": len(uids), "device_count": len(devices), "usage": usage}


def _hash_password(password: str) -> str:
    return hashlib.sha256(password.encode("utf-8")).hexdigest()


def _recent_sessions(user_id: str, limit: int = 10) -> list[dict]:
    with db.conn() as c:
        rows = c.execute(
            "SELECT id, title, updated_at FROM sessions"
            " WHERE owner_user_id=? ORDER BY updated_at DESC LIMIT ?",
            (user_id, limit),
        ).fetchall()
    return [dict(r) for r in rows]


def _user_devices(user_id: str) -> list[dict]:
    """用户设备清单：字段对齐前端 AdminUserDevice，状态取自在线 hub。"""
    rows = []
    for d in db.list_devices(user_id):
        rows.append({
            "device_id": d["device_id"],
            "display_name": d.get("display_name"),
            "os": d.get("os"),
            "platform": d.get("platform"),
            "status": hub.status_of(d["device_id"]),
            "last_seen_at": d.get("last_seen_at"),
        })
    rows.sort(key=lambda x: (0 if x["status"] == "online" else 1, x.get("display_name") or ""))
    return rows


def _user_sessions(user_id: str) -> list[dict]:
    """用户会话清单：字段对齐前端 AdminUserSession，附带 Agent 名称。"""
    with db.conn() as c:
        rows = c.execute(
            "SELECT s.id, s.title, s.status, s.updated_at,"
            " COALESCE(NULLIF(s.agent_id,''),'default') AS agent_id,"
            " COALESCE(NULLIF(a.name,''),'默认助手') AS agent_name"
            " FROM sessions s LEFT JOIN agents a"
            " ON a.id=COALESCE(NULLIF(s.agent_id,''),'default')"
            " WHERE s.owner_user_id=? ORDER BY s.updated_at DESC",
            (user_id,),
        ).fetchall()
    return [dict(r) for r in rows]


def _user_audit_logs(user_id: str) -> list[dict]:
    """用户审计日志：audit_log 旧列 user_id/ts 映射为 actor/created_at。"""
    return [
        {
            "id": str(r["id"]),
            "actor": r.get("user_id") or "",
            "action": r.get("action") or "",
            "object_type": r.get("object_type"),
            "object_id": r.get("object_id"),
            "result": r.get("result"),
            "created_at": r.get("ts") or "",
        }
        for r in db.list_audit(user_id=user_id)
    ]


# ---------------- 租户（企业） ----------------

class TenantIn(BaseModel):
    name: str
    type: str
    plan_id: Optional[str] = None
    seats: int = 1
    owner_user_id: Optional[str] = None


class TenantPatch(BaseModel):
    name: Optional[str] = None
    plan_id: Optional[str] = None
    seats: Optional[int] = None
    status: Optional[str] = None
    expire_at: Optional[str] = None
    data_retention_days: Optional[int] = None


@router.get("/tenants")
async def list_tenants(
    principal: dict = Depends(require_platform_read),
    type: str = Query("enterprise"),
    q: Optional[str] = None,
    status: Optional[str] = None,
    page: int = 1, size: int = 20,
):
    rows = [_tenant_detail(t) for t in db.list_tenants(type=type or None, q=q, status=status)]
    return ok(_paginate(rows, page, size))


@router.post("/tenants")
async def create_tenant(body: TenantIn, request: Request,
                        principal: dict = Depends(require_platform_admin)):
    name = (body.name or "").strip()
    if not name:
        err("invalid_argument", "企业名称不能为空")
    if body.type not in db.VALID_TENANT_TYPE:
        err("invalid_argument", "type 只能是 enterprise 或 personal")
    if body.seats < 1:
        err("invalid_argument", "seats 必须大于等于 1")
    tenant = db.create_tenant(name, body.type, body.plan_id, body.seats, body.owner_user_id)
    audit(principal, "create_tenant", "tenant", tenant["id"], detail=name,
          ip=request.client.host if request.client else None)
    return ok(_tenant_detail(tenant))


@router.get("/tenants/{tenant_id}")
async def get_tenant(tenant_id: str, principal: dict = Depends(require_platform_read)):
    t = db.get_tenant(tenant_id)
    if not t:
        err("not_found", "企业不存在", 404)
    return ok(_tenant_detail(t))


@router.patch("/tenants/{tenant_id}")
async def patch_tenant(tenant_id: str, body: TenantPatch, request: Request,
                       principal: dict = Depends(require_platform_admin)):
    t = db.get_tenant(tenant_id)
    if not t:
        err("not_found", "企业不存在", 404)
    fields = body.model_dump(exclude_none=True)
    if "status" in fields and fields["status"] not in db.VALID_TENANT_STATUS:
        err("invalid_argument", "status 只能是 active 或 suspended")
    if "seats" in fields and fields["seats"] < 1:
        err("invalid_argument", "seats 必须大于等于 1")
    db.update_tenant(tenant_id, fields)
    revoked = 0
    if fields.get("status") == "suspended":
        revoked = db.delete_auth_sessions_by_tenant(tenant_id)
    audit(principal, "update_tenant", "tenant", tenant_id, detail=str(fields),
          ip=request.client.host if request.client else None)
    return ok(_tenant_detail(db.get_tenant(tenant_id)))


@router.post("/tenants/{tenant_id}/suspend")
async def suspend_tenant(tenant_id: str, request: Request,
                         principal: dict = Depends(require_platform_admin)):
    t = db.get_tenant(tenant_id)
    if not t:
        err("not_found", "企业不存在", 404)
    db.update_tenant(tenant_id, {"status": "suspended"})
    revoked = db.delete_auth_sessions_by_tenant(tenant_id)
    audit(principal, "suspend_tenant", "tenant", tenant_id,
          detail=f"revoked_sessions={revoked}",
          ip=request.client.host if request.client else None)
    return ok(_tenant_detail(db.get_tenant(tenant_id)))


@router.post("/tenants/{tenant_id}/resume")
async def resume_tenant(tenant_id: str, request: Request,
                        principal: dict = Depends(require_platform_admin)):
    t = db.get_tenant(tenant_id)
    if not t:
        err("not_found", "企业不存在", 404)
    db.update_tenant(tenant_id, {"status": "active"})
    audit(principal, "resume_tenant", "tenant", tenant_id,
          ip=request.client.host if request.client else None)
    return ok(_tenant_detail(db.get_tenant(tenant_id)))


@router.get("/tenants/{tenant_id}/members")
async def tenant_members(tenant_id: str, principal: dict = Depends(require_platform_read)):
    if not db.get_tenant(tenant_id):
        err("not_found", "企业不存在", 404)
    members = [{k: v for k, v in u.items() if k != "password_hash"}
               for u in db.list_tenant_users(tenant_id)]
    return ok(members)


@router.get("/tenants/{tenant_id}/usage")
async def tenant_usage(tenant_id: str, range: str = Query("30d"),
                       principal: dict = Depends(require_platform_read)):
    if not db.get_tenant(tenant_id):
        err("not_found", "企业不存在", 404)
    days = 7 if range == "7d" else 30
    return ok({"range": range, **db.tenant_task_stats(tenant_id, days)})


# ---------------- 部门（平台侧） ----------------

class DeptIn(BaseModel):
    name: str
    parent_id: Optional[str] = None
    tenant_id: str


class DeptPatch(BaseModel):
    name: Optional[str] = None
    parent_id: Optional[str] = None


@router.get("/departments")
async def list_departments(tenant_id: Optional[str] = None,
                           principal: dict = Depends(require_platform_read)):
    return ok(db.admin_list_departments(tenant_id))


@router.post("/departments")
async def create_department(body: DeptIn, request: Request,
                             principal: dict = Depends(require_platform_admin)):
    name = (body.name or "").strip()
    if not name:
        err("invalid_argument", "部门名称不能为空")
    if not db.get_tenant(body.tenant_id):
        err("not_found", "所属企业不存在", 404)
    dept = db.admin_create_department(name, body.parent_id, body.tenant_id)
    audit(principal, "create_department", "department", dept["id"], detail=name,
          ip=request.client.host if request.client else None)
    return ok(dept)


@router.patch("/departments/{dept_id}")
async def patch_department(dept_id: str, body: DeptPatch, request: Request,
                            principal: dict = Depends(require_platform_admin)):
    dept = db.get_dept(dept_id)
    if not dept:
        err("not_found", "部门不存在", 404)
    fields = body.model_dump(exclude_none=True)
    with db.conn() as c:
        sets = []
        params = []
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
                            principal: dict = Depends(require_platform_admin)):
    dept = db.get_dept(dept_id)
    if not dept:
        err("not_found", "部门不存在", 404)
    db.admin_delete_department(dept_id)
    audit(principal, "delete_department", "department", dept_id,
          ip=request.client.host if request.client else None)
    return ok({"deleted": dept_id})


# ---------------- 用户（平台侧） ----------------

class UserIn(BaseModel):
    account: str
    display_name: str
    password: str
    role: str = "member"
    tenant_id: Optional[str] = None


class UserPatch(BaseModel):
    display_name: Optional[str] = None
    role: Optional[str] = None
    status: Optional[str] = None
    tenant_id: Optional[str] = None


def _public_user(u: dict) -> dict:
    return {k: v for k, v in u.items() if k != "password_hash"}


def _is_last_active_platform_admin(u: dict) -> bool:
    """u 是否为最后一个启用中的平台管理员（软删/已停用账号不算数）。"""
    if (u.get("role") != "platform_admin" or u.get("status") != "active"
            or u.get("deleted_at")):
        return False
    return db.count_active_platform_admins(exclude_user_id=u["user_id"]) == 0


def _client_ip(request: Request) -> Optional[str]:
    return request.client.host if request.client else None


@router.get("/users")
async def list_users(
    principal: dict = Depends(require_platform_read),
    type: Optional[str] = Query(None),
    tenant_id: Optional[str] = None,
    role: Optional[str] = None,
    status: Optional[str] = None,
    q: Optional[str] = None,
    inactive: Optional[bool] = None,
    page: int = 1, size: int = 20,
):
    rows = db.admin_list_users(type=type, tenant_id=tenant_id, role=role,
                              status=status, q=q, inactive=inactive)
    rows = [_public_user(u) for u in rows]
    return ok(_paginate(rows, page, size))


@router.post("/users")
async def create_user(body: UserIn, request: Request,
                      principal: dict = Depends(require_platform_admin)):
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
    if role not in db.VALID_ADMIN_ROLE:
        err("invalid_argument", "role 非法")
    tenant_id = body.tenant_id
    if role == "platform_admin":
        tenant_id = None
    elif not tenant_id:
        err("invalid_argument", "非平台账号必须归属企业")
    else:
        tenant = db.get_tenant(tenant_id)
        if not tenant:
            err("not_found", "所属企业不存在", 404)
        active = db.count_tenant_active_users(tenant_id)
        if active >= tenant["seats"]:
            err("seat_limit", "成员数已达到企业席位上限", 409)
    display_name = (body.display_name or account).strip()
    u = db.admin_create_user(account, display_name, _hash_password(pwd), role, tenant_id)
    audit(principal, "create_user", "user", account, detail=f"role={role}",
          ip=request.client.host if request.client else None)
    return ok(_public_user(u))


@router.get("/users/{user_id}")
async def get_user(user_id: str, principal: dict = Depends(require_platform_read)):
    u = db.admin_get_user(user_id)
    if not u:
        err("not_found", "用户不存在", 404)
    devices = db.list_devices(user_id)
    sessions = _recent_sessions(user_id)
    recent_audit = db.list_audit(user_id=user_id)[:10]
    data = _public_user(u)
    data["devices"] = devices
    data["recent_sessions"] = sessions
    data["audit"] = recent_audit
    return ok(data)


@router.get("/users/{user_id}/devices")
async def get_user_devices(user_id: str, principal: dict = Depends(require_platform_read)):
    if not db.admin_get_user(user_id):
        err("not_found", "用户不存在", 404)
    return ok({"devices": _user_devices(user_id)})


@router.get("/users/{user_id}/sessions")
async def get_user_sessions(user_id: str, principal: dict = Depends(require_platform_read)):
    if not db.admin_get_user(user_id):
        err("not_found", "用户不存在", 404)
    return ok({"sessions": _user_sessions(user_id)})


@router.get("/users/{user_id}/audit")
async def get_user_audit(user_id: str, principal: dict = Depends(require_platform_read)):
    if not db.admin_get_user(user_id):
        err("not_found", "用户不存在", 404)
    return ok({"logs": _user_audit_logs(user_id)})


@router.patch("/users/{user_id}")
async def patch_user(user_id: str, body: UserPatch, request: Request,
                     principal: dict = Depends(require_platform_admin)):
    u = db.admin_get_user(user_id)
    if not u:
        err("not_found", "用户不存在", 404)
    if u.get("deleted_at"):
        err("user_deleted", "用户已删除，不可修改", 400)
    fields = body.model_dump(exclude_none=True)
    if not fields:
        err("invalid_argument", "没有可更新字段", 400)
    if "role" in fields and fields["role"] not in db.VALID_ADMIN_ROLE:
        err("invalid_argument", "role 非法")
    if "status" in fields and fields["status"] not in db.VALID_USER_STATUS:
        err("invalid_argument", "status 只能是 active 或 disabled")
    new_role = fields.get("role", u.get("role"))
    new_status = fields.get("status", u.get("status"))
    if new_status == "disabled" and user_id == principal["user_id"]:
        err("invalid_argument", "不能停用当前登录账号", 400)
    if _is_last_active_platform_admin(u) and (new_role != "platform_admin" or new_status != "active"):
        err("invalid_argument", "不能取消最后一个平台管理员", 400)
    if new_role == "platform_admin":
        # 平台管理员不归属任何企业
        fields["tenant_id"] = None
        new_tenant = None
    else:
        new_tenant = fields.get("tenant_id", u.get("tenant_id"))
        if not new_tenant:
            err("invalid_argument", "非平台账号必须归属企业", 400)
        if "tenant_id" in fields:
            target = db.get_tenant(new_tenant)
            if not target:
                err("not_found", "目标企业不存在", 404)
            if new_tenant != u.get("tenant_id") and db.count_tenant_active_users(new_tenant) >= target["seats"]:
                err("seat_limit", "成员数已达到企业席位上限", 409)
    if ("status" in fields and new_status == "active" and u.get("status") == "disabled"
            and new_tenant):
        tenant = db.get_tenant(new_tenant)
        if tenant and db.count_tenant_active_users(new_tenant) >= tenant["seats"]:
            err("seat_limit", "成员数已达到企业席位上限", 409)
    revoked = 0
    db.admin_update_user(user_id, fields)
    if "status" in fields and new_status == "disabled":
        # 禁用立即吊销该用户全部登录会话，旧 token 随即 401
        revoked = db.delete_auth_sessions(user_id, None)
    # 租户/角色/状态变化会改变席位占用量
    touched_tenants = {x for x in (u.get("tenant_id"), new_tenant) if x}
    for tid in touched_tenants:
        db.recompute_seats(tid)
    detail = str(fields)
    if "status" in fields and new_status == "disabled":
        detail += f"; revoked_sessions={revoked}"
    audit(principal, "update_user", "user", user_id, detail=detail, ip=_client_ip(request))
    return ok(_public_user(db.admin_get_user(user_id)))


async def _change_status(user_id: str, new_status: str, action: str,
                         principal: dict, request: Request):
    u = db.admin_get_user(user_id)
    if not u:
        err("not_found", "用户不存在", 404)
    if u.get("deleted_at"):
        err("user_deleted", "用户已删除，不可恢复", 400)
    revoked = 0
    if new_status == "disabled":
        if u.get("status") == "disabled":
            data = _public_user(u)
            data["revoked_sessions"] = 0
            return ok(data)
        if user_id == principal["user_id"]:
            err("invalid_argument", "不能停用当前登录账号", 400)
        if _is_last_active_platform_admin(u):
            err("invalid_argument", "不能停用最后一个平台管理员", 400)
    else:
        if u.get("status") == "active":
            data = _public_user(u)
            data["revoked_sessions"] = 0
            return ok(data)
        if u.get("tenant_id"):
            tenant = db.get_tenant(u["tenant_id"])
            if tenant and db.count_tenant_active_users(u["tenant_id"]) >= tenant["seats"]:
                err("seat_limit", "成员数已达到企业席位上限", 409)
    db.admin_update_user(user_id, {"status": new_status})
    if new_status == "disabled":
        revoked = db.delete_auth_sessions(user_id, None)
    if u.get("tenant_id"):
        db.recompute_seats(u["tenant_id"])
    audit(principal, action, "user", user_id,
          detail=f"status={new_status}; revoked_sessions={revoked}", ip=_client_ip(request))
    data = _public_user(db.admin_get_user(user_id))
    data["revoked_sessions"] = revoked
    return ok(data)


@router.post("/users/{user_id}/disable")
async def disable_user(user_id: str, request: Request,
                       principal: dict = Depends(require_platform_admin)):
    return await _change_status(user_id, "disabled", "disable_user", principal, request)


@router.post("/users/{user_id}/enable")
async def enable_user(user_id: str, request: Request,
                      principal: dict = Depends(require_platform_admin)):
    return await _change_status(user_id, "active", "enable_user", principal, request)


@router.post("/users/{user_id}/reset-password")
async def reset_password(user_id: str, request: Request,
                         principal: dict = Depends(require_platform_admin)):
    u = db.admin_get_user(user_id)
    if not u:
        err("not_found", "用户不存在", 404)
    if u.get("deleted_at"):
        err("user_deleted", "用户已删除，不可重置密码", 400)
    alphabet = _LETTERS + _DIGITS
    temp = "".join(secrets.choice(alphabet) for _ in range(10)) + "a1"
    db.admin_set_password_hash(user_id, _hash_password(temp))
    revoked = db.delete_auth_sessions(user_id, None)
    audit(principal, "reset_password", "user", user_id,
          detail=f"revoked_sessions={revoked}", ip=_client_ip(request))
    return ok({"user_id": user_id, "temp_password": temp, "must_change_pwd": True,
               "revoked_sessions": revoked})


@router.delete("/users/{user_id}")
async def delete_user(user_id: str, request: Request,
                      principal: dict = Depends(require_platform_admin)):
    u = db.admin_get_user(user_id)
    if not u:
        err("not_found", "用户不存在", 404)
    if u.get("deleted_at"):
        err("invalid_argument", "用户已删除", 400)
    if user_id == principal["user_id"]:
        err("invalid_argument", "不能删除当前登录账号", 400)
    if _is_last_active_platform_admin(u):
        err("invalid_argument", "不能删除最后一个平台管理员", 400)
    db.admin_soft_delete_user(user_id, principal["user_id"])
    revoked = db.delete_auth_sessions(user_id, None)
    if u.get("tenant_id"):
        db.recompute_seats(u["tenant_id"])
    deleted = db.admin_get_user(user_id) or u
    audit(principal, "delete_user", "user", user_id,
          detail=f"soft_delete; tenant_id={u.get('tenant_id')}; revoked_sessions={revoked}",
          ip=_client_ip(request))
    return ok({"deleted": user_id, "deleted_at": deleted.get("deleted_at"),
               "revoked_sessions": revoked})


@router.post("/users/{user_id}/transfer")
async def transfer_user(user_id: str, body: dict, request: Request,
                        principal: dict = Depends(require_platform_admin)):
    u = db.admin_get_user(user_id)
    if not u:
        err("not_found", "用户不存在", 404)
    if u.get("deleted_at"):
        err("user_deleted", "用户已删除，不可转移", 400)
    if u.get("role") == "platform_admin":
        err("invalid_argument", "平台管理员不归属企业", 400)
    target_id = (body or {}).get("target_tenant_id")
    target = db.get_tenant(target_id) if target_id else None
    if not target:
        err("not_found", "目标企业不存在", 404)
    active = db.count_tenant_active_users(target_id)
    if active >= target["seats"]:
        err("seat_limit", "目标企业席位已满", 409)
    old = u.get("tenant_id")
    db.transfer_user(user_id, target_id)
    audit(principal, "transfer_user", "user", user_id, detail=f"{old} -> {target_id}",
          ip=request.client.host if request.client else None)
    return ok(_public_user(db.admin_get_user(user_id)))


# ---------------- 概览 ----------------

@router.get("/overview")
async def overview(principal: dict = Depends(require_platform_read)):
    return ok(db.admin_overview())


@router.get("/stats")
async def stats(principal: dict = Depends(require_platform_read)):
    data = db.admin_stats()
    data["online_devices"] = sum(1 for did in db.all_device_ids() if hub.is_online(did))
    # 现有 admin 接口统一 {ok,data,error}；前端 adminStats() 未走 unwrapData，
    # 这里保留 ok/data 封装的同时顶层镜像四个字段，兼容当前控制台直接读取。
    return {**ok(data), **data}


def _human_bytes(n: Optional[int]) -> str:
    n = int(n or 0)
    if n < 1024:
        return f"{n} B"
    if n < 1024 * 1024:
        return f"{n / 1024:.1f} KB"
    if n < 1024 * 1024 * 1024:
        return f"{n / 1024 / 1024:.1f} MB"
    return f"{n / 1024 / 1024 / 1024:.2f} GB"


@router.get("/dashboard")
async def dashboard(
    days: int = Query(7),
    principal: dict = Depends(require_platform_read),
):
    """平台整体数据大盘聚合接口（只读、平台角色可访问）。

    单次聚合返回 KPI、分布、近 N 天趋势、Token 按模型分布与近期审计/任务/会话动态，
    所有数字均直接来自 SQLite 现有表，不做估算；时间按北京时间自然日（substr 前 10 位）。
    """
    days = max(7, min(30, int(days or 7)))
    date_keys = [db.local_date(-i) for i in range(days - 1, -1, -1)]
    start_day = date_keys[0]
    today = db.local_date(0)
    month_prefix = today[:7]
    since24 = db.local_dt_cutoff(24 * 3600)

    with db.conn() as c:
        # ---- 租户 ----
        tenant_rows = [dict(r) for r in c.execute(
            "SELECT type, status, COUNT(*) AS n,"
            " COALESCE(SUM(seats),0) AS seats, COALESCE(SUM(used_seats),0) AS used_seats"
            " FROM tenants GROUP BY type, status"
        ).fetchall()]
        tenants_by_type: dict[str, dict] = {}
        tenants_by_status: dict[str, int] = {}
        seats_total = seats_used = tenants_total = 0
        for r in tenant_rows:
            n = int(r["n"] or 0)
            tenants_total += n
            seats_total += int(r["seats"] or 0)
            seats_used += int(r["used_seats"] or 0)
            typ = r["type"] or "unknown"
            item = tenants_by_type.setdefault(typ, {"key": typ, "count": 0, "seats": 0, "used_seats": 0})
            item["count"] += n
            item["seats"] += int(r["seats"] or 0)
            item["used_seats"] += int(r["used_seats"] or 0)
            st = r["status"] or "unknown"
            tenants_by_status[st] = tenants_by_status.get(st, 0) + n

        # ---- 用户 ----
        users_by_role = [dict(r) for r in c.execute(
            "SELECT COALESCE(NULLIF(role,''),'member') AS key, COUNT(*) AS count"
            " FROM users WHERE deleted_at IS NULL GROUP BY key ORDER BY count DESC, key"
        ).fetchall()]
        users_by_status = [dict(r) for r in c.execute(
            "SELECT COALESCE(NULLIF(status,''),'unknown') AS key, COUNT(*) AS count"
            " FROM users WHERE deleted_at IS NULL GROUP BY key ORDER BY count DESC, key"
        ).fetchall()]
        users_by_kind = [dict(r) for r in c.execute(
            "SELECT CASE"
            " WHEN COALESCE(u.role,'') LIKE 'platform_%' THEN 'platform'"
            " WHEN u.tenant_id IS NULL OR t.type='personal' THEN 'personal'"
            " ELSE 'enterprise' END AS key, COUNT(*) AS count"
            " FROM users u LEFT JOIN tenants t ON t.id=u.tenant_id"
            " WHERE u.deleted_at IS NULL GROUP BY key ORDER BY count DESC, key"
        ).fetchall()]
        inactive_users = int(c.execute(
            "SELECT COUNT(*) AS n FROM users WHERE deleted_at IS NULL AND status='active'"
            " AND (last_login_at IS NULL OR COALESCE(must_change_pwd,0)=1)"
        ).fetchone()["n"] or 0)
        personal_users = int(c.execute(
            "SELECT COUNT(*) AS n FROM users u LEFT JOIN tenants t ON t.id=u.tenant_id"
            " WHERE u.deleted_at IS NULL AND COALESCE(u.role,'') NOT LIKE 'platform_%'"
            " AND (u.tenant_id IS NULL OR t.type='personal')"
        ).fetchone()["n"] or 0)
        users_total = sum(int(r["count"] or 0) for r in users_by_role)
        users_status_map = {r["key"]: int(r["count"] or 0) for r in users_by_status}

        # ---- 设备 ----
        device_rows = [dict(r) for r in c.execute(
            "SELECT d.device_id, d.display_name, d.owner_id, u.display_name AS owner_name,"
            " d.os, d.platform, d.last_seen_at, d.created_at"
            " FROM devices d LEFT JOIN users u ON u.user_id=d.owner_id"
            " ORDER BY d.last_seen_at DESC"
        ).fetchall()]
        devices = []
        for d in device_rows:
            status = hub.status_of(d["device_id"])
            devices.append({
                "device_id": d["device_id"],
                "display_name": d.get("display_name") or d["device_id"][:8],
                "owner_id": d.get("owner_id"),
                "owner_name": d.get("owner_name") or d.get("owner_id"),
                "os": d.get("os"),
                "platform": d.get("platform"),
                "status": status,
                "last_seen_at": d.get("last_seen_at"),
            })
        devices_online = sum(1 for d in devices if d["status"] == "online")
        devices_total = len(devices)
        devices_offline = devices_total - devices_online

        # ---- 会话 / 任务 ----
        sessions_by_status = [dict(r) for r in c.execute(
            "SELECT COALESCE(NULLIF(status,''),'unknown') AS key, COUNT(*) AS count"
            " FROM sessions GROUP BY key ORDER BY count DESC, key"
        ).fetchall()]
        sessions_total = sum(int(r["count"] or 0) for r in sessions_by_status)
        sessions_status_map = {r["key"]: int(r["count"] or 0) for r in sessions_by_status}
        sessions_today = int(c.execute(
            "SELECT COUNT(*) AS n FROM sessions WHERE substr(created_at,1,10)=?", (today,)
        ).fetchone()["n"] or 0)

        tasks_by_status = [dict(r) for r in c.execute(
            "SELECT COALESCE(NULLIF(status,''),'unknown') AS key, COUNT(*) AS count"
            " FROM tasks GROUP BY key ORDER BY count DESC, key"
        ).fetchall()]
        tasks_total = sum(int(r["count"] or 0) for r in tasks_by_status)
        tasks_status_map = {r["key"]: int(r["count"] or 0) for r in tasks_by_status}
        tasks_today = int(c.execute(
            "SELECT COUNT(*) AS n FROM tasks WHERE substr(created_at,1,10)=?", (today,)
        ).fetchone()["n"] or 0)
        tasks_week = int(c.execute(
            "SELECT COUNT(*) AS n FROM tasks WHERE substr(created_at,1,10)>=? AND substr(created_at,1,10)<=?",
            (start_day, today),
        ).fetchone()["n"] or 0)
        failed_statuses = "('failed','error','timeout')"
        tasks_failed_week = int(c.execute(
            f"SELECT COUNT(*) AS n FROM tasks WHERE status IN {failed_statuses}"
            " AND substr(created_at,1,10)>=? AND substr(created_at,1,10)<=?",
            (start_day, today),
        ).fetchone()["n"] or 0)

        # ---- Token / 消息 ----
        token_row = c.execute(
            "SELECT COUNT(*) AS messages,"
            " COALESCE(SUM(COALESCE(tokens_in,0)),0) AS tokens_in,"
            " COALESCE(SUM(COALESCE(tokens_out,0)),0) AS tokens_out"
            " FROM chat_messages"
        ).fetchone()
        tokens_in_total = int(token_row["tokens_in"] or 0)
        tokens_out_total = int(token_row["tokens_out"] or 0)
        tokens_total = tokens_in_total + tokens_out_total
        month_tokens = int(c.execute(
            "SELECT COALESCE(SUM(COALESCE(tokens_in,0)+COALESCE(tokens_out,0)),0) AS n"
            " FROM chat_messages WHERE substr(created_at,1,7)=?", (month_prefix,)
        ).fetchone()["n"] or 0)
        token_by_model = [{
            "model": r["model"] or "未知",
            "messages": int(r["messages"] or 0),
            "tokens_in": int(r["tokens_in"] or 0),
            "tokens_out": int(r["tokens_out"] or 0),
            "tokens_total": int(r["tokens_in"] or 0) + int(r["tokens_out"] or 0),
        } for r in c.execute(
            "SELECT COALESCE(NULLIF(model,''),'未知') AS model, COUNT(*) AS messages,"
            " COALESCE(SUM(COALESCE(tokens_in,0)),0) AS tokens_in,"
            " COALESCE(SUM(COALESCE(tokens_out,0)),0) AS tokens_out"
            " FROM chat_messages WHERE role='assistant'"
            " GROUP BY model ORDER BY (tokens_in + tokens_out) DESC, messages DESC"
        ).fetchall()]

        session_day_rows = {r["d"]: int(r["n"] or 0) for r in c.execute(
            "SELECT substr(created_at,1,10) AS d, COUNT(*) AS n FROM sessions"
            " WHERE substr(created_at,1,10)>=? AND substr(created_at,1,10)<=? GROUP BY d",
            (start_day, today),
        ).fetchall()}
        task_day_rows = {r["d"]: dict(r) for r in c.execute(
            "SELECT substr(created_at,1,10) AS d, COUNT(*) AS n,"
            f" SUM(CASE WHEN status IN {failed_statuses} THEN 1 ELSE 0 END) AS failed"
            " FROM tasks WHERE substr(created_at,1,10)>=? AND substr(created_at,1,10)<=? GROUP BY d",
            (start_day, today),
        ).fetchall()}
        token_day_rows = {r["d"]: dict(r) for r in c.execute(
            "SELECT substr(created_at,1,10) AS d, COUNT(*) AS messages,"
            " COALESCE(SUM(COALESCE(tokens_in,0)),0) AS tokens_in,"
            " COALESCE(SUM(COALESCE(tokens_out,0)),0) AS tokens_out"
            " FROM chat_messages WHERE substr(created_at,1,10)>=? AND substr(created_at,1,10)<=? GROUP BY d",
            (start_day, today),
        ).fetchall()}

        trends = []
        for d in date_keys:
            tr = token_day_rows.get(d) or {}
            ti = int(tr.get("tokens_in") or 0)
            to = int(tr.get("tokens_out") or 0)
            td = task_day_rows.get(d) or {}
            trends.append({
                "date": d,
                "label": f"{int(d[5:7])}/{int(d[8:10])}",
                "sessions": int(session_day_rows.get(d) or 0),
                "tasks": int(td.get("n") or 0),
                "tasks_failed": int(td.get("failed") or 0),
                "messages": int(tr.get("messages") or 0),
                "tokens_in": ti,
                "tokens_out": to,
                "tokens_total": ti + to,
            })

        # ---- 资源 / 审计 ----
        data_row = c.execute(
            "SELECT COUNT(*) AS total, COALESCE(SUM(size_bytes),0) AS bytes"
            " FROM data_objects WHERE deleted_at IS NULL"
        ).fetchone()
        data_assets_total = int(data_row["total"] or 0)
        data_assets_bytes = int(data_row["bytes"] or 0)
        skills_row = c.execute(
            "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN enabled=1 THEN 1 ELSE 0 END),0) AS enabled FROM skills"
        ).fetchone()
        connectors_row = c.execute(
            "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN is_system=1 THEN 1 ELSE 0 END),0) AS system_count FROM connectors"
        ).fetchone()
        audit_total = int(c.execute("SELECT COUNT(*) AS n FROM audit_log").fetchone()["n"] or 0)
        audit_denied_24h = int(c.execute(
            "SELECT COUNT(*) AS n FROM audit_log WHERE result='denied' AND substr(ts,1,19)>=?",
            (since24[:19],),
        ).fetchone()["n"] or 0)

        recent_audit = [{
            "id": str(d["id"]),
            "ts": d["ts"],
            "actor": d.get("user_id") or "",
            "action": d.get("action") or "",
            "object_type": d.get("object_type"),
            "object_id": d.get("object_id"),
            "result": d.get("result"),
        } for d in [dict(x) for x in c.execute(
            "SELECT id, ts, user_id, action, object_type, object_id, result"
            " FROM audit_log ORDER BY id DESC LIMIT 8"
        ).fetchall()]]
        recent_tasks = [{
            "task_id": d["task_id"],
            "session_id": d.get("session_id"),
            "device_id": d.get("device_id"),
            "device_name": d.get("device_name") or d.get("device_id") or "未绑定设备",
            "instruction": d.get("instruction") or "",
            "status": d.get("status") or "",
            "created_at": d.get("created_at"),
            "owner_user_id": d.get("owner_user_id"),
        } for d in [dict(x) for x in c.execute(
            "SELECT t.task_id, t.session_id, t.device_id, t.instruction, t.status,"
            " t.created_at, t.owner_user_id, d.display_name AS device_name"
            " FROM tasks t LEFT JOIN devices d ON d.device_id=t.device_id"
            " ORDER BY t.created_at DESC LIMIT 8"
        ).fetchall()]]
        recent_sessions = [{
            "id": d["id"],
            "title": d.get("title") or "",
            "status": d.get("status") or "",
            "owner_user_id": d.get("owner_user_id"),
            "owner_name": d.get("owner_name") or d.get("owner_user_id") or "",
            "created_at": d.get("created_at"),
            "updated_at": d.get("updated_at"),
        } for d in [dict(x) for x in c.execute(
            "SELECT s.id, s.title, s.status, s.owner_user_id, s.created_at, s.updated_at,"
            " u.display_name AS owner_name"
            " FROM sessions s LEFT JOIN users u ON u.user_id=s.owner_user_id"
            " ORDER BY s.updated_at DESC LIMIT 6"
        ).fetchall()]]

    tenants_enterprise = int(tenants_by_type.get("enterprise", {}).get("count", 0))
    tenants_personal = int(tenants_by_type.get("personal", {}).get("count", 0))
    alerts = [
        {
            "key": "inactive_users", "title": "未激活用户", "count": inactive_users,
            "severity": "warn" if inactive_users else "ok", "to": "/admin/users?inactive=1",
        },
        {
            "key": "disabled_users", "title": "已停用账号", "count": int(users_status_map.get("disabled", 0)),
            "severity": "info" if users_status_map.get("disabled", 0) else "ok", "to": "/admin/users?status=disabled",
        },
        {
            "key": "offline_devices", "title": "离线设备", "count": devices_offline,
            "severity": "warn" if devices_offline else "ok", "to": "/admin/devices",
        },
        {
            "key": "failed_tasks", "title": "近周期失败任务", "count": tasks_failed_week,
            "severity": "danger" if tasks_failed_week else "ok", "to": "/admin/devices",
        },
        {
            "key": "audit_denied", "title": "近 24 小时被拒访问", "count": audit_denied_24h,
            "severity": "danger" if audit_denied_24h >= 20 else ("info" if audit_denied_24h else "ok"),
            "to": "/admin/system/audit?result=denied",
        },
    ]

    return ok({
        "generated_at": db.now_iso(),
        "today": today,
        "days": days,
        "kpis": {
            "tenants_total": tenants_total,
            "tenants_enterprise": tenants_enterprise,
            "tenants_personal": tenants_personal,
            "tenants_active": int(tenants_by_status.get("active", 0)),
            "seats_total": seats_total,
            "seats_used": seats_used,
            "users_total": users_total,
            "users_active": int(users_status_map.get("active", 0)),
            "users_disabled": int(users_status_map.get("disabled", 0)),
            "users_inactive": inactive_users,
            "personal_users": personal_users,
            "devices_total": devices_total,
            "devices_online": devices_online,
            "devices_offline": devices_offline,
            "sessions_total": sessions_total,
            "sessions_active": int(sessions_status_map.get("active", 0)),
            "sessions_archived": int(sessions_status_map.get("archived", 0)),
            "sessions_today": sessions_today,
            "tasks_total": tasks_total,
            "tasks_today": tasks_today,
            "tasks_week": tasks_week,
            "tasks_failed_week": tasks_failed_week,
            "tokens_total": tokens_total,
            "tokens_in_total": tokens_in_total,
            "tokens_out_total": tokens_out_total,
            "month_tokens": month_tokens,
            "chat_messages_total": int(token_row["messages"] or 0),
            "data_assets_total": data_assets_total,
            "data_assets_bytes": data_assets_bytes,
            "data_assets_bytes_human": _human_bytes(data_assets_bytes),
            "skills_total": int(skills_row["total"] or 0),
            "skills_enabled": int(skills_row["enabled"] or 0),
            "connectors_total": int(connectors_row["total"] or 0),
            "connectors_system": int(connectors_row["system_count"] or 0),
            "audit_total": audit_total,
            "audit_denied_24h": audit_denied_24h,
        },
        "distributions": {
            "tenants_by_type": list(tenants_by_type.values()),
            "tenants_by_status": [{"key": k, "count": v} for k, v in tenants_by_status.items()],
            "users_by_role": users_by_role,
            "users_by_status": users_by_status,
            "users_by_kind": users_by_kind,
            "sessions_by_status": sessions_by_status,
            "tasks_by_status": tasks_by_status,
        },
        "trends": trends,
        "token_by_model": token_by_model,
        "devices": devices[:20],
        "alerts": alerts,
        "recent": {
            "audit": recent_audit,
            "tasks": recent_tasks,
            "sessions": recent_sessions,
        },
    })


# ---------------- 授权单（平台侧） ----------------

class GrantIn(BaseModel):
    object_type: str
    object_id: str
    grantee_type: str
    grantee_id: str
    level: str = "read"


@router.get("/grants")
async def list_grants(principal: dict = Depends(require_platform_read)):
    return ok(db.list_grants())


@router.post("/grants")
async def create_grant(body: GrantIn, request: Request,
                       principal: dict = Depends(require_platform_admin)):
    if body.grantee_type not in db.VALID_GRANTEE_TYPE:
        err("invalid_argument", "grantee_type 非法")
    if body.level not in db.VALID_GRANT_LEVEL:
        err("invalid_argument", "level 只能是 read 或 write")
    g = db.create_grant(body.object_type, body.object_id, body.grantee_type,
                        body.grantee_id, body.level, granted_by=principal["user_id"])
    audit(principal, "create_grant", body.object_type, body.object_id,
          detail=f"grant->{body.grantee_type}:{body.grantee_id}",
          ip=request.client.host if request.client else None)
    return ok(g)


@router.delete("/grants/{grant_id}")
async def delete_grant(grant_id: str, request: Request,
                       principal: dict = Depends(require_platform_admin)):
    if not db.get_grant(grant_id):
        err("not_found", "授权单不存在", 404)
    db.delete_grant(grant_id)
    audit(principal, "delete_grant", "grant", grant_id,
          ip=request.client.host if request.client else None)
    return ok({"deleted": grant_id})


# ---------------- 审计 ----------------

@router.get("/audit")
async def list_audit(
    principal: dict = Depends(require_platform_read),
    tenant_id: Optional[str] = None,
    actor: Optional[str] = None,
    action: Optional[str] = None,
    result: Optional[str] = None,
    from_: Optional[str] = Query(None, alias="from"),
    to: Optional[str] = None,
    page: int = 1, size: int = 20,
):
    page = max(1, page)
    size = max(1, min(100, size))
    rows = db.admin_list_audit(tenant_id, actor, action, from_, to, page, size, result)
    total = db.admin_count_audit(tenant_id, actor, action, from_, to, result)
    return ok({"total": total, "page": page, "size": size, "items": rows})
