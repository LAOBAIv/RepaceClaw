"""定时任务接口：租户/归属隔离的 CRUD 与立即执行。"""
import uuid

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from typing import Optional

from .. import acl, db
from ..device_context import device_allowed
from ..scheduler import (
    CronError,
    ScheduleRunError,
    compute_next_run,
    trigger_schedule,
    validate_cron_expr,
)
from ..security import current_principal

router = APIRouter(prefix="/api/v1/schedules", tags=["schedules"])


class ScheduleIn(BaseModel):
    title: str
    cron_expr: str
    prompt: str
    device_id: Optional[str] = None
    session_id: Optional[str] = None
    enabled: bool = True


class SchedulePatch(BaseModel):
    title: Optional[str] = None
    cron_expr: Optional[str] = None
    prompt: Optional[str] = None
    device_id: Optional[str] = None
    enabled: Optional[bool] = None


def _serialize(row: Optional[dict]) -> Optional[dict]:
    if not row:
        return None
    data = dict(row)
    data["enabled"] = bool(data.get("enabled"))
    return data


def _schedule_response(row: dict) -> dict:
    obj = _serialize(row)
    return {**obj, "schedule": obj}


def _can_access(principal: dict, schedule: Optional[dict]) -> bool:
    if not schedule:
        return False
    if acl.is_admin(principal):
        return True
    return (
        schedule.get("tenant_id") == principal.get("tenant_id")
        and schedule.get("user_id") == principal.get("user_id")
    )


def _visible_or_404(schedule_id: str, principal: dict) -> dict:
    schedule = db.get_schedule(schedule_id)
    if not schedule:
        raise HTTPException(404, "定时任务不存在")
    if not _can_access(principal, schedule):
        raise HTTPException(404, "定时任务不存在")
    return schedule


def _validate_device(principal: dict, device_id: Optional[str]) -> Optional[str]:
    value = (device_id or "").strip() or None
    if not value:
        return None
    device = db.get_device(value)
    if not device:
        raise HTTPException(404, "设备不存在")
    if not device_allowed(principal, device):
        raise HTTPException(403, "无权使用该设备")
    return value


def _validate_session(principal: dict, session_id: Optional[str]) -> Optional[str]:
    value = (session_id or "").strip() or None
    if not value:
        return None
    session = db.get_session(value)
    if not session:
        raise HTTPException(404, "会话不存在")
    acl.enforce_read(principal, session, "session")
    return value


@router.get("")
async def list_schedules(principal: dict = Depends(current_principal)):
    rows = db.list_schedules(principal)
    items = [_serialize(r) for r in rows]
    return {"schedules": items, "items": items, "total": len(items)}


@router.post("", status_code=201)
async def create_schedule(body: ScheduleIn, principal: dict = Depends(current_principal)):
    title = (body.title or "").strip()
    if not title:
        raise HTTPException(400, "title 不能为空")
    prompt = (body.prompt or "").strip()
    if not prompt:
        raise HTTPException(400, "prompt 不能为空")
    try:
        cron_expr = validate_cron_expr(body.cron_expr)
    except CronError as exc:
        raise HTTPException(400, str(exc))
    device_id = _validate_device(principal, body.device_id)
    session_id = _validate_session(principal, body.session_id)
    try:
        next_run_at = compute_next_run(cron_expr)
    except CronError as exc:
        raise HTTPException(400, str(exc))
    schedule_id = "sc_" + uuid.uuid4().hex[:20]
    row = db.create_schedule(
        schedule_id,
        tenant_id=principal.get("tenant_id") or db.DEFAULT_TENANT,
        user_id=principal["user_id"],
        title=title,
        cron_expr=cron_expr,
        prompt=prompt,
        device_id=device_id,
        session_id=session_id,
        enabled=1 if body.enabled else 0,
        next_run_at=next_run_at,
    )
    db.log_audit(
        principal.get("user_id"), principal.get("dept_id"), "create_schedule",
        "schedule", schedule_id, "allowed",
        f"title={title} cron={cron_expr} enabled={bool(body.enabled)}",
        tenant_id=principal.get("tenant_id"),
    )
    return _schedule_response(row)


@router.get("/{schedule_id}")
async def get_schedule(schedule_id: str, principal: dict = Depends(current_principal)):
    row = _visible_or_404(schedule_id, principal)
    return _schedule_response(row)


@router.patch("/{schedule_id}")
async def patch_schedule(
    schedule_id: str,
    body: SchedulePatch,
    principal: dict = Depends(current_principal),
):
    existing = _visible_or_404(schedule_id, principal)
    data = body.model_dump(exclude_unset=True) if hasattr(body, "model_dump") else {
        k: getattr(body, k) for k in (getattr(body, "__fields_set__", set()) or set())
    }
    updates: dict = {}
    if "title" in data:
        title = (data["title"] or "").strip()
        if not title:
            raise HTTPException(400, "title 不能为空")
        updates["title"] = title
    if "prompt" in data:
        prompt = (data["prompt"] or "").strip()
        if not prompt:
            raise HTTPException(400, "prompt 不能为空")
        updates["prompt"] = prompt
    if "cron_expr" in data:
        try:
            updates["cron_expr"] = validate_cron_expr(data["cron_expr"])
        except CronError as exc:
            raise HTTPException(400, str(exc))
    if "device_id" in data:
        updates["device_id"] = _validate_device(principal, data["device_id"])
    if "enabled" in data:
        if data["enabled"] is None:
            raise HTTPException(400, "enabled 必须是布尔值 true/false")
        updates["enabled"] = 1 if bool(data["enabled"]) else 0
    if "cron_expr" in updates or ("enabled" in updates and updates["enabled"]):
        target_cron = updates.get("cron_expr") or existing["cron_expr"]
        try:
            updates["next_run_at"] = compute_next_run(target_cron)
        except CronError as exc:
            raise HTTPException(400, str(exc))
    if updates:
        updates["last_error"] = None
        row = db.update_schedule(schedule_id, **updates)
    else:
        row = existing
    db.log_audit(
        principal.get("user_id"), principal.get("dept_id"), "update_schedule",
        "schedule", schedule_id, "allowed", f"fields={sorted(updates.keys())}",
        tenant_id=principal.get("tenant_id"),
    )
    return _schedule_response(row)


@router.delete("/{schedule_id}")
async def delete_schedule(schedule_id: str, principal: dict = Depends(current_principal)):
    _visible_or_404(schedule_id, principal)
    deleted = db.delete_schedule(schedule_id)
    db.log_audit(
        principal.get("user_id"), principal.get("dept_id"), "delete_schedule",
        "schedule", schedule_id, "allowed", None,
        tenant_id=principal.get("tenant_id"),
    )
    return {"id": schedule_id, "deleted": bool(deleted), "status": "deleted" if deleted else "not_found"}


@router.post("/{schedule_id}/run")
async def run_schedule(schedule_id: str, principal: dict = Depends(current_principal)):
    _visible_or_404(schedule_id, principal)
    try:
        result = await trigger_schedule(schedule_id, trigger="manual")
    except ScheduleRunError as exc:
        raise HTTPException(exc.status_code, exc.message)
    return {"ok": True, **result, "run": result}