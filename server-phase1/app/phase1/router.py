"""Phase 1 minimal runtime/control-plane routes.

WP1 scope: provider registry, device registration/approval, task/lease/event/approval state
machine. No browser execution, no device WebSocket runtime loop, no switch-enable endpoint.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
from typing import Any, Optional

from fastapi import APIRouter, Body, Depends, Header, HTTPException, Request, status
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from .. import config, db
from ..security import current_principal, verify_device_token
from . import key_protection, providers, store, ws
from .canonical import ContractError, canonical_bytes

router = APIRouter(prefix="/api/v1", tags=["phase1-runtime"])
_bearer = HTTPBearer(auto_error=False)
_SSE_EVENT_TYPE_RE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")


def _ok(data: Any, status_code: int = 200) -> JSONResponse:
    return JSONResponse(status_code=status_code, content={"ok": True, "data": data, "error": None})


def _http(exc: store.RuntimeErrorCode) -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail={"code": exc.code, "message": exc.message})


def _guard(fn):
    try:
        return _ok(fn())
    except store.RuntimeErrorCode as exc:
        raise _http(exc)


async def _device_auth(cred: Optional[HTTPAuthorizationCredentials] = Depends(_bearer)) -> dict:
    if cred is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, detail={"code": "missing_token", "message": "missing device token"})
    payload = verify_device_token(cred.credentials)
    device_id = payload.get("sub")
    if not device_id:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, detail={"code": "invalid_device_token", "message": "no device id"})
    dev = store.get_device(device_id)
    if not dev:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, detail={"code": "device_not_found", "message": "device not found"})
    if dev.get("disabled_at"):
        raise HTTPException(status.HTTP_403_FORBIDDEN, detail={"code": "device_disabled", "message": "device disabled"})
    jti = payload.get("jti")
    if not jti or not isinstance(jti, str):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, detail={"code": "token_revoked", "message": "device token revoked or rotated"})
    state, _row = store.check_device_token(device_id, jti, None)
    # P2-01: ordinary device REST accepts only the current jti; pending refresh jti is
    # reserved for the WS handshake / refresh association.
    if state != "ok_current":
        if state == "ok_pending":
            raise HTTPException(status.HTTP_401_UNAUTHORIZED,
                                detail={"code": "token_pending", "message": "pending refresh token is only valid on WS handshake"})
        if state == "token_expired":
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, detail={"code": "token_expired", "message": "device token expired"})
        if state == "token_rotated":
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, detail={"code": "token_rotated", "message": "device token rotated"})
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, detail={"code": "token_revoked", "message": "device token revoked or rotated"})
    return dev


# ---------------- providers & status ----------------

@router.get("/executor-providers")
async def executor_providers(principal: dict = Depends(current_principal)):
    return _ok({"providers": providers.list_providers(principal)})


@router.put("/admin/runtime/tenants/{tenant_id}/approval-policy")
async def set_approval_policy(tenant_id: str, request: Request, body: dict = Body(...),
                              principal: dict = Depends(current_principal)):
    """P1-06: tenant self-approval policy (tenant_admin own tenant / platform_admin)."""
    if body.get("confirm") is not True:
        raise HTTPException(status.HTTP_400_BAD_REQUEST,
                            detail={"code": "confirmation_required", "message": "confirm:true required"})
    mode = body.get("self_approval_mode") or body.get("mode")
    reason = str(body.get("reason") or "")[:400]
    p = dict(principal)
    try:
        p["ip"] = request.client.host if request.client else None
    except Exception:
        p["ip"] = None
    return _guard(lambda: store.set_tenant_self_approval_mode(p, tenant_id, mode, reason))


@router.get("/runtime/status")
async def runtime_status(principal: dict = Depends(current_principal)):
    tenant_id = principal.get("tenant_id")
    # P2-07: report the real negotiated protocol epoch from device registry (not a constant).
    with db.conn() as c:
        row = c.execute("SELECT COALESCE(MAX(protocol_epoch), 2) AS ep FROM devices").fetchone()
    epoch = int(row["ep"]) if row and row["ep"] is not None else 2
    return _ok({
        "runtime_enabled": store.runtime_enabled(tenant_id),
        "server_executor_enabled": False,
        "server_executor_hard_disabled": True,
        "protocol_epoch": epoch,
        "protocol_version": 2,
        "phase": "phase1_g1_control_plane_only",
        "deploy_switch_default": "off",
    })


# ---------------- devices ----------------

@router.post("/runtime/devices/register")
async def register_device(body: dict = Body(...), principal: dict = Depends(current_principal)):
    def run():
        dev, token = store.register_device(principal, body)
        # Re-registration revokes old tokens; close any live old-token WS with 4403.
        ws.force_close_device(dev["device_id"], code=4403, reason="device_reregistered")
        # device_token never returned in query; response over authenticated HTTPS channel only
        return {"device": dev, "device_token": token, "token_type": "bearer"}
    return _guard(run)


@router.get("/runtime/devices")
async def list_devices(principal: dict = Depends(current_principal)):
    return _guard(lambda: {"devices": store.list_runtime_devices(principal)})


@router.post("/runtime/devices/{device_id}/approve")
async def approve_device(device_id: str, principal: dict = Depends(current_principal)):
    return _guard(lambda: {"device": store.approve_device(principal, device_id)})


@router.post("/runtime/devices/{device_id}/disable")
async def disable_device(device_id: str, body: dict = Body(default={}), principal: dict = Depends(current_principal)):
    reason = str(body.get("reason") or "user_disabled")[:200]
    def run():
        dev = store.disable_device(principal, device_id, reason=reason)
        ws.force_close_device(device_id, code=4403, reason="device_disabled")
        return {"device": dev, "closed_connection": True}
    return _guard(run)


@router.post("/runtime/devices/{device_id}/tokens/revoke")
async def revoke_tokens(device_id: str, principal: dict = Depends(current_principal)):
    def run():
        dev = store.get_device(device_id)
        if not dev:
            raise store.RuntimeErrorCode(404, "device_not_found")
        if principal.get("role") != "platform_admin" and dev["owner_id"] != principal["user_id"]:
            raise store.RuntimeErrorCode(403, "forbidden")
        n = store.revoke_device_tokens(device_id)
        ws.force_close_device(device_id, code=4403, reason="token_revoked")
        return {"device_id": device_id, "revoked": n}
    return _guard(run)


@router.post("/runtime/devices/{device_id}/heartbeat")
async def heartbeat(device_id: str, body: dict = Body(default={}), dev: dict = Depends(_device_auth)):
    if dev["device_id"] != device_id:
        raise HTTPException(status.HTTP_403_FORBIDDEN, detail={"code": "device_mismatch", "message": "token device mismatch"})
    return _guard(lambda: {"device": store.heartbeat_device(device_id, body.get("boot_id"))})


@router.post("/runtime/devices/{device_id}/ws-ticket")
async def ws_ticket(device_id: str, dev: dict = Depends(_device_auth)):
    """Issue a 60s one-time ticket for `/agent-channel-v2` (header only, never URL query)."""
    if dev["device_id"] != device_id:
        raise HTTPException(status.HTTP_403_FORBIDDEN, detail={"code": "device_mismatch", "message": "token device mismatch"})
    if not dev.get("approved") or not dev.get("runtime_enabled"):
        raise HTTPException(status.HTTP_409_CONFLICT, detail={"code": "runtime_disabled", "message": "device not runtime-approved"})
    return _ok(ws.create_ws_ticket(dev))


def _require_device_owner(principal: dict, device_id: str) -> dict:
    dev = store.get_device(device_id)
    if not dev:
        raise store.RuntimeErrorCode(404, "device_not_found")
    if principal.get("role") != "platform_admin" and dev["owner_id"] != principal["user_id"]:
        raise store.RuntimeErrorCode(403, "forbidden")
    return dev


@router.post("/runtime/devices/{device_id}/tokens/refresh")
async def refresh_device_token(device_id: str, body: dict = Body(default={}),
                               principal: dict = Depends(current_principal)):
    """Owner/admin explicit refresh; token is delivered over WS only, never in HTTP body."""
    def run():
        _require_device_owner(principal, device_id)
        if not ws.device_connected(device_id):
            raise store.RuntimeErrorCode(409, "device_not_connected")
        refresh = store.create_or_get_token_refresh(device_id, force=True)
        if not refresh:
            raise store.RuntimeErrorCode(409, "refresh_unavailable")
        delivered = ws.push_token_refresh(device_id, refresh)
        if not delivered:
            raise store.RuntimeErrorCode(409, "device_not_connected")
        return {
            "device_id": device_id,
            "refresh_id": refresh["refresh_id"],
            "jti": refresh["jti"],
            "expires_at": refresh["expires_at"],
            "token_version": refresh["token_version"],
            "delivered": True,
        }
    return _guard(run)


@router.post("/runtime/devices/{device_id}/broker-keys/sync")
async def broker_keys_sync(device_id: str, body: dict = Body(default={}),
                           principal: dict = Depends(current_principal)):
    def run():
        _require_device_owner(principal, device_id)
        if not ws.device_connected(device_id):
            raise store.RuntimeErrorCode(409, "device_not_connected")
        try:
            return ws.push_broker_key_update(device_id)
        except (ValueError, key_protection.KeyProtectorUnavailable) as exc:
            raise store.RuntimeErrorCode(503, "key_bundle_unavailable") from exc
    return _guard(run)


@router.post("/runtime/devices/{device_id}/broker-keys/rotate")
async def broker_keys_rotate(device_id: str, body: dict = Body(default={}),
                             principal: dict = Depends(current_principal)):
    def run():
        _require_device_owner(principal, device_id)
        if not ws.device_connected(device_id):
            raise store.RuntimeErrorCode(409, "device_not_connected")
        try:
            return ws.push_broker_key_update(
                device_id, rotate=True, revoke_previous=bool(body.get("revoke_previous")))
        except (ValueError, key_protection.KeyProtectorUnavailable) as exc:
            raise store.RuntimeErrorCode(503, "key_bundle_unavailable") from exc
    return _guard(run)


# ---------------- tasks (user) ----------------

def _idem_hash(endpoint: str, body: dict) -> str:
    return "sha256:" + hashlib.sha256(
        b"rc-idem-v1\n" + canonical_bytes({"endpoint": endpoint, "body": body})
    ).hexdigest()


@router.post("/runtime/tasks")
async def create_task(
    body: dict = Body(...),
    principal: dict = Depends(current_principal),
    idempotency_key: Optional[str] = Header(default=None, alias="Idempotency-Key"),
):
    endpoint = "POST /api/v1/runtime/tasks"
    tenant_id = principal.get("tenant_id") or config.DEFAULT_TENANT
    if idempotency_key is not None and (not idempotency_key or len(idempotency_key) > 128):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail={"code": "invalid_idempotency_key", "message": "bad key"})
    try:
        req_hash = _idem_hash(endpoint, body)
    except ContractError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, detail={"code": exc.code, "message": exc.message})
    if idempotency_key:
        try:
            cached = store.idem_claim(tenant_id, principal["user_id"], endpoint, idempotency_key, req_hash)
        except store.RuntimeErrorCode as exc:
            raise _http(exc)
        if cached:
            return JSONResponse(status_code=cached["status"], content=cached["body"])
    try:
        task = store.create_runtime_task(principal, body)
    except store.RuntimeErrorCode as exc:
        if idempotency_key:
            try:
                store.idem_release_claim(tenant_id, principal["user_id"], endpoint, idempotency_key, req_hash)
            except Exception:
                pass
        raise _http(exc)
    except Exception:
        if idempotency_key:
            try:
                store.idem_release_claim(tenant_id, principal["user_id"], endpoint, idempotency_key, req_hash)
            except Exception:
                pass
        raise
    payload = {"ok": True, "data": task, "error": None}
    if idempotency_key:
        store.idem_put(tenant_id, principal["user_id"], endpoint, idempotency_key, req_hash,
                       200, payload, task_id=task["task_id"])
    return JSONResponse(status_code=200, content=payload)


@router.get("/runtime/tasks/{task_id}")
async def get_task(task_id: str, principal: dict = Depends(current_principal)):
    return _guard(lambda: store.get_runtime_task(principal, task_id))


@router.post("/runtime/tasks/{task_id}/cancel")
async def cancel_task(task_id: str, body: dict = Body(default={}), principal: dict = Depends(current_principal)):
    try:
        task = store.cancel_runtime_task(principal, task_id, str(body.get("reason") or "user_canceled")[:200])
    except store.RuntimeErrorCode as exc:
        raise _http(exc)
    if task.get("status") == "canceling":
        ws.push_runtime_cancel(task, reason=task.get("cancel_reason") or "user_canceled")
    return _ok(task)


@router.get("/runtime/tasks/{task_id}/events")
async def task_events(task_id: str, request: Request, after: Optional[str] = None,
                      since_seq: Optional[str] = None, principal: dict = Depends(current_principal)):
    """SSE projection: `id:` is always task_seq; replay is strictly task_seq > cursor.

    Cursor precedence/validation (v2.1/v2.2):
    - `Last-Event-ID` and `?since_seq=` both present and different -> 400 since_seq_conflict;
    - invalid or negative values normalize to 0; `after` remains a legacy alias.
    - Repeated reads after `done` are idempotent and close immediately (empty when caught up).
    """
    def _parse_cursor(raw: Optional[str]) -> int:
        if raw is None:
            return 0
        try:
            val = int(str(raw).strip())
        except (TypeError, ValueError):
            return 0
        return 0 if val < 0 else val

    try:
        store.get_runtime_task(principal, task_id)
    except store.RuntimeErrorCode as exc:
        raise _http(exc)
    last_event_id = request.headers.get("last-event-id")
    header_cursor = _parse_cursor(last_event_id.rsplit(":", 1)[-1]) if last_event_id is not None else None
    since_cursor = _parse_cursor(since_seq) if since_seq is not None else None
    if header_cursor is not None and since_cursor is not None and header_cursor != since_cursor:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail={
            "code": "since_seq_conflict", "message": "Last-Event-ID and since_seq differ"})
    if since_cursor is not None:
        cursor = since_cursor
    elif header_cursor is not None:
        cursor = header_cursor
    else:
        cursor = _parse_cursor(after)

    async def gen():
        nonlocal cursor
        idle = 0.0
        while True:
            store.sweep_leases()
            events = store.list_runtime_events(task_id, after_seq=cursor)
            terminal = False
            for ev in events:
                cursor = int(ev["task_seq"])
                data = {
                    "event_id": ev["event_id"],
                    "task_id": ev["task_id"],
                    "task_seq": ev["task_seq"],
                    "event_type": ev["event_type"],
                    "payload": ev["payload"],
                    "created_at": ev["created_at"],
                }
                # P1-01 defense-in-depth: never write raw/control chars into SSE `event:` line.
                et = ev["event_type"]
                if not isinstance(et, str) or not _SSE_EVENT_TYPE_RE.fullmatch(et):
                    et = "message"
                yield f"id: {cursor}\nevent: {et}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"
                if ev["event_type"] == "done":
                    terminal = True
            if terminal:
                break
            task = db.get_task(task_id)
            if task and task.get("status") in store.TERMINAL_STATUSES:
                # terminal without a done event should not happen, but never hang the stream
                break
            await asyncio.sleep(0.2)
            idle += 0.2
            if idle >= 15.0:
                idle = 0.0
                yield ": ping\n\n"

    return StreamingResponse(gen(), media_type="text/event-stream", headers={
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
    })


# ---------------- leases (device) ----------------

@router.post("/runtime/devices/{device_id}/leases")
async def acquire_lease(device_id: str, body: dict = Body(...), dev: dict = Depends(_device_auth)):
    if dev["device_id"] != device_id:
        raise HTTPException(status.HTTP_403_FORBIDDEN, detail={"code": "device_mismatch", "message": "token device mismatch"})
    try:
        lease = store.acquire_lease(device_id, body)
    except store.RuntimeErrorCode as exc:
        raise _http(exc)
    ws.push_lease_grant(device_id, lease)
    return _ok(lease)


@router.get("/runtime/leases/{lease_id}")
async def get_lease(lease_id: str, principal: dict = Depends(current_principal)):
    def run():
        lease = store.get_lease(lease_id)
        if not lease:
            raise store.RuntimeErrorCode(404, "lease_not_found")
        task = db.get_task(lease["task_id"])
        if not task:
            raise store.RuntimeErrorCode(404, "task_not_found")
        if not store._task_owned(principal, task):
            raise store.RuntimeErrorCode(403, "forbidden")
        return lease
    return _guard(run)


@router.post("/runtime/leases/{lease_id}/renew")
async def renew_lease(lease_id: str, dev: dict = Depends(_device_auth)):
    return _guard(lambda: store.renew_lease(lease_id, dev["device_id"]))


# ---------------- runtime events ingest (device) ----------------

@router.post("/runtime/tasks/{task_id}/events")
async def report_event(task_id: str, body: dict = Body(...), dev: dict = Depends(_device_auth)):
    return _guard(lambda: store.report_event(dev["device_id"], task_id, body))


# ---------------- approvals ----------------

@router.post("/runtime/devices/{device_id}/approval-requests")
async def create_approval_request(device_id: str, body: dict = Body(...), dev: dict = Depends(_device_auth)):
    if dev["device_id"] != device_id:
        raise HTTPException(status.HTTP_403_FORBIDDEN, detail={"code": "device_mismatch", "message": "token device mismatch"})
    return _guard(lambda: store.create_approval_request(device_id, body))


@router.get("/runtime/approvals/{approval_id}")
async def get_approval(approval_id: str, principal: dict = Depends(current_principal)):
    def run():
        ap = store.get_approval(approval_id)
        if not ap:
            raise store.RuntimeErrorCode(404, "approval_not_found")
        task = db.get_task(ap["task_id"])
        if not task:
            raise store.RuntimeErrorCode(404, "task_not_found")
        if not store._task_owned(principal, task):
            raise store.RuntimeErrorCode(403, "forbidden")
        return ap
    return _guard(run)


@router.post("/runtime/approvals/{approval_id}/decision")
async def decide_approval(approval_id: str, request: Request, body: dict = Body(...),
                          principal: dict = Depends(current_principal)):
    decision = body.get("decision")
    # P2-06: propagate approver IP into security audit without trusting client headers.
    p = dict(principal)
    try:
        p["ip"] = request.client.host if request.client else None
    except Exception:
        p["ip"] = None
    try:
        ap, grant = store.decide_approval_with_grant(p, approval_id, decision)
    except store.RuntimeErrorCode as exc:
        raise _http(exc)
    except key_protection.KeyProtectorUnavailable as exc:
        # P2-04: enrich the 503 audit with task/device/dept/step/digest/ip without leaking tokens.
        ap_row = None
        task_row = None
        try:
            ap_row = store.get_approval(approval_id)
            if ap_row:
                task_row = db.get_task(ap_row["task_id"])
        except Exception:
            pass
        store._audit("approval_key_unavailable", actor_id=principal.get("user_id"),
                     actor_role=principal.get("role"), tenant_id=principal.get("tenant_id"),
                     dept_id=(task_row or {}).get("owner_dept_id") if task_row else None,
                     ip=p.get("ip"), device_id=(task_row or {}).get("device_id") if task_row else None,
                     task_id=(task_row or {}).get("task_id") if task_row else None,
                     step_id=(ap_row or {}).get("step_id") if ap_row else None,
                     approval_id=approval_id,
                     action_digest=(ap_row or {}).get("action_digest") if ap_row else None,
                     result="error", detail={"reason": str(exc)})
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE,
                            detail={"code": "approval_key_unavailable",
                                    "message": "approval key protector unavailable"})
    task = db.get_task(ap["task_id"]) if ap else None
    if task:
        device_id = task.get("device_id")
        if decision == "allow" and grant:
            # P1-05: frames were persisted to device_outbox in the allow transaction; deliver now
            # if connected, otherwise a later hello/heartbeat takes them exactly once.
            ws.push_outbox_for_task(device_id, task["task_id"])
        elif decision == "deny":
            ws.push_approval_denied(device_id, task, ap)
    return _ok(ap)