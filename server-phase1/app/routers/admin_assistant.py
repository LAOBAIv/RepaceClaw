"""管理员工作台 + 数据资产台账 + AI 助理接口（全部仅平台管理员/运维可用）。"""
from typing import Optional

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import BaseModel

from .. import admin_insights, db, wecom_plugin
from ..rbac import audit, err, ok, require_platform_admin, require_platform_read

router = APIRouter(prefix="/api/v1/admin", tags=["admin-experience"])


@router.get("/workbench")
async def admin_workbench(principal: dict = Depends(require_platform_read)):
    return ok(admin_insights.workbench())


@router.get("/data-assets")
async def admin_data_assets(
    principal: dict = Depends(require_platform_read),
    q: Optional[str] = None,
    kind: Optional[str] = None,
    visibility: Optional[str] = None,
    owner: Optional[str] = None,
    sort: str = "created_desc",
    page: int = 1,
    size: int = 20,
):
    return ok(admin_insights.list_data_assets(
        q=q, kind=kind, visibility=visibility, owner=owner,
        sort=sort, page=page, size=size,
    ))


@router.get("/catalog")
async def admin_catalog(principal: dict = Depends(require_platform_read)):
    """能力目录（只读）：内置/已安装技能 + 连接器清单，含系统级标记。"""
    tenant_id = principal.get("tenant_id") or db.DEFAULT_TENANT
    skills = []
    for s in db.list_skills(tenant_id):
        skills.append({
            "id": s["id"], "name": s.get("name") or s["id"],
            "description": s.get("description") or "", "version": s.get("version") or "",
            "source": s.get("source") or "", "enabled": bool(s.get("enabled")),
            "install_path": s.get("install_path") or "", "tenant_id": s.get("tenant_id"),
        })
    connectors = []
    try:
        builtin = await wecom_plugin.builtin_connector_entry(tenant_id, principal["user_id"])
        connectors.append({
            "id": builtin.get("id"), "name": builtin.get("name"), "kind": builtin.get("kind"),
            "status": builtin.get("status"), "desc": builtin.get("desc"),
            "built_in": True, "is_system": 0, "transport": builtin.get("transport"),
            "tool_count": builtin.get("tool_count"),
        })
    except Exception:
        pass
    for c in db.list_connectors(tenant_id, include_system=True):
        connectors.append({
            "id": c["id"], "name": c.get("name"), "kind": c.get("kind"),
            "status": c.get("status"), "desc": c.get("desc") or "",
            "built_in": False, "is_system": int(c.get("is_system") or 0),
            "transport": c.get("transport"), "version": c.get("version") or "",
        })
    return ok({
        "skills": skills,
        "connectors": connectors,
        "summary": {
            "skills_total": len(skills),
            "skills_enabled": len([s for s in skills if s["enabled"]]),
            "connectors_total": len(connectors),
            "connectors_system": len([c for c in connectors if c["is_system"]]),
        },
    })


class AssistantQueryIn(BaseModel):
    message: str


@router.post("/assistant/query")
async def assistant_query(body: AssistantQueryIn,
                          principal: dict = Depends(require_platform_read)):
    # 只读角色可做查询，但涉及写操作提案时会被 query_assistant 拦截
    data = admin_insights.query_assistant(
        principal, body.message, is_admin_write=(principal.get("role") == "platform_admin")
    )
    return ok(data)


@router.post("/assistant/confirm")
async def assistant_confirm(body: dict, request: Request,
                            principal: dict = Depends(require_platform_admin)):
    pid = str((body or {}).get("proposal_id") or (body or {}).get("token") or "").strip()
    if not pid:
        err("invalid_argument", "缺少 proposal_id", 400)
    try:
        result = admin_insights.confirm_proposal(principal, pid)
    except LookupError as exc:
        err("not_found", "待确认操作不存在" if str(exc) == "proposal_not_found" else "目标用户不存在", 404)
    except PermissionError:
        err("forbidden", "不能确认其他管理员发起的操作", 403)
    except ValueError as exc:
        code = str(exc)
        msg = {
            "proposal_expired": "确认已过期，请重新发起",
            "cannot_disable_self": "不能停用当前登录账号",
            "last_platform_admin": "不能停用最后一个平台管理员",
            "seat_limit": "目标企业席位已满，无法启用",
            "action_not_whitelisted": "该操作不在白名单内",
        }.get(code, "该操作已处理或不可执行：" + code)
        err("invalid_argument", msg, 400)
    action = result.get("action")
    is_disable = action in ("disable_user", "bulk_disable_users")
    obj_id = result.get("user_id")
    if action in ("bulk_disable_users", "bulk_enable_users"):
        obj_id = "bulk:" + ",".join(result.get("user_ids", []))[:120]
    audit(principal, "disable_user" if is_disable else "enable_user", "user",
          obj_id,
          detail=(f"via=admin_assistant; proposal={pid}; action={action}; status={result.get('status')}; "
                  f"affected={result.get('affected', 1)}; revoked_sessions={result.get('revoked_sessions', 0)}"),
          ip=request.client.host if request.client else None)
    return ok(result)


@router.post("/assistant/cancel")
async def assistant_cancel(body: dict, principal: dict = Depends(require_platform_admin)):
    pid = str((body or {}).get("proposal_id") or (body or {}).get("token") or "").strip()
    if not pid:
        err("invalid_argument", "缺少 proposal_id", 400)
    try:
        return ok(admin_insights.cancel_proposal(principal, pid))
    except LookupError:
        err("not_found", "待确认操作不存在", 404)
    except PermissionError:
        err("forbidden", "不能取消其他管理员发起的操作", 403)


@router.get("/assistant/export")
async def assistant_export(report: str = Query("inactive_users"),
                           principal: dict = Depends(require_platform_read)):
    if report != "inactive_users":
        err("invalid_argument", "仅支持导出 inactive_users 报表", 400)
    csv_text = admin_insights.export_inactive_users_csv()
    from datetime import datetime, timedelta, timezone
    day = datetime.now(timezone(timedelta(hours=8))).strftime("%Y%m%d")
    return Response(
        content=csv_text.encode("utf-8"),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="inactive_users_{day}.csv"'},
    )
