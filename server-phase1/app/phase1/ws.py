"""Phase 1 WP2/WP3 `/agent-channel-v2` WebSocket runtime channel (G1 local/test only).

- Legacy native PC channel remains on `/agent-channel` (query token compatibility kept).
- v2 Authentication: device token via `Authorization: Bearer` (or one-time ticket via
  `Authorization: Ticket` / `X-RC-Ticket`). URL query token/ticket is rejected with HTTP 401.
- Protocol state machine: device_hello/boot_id -> hello_ack(+signed server_time attestation)
  -> heartbeat -> lease_acquire -> broker_lease_grant -> runtime_event/report_seq -> ack
  -> approval_request/decision -> broker_grant(+token) / approval_resume(no token)
  -> runtime_result dual projection (`runtime_result` + `done`) -> terminal; reconnect resume.
- WP3 additions: device_token_refresh fanout/ack, broker_key_sync/rotate downlink
  (`key_bundle`/`key_status`/`key_revocation`), periodic status push.
- No deployment, no runtime switch enable endpoint, no server-side execution.
"""
from __future__ import annotations

import asyncio
import json
import logging
import secrets
import time
from dataclasses import dataclass, field
from typing import Any, Optional

import jwt
from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse

from .. import config, db, security
from . import signing, store
from .canonical import ContractError

router = APIRouter(tags=["agent-channel"])
WS_PATH = "/agent-channel-v2"
POLICY_VERSION = "phase1-wp3-g1"
_log = logging.getLogger(__name__)

_connections: dict[str, "_Connection"] = {}


def _now_ms() -> int:
    return int(time.time() * 1000)


def _now_s() -> int:
    return int(time.time())


def _msg_id(prefix: str = "m") -> str:
    return f"{prefix}_{secrets.token_hex(8)}"


def _iso(ms: int) -> str:
    return signing.iso_from_ms(ms)


def _dumps(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def _audit(action: str, *, device_id: Optional[str] = None, task_id: Optional[str] = None,
           step_id: Optional[str] = None, approval_id: Optional[str] = None,
           result: str = "ok", detail: Optional[dict] = None,
           tenant_id: Optional[str] = None, dept_id: Optional[str] = None,
           action_digest: Optional[str] = None, ip: Optional[str] = None) -> None:
    try:
        with db.conn() as c:
            if device_id and (tenant_id is None or dept_id is None):
                d = c.execute("SELECT tenant_id, dept_id FROM devices WHERE device_id=?",
                              (device_id,)).fetchone()
                if d:
                    tenant_id = tenant_id if tenant_id is not None else d["tenant_id"]
                    dept_id = dept_id if dept_id is not None else d["dept_id"]
            if task_id and (dept_id is None or action_digest is None):
                t = c.execute("SELECT tenant_id, owner_dept_id FROM tasks WHERE task_id=?",
                              (task_id,)).fetchone()
                if t:
                    tenant_id = tenant_id if tenant_id is not None else t["tenant_id"]
                    dept_id = dept_id if dept_id is not None else t["owner_dept_id"]
            c.execute(
                "INSERT INTO runtime_audit(ts, tenant_id, dept_id, ip, actor_id, actor_role, device_id,"
                " task_id, step_id, approval_id, action, action_digest, result, detail_json)"
                " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (db.now_iso(), tenant_id, dept_id, ip, device_id or "system", "device", device_id,
                 task_id, step_id, approval_id, action, action_digest, result,
                 json.dumps(detail or {}, ensure_ascii=False)),
            )
    except Exception as exc:
        # Audit failure must never leak token/frame contents into logs; record only exception type.
        _log.warning("runtime audit write failed: %s", type(exc).__name__)


@dataclass
class _Connection:
    conn_id: str
    device_id: str
    ws: WebSocket
    loop: asyncio.AbstractEventLoop
    queue: asyncio.Queue = field(default_factory=asyncio.Queue)
    boot_id: str = ""
    workers: set[str] = field(default_factory=set)
    last_valid_at: int = 0
    authenticated_at: int = 0
    token_jti: str = ""
    closed: bool = False


def device_connected(device_id: str) -> bool:
    conn = _connections.get(device_id)
    return bool(conn and not conn.closed)


def push_to_device(device_id: str, frame: dict) -> bool:
    """Thread-safe enqueue of a downlink frame to the currently connected device WS."""
    conn = _connections.get(device_id)
    if not conn or conn.closed:
        return False
    try:
        conn.loop.call_soon_threadsafe(conn.queue.put_nowait, frame)
        return True
    except Exception:
        return False


def force_close_device(device_id: str, code: int = 4403, reason: str = "device_disabled") -> bool:
    """P1-02: close the active device WS immediately (e.g. disable/revoke/re-register)."""
    conn = _connections.get(device_id)
    if not conn or conn.closed:
        return False
    try:
        conn.loop.call_soon_threadsafe(conn.queue.put_nowait, {
            "type": "__close__", "code": int(code), "reason": reason,
        })
        return True
    except Exception:
        return False


def _expired_approval_frames(e: dict) -> list[dict]:
    """P1-02: deterministic expiry + forced-stop frames for one expired approval."""
    return [{
        "type": "runtime_approval_result",
        "msg_id": _msg_id("apres"),
        "task_id": e["task_id"],
        "approval_id": e["approval_id"],
        "step_id": e.get("step_id"),
        "decision": "expired",
        "status": "expired",
        "reason": "approval_expired",
        "action": e.get("action"),
        "action_digest": e.get("action_digest"),
    }, {
        "type": "runtime_cancel",
        "msg_id": _msg_id("cancel"),
        "task_id": e["task_id"],
        "lease_id": e.get("lease_id"),
        "worker_id": e.get("worker_id"),
        "attempt": int(e.get("attempt") or 1),
        "reason": "approval_expired",
        "force": True,
        "cancel_deadline": None,
    }]


def _notify_expired_approvals(items: list[dict]) -> None:
    """Called by store.sweep_approvals after ANY sweep path commits expiry."""
    for e in items:
        dev_id = e.get("device_id")
        if not dev_id:
            continue
        for frame in _expired_approval_frames(e):
            push_to_device(dev_id, frame)


store.set_approval_expiry_notifier(_notify_expired_approvals)


def _outbox_frames(items: list[dict]) -> list[dict]:
    """R-02: attach internal delivery marker; frame is only marked delivered after ws send."""
    out = []
    for item in items:
        frame = dict(item["frame"])
        frame["_outbox_msg_id"] = item["msg_id"]
        out.append(frame)
    return out


async def _send_frame(ws: WebSocket, frame: dict) -> None:
    """Send one frame; mark outbox delivered only after the send call returns successfully."""
    if not isinstance(frame, dict):
        await _send_json(ws, frame)
        return
    payload = dict(frame)
    outbox_msg_id = payload.pop("_outbox_msg_id", None)
    await _send_json(ws, payload)
    if outbox_msg_id:
        store.outbox_mark_delivered([outbox_msg_id])


def push_outbox_for_task(device_id: str, task_id: str) -> bool:
    """Enqueue pending persisted allow-grant frames (R-02: delivery is marked after send success)."""
    items = store.outbox_list_pending(device_id, task_id=task_id)
    sent = False
    for item in items:
        frame = dict(item["frame"])
        frame["_outbox_msg_id"] = item["msg_id"]
        if push_to_device(device_id, frame):
            sent = True
    return sent


# ---------------- approve/cancel downlink helpers (called from REST routes) ----------------

def push_runtime_cancel(task: dict, reason: Optional[str] = None) -> bool:
    device_id = task.get("device_id")
    if not device_id:
        return False
    frame = {
        "type": "runtime_cancel",
        "msg_id": _msg_id("cancel"),
        "task_id": task.get("task_id"),
        "lease_id": task.get("lease_id"),
        "worker_id": task.get("worker_id"),
        "attempt": int(task.get("attempt") or 1),
        "reason": reason or task.get("cancel_reason") or "user_canceled",
        "force": True,
        "cancel_deadline": task.get("cancel_deadline"),
    }
    return push_to_device(device_id, frame)


def push_lease_grant(device_id: str, lease: dict) -> bool:
    frame = {
        "type": "broker_lease_grant",
        "msg_id": _msg_id("lease"),
        "task_id": lease.get("task_id"),
        "worker_id": lease.get("worker_id"),
        "lease_id": lease.get("lease_id"),
        "attempt": int(lease.get("attempt") or 1),
        "boot_id": lease.get("boot_id"),
        "state": lease.get("state"),
        "issued_at": lease.get("issued_at"),
        "expires_at": lease.get("expires_at"),
        "renewed_at": lease.get("renewed_at"),
    }
    return push_to_device(device_id, frame)


def push_approval_grant(device_id: str, task: dict, ap: dict, grant: dict) -> bool:
    worker_id = task.get("worker_id")
    lease_id = task.get("lease_id")
    attempt = int(task.get("attempt") or 1)
    exp_iso = _iso(int(grant["expires_at"]) * 1000)
    frames = [
        {
            "type": "runtime_approval_result",
            "msg_id": _msg_id("apres"),
            "task_id": ap["task_id"],
            "approval_id": ap["approval_id"],
            "step_id": ap.get("step_id"),
            "decision": "allow",
            "status": "allowed",
            "action": ap.get("action"),
            "action_digest": ap.get("action_digest"),
            "expires_at": exp_iso,
            # never includes approval_token
        },
        {
            "type": "approval_resume",
            "msg_id": _msg_id("apresume"),
            "task_id": ap["task_id"],
            "worker_id": worker_id,
            "step_id": ap.get("step_id"),
            "approval_id": ap["approval_id"],
            "action_digest": ap.get("action_digest"),
            "decision": "allow",
            "expires_at": exp_iso,
            # worker-facing notification: never includes approval_token
        },
        {
            # Supervisor-bound: token must be forwarded only over local control pipe A to Broker,
            # never exposed to worker IPC/logs/SSE.
            "type": "broker_grant",
            "msg_id": _msg_id("grant"),
            "grant_id": grant["grant_id"],
            "task_id": ap["task_id"],
            "worker_id": worker_id,
            "step_id": ap.get("step_id"),
            "lease_id": lease_id,
            "attempt": attempt,
            "approval_id": ap["approval_id"],
            "action": ap.get("action"),
            "action_digest": ap.get("action_digest"),
            "approval_token": grant["approval_token"],
            "token_expires_at": grant["token_expires_at"],
            "expires_at": grant["expires_at"],
        },
    ]
    sent = False
    for f in frames:
        sent = push_to_device(device_id, f) or sent
    return sent


def push_approval_denied(device_id: str, task: dict, ap: dict) -> bool:
    frames = [{
        "type": "runtime_approval_result",
        "msg_id": _msg_id("apres"),
        "task_id": ap["task_id"],
        "approval_id": ap["approval_id"],
        "step_id": ap.get("step_id"),
        "decision": "deny",
        "status": "denied",
        "reason": "user_denied",
        "action": ap.get("action"),
        "action_digest": ap.get("action_digest"),
    }]
    sent = False
    for f in frames:
        sent = push_to_device(device_id, f) or sent
    sent = push_runtime_cancel(task, reason="approval_denied") or sent
    return sent


# ---------------- WP3: token refresh / broker key downlink helpers ----------------

def _token_refresh_frame(refresh: dict) -> dict:
    return {
        "type": "device_token_refresh",
        "msg_id": _msg_id("tref"),
        "refresh_id": refresh["refresh_id"],
        "token": refresh["token"],
        "jti": refresh["jti"],
        "expires_at": _iso(int(refresh["expires_at"]) * 1000),
        "token_version": int(refresh["token_version"]),
    }


def _maybe_token_refresh_frame(conn: _Connection, *, resend: bool) -> Optional[dict]:
    try:
        refresh = store.create_or_get_token_refresh(conn.device_id, resend=resend)
    except Exception:
        return None
    return _token_refresh_frame(refresh) if refresh else None


def push_token_refresh(device_id: str, refresh: dict) -> bool:
    return push_to_device(device_id, _token_refresh_frame(refresh))


def _broker_key_frames(device_id: str, data: dict, *, include_revocation: bool = True) -> list[dict]:
    frames: list[dict] = []
    bundle = data.get("bundle")
    status = data.get("status")
    if bundle:
        frames.append({
            "type": "key_bundle",
            "msg_id": _msg_id("kb"),
            "device_id": device_id,
            "bundle_seq": int(bundle["bundle_seq"]),
            "envelope": bundle["envelope"],
        })
    if status:
        frames.append({
            "type": "key_status",
            "msg_id": _msg_id("ks"),
            "device_id": device_id,
            "status_seq": int(status["status_seq"]),
            "bundle_seq": int(status["bundle_seq"]),
            "envelope": status["envelope"],
        })
        revoked = status["payload"].get("revoked") or []
        if include_revocation and revoked:
            frames.append({
                "type": "key_revocation",
                "msg_id": _msg_id("kr"),
                "device_id": device_id,
                "status_seq": int(status["status_seq"]),
                "revoked": revoked,
                "envelope": status["envelope"],
            })
    return frames


def push_broker_key_update(device_id: str, *, rotate: bool = False,
                           revoke_previous: bool = False) -> dict:
    """Issue/sync root-signed broker key bundle/status and enqueue WS downlink frames."""
    if rotate:
        data = signing.rotate_broker_keys(device_id, revoke_previous=revoke_previous)
    else:
        data = signing.sync_broker_keys(device_id)
    frames = _broker_key_frames(device_id, data)
    delivered = False
    for f in frames:
        delivered = push_to_device(device_id, f) or delivered
    status = data["status"]
    return {
        "delivered": delivered,
        "bundle_seq": int(data["bundle"]["bundle_seq"]),
        "status_seq": int(status["status_seq"]),
        "active_kids": status["payload"].get("active_kids") or [],
        "revoked": status["payload"].get("revoked") or [],
    }


# ---------------- ticket / authentication ----------------

def create_ws_ticket(device: dict) -> dict:
    """Short-lived one-time WS ticket for native/browser clients that cannot set Bearer."""
    now_s = _now_s()
    jti = "wt_" + secrets.token_hex(16)
    payload = {
        "sub": device["device_id"],
        "owner": device["owner_id"],
        "typ": "ws_ticket",
        "aud": "agent-channel",
        "token_version": int(device.get("token_version") or 1),
        "jti": jti,
        "iat": now_s,
        "exp": now_s + 60,
    }
    ticket = jwt.encode(payload, config.JWT_SECRET, algorithm="HS256")
    return {"ticket": ticket, "expires_in_s": 60, "jti": jti}


class _AuthFail(Exception):
    def __init__(self, code: str, close_code: int = 4401, http_status: int = 401):
        super().__init__(code)
        self.code = code
        self.close_code = close_code
        self.http_status = http_status


def _check_device_binding(device: dict, payload: dict, *, jti_is_device_token: bool) -> None:
    if device.get("disabled_at"):
        raise _AuthFail("device_disabled", close_code=4403, http_status=403)
    owner = payload.get("owner")
    if owner is not None and owner != device.get("owner_id"):
        raise _AuthFail("device_owner_mismatch", close_code=4403, http_status=403)
    tv = payload.get("token_version")
    if tv is not None and int(tv) != int(device.get("token_version") or 0):
        raise _AuthFail("token_version_mismatch", close_code=4403, http_status=403)
    if jti_is_device_token:
        jti = payload.get("jti")
        if not jti or not isinstance(jti, str):
            raise _AuthFail("token_revoked", close_code=4401, http_status=401)
        state, _row = store.check_device_token(
            device["device_id"], jti, payload.get("token_version"))
        if state in ("ok_current", "ok_pending"):
            return
        if state == "token_rotated":
            raise _AuthFail("token_rotated", close_code=4401, http_status=401)
        if state == "token_expired":
            raise _AuthFail("token_expired", close_code=4401, http_status=401)
        if state == "token_version_mismatch":
            raise _AuthFail("token_version_mismatch", close_code=4403, http_status=403)
        raise _AuthFail("token_revoked", close_code=4403, http_status=403)
    else:
        jti = payload.get("jti")
        if not jti:
            raise _AuthFail("invalid_ticket", close_code=4401)
        with db.conn() as c:
            seen = c.execute("SELECT 1 FROM ws_ticket_consumed WHERE jti=?", (jti,)).fetchone()
            if seen:
                raise _AuthFail("ticket_used", close_code=4401)
            try:
                c.execute("INSERT INTO ws_ticket_consumed(jti, device_id, consumed_at) VALUES(?,?,?)",
                          (jti, device["device_id"], db.now_iso()))
            except Exception:
                raise _AuthFail("ticket_used", close_code=4401)


async def _authenticate(ws: WebSocket) -> tuple[dict, dict]:
    # Hard ban on tokens/tickets in URL query (never log the value).
    for qname in ("token", "access_token", "ticket"):
        if qname in ws.query_params:
            _audit("ws_query_token_forbidden", detail={"query_param": qname})
            raise _AuthFail("token_in_query_forbidden", http_status=401)
    auth = ws.headers.get("authorization") or ""
    ticket = ws.headers.get("x-rc-ticket") or ""
    if auth.lower().startswith("bearer "):
        token = auth[7:].strip()
        if not token:
            raise _AuthFail("missing_token")
        try:
            payload = security.verify_device_token(token)
        except Exception:
            raise _AuthFail("invalid_token")
        device_id = payload.get("sub")
        if not device_id:
            raise _AuthFail("invalid_token")
        device = store.get_device(device_id)
        if not device:
            raise _AuthFail("device_not_found", close_code=4404)
        _check_device_binding(device, payload, jti_is_device_token=True)
        return device, payload
    if auth.lower().startswith("ticket "):
        ticket = auth[7:].strip()
    if not ticket:
        raise _AuthFail("missing_token")
    try:
        payload = jwt.decode(ticket, config.JWT_SECRET, algorithms=["HS256"], audience="agent-channel")
    except jwt.ExpiredSignatureError:
        raise _AuthFail("ticket_expired")
    except Exception:
        raise _AuthFail("invalid_ticket")
    if payload.get("typ") != "ws_ticket":
        raise _AuthFail("invalid_ticket")
    device_id = payload.get("sub")
    if not device_id:
        raise _AuthFail("invalid_ticket")
    device = store.get_device(device_id)
    if not device:
        raise _AuthFail("device_not_found", close_code=4404)
    _check_device_binding(device, payload, jti_is_device_token=False)
    return device, payload


async def _send_json(ws: WebSocket, frame: dict) -> None:
    await ws.send_text(_dumps(frame))


def _error_frame(code: str, message: str = "", *, task_id: Optional[str] = None,
                 msg_id: Optional[str] = None) -> dict:
    return {
        "type": "error",
        "msg_id": msg_id or _msg_id("err"),
        "code": code,
        "message": message or code,
        "task_id": task_id,
    }


def _runtime_ack(*, msg_id: Optional[str], task_id: Optional[str], worker_id: Optional[str],
                 attempt: Optional[int], accepted: bool, code: Optional[str], message: Optional[str] = None,
                 **extra: Any) -> dict:
    frame = {
        "type": "runtime_ack",
        "msg_id": msg_id,
        "task_id": task_id,
        "worker_id": worker_id,
        "attempt": attempt,
        "accepted": accepted,
        "code": code,
        "message": message,
    }
    frame.update(extra)
    return frame


def _event_ack(*, msg_id: Optional[str], task_id: Optional[str], worker_id: Optional[str],
               attempt: Optional[int], event_id: Optional[str], ack_report_seq: Optional[int],
               task_seq: Optional[int] = None, task_seqs: Optional[list] = None,
               expected_report_seq: Optional[int] = None, duplicate: bool = False,
               code: Optional[str] = None, message: Optional[str] = None, **extra: Any) -> dict:
    frame = {
        "type": "runtime_event_ack",
        "msg_id": msg_id,
        "task_id": task_id,
        "worker_id": worker_id,
        "attempt": attempt,
        "event_id": event_id,
        "ack_report_seq": ack_report_seq,
        "task_seq": task_seq,
        "task_seqs": task_seqs or [],
        "expected_report_seq": expected_report_seq,
        "duplicate": duplicate,
        "code": code,
        "message": message,
    }
    frame.update(extra)
    return frame


def _attestation_fields(device_id: str) -> dict:
    env = signing.server_time_attestation(device_id)
    fields: dict[str, Any] = {"server_time": _iso(_now_ms()), "heartbeat_interval": store.HEARTBEAT_INTERVAL_S}
    if env is not None:
        fields["server_time_attestation"] = env
    return fields


def _runtime_flag(device: dict) -> bool:
    if device.get("disabled_at") or not device.get("approved") or not device.get("runtime_enabled"):
        return False
    return bool(store.runtime_enabled(device.get("tenant_id")))


def _touch(conn: _Connection, now: Optional[int] = None) -> None:
    """P2-02: refresh last_valid_at/last_seen only after a frame passed validation."""
    now = _now_ms() if now is None else int(now)
    conn.last_valid_at = now
    try:
        with db.conn() as c:
            c.execute("UPDATE devices SET last_seen=? WHERE device_id=?", (now, conn.device_id))
    except Exception:
        pass


def _device_close_reason(conn: _Connection) -> Optional[str]:
    """P1-02: per-frame device/token revalidation for the live WS connection."""
    try:
        dev = store.get_device(conn.device_id)
    except Exception:
        return "device_disabled"
    if not dev or dev.get("disabled_at"):
        return "device_disabled"
    if conn.token_jti:
        state, _row = store.check_device_token(conn.device_id, conn.token_jti)
        if state in ("token_revoked", "token_rotated", "token_version_mismatch",
                     "device_not_found", "token_expired"):
            return "token_revoked"
    return None


def _close_frame(code: int, reason: str) -> dict:
    return {"type": "__close__", "code": int(code), "reason": reason}


def _resume_item(task_id: Any, worker_id: Any, lease_id: Any, attempt: Any, action: str,
                 reason: Optional[str] = None, expected_report_seq: Optional[int] = None,
                 resume_after_task_seq: Optional[int] = None, expires_at: Optional[str] = None) -> dict:
    return {
        "task_id": task_id if isinstance(task_id, str) else None,
        "worker_id": worker_id if isinstance(worker_id, str) else None,
        "lease_id": lease_id if isinstance(lease_id, str) else None,
        "attempt": attempt if isinstance(attempt, int) and not isinstance(attempt, bool) else None,
        "action": action,
        "expected_report_seq": expected_report_seq,
        "resume_after_task_seq": resume_after_task_seq,
        "expires_at": expires_at,
        "reason": reason,
    }


# ---------------- hello / resume ----------------

def _process_hello(conn: _Connection, device: dict, hello: dict) -> tuple[dict, list[dict]]:
    """Validate device_hello; return (hello_ack, follow-up frames)."""
    if hello.get("protocol_version") != 2:
        raise _AuthFail("client_upgrade_required", close_code=4002, http_status=400)
    if hello.get("device_id") != device["device_id"]:
        raise _AuthFail("device_mismatch", close_code=4401)
    boot_id = hello.get("boot_id")
    if not isinstance(boot_id, str) or not boot_id or len(boot_id) > 128:
        raise _AuthFail("invalid_hello", close_code=4400)
    if hello.get("mode") not in (None, "local") or hello.get("provider") not in (None, "device_local"):
        raise _AuthFail("mode_not_enabled_in_phase1", close_code=4400)
    workers_raw = hello.get("workers") or []
    if not isinstance(workers_raw, list):
        raise _AuthFail("invalid_hello", close_code=4400)
    workers: set[str] = set()
    for w in workers_raw:
        if not isinstance(w, dict) or not isinstance(w.get("worker_id"), str) or not w["worker_id"]:
            raise _AuthFail("invalid_hello", close_code=4400)
        workers.add(w["worker_id"])
    active_raw = hello.get("active_tasks")
    if active_raw is None:
        active_raw = []
    if not isinstance(active_raw, list):
        raise _AuthFail("invalid_hello", close_code=4400)

    now = _now_ms()
    store.sweep_leases()
    db_dev = store.get_device(device["device_id"]) or device
    old_boot = db_dev.get("boot_id") or ""
    boot_changed = bool(old_boot and old_boot != boot_id)
    claimed_ids: set[str] = set()
    resume_items: list[dict] = []
    followups: list[dict] = []
    errors: list[dict] = []

    # Boot change: no resume is allowed; converge old in-flight tasks immediately.
    failed_by_reboot: set[str] = set()
    if boot_changed:
        with db.conn() as c:
            rows = c.execute(
                "SELECT task_id FROM tasks WHERE device_id=? AND status IN"
                " ('starting','running','waiting_approval','canceling')",
                (device["device_id"],),
            ).fetchall()
        for r in rows:
            failed_by_reboot.add(r["task_id"])
            store.fail_task(r["task_id"], "device_rebooted", lease_state="expired")

    for claim in active_raw:
        if not isinstance(claim, dict):
            continue
        task_id = claim.get("task_id")
        worker_id = claim.get("worker_id")
        lease_id = claim.get("lease_id")
        attempt = claim.get("attempt")
        if isinstance(task_id, str):
            claimed_ids.add(task_id)
        with db.conn() as c:
            task = c.execute("SELECT * FROM tasks WHERE task_id=?", (task_id,)).fetchone() if isinstance(task_id, str) else None
        if not task or task["device_id"] != device["device_id"]:
            resume_items.append(_resume_item(task_id, worker_id, lease_id, attempt, "reject", "unknown_task"))
            errors.append(_error_frame("unknown_task", "unknown_task", task_id=task_id if isinstance(task_id, str) else None))
            _audit("device_claim_rejected", device_id=device["device_id"],
                   task_id=task_id if isinstance(task_id, str) else None,
                   detail={"reason": "unknown_task"})
            continue
        if task["task_id"] in failed_by_reboot:
            resume_items.append(_resume_item(task_id, worker_id, lease_id, attempt, "fail", "device_rebooted"))
            continue
        if task["status"] in store.TERMINAL_STATUSES:
            action = "cancel" if task["status"] == "canceled" else "fail"
            resume_items.append(_resume_item(task_id, worker_id, lease_id, attempt, action, "task_terminal"))
            continue
        if not isinstance(lease_id, str) or not isinstance(worker_id, str):
            resume_items.append(_resume_item(task_id, worker_id, lease_id, attempt, "reject", "lease_mismatch"))
            continue
        with db.conn() as c:
            lease = c.execute(
                "SELECT * FROM task_leases WHERE task_id=? AND lease_id=? AND device_id=?",
                (task["task_id"], lease_id, device["device_id"]),
            ).fetchone()
        if not lease or lease["worker_id"] != worker_id or (attempt is not None and int(attempt) != int(lease["attempt"])):
            resume_items.append(_resume_item(task_id, worker_id, lease_id, attempt, "reject", "lease_mismatch"))
            _audit("device_claim_rejected", device_id=device["device_id"], task_id=task_id,
                   detail={"reason": "lease_mismatch"})
            continue
        if worker_id not in workers:
            resume_items.append(_resume_item(task_id, worker_id, lease_id, attempt, "reject", "worker_mismatch"))
            _audit("device_claim_rejected", device_id=device["device_id"], task_id=task_id,
                   detail={"reason": "worker_mismatch"})
            continue
        if lease["boot_id"] != boot_id:
            store.fail_task(lease["task_id"], "device_rebooted", lease_state="expired")
            resume_items.append(_resume_item(task_id, worker_id, lease_id, attempt, "fail", "device_rebooted"))
            continue
        if lease["state"] == "expired" or lease["state"] == "revoked" or lease["state"] == "released":
            resume_items.append(_resume_item(task_id, worker_id, lease_id, attempt, "fail", "lease_expired"))
            continue
        if lease["state"] == "grace" and lease["grace_deadline"] is not None and now >= int(lease["grace_deadline"]):
            resume_items.append(_resume_item(task_id, worker_id, lease_id, attempt, "fail", "lease_expired"))
            continue
        expires_at = now + store.LEASE_TTL_MS
        with db.conn() as c:
            c.execute(
                "UPDATE task_leases SET state='active', expires_at=?, renewed_at=?, grace_deadline=NULL"
                " WHERE lease_id=? AND state IN ('active','grace')",
                (expires_at, now, lease_id),
            )
            c.execute(
                "UPDATE tasks SET connection_state='connected', boot_id=?, worker_id=?, updated_at=?"
                " WHERE task_id=?",
                (boot_id, worker_id, db.now_iso(), task["task_id"]),
            )
        expected = store.expected_report_seq(task["task_id"], worker_id, int(lease["attempt"]))
        after_seq = store.max_task_seq(task["task_id"])
        exp_iso = _iso(expires_at)
        resume_items.append(_resume_item(
            task["task_id"], worker_id, lease_id, int(lease["attempt"]), "resume",
            expected_report_seq=expected, resume_after_task_seq=after_seq, expires_at=exp_iso,
        ))
        followups.append({
            "type": "runtime_resume",
            "msg_id": _msg_id("resume"),
            "task_id": task["task_id"],
            "worker_id": worker_id,
            "lease_id": lease_id,
            "attempt": int(lease["attempt"]),
            "expected_report_seq": expected,
            "resume_after_task_seq": after_seq,
            "expires_at": exp_iso,
        })
        followups.append({
            "type": "broker_lease_resume",
            "msg_id": _msg_id("lresume"),
            "task_id": task["task_id"],
            "worker_id": worker_id,
            "lease_id": lease_id,
            "attempt": int(lease["attempt"]),
            "expires_at": expires_at,
            "reason": "reconnect",
        })
        if task["status"] == "canceling":
            followups.append({
                "type": "runtime_cancel",
                "msg_id": _msg_id("cancel"),
                "task_id": task["task_id"],
                "lease_id": lease_id,
                "worker_id": worker_id,
                "attempt": int(lease["attempt"]),
                "reason": task["cancel_reason"] or "user_canceled",
                "force": True,
                "cancel_deadline": task["cancel_deadline"],
            })
        _audit("lease_resumed_reconnect", device_id=device["device_id"], task_id=task["task_id"],
               detail={"lease_id": lease_id, "expected_report_seq": expected})

    # Any nonterminal task of this device not claimed by hello is worker_lost (boot unchanged).
    if not boot_changed:
        with db.conn() as c:
            rows = c.execute(
                "SELECT task_id FROM tasks WHERE device_id=? AND status IN"
                " ('starting','running','waiting_approval','canceling')",
                (device["device_id"],),
            ).fetchall()
        for r in rows:
            if r["task_id"] in claimed_ids:
                continue
            store.fail_task(r["task_id"], "worker_lost", lease_state="revoked")

    with db.conn() as c:
        c.execute(
            "UPDATE devices SET last_seen=?, boot_id=?, protocol_epoch=2 WHERE device_id=?",
            (now, boot_id, device["device_id"]),
        )
    if int(db_dev.get("protocol_epoch") or 1) < 2:
        _audit("protocol_epoch_upgraded", device_id=device["device_id"], detail={"protocol_epoch": 2})

    tenant_enabled = bool(store.runtime_enabled(device.get("tenant_id")))
    runtime_enabled = _runtime_flag({**db_dev, "boot_id": boot_id, "approved": db_dev.get("approved")})
    ack = {
        "type": "hello_ack",
        "msg_id": _msg_id("hello"),
        "device_id": device["device_id"],
        "protocol_version": 2,
        "server_time": _iso(_now_ms()),
        "heartbeat_interval": store.HEARTBEAT_INTERVAL_S,
        "runtime_enabled": runtime_enabled,
        "tenant_runtime_enabled": tenant_enabled,
        "resume": resume_items,
    }
    att = signing.server_time_attestation(device["device_id"])
    if att is not None:
        ack["server_time_attestation"] = att
    outbox_items = store.outbox_list_pending(device["device_id"])
    outbox_frames = _outbox_frames(outbox_items)
    return ack, followups + errors + outbox_frames


# ---------------- frame handlers ----------------

def _handle_runtime_event(conn: _Connection, msg: dict) -> list[dict]:
    msg_id = msg.get("msg_id")
    task_id = msg.get("task_id")
    worker_id = msg.get("worker_id")
    lease_id = msg.get("lease_id")
    attempt = msg.get("attempt")
    report_seq = msg.get("report_seq")
    event_type = msg.get("event_type")
    payload = msg.get("payload")
    event_id = msg.get("event_id")
    expected_event_id = None
    if isinstance(task_id, str) and isinstance(worker_id, str) and isinstance(attempt, int) \
            and isinstance(report_seq, int):
        expected_event_id = f"{task_id}:{worker_id}:{attempt}:{report_seq}"
    if not isinstance(task_id, str) or not task_id or not isinstance(worker_id, str) or not worker_id \
            or not isinstance(lease_id, str) or not isinstance(attempt, int) or isinstance(attempt, bool) \
            or not isinstance(report_seq, int) or isinstance(report_seq, bool) or report_seq < 1 \
            or not isinstance(event_type, str) or not event_type or not isinstance(payload, dict):
        return [_event_ack(msg_id=msg_id, task_id=task_id if isinstance(task_id, str) else None,
                           worker_id=worker_id if isinstance(worker_id, str) else None,
                           attempt=attempt if isinstance(attempt, int) else None,
                           event_id=event_id if isinstance(event_id, str) else None,
                           ack_report_seq=report_seq if isinstance(report_seq, int) else None,
                           code="invalid_frame", message="invalid runtime_event fields")]
    if event_id is not None and event_id != expected_event_id:
        return [_event_ack(msg_id=msg_id, task_id=task_id, worker_id=worker_id, attempt=attempt,
                           event_id=event_id, ack_report_seq=report_seq,
                           code="event_id_mismatch", message="event_id must be task:worker:attempt:report_seq")]

    store.sweep_leases()
    try:
        before_lease = store.get_lease(lease_id)
    except Exception:
        before_lease = None
    body = dict(msg)
    body["event_id"] = expected_event_id
    try:
        res = store.report_event(conn.device_id, task_id, body)
    except store.RuntimeErrorCode as exc:
        code_map = {
            "task_not_found": "task_not_found",
            "task_device_mismatch": "lease_mismatch",
            "lease_not_found": "lease_mismatch",
            "lease_device_mismatch": "lease_mismatch",
            "attempt_not_allowed": "attempt_mismatch",
            "task_terminal": "task_terminal",
            "report_seq_gap": "seq_gap",
            "report_seq_conflict": "report_seq_conflict",
            "lease_expired": "lease_expired",
            "lease_not_active": "lease_not_active",
            "invalid_report": "invalid_frame",
            "invalid_event_type": "invalid_frame",
            "invalid_done_status": "payload_invalid",
            "approval_pending": "approval_pending",
            "approval_mismatch": "approval_mismatch",
            "approval_expired": "approval_expired",
            "device_disabled": "device_disabled",
        }
        code = code_map.get(exc.code, exc.code)
        extra: dict[str, Any] = {}
        expected = None
        if code == "seq_gap":
            expected = store.expected_report_seq(task_id, worker_id, attempt)
        if code == "task_terminal":
            task = db.get_task(task_id)
            if task:
                extra["terminal_status"] = task.get("status")
                with db.conn() as c:
                    row = c.execute(
                        "SELECT task_seq FROM runtime_events WHERE task_id=? AND event_type='done'"
                        " ORDER BY task_seq DESC LIMIT 1", (task_id,)
                    ).fetchone()
                extra["terminal_task_seq"] = int(row["task_seq"]) if row else None
        return [_event_ack(msg_id=msg_id, task_id=task_id, worker_id=worker_id, attempt=attempt,
                           event_id=expected_event_id, ack_report_seq=report_seq,
                           expected_report_seq=expected, code=code, message=exc.message, **extra)]

    _touch(conn)
    ack = _event_ack(
        msg_id=msg_id, task_id=task_id, worker_id=worker_id, attempt=attempt,
        event_id=res.get("event_id", expected_event_id), ack_report_seq=res.get("ack_report_seq", report_seq),
        task_seq=res.get("task_seq"), task_seqs=res.get("task_seqs") or [],
        expected_report_seq=None, duplicate=bool(res.get("duplicate")), code=None, message=None,
    )
    frames = [ack]
    # Same-WS late valid frame restored grace -> notify Broker via broker_lease_resume.
    if before_lease and before_lease.get("state") == "grace":
        after = store.get_lease(lease_id)
        if after and after.get("state") == "active":
            frames.append({
                "type": "broker_lease_resume",
                "msg_id": _msg_id("lresume"),
                "task_id": task_id,
                "worker_id": worker_id,
                "lease_id": lease_id,
                "attempt": attempt,
                "expires_at": after.get("expires_at"),
                "reason": "late_frame",
            })
            task = db.get_task(task_id)
            if task and task.get("status") == "canceling":
                frames.append({
                    "type": "runtime_cancel",
                    "msg_id": _msg_id("cancel"),
                    "task_id": task_id,
                    "lease_id": lease_id,
                    "worker_id": worker_id,
                    "attempt": attempt,
                    "reason": task.get("cancel_reason") or "user_canceled",
                    "force": True,
                    "cancel_deadline": task.get("cancel_deadline"),
                })
    return frames


def _handle_approval_request(conn: _Connection, msg: dict) -> list[dict]:
    msg_id = msg.get("msg_id")
    required = ["task_id", "worker_id", "step_id", "lease_id", "attempt", "action",
                "action_digest", "risk_level", "summary"]
    if not isinstance(msg_id, str) or not msg_id or any(k not in msg or msg[k] is None for k in required):
        return [{
            "type": "approval_request_ack", "msg_id": msg_id, "approval_id": None,
            "status": "rejected", "code": "invalid_frame", "message": "missing approval_request fields",
            "expires_at": None,
        }]
    if not isinstance(msg.get("attempt"), int) or isinstance(msg.get("attempt"), bool) or msg["attempt"] != 1:
        return [{
            "type": "approval_request_ack", "msg_id": msg_id, "approval_id": None,
            "status": "rejected", "code": "attempt_mismatch", "message": "Phase1 allows attempt=1 only",
            "expires_at": None,
        }]
    if not isinstance(msg.get("summary"), str) or not isinstance(msg.get("step_id"), str) \
            or not msg.get("step_id"):
        return [{
            "type": "approval_request_ack", "msg_id": msg_id, "approval_id": None,
            "status": "rejected", "code": "invalid_frame", "message": "invalid summary/step_id",
            "expires_at": None,
        }]
    body = {
        "task_id": msg["task_id"],
        "worker_id": msg["worker_id"],
        "step_id": msg["step_id"],
        "lease_id": msg["lease_id"],
        "attempt": msg["attempt"],
        "action": msg["action"],
        "target": msg.get("target") if isinstance(msg.get("target"), dict) else {},
        "action_digest": msg["action_digest"],
        "risk_level": msg["risk_level"],
        "summary": msg["summary"],
        "expires_in_s": msg.get("expires_in_s", 120),
    }
    try:
        ap = store.create_approval_request(conn.device_id, body)
    except store.RuntimeErrorCode as exc:
        code_map = {
            "invalid_approval_request": "invalid_frame",
            "task_not_found": "task_not_found",
            "task_device_mismatch": "task_not_found",
            "lease_not_active": "lease_not_found",
            "worker_mismatch": "attempt_mismatch",
            "attempt_mismatch": "attempt_mismatch",
            "task_terminal": "task_terminal",
            "task_canceling": "task_terminal",
            "approval_already_pending": "approval_already_pending",
        }
        return [{
            "type": "approval_request_ack", "msg_id": msg_id, "approval_id": None,
            "status": "rejected", "code": code_map.get(exc.code, exc.code),
            "message": exc.message, "expires_at": None,
        }]
    return [{
        "type": "approval_request_ack",
        "msg_id": msg_id,
        "approval_id": ap["approval_id"],
        "status": "pending",
        "expires_at": ap["expires_at"],
        "code": None,
        "message": None,
    }]


def _handle_message(conn: _Connection, msg: Any) -> list[dict]:
    # P2-09: per-frame disabled/token revalidation MUST happen before frame-shape validation.
    close_reason = _device_close_reason(conn)
    if close_reason:
        return [_close_frame(4403, close_reason)]
    if not isinstance(msg, dict) or not isinstance(msg.get("type"), str):
        return [_error_frame("invalid_frame", "frame must be JSON object with type")]
    mtype = msg["type"]
    now = _now_ms()

    if mtype == "heartbeat":
        if msg.get("boot_id") and msg.get("boot_id") != conn.boot_id:
            return [_error_frame("boot_id_mismatch", "boot_id does not match current connection")]
        store.sweep_approvals()
        store.sweep_leases()
        restored = store.restore_leases_for_late_frame(conn.device_id, now)
        _touch(conn, now)
        ack = {"type": "heartbeat_ack", "msg_id": msg.get("msg_id")}
        ack.update(_attestation_fields(conn.device_id))
        frames = [ack]
        for r in restored:
            frames.append({
                "type": "broker_lease_resume",
                "msg_id": _msg_id("lresume"),
                "task_id": r["task_id"],
                "worker_id": r["worker_id"],
                "lease_id": r["lease_id"],
                "attempt": r["attempt"],
                "expires_at": r["expires_at"],
                "reason": "late_frame",
            })
            task = db.get_task(r["task_id"])
            if task and task.get("status") == "canceling":
                frames.append({
                    "type": "runtime_cancel",
                    "msg_id": _msg_id("cancel"),
                    "task_id": r["task_id"],
                    "lease_id": r["lease_id"],
                    "worker_id": r["worker_id"],
                    "attempt": r["attempt"],
                    "reason": task.get("cancel_reason") or "user_canceled",
                    "force": True,
                    "cancel_deadline": task.get("cancel_deadline"),
                })
        rf = _maybe_token_refresh_frame(conn, resend=True)
        if rf:
            frames.append(rf)
        for frame in _outbox_frames(store.outbox_list_pending(conn.device_id)):
            frames.append(frame)
        return frames

    if mtype == "lease_acquire":
        body = msg.get("payload") if isinstance(msg.get("payload"), dict) else msg
        req = {
            "task_id": body.get("task_id"),
            "worker_id": body.get("worker_id"),
            "boot_id": body.get("boot_id") or conn.boot_id,
        }
        try:
            lease = store.acquire_lease(conn.device_id, req)
        except store.RuntimeErrorCode as exc:
            return [_runtime_ack(msg_id=msg.get("msg_id"), task_id=req.get("task_id"),
                                 worker_id=req.get("worker_id"), attempt=1,
                                 accepted=False, code=exc.code, message=exc.message)]
        _touch(conn)
        return [{
            "type": "broker_lease_grant",
            "msg_id": msg.get("msg_id") or _msg_id("lease"),
            "task_id": lease["task_id"],
            "worker_id": lease["worker_id"],
            "lease_id": lease["lease_id"],
            "attempt": int(lease["attempt"]),
            "boot_id": lease["boot_id"],
            "state": lease["state"],
            "issued_at": lease["issued_at"],
            "expires_at": lease["expires_at"],
            "renewed_at": lease["renewed_at"],
        }]

    if mtype == "lease_renew":
        lease_id = msg.get("lease_id")
        try:
            lease = store.renew_lease(lease_id, conn.device_id)
        except store.RuntimeErrorCode as exc:
            return [_runtime_ack(msg_id=msg.get("msg_id"), task_id=msg.get("task_id"),
                                 worker_id=msg.get("worker_id"), attempt=msg.get("attempt"),
                                 accepted=False, code=exc.code, message=exc.message)]
        _touch(conn)
        return [{
            "type": "broker_lease_grant",
            "msg_id": msg.get("msg_id") or _msg_id("lease"),
            "task_id": lease["task_id"],
            "worker_id": lease["worker_id"],
            "lease_id": lease["lease_id"],
            "attempt": int(lease["attempt"]),
            "boot_id": lease["boot_id"],
            "state": lease["state"],
            "issued_at": lease["issued_at"],
            "expires_at": lease["expires_at"],
            "renewed_at": lease["renewed_at"],
            "renewed": True,
        }]

    if mtype == "runtime_event":
        return _handle_runtime_event(conn, msg)

    if mtype == "runtime_result":
        msg_id = msg.get("msg_id")
        task_id = msg.get("task_id")
        worker_id = msg.get("worker_id")
        attempt = msg.get("attempt")
        status = msg.get("status") or (msg.get("payload") or {}).get("status")
        if status not in ("completed", "failed", "canceled"):
            return [_runtime_ack(msg_id=msg_id, task_id=task_id, worker_id=worker_id, attempt=attempt,
                                 accepted=False, code="invalid_frame", message="invalid runtime_result status")]
        try:
            res = store.finalize_runtime_result(conn.device_id, task_id, msg)
        except store.RuntimeErrorCode as exc:
            code_map = {
                "task_not_found": "task_not_found",
                "task_device_mismatch": "lease_mismatch",
                "lease_not_found": "lease_mismatch",
                "lease_device_mismatch": "lease_mismatch",
                "lease_expired": "lease_expired",
                "lease_not_active": "lease_not_active",
                "invalid_frame": "invalid_frame",
                "approval_pending": "approval_pending",
                "approval_mismatch": "approval_mismatch",
                "approval_expired": "approval_expired",
                "device_disabled": "device_disabled",
            }
            return [_runtime_ack(msg_id=msg_id, task_id=task_id, worker_id=worker_id, attempt=attempt,
                                 accepted=False, code=code_map.get(exc.code, exc.code),
                                 message=exc.message)]
        if not res.get("accepted"):
            return [_runtime_ack(
                msg_id=msg_id, task_id=task_id, worker_id=worker_id, attempt=attempt,
                accepted=False, code=res.get("code") or "task_terminal",
                duplicate=True, terminal_status=res.get("terminal_status"),
                terminal_task_seq=res.get("terminal_task_seq"),
            )]
        _touch(conn)
        return [_runtime_ack(
            msg_id=msg_id, task_id=task_id, worker_id=worker_id, attempt=attempt,
            accepted=True, code=None, duplicate=False,
            terminal_status=res.get("terminal_status"),
            terminal_task_seq=res.get("terminal_task_seq"),
            runtime_result_task_seq=res.get("runtime_result_task_seq"),
            task_seqs=res.get("task_seqs") or [],
        )]

    if mtype == "device_token_refresh_ack":
        refresh_id = msg.get("refresh_id")
        new_jti = msg.get("new_jti") or msg.get("jti")
        if not isinstance(refresh_id, str) or not refresh_id or not isinstance(new_jti, str) or not new_jti:
            return [_error_frame("invalid_frame", "refresh_id and jti are required",
                                 msg_id=msg.get("msg_id"))]
        try:
            store.ack_token_refresh(conn.device_id, refresh_id, new_jti)
        except store.RuntimeErrorCode as exc:
            return [_error_frame(exc.code, exc.message, msg_id=msg.get("msg_id"))]
        except Exception:
            return [_error_frame("refresh_ack_failed", "refresh ack failed",
                                 msg_id=msg.get("msg_id"))]
        # P1-05: track the newly active jti so per-frame expiry/revocation checks stay accurate;
        # the old jti is rotated now, but this already-authenticated WS stays open on the new jti.
        conn.token_jti = new_jti
        _touch(conn)
        return []

    if mtype == "broker_key_sync":
        try:
            data = signing.sync_broker_keys(conn.device_id)
            frames = _broker_key_frames(conn.device_id, data, include_revocation=True)
            _touch(conn)
            return frames
        except Exception:
            return [_error_frame("key_bundle_unavailable", "broker key bundle unavailable",
                                 msg_id=msg.get("msg_id"))]

    if mtype == "runtime_status":
        # P1-03: v2.2 §5.2 lists runtime_status as a valid same-WS late frame in grace.
        msg_id = msg.get("msg_id")
        task_id = msg.get("task_id")
        worker_id = msg.get("worker_id")
        attempt = msg.get("attempt")
        if not isinstance(task_id, str) or not task_id or not isinstance(worker_id, str) \
                or not worker_id or not isinstance(attempt, int) or isinstance(attempt, bool):
            return [_runtime_ack(msg_id=msg_id, task_id=task_id if isinstance(task_id, str) else None,
                                 worker_id=worker_id if isinstance(worker_id, str) else None,
                                 attempt=attempt if isinstance(attempt, int) else None,
                                 accepted=False, code="invalid_frame",
                                 message="invalid runtime_status fields")]
        if attempt != 1:
            return [_runtime_ack(msg_id=msg_id, task_id=task_id, worker_id=worker_id, attempt=attempt,
                                 accepted=False, code="attempt_mismatch", message="Phase1 allows attempt=1 only")]
        store.sweep_leases(now)
        with db.conn() as c:
            task = c.execute("SELECT * FROM tasks WHERE task_id=?", (task_id,)).fetchone()
            lease = c.execute(
                "SELECT * FROM task_leases WHERE task_id=? AND device_id=? AND worker_id=? AND attempt=?"
                " ORDER BY issued_at DESC LIMIT 1",
                (task_id, conn.device_id, worker_id, attempt),
            ).fetchone()
        if not task or task["device_id"] != conn.device_id:
            return [_runtime_ack(msg_id=msg_id, task_id=task_id, worker_id=worker_id, attempt=attempt,
                                 accepted=False, code="task_not_found", message="task not found for device")]
        if not lease:
            return [_runtime_ack(msg_id=msg_id, task_id=task_id, worker_id=worker_id, attempt=attempt,
                                 accepted=False, code="lease_not_found", message="lease not found")]
        if lease["state"] == "expired" or (lease["state"] == "grace" and lease["grace_deadline"]
                                           and now >= int(lease["grace_deadline"])):
            return [_runtime_ack(msg_id=msg_id, task_id=task_id, worker_id=worker_id, attempt=attempt,
                                 accepted=False, code="lease_expired", message="lease expired")]
        if lease["state"] in ("revoked", "released"):
            return [_runtime_ack(msg_id=msg_id, task_id=task_id, worker_id=worker_id, attempt=attempt,
                                 accepted=False, code="lease_not_active", message="lease not active")]
        if task["status"] in store.TERMINAL_STATUSES:
            return [_runtime_ack(msg_id=msg_id, task_id=task_id, worker_id=worker_id, attempt=attempt,
                                 accepted=False, code="task_terminal",
                                 terminal_status=task["status"], message="task terminal")]
        restored = store.restore_leases_for_late_frame(conn.device_id, now)
        _touch(conn, now)
        ack = _runtime_ack(msg_id=msg_id, task_id=task_id, worker_id=worker_id, attempt=attempt,
                           accepted=True, code=None, status=msg.get("status"),
                           lease_id=lease["lease_id"])
        frames = [ack]
        for r in restored:
            frames.append({
                "type": "broker_lease_resume",
                "msg_id": _msg_id("lresume"),
                "task_id": r["task_id"],
                "worker_id": r["worker_id"],
                "lease_id": r["lease_id"],
                "attempt": r["attempt"],
                "expires_at": r["expires_at"],
                "reason": "late_frame",
            })
            trow = db.get_task(r["task_id"])
            if trow and trow.get("status") == "canceling":
                frames.append({
                    "type": "runtime_cancel",
                    "msg_id": _msg_id("cancel"),
                    "task_id": r["task_id"],
                    "lease_id": r["lease_id"],
                    "worker_id": r["worker_id"],
                    "attempt": r["attempt"],
                    "reason": trow.get("cancel_reason") or "user_canceled",
                    "force": True,
                    "cancel_deadline": trow.get("cancel_deadline"),
                })
        return frames

    if mtype == "device_outbox_ack":
        ids = msg.get("msg_ids")
        if not isinstance(ids, list):
            ids = [msg.get("outbox_msg_id")] if isinstance(msg.get("outbox_msg_id"), str) else []
        ids = [x for x in ids if isinstance(x, str) and x]
        store.outbox_ack(conn.device_id, ids)
        _touch(conn)
        return []

    if mtype == "approval_request":
        frames = _handle_approval_request(conn, msg)
        if frames and frames[0].get("type") == "approval_request_ack" and frames[0].get("status") == "pending":
            _touch(conn)
        return frames

    if mtype in ("device_hello",):
        return [_error_frame("invalid_frame", "duplicate device_hello on established connection")]

    return [_error_frame("invalid_frame", f"unknown frame type: {mtype}", msg_id=msg.get("msg_id"))]


# ---------------- WS endpoint ----------------

async def _close_quietly(ws: WebSocket, code: int, reason: str) -> None:
    try:
        await ws.close(code=code, reason=reason)
    except Exception:
        pass


@router.websocket(WS_PATH)
async def agent_channel_v2(ws: WebSocket):
    # Pre-accept query-token rejection uses an HTTP 401 denial response.
    try:
        device, _auth_payload = await _authenticate(ws)
    except _AuthFail as exc:
        if exc.code == "token_in_query_forbidden":
            try:
                await ws.send_denial_response(JSONResponse(
                    status_code=401,
                    content={"ok": False, "data": None,
                             "error": {"code": "token_in_query_forbidden",
                                       "message": "device token/ticket must not be in URL query"}},
                ))
            except Exception:
                await _close_quietly(ws, 4401, "token_in_query_forbidden")
            return
        # Accept then close with WS close code so native clients can distinguish auth classes.
        try:
            await ws.accept()
        except Exception:
            return
        await _close_quietly(ws, exc.close_code, exc.code)
        return

    await ws.accept()
    device_id = device["device_id"]

    # Wait for mandatory device_hello within 5s (else 4002 client_upgrade_required).
    # P2-09: do NOT close the existing healthy connection until the new hello is validated.
    try:
        raw = await asyncio.wait_for(ws.receive_text(), timeout=config.WS_HELLO_TIMEOUT_S)
    except asyncio.TimeoutError:
        await _close_quietly(ws, 4002, "client_upgrade_required")
        return
    except WebSocketDisconnect:
        return
    except Exception:
        await _close_quietly(ws, 4400, "invalid_hello")
        return
    try:
        hello = json.loads(raw)
    except Exception:
        await _send_json(ws, _error_frame("invalid_frame", "hello must be JSON"))
        await _close_quietly(ws, 4400, "invalid_hello")
        return
    if not isinstance(hello, dict) or hello.get("type") != "device_hello":
        await _send_json(ws, _error_frame("client_upgrade_required", "device_hello protocol_version=2 required"))
        await _close_quietly(ws, 4002, "client_upgrade_required")
        return

    conn = _Connection(
        conn_id="conn_" + secrets.token_hex(8),
        device_id=device_id,
        ws=ws,
        loop=asyncio.get_running_loop(),
        authenticated_at=_now_ms(),
    )
    try:
        hello_ack, followups = _process_hello(conn, device, hello)
    except _AuthFail as exc:
        await _close_quietly(ws, exc.close_code, exc.code)
        return
    except Exception:
        await _close_quietly(ws, 4400, "hello_failed")
        return

    conn.boot_id = str(hello.get("boot_id") or "")
    conn.workers = {w["worker_id"] for w in (hello.get("workers") or []) if isinstance(w, dict) and w.get("worker_id")}
    conn.last_valid_at = _now_ms()
    conn.token_jti = str(_auth_payload.get("jti") or "")
    if _auth_payload.get("typ") == "device" and conn.token_jti:
        # v2.2 §5.3: even if ack was lost, first successful new-jti handshake switches
        # current_jti to the new token and immediately rotates/revokes the old jti.
        try:
            store.finalize_token_refresh_on_new_handshake(device_id, conn.token_jti)
        except Exception:
            pass
    # P2-09: hello validated -> now atomically replace the old connection with close 4000.
    old = _connections.get(device_id)
    if old is not None and old is not conn:
        old.closed = True
        try:
            old.loop.call_soon_threadsafe(old.queue.put_nowait, {"type": "__close__", "code": 4000,
                                                                 "reason": "duplicate_connection"})
        except Exception:
            pass
    _connections[device_id] = conn

    try:
        await _send_json(ws, hello_ack)
        for f in followups:
            await _send_frame(ws, f)
        # Re-send an unacked refresh (or create one if remaining <=48h) after hello_ack.
        rf = _maybe_token_refresh_frame(conn, resend=True)
        if rf:
            await _send_json(ws, rf)
        recv_task: asyncio.Task = asyncio.create_task(ws.receive_text())
        last_key_status_s = time.time()
        close_requested = False
        while True:
            qtask: asyncio.Task = asyncio.create_task(conn.queue.get())
            done, _ = await asyncio.wait({recv_task, qtask}, timeout=0.2,
                                         return_when=asyncio.FIRST_COMPLETED)
            if qtask in done:
                item = qtask.result()
                if isinstance(item, dict) and item.get("type") == "__close__":
                    await _close_quietly(ws, int(item.get("code") or 4000), str(item.get("reason") or ""))
                    close_requested = True
                    break
                await _send_frame(ws, item)
            else:
                qtask.cancel()
            if recv_task in done:
                try:
                    raw = recv_task.result()
                except WebSocketDisconnect:
                    break
                except Exception:
                    break
                try:
                    msg = json.loads(raw)
                except Exception:
                    await _send_json(ws, _error_frame("invalid_frame", "invalid JSON"))
                else:
                    try:
                        for f in _handle_message(conn, msg):
                            if isinstance(f, dict) and f.get("type") == "__close__":
                                await _close_quietly(ws, int(f.get("code") or 4403),
                                                     str(f.get("reason") or "closed"))
                                close_requested = True
                                break
                            await _send_frame(ws, f)
                    except Exception:
                        await _send_json(ws, _error_frame("internal_error", "frame processing failed",
                                                          msg_id=msg.get("msg_id") if isinstance(msg, dict) else None))
                    if close_requested:
                        break
                recv_task = asyncio.create_task(ws.receive_text())
            # P1-02: store.sweep_approvals() invokes the registered notifier which queues expiry +
            # forced-stop frames onto ANY connected device, regardless of which path triggered it.
            try:
                store.sweep_approvals()
            except Exception:
                pass
            # sweeper: grace / cancel 10s forced transitions happen in DB; SSE reads DB.
            store.sweep_leases()
            # WP3: control plane pushes a fresh root-signed broker_key_status periodically.
            interval = float(config.BROKER_KEY_STATUS_INTERVAL_S)
            if interval > 0 and time.time() - last_key_status_s >= interval:
                last_key_status_s = time.time()
                try:
                    key_data = signing.sync_broker_keys(device_id)
                    for kf in _broker_key_frames(device_id, key_data, include_revocation=True):
                        await _send_json(ws, kf)
                except Exception:
                    pass
    except WebSocketDisconnect:
        pass
    except asyncio.CancelledError:
        raise
    except Exception:
        pass
    finally:
        conn.closed = True
        try:
            if recv_task and not recv_task.done():
                recv_task.cancel()
        except Exception:
            pass
        # If replaced by a newer connection, do not mark the device offline.
        if _connections.get(device_id) is conn:
            _connections.pop(device_id, None)
            try:
                store.mark_device_disconnected(device_id, _now_ms(), conn.last_valid_at or None)
            except Exception:
                pass