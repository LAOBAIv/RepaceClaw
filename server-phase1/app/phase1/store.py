"""Phase 1 minimal control-plane store/state machine (SQLite; no execution)."""
from __future__ import annotations

import base64
import hashlib
import json
import re
import secrets
import threading
import time
from typing import Any, Optional

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .. import config, db
from . import signing
from .canonical import canonical_bytes

_DECISION_LOCK = threading.RLock()

HEARTBEAT_INTERVAL_S = 15
DEVICE_TIMEOUT_S = 45
LEASE_TTL_MS = 30_000
OFFLINE_GRACE_S = 60
CANCEL_GRACE_S = 10
OUTBOX_TOKEN_PREFIX = "enc:v1:"
TERMINAL_STATUSES = {"completed", "failed", "canceled"}
VALID_TASK_STATUSES = {"submitted", "queued", "starting", "running", "waiting_approval", "canceling", "completed", "failed", "canceled"}
VALID_DEVICE_MODES = {"local", "always_on"}
VALID_RISK = {"low", "medium", "high", "critical"}
# P1-01: device-originated runtime_event types are strictly allow-listed.  Internal/control
# projections (runtime_result / approval_required / approval_result / runtime_cancel) cannot be
# injected through report_event; runtime_result has its own guarded WS finalize path.
RUNTIME_EVENT_TYPES = frozenset({
    "observe", "log", "heartbeat", "runtime_status", "agent_step",
    "step_completed", "action_result", "progress", "done",
})
RUNTIME_EVENT_TYPE_RE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
_approval_expiry_notifier = None


def set_approval_expiry_notifier(fn) -> None:
    """P1-02: register a process-local callback so ANY sweep path broadcasts stop frames."""
    global _approval_expiry_notifier
    _approval_expiry_notifier = fn


def _validate_runtime_event_type(event_type: Any) -> str:
    if not isinstance(event_type, str) or event_type not in RUNTIME_EVENT_TYPES \
            or not RUNTIME_EVENT_TYPE_RE.fullmatch(event_type):
        raise RuntimeErrorCode(422, "invalid_event_type")
    return event_type


class RuntimeErrorCode(Exception):
    def __init__(self, status_code: int, code: str, message: str = ""):
        super().__init__(code)
        self.status_code = status_code
        self.code = code
        self.message = message or code


def now_ms() -> int:
    return int(time.time() * 1000)


def _audit(action: str, *, actor_id: str = "system", actor_role: str = "system",
           tenant_id: Optional[str] = None, dept_id: Optional[str] = None,
           ip: Optional[str] = None, device_id: Optional[str] = None,
           task_id: Optional[str] = None, step_id: Optional[str] = None,
           approval_id: Optional[str] = None, action_digest: Optional[str] = None,
           result: str = "ok", detail: Optional[dict] = None) -> None:
    with db.conn() as c:
        c.execute(
            "INSERT INTO runtime_audit(ts, tenant_id, dept_id, ip, actor_id, actor_role, device_id,"
            " task_id, step_id, approval_id, action, action_digest, result, detail_json)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (db.now_iso(), tenant_id, dept_id, ip, actor_id, actor_role, device_id,
             task_id, step_id, approval_id, action, action_digest, result,
             json.dumps(detail or {}, ensure_ascii=False)),
        )


def _task_audit_fields(task: Any) -> tuple[Optional[str], Optional[str]]:
    """Extract (tenant_id, dept_id) from a task row/dict for complete audit context."""
    d = dict(task)
    tenant = d.get("tenant_id") or config.DEFAULT_TENANT
    dept = d.get("owner_dept_id") or d.get("dept_id")
    return tenant, dept


# ---------------- Fix1: approval guard / self-approval / outbox helpers ----------------

class _ExpiredInTx(Exception):
    pass


def _reject_approval(c: Any, *, code: str, audit_action: str, reason: str,
                     task: Any, device_id: str, worker_id: str,
                     step_id: Optional[str] = None, approval_id: Optional[str] = None,
                     action_digest: Optional[str] = None,
                     detail: Optional[dict] = None) -> None:
    """Persist an approval rejection audit and abort the enclosing transaction.

    No state-changing writes have been executed in the enclosing transaction before this
    guard is called, so an explicit commit of only the audit row is safe and survives the
    subsequent exception rollback.
    """
    tenant_id, dept_id = _task_audit_fields(task)
    c.execute(
        "INSERT INTO runtime_audit(ts, tenant_id, dept_id, ip, actor_id, actor_role, device_id,"
        " task_id, step_id, approval_id, action, action_digest, result, detail_json)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (db.now_iso(), tenant_id, dept_id, None, worker_id, "worker", device_id,
         task["task_id"], step_id, approval_id, audit_action, action_digest, "denied",
         json.dumps({"reason": reason, **(detail or {})}, ensure_ascii=False)),
    )
    c.commit()
    raise RuntimeErrorCode(409, code, reason)


def _guard_completion_approval(c: Any, task: Any, body: dict, trigger: str) -> None:
    """R-03 / P0-01 strict fail-closed completion guard.

    - pending approval or waiting_approval forbids terminalization;
    - if any allowed approval exists, completion MUST carry approval_id, step_id,
      action_digest and attempt, and all must match that exact allowed approval row
      (same task/step/digest/attempt) and be unexpired. Omission is rejected with
      409 `approval_mismatch` + audit (no compatible-omission bypass).
    """
    task_id = task["task_id"]
    device_id = task["device_id"]
    worker_id = str(body.get("worker_id") or "")
    pending = c.execute(
        "SELECT * FROM runtime_approvals WHERE task_id=? AND status='pending'"
        " ORDER BY created_at DESC LIMIT 1",
        (task_id,),
    ).fetchone()
    if pending or task["status"] == "waiting_approval":
        _reject_approval(
            c, code="approval_pending", audit_action="approval_bypass_rejected",
            reason="approval_pending", task=task, device_id=device_id, worker_id=worker_id,
            step_id=pending["step_id"] if pending else None,
            approval_id=pending["approval_id"] if pending else None,
            action_digest=pending["action_digest"] if pending else None,
            detail={"trigger": trigger, "task_status": task["status"],
                    "pending_approval": bool(pending)},
        )
    allowed = c.execute(
        "SELECT * FROM runtime_approvals WHERE task_id=? AND status='allowed'"
        " ORDER BY decided_at DESC, created_at DESC",
        (task_id,),
    ).fetchall()
    if not allowed:
        return
    payload = body.get("payload") if isinstance(body.get("payload"), dict) else {}
    claimed_id = body.get("approval_id") if body.get("approval_id") is not None else payload.get("approval_id")
    claimed_step = body.get("step_id") if body.get("step_id") is not None else payload.get("step_id")
    claimed_digest = body.get("action_digest") if body.get("action_digest") is not None else payload.get("action_digest")
    raw_attempts = [x for x in (body.get("attempt"), payload.get("attempt")) if x is not None]
    missing: list[str] = []
    if not isinstance(claimed_id, str) or not claimed_id:
        missing.append("approval_id")
    if not isinstance(claimed_step, str) or not claimed_step:
        missing.append("step_id")
    if not isinstance(claimed_digest, str) or not claimed_digest:
        missing.append("action_digest")
    if not raw_attempts:
        missing.append("attempt")
    chosen = None
    if isinstance(claimed_id, str) and claimed_id:
        for row in allowed:
            if row["approval_id"] == claimed_id:
                chosen = row
                break
        if chosen is None:
            _reject_approval(
                c, code="approval_mismatch", audit_action="approval_mismatch",
                reason="approval_id_mismatch", task=task, device_id=device_id, worker_id=worker_id,
                step_id=claimed_step if isinstance(claimed_step, str) else None,
                approval_id=str(claimed_id),
                action_digest=claimed_digest if isinstance(claimed_digest, str) else None,
                detail={"trigger": trigger, "claimed_approval_id": str(claimed_id),
                        "allowed_approvals": [r["approval_id"] for r in allowed]},
            )
    if missing:
        _reject_approval(
            c, code="approval_mismatch", audit_action="approval_mismatch",
            reason="missing_approval_binding:" + ",".join(missing), task=task,
            device_id=device_id, worker_id=worker_id,
            step_id=claimed_step if isinstance(claimed_step, str) else None,
            approval_id=chosen["approval_id"] if chosen else (str(claimed_id) if claimed_id else None),
            action_digest=claimed_digest if isinstance(claimed_digest, str) else None,
            detail={"trigger": trigger, "missing": missing,
                    "allowed_approvals": [r["approval_id"] for r in allowed]},
        )
    if chosen is None:
        # claimed_id was absent but missing check above already rejected. Defensive fallback.
        _reject_approval(
            c, code="approval_mismatch", audit_action="approval_mismatch",
            reason="approval_id_missing", task=task, device_id=device_id, worker_id=worker_id,
            step_id=claimed_step if isinstance(claimed_step, str) else None,
            action_digest=claimed_digest if isinstance(claimed_digest, str) else None,
            detail={"trigger": trigger},
        )
    expected_attempt = int(task["attempt"] if task["attempt"] is not None else 1)
    mismatches: list[str] = []
    if str(claimed_step) != str(chosen["step_id"]):
        mismatches.append("step_id_mismatch")
    if str(claimed_digest) != str(chosen["action_digest"]):
        mismatches.append("action_digest_mismatch")
    for ca in raw_attempts:
        try:
            if isinstance(ca, bool) or int(ca) != expected_attempt:
                mismatches.append("attempt_mismatch")
                break
        except Exception:
            mismatches.append("attempt_mismatch")
            break
    if mismatches:
        _reject_approval(
            c, code="approval_mismatch", audit_action="approval_mismatch",
            reason=",".join(mismatches), task=task, device_id=device_id, worker_id=worker_id,
            step_id=str(chosen["step_id"] or ""), approval_id=str(chosen["approval_id"]),
            action_digest=str(chosen["action_digest"] or ""),
            detail={"trigger": trigger, "mismatches": mismatches,
                    "claimed_step_id": claimed_step, "claimed_action_digest": claimed_digest,
                    "claimed_attempts": raw_attempts},
        )
    if now_ms() >= int(chosen["expires_at"]):
        _reject_approval(
            c, code="approval_expired", audit_action="approval_mismatch",
            reason="approval_expired", task=task, device_id=device_id, worker_id=worker_id,
            step_id=str(chosen["step_id"] or ""), approval_id=str(chosen["approval_id"]),
            action_digest=str(chosen["action_digest"] or ""),
            detail={"trigger": trigger, "expires_at": int(chosen["expires_at"])},
        )


def _reject_identity(c: Any, *, status_code: int, code: str, reason: str,
                      device_id: str, worker_id: str, task_id: Optional[str] = None,
                      trigger: str = "", action_digest: Optional[str] = None,
                      tenant_id: Optional[str] = None, dept_id: Optional[str] = None) -> None:
    """R-05/P2-02: audit rejected attempts with complete tenant/dept/task/digest context."""
    if task_id and (tenant_id is None or dept_id is None):
        trow = c.execute("SELECT tenant_id, owner_dept_id FROM tasks WHERE task_id=?",
                         (task_id,)).fetchone()
        if trow:
            tenant_id = tenant_id if tenant_id is not None else trow["tenant_id"]
            dept_id = dept_id if dept_id is not None else trow["owner_dept_id"]
    c.execute(
        "INSERT INTO runtime_audit(ts, tenant_id, dept_id, actor_id, actor_role, device_id,"
        " task_id, action, action_digest, result, detail_json)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        (db.now_iso(), tenant_id, dept_id, worker_id or "unknown", "worker", device_id, task_id,
         "approval_mismatch", action_digest, "denied",
         json.dumps({"reason": reason, "trigger": trigger, "code": code}, ensure_ascii=False)),
    )
    c.commit()
    raise RuntimeErrorCode(status_code, code, reason)


def _approval_grant_frames(task: Any, ap: Any, grant: dict) -> list[dict]:
    """Build the three allow-downlink frames; only `broker_grant` carries the token."""
    worker_id = task["worker_id"]
    lease_id = task["lease_id"]
    attempt = int(task["attempt"] if task["attempt"] is not None else 1)
    exp_iso = signing.iso_from_ms(int(grant["expires_at"]) * 1000)
    return [
        {
            "type": "runtime_approval_result",
            "msg_id": "apres_" + secrets.token_hex(8),
            "task_id": ap["task_id"],
            "approval_id": ap["approval_id"],
            "step_id": ap["step_id"],
            "decision": "allow",
            "status": "allowed",
            "action": ap["action"],
            "action_digest": ap["action_digest"],
            "expires_at": exp_iso,
        },
        {
            "type": "approval_resume",
            "msg_id": "apresume_" + secrets.token_hex(8),
            "task_id": ap["task_id"],
            "worker_id": worker_id,
            "step_id": ap["step_id"],
            "approval_id": ap["approval_id"],
            "action_digest": ap["action_digest"],
            "decision": "allow",
            "expires_at": exp_iso,
        },
        {
            "type": "broker_grant",
            "msg_id": "grant_" + secrets.token_hex(8),
            "grant_id": grant["grant_id"],
            "task_id": ap["task_id"],
            "worker_id": worker_id,
            "step_id": ap["step_id"],
            "lease_id": lease_id,
            "attempt": attempt,
            "approval_id": ap["approval_id"],
            "action": ap["action"],
            "action_digest": ap["action_digest"],
            "approval_token": grant["approval_token"],
            "token_expires_at": grant["token_expires_at"],
            "expires_at": grant["expires_at"],
        },
    ]


def _outbox_aead_key() -> bytes:
    return hashlib.sha256(
        b"rc-phase1-outbox-approval-token-v1\n" + str(config.JWT_SECRET).encode("utf-8")
    ).digest()


def _outbox_aad(device_id: str, msg_id: str) -> bytes:
    return f"rc-outbox-v1|{device_id}|{msg_id}".encode("utf-8")


def _outbox_encrypt_payload(device_id: str, msg_id: str, frame: dict) -> str:
    """R-06: never persist plaintext approval_token in device_outbox.payload_json.

    Only `approval_token` is encrypted with AES-256-GCM (key derived from JWT_SECRET with a
    dedicated domain separator, AAD binds device_id+msg_id). The decrypted token is only
    materialized in memory immediately before WS send/mark; HTTP/SSE never see it.
    """
    obj = dict(frame)
    tok = obj.get("approval_token")
    if isinstance(tok, str) and tok and not tok.startswith(OUTBOX_TOKEN_PREFIX):
        nonce = secrets.token_bytes(12)
        ct = AESGCM(_outbox_aead_key()).encrypt(
            nonce, tok.encode("utf-8"), _outbox_aad(device_id, msg_id))
        obj["approval_token"] = OUTBOX_TOKEN_PREFIX + base64.urlsafe_b64encode(nonce + ct).decode("ascii").rstrip("=")
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def _outbox_decrypt_payload(device_id: str, msg_id: str, payload_json: str) -> dict:
    obj = json.loads(payload_json)
    tok = obj.get("approval_token")
    if isinstance(tok, str) and tok.startswith(OUTBOX_TOKEN_PREFIX):
        body = tok[len(OUTBOX_TOKEN_PREFIX):]
        raw = base64.urlsafe_b64decode(body + "=" * (-len(body) % 4))
        if len(raw) < 13:
            raise ValueError("outbox_token_cipher_invalid")
        nonce, ct = raw[:12], raw[12:]
        plain = AESGCM(_outbox_aead_key()).decrypt(
            nonce, ct, _outbox_aad(device_id, msg_id))
        obj["approval_token"] = plain.decode("utf-8")
    return obj


def _broker_key_update_frames(device_id: str, key_update: dict) -> list[dict]:
    """R-01: build key_bundle/key_status frames to be persisted before broker_grant."""
    frames: list[dict] = []
    bundle = key_update.get("bundle")
    status = key_update.get("status")
    if bundle:
        frames.append({
            "type": "key_bundle",
            "msg_id": "kb_" + secrets.token_hex(8),
            "device_id": device_id,
            "bundle_seq": int(bundle["bundle_seq"]),
            "envelope": bundle["envelope"],
        })
    if status:
        frames.append({
            "type": "key_status",
            "msg_id": "ks_" + secrets.token_hex(8),
            "device_id": device_id,
            "status_seq": int(status["status_seq"]),
            "bundle_seq": int(status["bundle_seq"]),
            "envelope": status["envelope"],
        })
    return frames


def _outbox_insert_frame(c: Any, device_id: str, task_id: Optional[str], frame: dict,
                         expires_at: Optional[str]) -> None:
    c.execute(
        "INSERT INTO device_outbox(msg_id, device_id, task_id, frame_type, payload_json,"
        " created_at, expires_at) VALUES(?,?,?,?,?,?,?)",
        (frame["msg_id"], device_id, task_id, frame["type"],
         _outbox_encrypt_payload(device_id, frame["msg_id"], frame), db.now_iso(), expires_at),
    )


def outbox_list_pending(device_id: str, task_id: Optional[str] = None) -> list[dict]:
    """R-02: pending = not yet successfully sent and not acknowledged.

    `delivered_at` is written ONLY after a WS send returns successfully or on
    `device_outbox_ack`; merely taking/enqueueing frames never marks delivery, so a
    disconnect before send keeps the row pending and it is resent on reconnect.
    """
    now_iso = db.now_iso()
    with db.conn() as c:
        if task_id:
            rows = c.execute(
                "SELECT * FROM device_outbox WHERE device_id=? AND task_id=? AND delivered_at IS NULL"
                " AND ack_at IS NULL AND (expires_at IS NULL OR expires_at>?) ORDER BY rowid",
                (device_id, task_id, now_iso),
            ).fetchall()
        else:
            rows = c.execute(
                "SELECT * FROM device_outbox WHERE device_id=? AND delivered_at IS NULL"
                " AND ack_at IS NULL AND (expires_at IS NULL OR expires_at>?) ORDER BY rowid",
                (device_id, now_iso),
            ).fetchall()
    out = []
    for r in rows:
        try:
            frame = _outbox_decrypt_payload(device_id, r["msg_id"], r["payload_json"])
        except Exception:
            continue
        out.append({"msg_id": r["msg_id"], "task_id": r["task_id"],
                    "frame_type": r["frame_type"], "frame": frame,
                    "delivered_at": r["delivered_at"], "ack_at": r["ack_at"]})
    return out


def outbox_mark_delivered(msg_ids: list[str]) -> None:
    """Record delivery after successful WS send (or ack); never called on mere take/enqueue."""
    if not msg_ids:
        return
    now_iso = db.now_iso()
    with db.conn() as c:
        for mid in msg_ids:
            c.execute("UPDATE device_outbox SET delivered_at=? WHERE msg_id=?",
                      (now_iso, mid))


def outbox_take_frames(device_id: str, task_id: Optional[str] = None) -> list[dict]:
    """Peek pending frames WITHOUT marking delivery (R-02). Caller marks after send/ack."""
    return outbox_list_pending(device_id, task_id)


def outbox_ack(device_id: str, msg_ids: list[str]) -> int:
    if not msg_ids:
        return 0
    now_iso = db.now_iso()
    with db.conn() as c:
        n = 0
        for mid in msg_ids:
            cur = c.execute("UPDATE device_outbox SET ack_at=COALESCE(ack_at, ?),"
                            " delivered_at=COALESCE(delivered_at, ?) WHERE msg_id=? AND device_id=?",
                            (now_iso, now_iso, mid, device_id))
            n += cur.rowcount
    return n


def outbox_cleanup_expired(now_iso: Optional[str] = None) -> int:
    """R-06: delete expired outbox rows (sweeper); returns deleted count."""
    now_iso = now_iso or db.now_iso()
    with db.conn() as c:
        cur = c.execute(
            "DELETE FROM device_outbox WHERE expires_at IS NOT NULL AND expires_at<=?", (now_iso,))
        return int(cur.rowcount or 0)


# ---------------- switches ----------------

def runtime_switch_enabled(scope: str, scope_id: str = "") -> bool:
    with db.conn() as c:
        row = c.execute(
            "SELECT enabled FROM runtime_switches WHERE scope=? AND scope_id=?",
            (scope, scope_id),
        ).fetchone()
    return bool(row and row["enabled"])


def runtime_enabled(tenant_id: Optional[str]) -> bool:
    if not runtime_switch_enabled("global", ""):
        return False
    if tenant_id:
        with db.conn() as c:
            row = c.execute(
                "SELECT enabled FROM runtime_switches WHERE scope='tenant' AND scope_id=?",
                (tenant_id,),
            ).fetchone()
        if row is not None and not row["enabled"]:
            return False
    return True


def set_runtime_switch(scope: str, scope_id: str, enabled: bool,
                       in_flight_policy: str = "drain", reason: str = "test_fixture",
                       updated_by: str = "system") -> None:
    """Internal helper ONLY. Not exposed over HTTP in WP1."""
    if scope not in ("global", "tenant", "device"):
        raise RuntimeErrorCode(400, "invalid_scope")
    with db.conn() as c:
        c.execute(
            "INSERT INTO runtime_switches(scope, scope_id, enabled, in_flight_policy, reason,"
            " updated_by, updated_at) VALUES(?,?,?,?,?,?,?)"
            " ON CONFLICT(scope, scope_id) DO UPDATE SET enabled=excluded.enabled,"
            " in_flight_policy=excluded.in_flight_policy, reason=excluded.reason,"
            " updated_by=excluded.updated_by, updated_at=excluded.updated_at",
            (scope, scope_id or "", 1 if enabled else 0, in_flight_policy, reason, updated_by, db.now_iso()),
        )
    _audit("runtime_switch_set", actor_id=updated_by, detail={"scope": scope, "scope_id": scope_id, "enabled": enabled})


# ---------------- devices ----------------

def _device_view(row: Any) -> dict:
    d = dict(row)
    for field in ("capabilities", "capability_details"):
        if field in d and isinstance(d[field], str):
            try:
                d[field] = json.loads(d[field])
            except Exception:
                d[field] = [] if field == "capabilities" else {}
    return d


def get_device(device_id: str) -> Optional[dict]:
    with db.conn() as c:
        row = c.execute("SELECT * FROM devices WHERE device_id=?", (device_id,)).fetchone()
    return _device_view(row) if row else None


def list_runtime_devices(principal: dict) -> list[dict]:
    with db.conn() as c:
        if principal.get("role") == "platform_admin":
            rows = c.execute("SELECT * FROM devices WHERE mode IS NOT NULL ORDER BY created_at DESC").fetchall()
        else:
            rows = c.execute(
                "SELECT * FROM devices WHERE owner_id=? AND mode IS NOT NULL ORDER BY created_at DESC",
                (principal["user_id"],),
            ).fetchall()
    return [_device_view(r) for r in rows]


def _device_online(device: dict, now: Optional[int] = None) -> bool:
    last = device.get("last_seen")
    if not last:
        return False
    return (now_ms() if now is None else now) - int(last) <= DEVICE_TIMEOUT_S * 1000


def register_device(principal: dict, body: dict) -> tuple[dict, str]:
    mode = body.get("mode", "local")
    if mode not in VALID_DEVICE_MODES:
        raise RuntimeErrorCode(422, "invalid_device_mode")
    if mode != "local":
        raise RuntimeErrorCode(422, "mode_not_enabled_in_phase1", "Phase 1 only enables local Windows node")
    provider = body.get("provider", "device_local")
    if provider != "device_local":
        raise RuntimeErrorCode(422, "provider_unavailable")
    os_name = (body.get("os") or "windows").lower()
    if os_name not in ("windows", "win32"):
        raise RuntimeErrorCode(422, "os_not_enabled_in_phase1")
    capabilities = body.get("capabilities") or []
    if not isinstance(capabilities, list) or not all(isinstance(x, str) and x for x in capabilities):
        raise RuntimeErrorCode(422, "invalid_capabilities")
    details = body.get("capability_details") or {}
    if not isinstance(details, dict):
        raise RuntimeErrorCode(422, "invalid_capability_details")
    display_name = body.get("display_name") or "未命名设备"
    device_id = body.get("device_id") or ("dev_" + secrets.token_hex(8))
    if not isinstance(device_id, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{4,128}", device_id):
        raise RuntimeErrorCode(422, "invalid_device_id")
    tenant_id = principal.get("tenant_id") or config.DEFAULT_TENANT
    boot_id = body.get("boot_id") or ""
    ts = db.now_iso()
    fingerprint = hashlib.sha256(("rc-device-fingerprint-v1\n" + device_id).encode("utf-8")).hexdigest()
    with db.conn() as c:
        existing = c.execute("SELECT * FROM devices WHERE device_id=?", (device_id,)).fetchone()
        if existing and existing["owner_id"] != principal["user_id"]:
            raise RuntimeErrorCode(403, "device_owned_by_other_user")
        new_token_version = int(existing["token_version"] or 1) + 1 if existing else 1
        if existing:
            c.execute(
                "UPDATE devices SET display_name=?, kind='remote', os=?, capabilities=?,"
                " capability_details=?, mode=?, provider=?, protocol_epoch=?, boot_id=?,"
                " agent_version=?, platform=?, os_version=?, arch=?, tenant_id=?,"
                " token_version=?, device_fingerprint_sha256=COALESCE(device_fingerprint_sha256, ?)"
                " WHERE device_id=?",
                (display_name, os_name, json.dumps(capabilities, ensure_ascii=False),
                 json.dumps(details, ensure_ascii=False), mode, provider,
                 int(body.get("protocol_epoch") or 1), boot_id,
                 body.get("agent_version") or "", body.get("platform") or os_name,
                 body.get("os_version") or "", body.get("arch") or "", tenant_id,
                 new_token_version, fingerprint, device_id),
            )
        else:
            c.execute(
                "INSERT INTO devices(device_id, owner_id, display_name, kind, os, capabilities,"
                " agent_version, platform, os_version, arch, created_at, capability_details, mode,"
                " provider, protocol_epoch, boot_id, tenant_id, token_version, approved,"
                " runtime_enabled, device_fingerprint_sha256)"
                " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (device_id, principal["user_id"], display_name, "remote", os_name,
                 json.dumps(capabilities, ensure_ascii=False), body.get("agent_version") or "",
                 body.get("platform") or os_name, body.get("os_version") or "",
                 body.get("arch") or "", ts, json.dumps(details, ensure_ascii=False),
                 mode, provider, int(body.get("protocol_epoch") or 1), boot_id, tenant_id,
                 new_token_version, 0, 0, fingerprint),
            )
        # re-registration increments token_version and revokes all old/pending tokens
        now_s = int(time.time())
        c.execute(
            "UPDATE device_tokens SET status='revoked', revoked_at=? WHERE device_id=?"
            " AND status IN ('active','rotated')",
            (now_s, device_id),
        )
        c.execute(
            "UPDATE device_token_refreshes SET expires_at=? WHERE device_id=? AND acked_at IS NULL",
            (now_s, device_id),
        )
        jti = "dt_" + secrets.token_hex(16)
        c.execute(
            "INSERT INTO device_tokens(jti, device_id, token_version, status, issued_at, expires_at, not_after)"
            " VALUES(?,?,?,?,?,?,?)",
            (jti, device_id, new_token_version, "active", now_s,
             now_s + config.DEVICE_TOKEN_TTL_SECONDS, now_s + config.DEVICE_TOKEN_TTL_SECONDS),
        )
        c.execute("UPDATE devices SET current_jti=?, token_version=? WHERE device_id=?",
                  (jti, new_token_version, device_id))
    from ..security import create_device_token
    token = create_device_token(device_id, principal["user_id"], jti=jti,
                                 token_version=new_token_version)
    _audit("device_registered", actor_id=principal["user_id"], actor_role=principal.get("role"),
           tenant_id=tenant_id, device_id=device_id, detail={"mode": mode, "provider": provider})
    dev = get_device(device_id)
    assert dev is not None
    return dev, token


def approve_device(principal: dict, device_id: str) -> dict:
    dev = get_device(device_id)
    if not dev:
        raise RuntimeErrorCode(404, "device_not_found")
    if principal.get("role") != "platform_admin" and dev["owner_id"] != principal["user_id"]:
        raise RuntimeErrorCode(403, "forbidden")
    if not runtime_enabled(dev.get("tenant_id")):
        raise RuntimeErrorCode(409, "runtime_disabled")
    if not runtime_switch_enabled("device", device_id):
        # absent device row means inherit tenant/global; explicit disabled row blocks
        with db.conn() as c:
            row = c.execute("SELECT enabled FROM runtime_switches WHERE scope='device' AND scope_id=?", (device_id,)).fetchone()
        if row is not None and not row["enabled"]:
            raise RuntimeErrorCode(409, "device_disabled")
    with db.conn() as c:
        c.execute("UPDATE devices SET approved=1, runtime_enabled=1 WHERE device_id=?", (device_id,))
    _audit("device_approved", actor_id=principal["user_id"], tenant_id=dev.get("tenant_id"), device_id=device_id)
    return get_device(device_id) or dev


def _converge_device_tasks(device_id: str, error_code: str) -> None:
    with db.conn() as c:
        rows = c.execute(
            "SELECT task_id FROM tasks WHERE device_id=? AND status NOT IN ('completed','failed','canceled')",
            (device_id,),
        ).fetchall()
    for r in rows:
        fail_task(r["task_id"], error_code, lease_state="revoked")


def disable_device(principal: dict, device_id: str, reason: str = "user_disabled") -> dict:
    dev = get_device(device_id)
    if not dev:
        raise RuntimeErrorCode(404, "device_not_found")
    if principal.get("role") != "platform_admin" and dev["owner_id"] != principal["user_id"]:
        raise RuntimeErrorCode(403, "forbidden")
    with db.conn() as c:
        c.execute(
            "UPDATE devices SET runtime_enabled=0, disabled_at=?, disabled_reason=? WHERE device_id=?",
            (db.now_iso(), reason, device_id),
        )
    # revoke active tokens (emergency stop)
    revoke_device_tokens(device_id, reason=reason)
    _converge_device_tasks(device_id, "device_disabled")
    _audit("device_disabled", actor_id=principal["user_id"], tenant_id=dev.get("tenant_id"),
           device_id=device_id, detail={"reason": reason})
    return get_device(device_id) or dev


def revoke_device_tokens(device_id: str, reason: str = "token_revoked") -> int:
    now_s = int(time.time())
    with db.conn() as c:
        cur = c.execute(
            "UPDATE device_tokens SET status='revoked', revoked_at=? WHERE device_id=? AND status IN ('active','rotated')",
            (now_s, device_id),
        )
        c.execute(
            "UPDATE device_token_refreshes SET expires_at=? WHERE device_id=? AND acked_at IS NULL",
            (now_s, device_id),
        )
        c.execute(
            "UPDATE devices SET token_version=COALESCE(token_version,1)+1, current_jti=NULL,"
            " runtime_enabled=0, disabled_at=COALESCE(disabled_at, ?),"
            " disabled_reason=COALESCE(disabled_reason, ?) WHERE device_id=?",
            (db.now_iso(), reason, device_id),
        )
    _converge_device_tasks(device_id, "device_disabled")
    _audit("device_tokens_revoked", device_id=device_id, detail={"reason": reason})
    return cur.rowcount


# ---------------- WP3: device token refresh state machine ----------------

def check_device_token(device_id: str, jti: str, payload_token_version: Optional[int] = None,
                       now_s: Optional[int] = None) -> tuple[str, Optional[dict]]:
    """Resolve a device token jti against current/pending refresh state (v2.2 §5.3)."""
    now_s = int(time.time()) if now_s is None else int(now_s)
    dev = get_device(device_id)
    if not dev:
        return "device_not_found", None
    if payload_token_version is not None and int(payload_token_version) != int(dev.get("token_version") or 0):
        return "token_version_mismatch", None
    with db.conn() as c:
        row = c.execute("SELECT * FROM device_tokens WHERE jti=? AND device_id=?",
                        (jti, device_id)).fetchone()
        if not row:
            return "token_revoked", None
        row_d = dict(row)
        if row["status"] == "rotated":
            return "token_rotated", row_d
        if row["status"] == "revoked":
            return "token_revoked", row_d
        if int(row["expires_at"]) <= now_s:
            return "token_expired", row_d
        cur = dev.get("current_jti")
        if jti == cur and row["status"] == "active":
            return "ok_current", row_d
        if row["status"] == "active" and cur:
            refresh = c.execute(
                "SELECT * FROM device_token_refreshes WHERE device_id=? AND old_jti=? AND new_jti=?"
                " AND acked_at IS NULL ORDER BY sent_at DESC LIMIT 1",
                (device_id, cur, jti),
            ).fetchone()
            if refresh:
                row_d["refresh_id"] = refresh["refresh_id"]
                return "ok_pending", row_d
    return "token_revoked", row_d


def create_or_get_token_refresh(device_id: str, now_s: Optional[int] = None, *,
                                force: bool = False, resend: bool = False) -> Optional[dict]:
    """Create (or return pending) device token refresh; token_version unchanged."""
    now_s = int(time.time()) if now_s is None else int(now_s)
    from ..security import create_device_token
    with db.conn() as c:
        dev = c.execute("SELECT * FROM devices WHERE device_id=?", (device_id,)).fetchone()
        if not dev:
            raise RuntimeErrorCode(404, "device_not_found")
        if dev["disabled_at"]:
            raise RuntimeErrorCode(403, "device_disabled")
        current_jti = dev["current_jti"]
        pending = c.execute(
            "SELECT r.*, t.issued_at, t.expires_at, t.token_version"
            " FROM device_token_refreshes r JOIN device_tokens t ON t.jti=r.new_jti"
            " WHERE r.device_id=? AND r.acked_at IS NULL AND t.status='active' AND t.expires_at>?"
            " ORDER BY r.sent_at DESC LIMIT 1",
            (device_id, now_s),
        ).fetchone()
        if pending:
            if pending["old_jti"] != current_jti:
                if current_jti == pending["new_jti"]:
                    c.execute(
                        "UPDATE device_token_refreshes SET acked_at=COALESCE(acked_at,?) WHERE refresh_id=?",
                        (now_s, pending["refresh_id"]),
                    )
                return None
            if resend:
                c.execute(
                    "UPDATE device_token_refreshes SET retry_count=retry_count+1 WHERE refresh_id=?",
                    (pending["refresh_id"],),
                )
            token = create_device_token(
                device_id, str(dev["owner_id"]), jti=str(pending["new_jti"]),
                token_version=int(pending["token_version"]),
                issued_at=int(pending["issued_at"]), expires_at=int(pending["expires_at"]),
            )
            return {
                "refresh_id": str(pending["refresh_id"]),
                "token": token,
                "jti": str(pending["new_jti"]),
                "expires_at": int(pending["expires_at"]),
                "token_version": int(pending["token_version"]),
                "old_jti": str(pending["old_jti"]),
                "retry_count": int(pending["retry_count"] or 0) + (1 if resend else 0),
            }
        cur = None
        if current_jti:
            cur = c.execute(
                "SELECT * FROM device_tokens WHERE jti=? AND device_id=? AND status='active'",
                (current_jti, device_id),
            ).fetchone()
        if not cur:
            if force:
                raise RuntimeErrorCode(409, "token_not_active")
            return None
        if not force and int(cur["expires_at"]) - now_s > int(config.DEVICE_TOKEN_REFRESH_TRIGGER_S):
            return None
        token_version = int(cur["token_version"] if cur["token_version"] is not None
                            else (dev["token_version"] or 1))
        new_jti = "dt_" + secrets.token_hex(16)
        refresh_id = "rf_" + secrets.token_hex(12)
        expires_at = now_s + int(config.DEVICE_TOKEN_REFRESH_TTL_SECONDS)
        c.execute(
            "INSERT INTO device_tokens(jti, device_id, token_version, status, issued_at, expires_at,"
            " not_after, refresh_id) VALUES(?,?,?,?,?,?,?,?)",
            (new_jti, device_id, token_version, "active", now_s, expires_at, expires_at, refresh_id),
        )
        # devices.current_jti intentionally stays on old jti until ack or new-jti handshake
        c.execute(
            "UPDATE device_tokens SET successor_jti=?, refresh_id=? WHERE jti=?",
            (new_jti, refresh_id, cur["jti"]),
        )
        c.execute(
            "INSERT INTO device_token_refreshes(refresh_id, device_id, old_jti, new_jti,"
            " sent_at, expires_at, retry_count) VALUES(?,?,?,?,?,?,0)",
            (refresh_id, device_id, cur["jti"], new_jti, now_s, expires_at),
        )
        c.execute(
            "INSERT INTO runtime_audit(ts, device_id, action, result, detail_json) VALUES(?,?,?,?,?)",
            (db.now_iso(), device_id, "device_token_refreshed", "ok",
             json.dumps({"refresh_id": refresh_id, "old_jti": cur["jti"], "new_jti": new_jti,
                         "token_version": token_version}, ensure_ascii=False)),
        )
        token = create_device_token(
            device_id, str(dev["owner_id"]), jti=new_jti, token_version=token_version,
            issued_at=now_s, expires_at=expires_at,
        )
        return {
            "refresh_id": refresh_id,
            "token": token,
            "jti": new_jti,
            "expires_at": expires_at,
            "token_version": token_version,
            "old_jti": str(cur["jti"]),
            "retry_count": 0,
        }


def ack_token_refresh(device_id: str, refresh_id: str, new_jti: str,
                      now_s: Optional[int] = None) -> dict:
    """Persist refresh ack: current_jti=new, old jti rotated/revoked immediately."""
    now_s = int(time.time()) if now_s is None else int(now_s)
    with db.conn() as c:
        refresh = c.execute(
            "SELECT * FROM device_token_refreshes WHERE refresh_id=? AND device_id=?",
            (refresh_id, device_id),
        ).fetchone()
        if not refresh:
            raise RuntimeErrorCode(404, "refresh_not_found")
        if str(refresh["new_jti"]) != new_jti:
            raise RuntimeErrorCode(409, "refresh_mismatch")
        dev = c.execute("SELECT * FROM devices WHERE device_id=?", (device_id,)).fetchone()
        if not dev:
            raise RuntimeErrorCode(404, "device_not_found")
        if dev["disabled_at"]:
            raise RuntimeErrorCode(403, "device_disabled")
        if refresh["acked_at"] is not None and dev["current_jti"] == new_jti:
            return {"ack": True, "duplicate": True, "refresh_id": refresh_id,
                    "jti": new_jti, "current_jti": new_jti, "old_jti": str(refresh["old_jti"])}
        # P1-04: an expired refresh/materialized token must never become current_jti.
        if refresh["expires_at"] is not None and int(refresh["expires_at"]) <= now_s:
            raise RuntimeErrorCode(409, "refresh_expired")
        new_tok = c.execute(
            "SELECT * FROM device_tokens WHERE jti=? AND device_id=?", (new_jti, device_id)
        ).fetchone()
        if not new_tok or new_tok["status"] != "active" or int(new_tok["expires_at"]) <= now_s:
            raise RuntimeErrorCode(409, "refresh_expired")
        if dev["current_jti"] not in (refresh["old_jti"], new_jti):
            raise RuntimeErrorCode(409, "stale_refresh")
        c.execute(
            "UPDATE device_token_refreshes SET acked_at=COALESCE(acked_at,?) WHERE refresh_id=?",
            (now_s, refresh_id),
        )
        c.execute("UPDATE devices SET current_jti=? WHERE device_id=?", (new_jti, device_id))
        c.execute(
            "UPDATE device_tokens SET status='rotated', rotated_at=?, revoked_at=?,"
            " refresh_ack_at=?, successor_jti=? WHERE device_id=? AND jti=?",
            (now_s, now_s, now_s, new_jti, device_id, refresh["old_jti"]),
        )
        c.execute(
            "INSERT INTO runtime_audit(ts, device_id, action, result, detail_json) VALUES(?,?,?,?,?)",
            (db.now_iso(), device_id, "device_token_refresh_ack", "ok",
             json.dumps({"refresh_id": refresh_id, "old_jti": str(refresh["old_jti"]),
                         "new_jti": new_jti}, ensure_ascii=False)),
        )
    return {"ack": True, "duplicate": False, "refresh_id": refresh_id, "jti": new_jti,
            "current_jti": new_jti, "old_jti": str(refresh["old_jti"])}


def finalize_token_refresh_on_new_handshake(device_id: str, new_jti: str,
                                             now_s: Optional[int] = None) -> Optional[dict]:
    """If new jti first handshakes before ack, switch current_jti and rotate old jti."""
    now_s = int(time.time()) if now_s is None else int(now_s)
    with db.conn() as c:
        dev = c.execute("SELECT * FROM devices WHERE device_id=?", (device_id,)).fetchone()
        if not dev or dev["disabled_at"]:
            return None
        if dev["current_jti"] == new_jti:
            c.execute(
                "UPDATE device_token_refreshes SET acked_at=COALESCE(acked_at,?)"
                " WHERE device_id=? AND new_jti=?",
                (now_s, device_id, new_jti),
            )
            return None
        token = c.execute(
            "SELECT * FROM device_tokens WHERE jti=? AND device_id=? AND status='active'",
            (new_jti, device_id),
        ).fetchone()
        if not token:
            return None
        if int(token["token_version"]) != int(dev["token_version"] or 1):
            return None
        if int(token["expires_at"]) <= now_s:
            return None
        refresh = c.execute(
            "SELECT * FROM device_token_refreshes WHERE device_id=? AND new_jti=?"
            " ORDER BY sent_at DESC LIMIT 1",
            (device_id, new_jti),
        ).fetchone()
        if not refresh or dev["current_jti"] != refresh["old_jti"]:
            return None
        c.execute("UPDATE devices SET current_jti=? WHERE device_id=?", (new_jti, device_id))
        c.execute(
            "UPDATE device_tokens SET status='rotated', rotated_at=?, revoked_at=?,"
            " refresh_ack_at=COALESCE(refresh_ack_at, ?), successor_jti=?"
            " WHERE device_id=? AND jti=?",
            (now_s, now_s, now_s, new_jti, device_id, refresh["old_jti"]),
        )
        c.execute(
            "UPDATE device_token_refreshes SET acked_at=COALESCE(acked_at,?) WHERE refresh_id=?",
            (now_s, refresh["refresh_id"]),
        )
        c.execute(
            "INSERT INTO runtime_audit(ts, device_id, action, result, detail_json) VALUES(?,?,?,?,?)",
            (db.now_iso(), device_id, "device_token_refresh_first_handshake", "ok",
             json.dumps({"refresh_id": refresh["refresh_id"], "old_jti": str(refresh["old_jti"]),
                         "new_jti": new_jti}, ensure_ascii=False)),
        )
    return {"refresh_id": str(refresh["refresh_id"]), "old_jti": str(refresh["old_jti"]),
            "new_jti": new_jti}


def heartbeat_device(device_id: str, boot_id: Optional[str] = None) -> dict:
    dev = get_device(device_id)
    if not dev:
        raise RuntimeErrorCode(404, "device_not_found")
    if dev.get("disabled_at"):
        raise RuntimeErrorCode(403, "device_disabled")
    if not dev.get("approved"):
        raise RuntimeErrorCode(403, "device_not_approved")
    now = now_ms()
    with db.conn() as c:
        c.execute(
            "UPDATE devices SET last_seen=?, last_seen_at=?, boot_id=COALESCE(?, boot_id) WHERE device_id=?",
            (now, db.now_iso(), boot_id, device_id),
        )
        # active leases renewed (if already past expiry, sweeper moves to grace first)
    sweep_leases()
    with db.conn() as c:
        c.execute(
            "UPDATE task_leases SET expires_at=?, renewed_at=? WHERE device_id=? AND state='active'",
            (now + LEASE_TTL_MS, now, device_id),
        )
    return get_device(device_id) or dev


# ---------------- lease sweeper & lease API ----------------

def _refresh_busy(c: Any, device_id: Optional[str] = None) -> None:
    if device_id:
        n = c.execute(
            "SELECT COUNT(*) AS n FROM task_leases WHERE device_id=? AND state IN ('active','grace')",
            (device_id,),
        ).fetchone()["n"]
        c.execute("UPDATE devices SET busy=? WHERE device_id=?", (1 if n else 0, device_id))
    else:
        c.execute(
            "UPDATE devices SET busy=CASE WHEN EXISTS("
            "SELECT 1 FROM task_leases l WHERE l.device_id=devices.device_id AND l.state IN ('active','grace'))"
            " THEN 1 ELSE 0 END"
        )


def sweep_approvals(now: Optional[int] = None) -> list[dict]:
    """R-04: expire pending AND allowed approvals and converge their tasks deterministically.

    Allowed approval expiry releases leases, fails the task with `approval_expired`, appends
    approval_result(expired)+done projections, and returns an item so the active WS loop can
    push expiry/stop frames. Pending path keeps Fix1 semantics.
    """
    t = now_ms() if now is None else int(now)
    expired_items: list[dict] = []
    with db.conn() as c:
        rows = c.execute(
            "SELECT * FROM runtime_approvals WHERE status IN ('pending','allowed') AND expires_at<=?",
            (t,),
        ).fetchall()
        for ap in rows:
            prior_status = str(ap["status"])
            cur = c.execute(
                "UPDATE runtime_approvals SET status='expired', version=version+1"
                " WHERE approval_id=? AND status=? AND version=?",
                (ap["approval_id"], prior_status, int(ap["version"])),
            )
            if cur.rowcount == 0:
                continue
            task = c.execute("SELECT * FROM tasks WHERE task_id=?", (ap["task_id"],)).fetchone()
            if not task:
                continue
            task_terminal = task["status"] in TERMINAL_STATUSES
            if not task_terminal:
                c.execute(
                    "UPDATE tasks SET status='failed', error_code='approval_expired',"
                    " ended_at=?, updated_at=? WHERE task_id=? AND status NOT IN"
                    " ('completed','failed','canceled')",
                    (db.now_iso(), db.now_iso(), task["task_id"]),
                )
                c.execute(
                    "UPDATE task_leases SET state='released' WHERE task_id=? AND state IN ('active','grace')",
                    (task["task_id"],),
                )
                c.execute("UPDATE task_queue SET status='done' WHERE task_id=?", (task["task_id"],))
                _append_runtime_event(c, task["task_id"], "approval_result", {
                    "approval_id": ap["approval_id"], "status": "expired", "decision": "expired",
                    "reason": "approval_expired", "step_id": ap["step_id"],
                    "action": ap["action"], "action_digest": ap["action_digest"],
                }, source="control")
                _append_runtime_event(c, task["task_id"], "done", {
                    "status": "failed", "error_code": "approval_expired", "reason": "approval_expired",
                }, source="control")
                _refresh_busy(c, task["device_id"])
            tenant_id, dept_id = _task_audit_fields(task)
            c.execute(
                "INSERT INTO runtime_audit(ts, tenant_id, dept_id, actor_id, actor_role, device_id,"
                " task_id, step_id, approval_id, action, action_digest, result, detail_json)"
                " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (db.now_iso(), tenant_id, dept_id, "system", "system", task["device_id"],
                 task["task_id"], ap["step_id"], ap["approval_id"], "approval_expired",
                 ap["action_digest"], "ok",
                 json.dumps({"expires_at": int(ap["expires_at"]), "prior_status": prior_status,
                             "task_converged": not task_terminal}, ensure_ascii=False)),
            )
            lease = c.execute(
                "SELECT lease_id, worker_id, attempt FROM task_leases WHERE task_id=?"
                " ORDER BY issued_at DESC LIMIT 1", (task["task_id"],)
            ).fetchone()
            expired_items.append({
                "device_id": task["device_id"], "task_id": task["task_id"],
                "approval_id": ap["approval_id"], "step_id": ap["step_id"],
                "action": ap["action"], "action_digest": ap["action_digest"],
                "risk_level": ap["risk_level"], "prior_status": prior_status,
                "lease_id": task["lease_id"] or (lease["lease_id"] if lease else None),
                "worker_id": task["worker_id"] or (lease["worker_id"] if lease else None),
                "attempt": int(task["attempt"] or 1),
                "task_converged": not task_terminal,
            })
    # P1-02: notify the WS layer after the expiry transaction commits, regardless of which
    # caller (heartbeat/report_event/SSE/WS loop) triggered the sweep.
    if expired_items and _approval_expiry_notifier is not None:
        try:
            _approval_expiry_notifier(expired_items)
        except Exception:
            pass
    return expired_items


def sweep_leases(now: Optional[int] = None) -> None:
    t = now_ms() if now is None else now
    sweep_approvals(t)
    # R-06: expire-clean device_outbox so plaintext/ciphertext grants never persist past TTL.
    try:
        outbox_cleanup_expired()
    except Exception:
        pass
    with db.conn() as c:
        # P2-12: prune expired one-time WS ticket consumption markers (tickets are short-lived).
        try:
            c.execute("DELETE FROM ws_ticket_consumed WHERE julianday(consumed_at) < julianday('now','-1 day')")
        except Exception:
            pass
        rows = c.execute("SELECT * FROM task_leases WHERE state IN ('active','grace')").fetchall()
        for r in rows:
            task = c.execute("SELECT * FROM tasks WHERE task_id=?", (r["task_id"],)).fetchone()
            if r["state"] == "active" and t >= r["expires_at"]:
                last_valid = r["renewed_at"] or r["issued_at"]
                offline_at = last_valid + DEVICE_TIMEOUT_S * 1000
                grace_deadline = offline_at + OFFLINE_GRACE_S * 1000
                c.execute(
                    "UPDATE task_leases SET state='grace', offline_at=?, grace_deadline=? WHERE lease_id=?",
                    (offline_at, grace_deadline, r["lease_id"]),
                )
                if task and task["status"] not in TERMINAL_STATUSES:
                    c.execute("UPDATE tasks SET connection_state='disconnected', updated_at=? WHERE task_id=?",
                              (db.now_iso(), r["task_id"]))
                r = c.execute("SELECT * FROM task_leases WHERE lease_id=?", (r["lease_id"],)).fetchone()
            if r["state"] == "grace" and r["grace_deadline"] and t >= r["grace_deadline"]:
                c.execute("UPDATE task_leases SET state='expired' WHERE lease_id=?", (r["lease_id"],))
                if not task or task["status"] in TERMINAL_STATUSES:
                    continue
                if task["status"] == "canceling":
                    # P1-03/P2-05: canceling task whose lease grace expired must still emit the
                    # terminal `done` projection (and complete task_queue) for SSE/Broker parity.
                    cancel_reason = task["cancel_reason"] or "user_canceled"
                    c.execute(
                        "UPDATE tasks SET status='canceled', ended_at=?, updated_at=?, error_code=NULL,"
                        " cancel_reason=COALESCE(cancel_reason,'canceled') WHERE task_id=?",
                        (db.now_iso(), db.now_iso(), r["task_id"]),
                    )
                    c.execute("UPDATE task_queue SET status='done' WHERE task_id=?", (r["task_id"],))
                    _append_runtime_event(c, r["task_id"], "done",
                                          {"status": "canceled", "reason": cancel_reason},
                                          source="sweeper")
                else:
                    c.execute(
                        "UPDATE tasks SET status='failed', error_code='device_offline', ended_at=?, updated_at=?"
                        " WHERE task_id=?",
                        (db.now_iso(), db.now_iso(), r["task_id"]),
                    )
                    c.execute("UPDATE task_queue SET status='done' WHERE task_id=?", (r["task_id"],))
                    _append_runtime_event(c, r["task_id"], "done",
                                          {"status": "failed", "error_code": "device_offline"},
                                          source="sweeper")
        # canceling tasks whose 10s grace elapsed
        for task in c.execute("SELECT * FROM tasks WHERE status='canceling' AND cancel_deadline IS NOT NULL").fetchall():
            if t >= int(task["cancel_deadline"]):
                cancel_reason = task["cancel_reason"] or "user_canceled"
                c.execute(
                    "UPDATE tasks SET status='canceled', ended_at=?, updated_at=?, "
                    "cancel_reason=COALESCE(cancel_reason,'user_canceled') WHERE task_id=?",
                    (db.now_iso(), db.now_iso(), task["task_id"]),
                )
                c.execute("UPDATE task_leases SET state='revoked' WHERE task_id=? AND state IN ('active','grace')",
                          (task["task_id"],))
                c.execute("UPDATE task_queue SET status='done' WHERE task_id=?", (task["task_id"],))
                _append_runtime_event(c, task["task_id"], "done",
                                      {"status": "canceled", "reason": cancel_reason},
                                      source="sweeper")
        _refresh_busy(c)


def _append_runtime_event(c: Any, task_id: str, event_type: str, payload: dict,
                          source: str = "control", source_report_seq: Optional[int] = None) -> int:
    row = c.execute("SELECT COALESCE(MAX(task_seq),0) AS s FROM runtime_events WHERE task_id=?", (task_id,)).fetchone()
    seq = int(row["s"]) + 1
    eid = f"{task_id}:{seq}"
    c.execute(
        "INSERT INTO runtime_events(event_id, task_id, task_seq, event_type, payload_json, source,"
        " source_report_seq, created_at) VALUES(?,?,?,?,?,?,?,?)",
        (eid, task_id, seq, event_type, json.dumps(payload, ensure_ascii=False), source,
         source_report_seq, db.now_iso()),
    )
    return seq


def acquire_lease(device_id: str, body: dict) -> dict:
    task_id = body.get("task_id")
    worker_id = body.get("worker_id")
    boot_id = body.get("boot_id")
    if not task_id or not worker_id or not boot_id:
        raise RuntimeErrorCode(422, "invalid_lease_request")
    sweep_leases()
    dev = get_device(device_id)
    if not dev:
        raise RuntimeErrorCode(404, "device_not_found")
    if dev.get("disabled_at"):
        raise RuntimeErrorCode(403, "device_disabled")
    if not dev.get("approved") or not dev.get("runtime_enabled"):
        raise RuntimeErrorCode(409, "device_not_approved")
    with db.conn() as c:
        task = c.execute("SELECT * FROM tasks WHERE task_id=?", (task_id,)).fetchone()
        if not task:
            raise RuntimeErrorCode(404, "task_not_found")
        if task["runtime"] != "resident" or task["provider"] != "device_local":
            raise RuntimeErrorCode(409, "provider_unavailable")
        if task["device_id"] != device_id:
            raise RuntimeErrorCode(403, "task_device_mismatch")
        if task["status"] in TERMINAL_STATUSES:
            raise RuntimeErrorCode(409, "task_terminal")
        if task["status"] == "canceling":
            raise RuntimeErrorCode(409, "task_canceling")
        existing = c.execute("SELECT * FROM task_leases WHERE task_id=? AND state IN ('active','grace')", (task_id,)).fetchone()
        if existing:
            raise RuntimeErrorCode(409, "lease_exists")
        existing_any = c.execute("SELECT * FROM task_leases WHERE task_id=?", (task_id,)).fetchone()
        if existing_any and int(existing_any["attempt"]) >= 1:
            # Phase 1 frozen: single attempt; re-execution requires a new task_id
            raise RuntimeErrorCode(409, "attempt_not_allowed")
        now = now_ms()
        lease_id = "ls_" + secrets.token_hex(12)
        c.execute(
            "INSERT INTO task_leases(lease_id, task_id, device_id, worker_id, attempt, boot_id,"
            " state, issued_at, expires_at, renewed_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
            (lease_id, task_id, device_id, worker_id, 1, boot_id, "active", now, now + LEASE_TTL_MS, now),
        )
        c.execute(
            "UPDATE tasks SET status='running', worker_id=?, lease_id=?, attempt=1, boot_id=?,"
            " connection_state='connected', updated_at=? WHERE task_id=?",
            (worker_id, lease_id, boot_id, db.now_iso(), task_id),
        )
        c.execute("UPDATE task_queue SET status='claimed' WHERE task_id=?", (task_id,))
        _refresh_busy(c, device_id)
    _audit("lease_acquired", actor_id=worker_id, actor_role="worker", device_id=device_id,
           task_id=task_id, detail={"lease_id": lease_id})
    return get_lease(lease_id) or {}


def get_lease(lease_id: str) -> Optional[dict]:
    sweep_leases()
    with db.conn() as c:
        row = c.execute("SELECT * FROM task_leases WHERE lease_id=?", (lease_id,)).fetchone()
    return dict(row) if row else None


def renew_lease(lease_id: str, device_id: str) -> dict:
    sweep_leases()
    with db.conn() as c:
        lease = c.execute("SELECT * FROM task_leases WHERE lease_id=?", (lease_id,)).fetchone()
        if not lease:
            raise RuntimeErrorCode(404, "lease_not_found")
        if lease["device_id"] != device_id:
            raise RuntimeErrorCode(403, "lease_device_mismatch")
        if lease["state"] not in ("active", "grace"):
            raise RuntimeErrorCode(409, "lease_expired")
        if lease["state"] == "grace" and lease["grace_deadline"] and now_ms() >= int(lease["grace_deadline"]):
            raise RuntimeErrorCode(409, "lease_expired")
        now = now_ms()
        c.execute(
            "UPDATE task_leases SET state='active', expires_at=?, renewed_at=?, grace_deadline=NULL WHERE lease_id=?",
            (now + LEASE_TTL_MS, now, lease_id),
        )
        c.execute("UPDATE tasks SET connection_state='connected', updated_at=? WHERE task_id=?",
                  (db.now_iso(), lease["task_id"]))
    _audit("lease_renewed", actor_id=device_id, actor_role="device", device_id=device_id,
           task_id=lease["task_id"], detail={"lease_id": lease_id})
    return get_lease(lease_id) or {}


# ---------------- user task API ----------------

def _task_owned(principal: dict, task: dict) -> bool:
    if principal.get("role") == "platform_admin":
        return True
    return task.get("owner_user_id") == principal["user_id"]


def create_runtime_task(principal: dict, body: dict) -> dict:
    tenant_id = principal.get("tenant_id") or config.DEFAULT_TENANT
    if not runtime_enabled(tenant_id):
        raise RuntimeErrorCode(409, "runtime_disabled")
    if body.get("runtime", "resident") != "resident":
        raise RuntimeErrorCode(422, "invalid_runtime")
    provider = body.get("provider", "device_local")
    if provider != "device_local":
        raise RuntimeErrorCode(409, "provider_unavailable")
    device_id = body.get("device_id")
    if not device_id:
        raise RuntimeErrorCode(422, "device_id_required")
    dev = get_device(device_id)
    if not dev:
        raise RuntimeErrorCode(404, "device_not_found")
    if principal.get("role") != "platform_admin" and dev["owner_id"] != principal["user_id"]:
        raise RuntimeErrorCode(403, "forbidden_device")
    if dev.get("disabled_at") or not dev.get("approved") or not dev.get("runtime_enabled"):
        raise RuntimeErrorCode(409, "device_not_approved")
    with db.conn() as c:
        row = c.execute("SELECT enabled FROM runtime_switches WHERE scope='device' AND scope_id=? AND enabled=0",
                        (device_id,)).fetchone()
        if row:
            raise RuntimeErrorCode(409, "device_disabled")
    if not _device_online(dev):
        raise RuntimeErrorCode(409, "device_offline")
    instruction = body.get("instruction")
    if not isinstance(instruction, str) or not instruction.strip():
        raise RuntimeErrorCode(422, "instruction_required")
    if len(instruction) > 20000:
        raise RuntimeErrorCode(422, "instruction_too_long")
    task_id = "task_" + secrets.token_hex(12)
    task = db.create_task(
        task_id, body.get("session_id"), device_id, instruction.strip(),
        owner_dept_id=principal.get("dept_id") or db.ROOT_DEPT_ID,
        owner_user_id=principal["user_id"],
        visibility=body.get("visibility") or "private",
    )
    policy = body.get("policy") if isinstance(body.get("policy"), dict) else {}
    policy_json = json.dumps(policy, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    policy_digest = "sha256:" + hashlib.sha256(canonical_bytes(policy)).hexdigest()
    with db.conn() as c:
        c.execute(
            "UPDATE tasks SET runtime='resident', provider='device_local', status='queued',"
            " attempt=1, queue_pos=0, tenant_id=?, policy_json=?, policy_digest=?, updated_at=? WHERE task_id=?",
            (tenant_id, policy_json, policy_digest, db.now_iso(), task_id),
        )
        c.execute(
            "INSERT INTO task_queue(task_id, device_id, tenant_id, enqueued_at, status, order_key)"
            " VALUES(?,?,?,?,'queued',0)",
            (task_id, device_id, tenant_id, db.now_iso()),
        )
    _audit("runtime_task_created", actor_id=principal["user_id"], actor_role=principal.get("role"),
           tenant_id=tenant_id, device_id=device_id, task_id=task_id)
    return db.get_task(task_id) or task


def get_runtime_task(principal: dict, task_id: str) -> dict:
    sweep_leases()
    task = db.get_task(task_id)
    if not task:
        raise RuntimeErrorCode(404, "task_not_found")
    if not _task_owned(principal, task):
        raise RuntimeErrorCode(403, "forbidden")
    return task


def cancel_runtime_task(principal: dict, task_id: str, reason: str = "user_canceled") -> dict:
    sweep_leases()
    task = db.get_task(task_id)
    if not task:
        raise RuntimeErrorCode(404, "task_not_found")
    if not _task_owned(principal, task):
        raise RuntimeErrorCode(403, "forbidden")
    if task["status"] in TERMINAL_STATUSES:
        raise RuntimeErrorCode(409, "task_terminal")
    if task["status"] == "canceling":
        # P2-05: repeated cancel must never extend the 10s forced-cancel deadline.
        raise RuntimeErrorCode(409, "task_canceling")
    now = now_ms()
    with db.conn() as c:
        lease = c.execute("SELECT * FROM task_leases WHERE task_id=? AND state IN ('active','grace')", (task_id,)).fetchone()
        if lease:
            c.execute(
                "UPDATE tasks SET status='canceling', cancel_reason=?, cancel_deadline=?, updated_at=? WHERE task_id=?",
                (reason, now + CANCEL_GRACE_S * 1000, db.now_iso(), task_id),
            )
        else:
            c.execute(
                "UPDATE tasks SET status='canceled', cancel_reason=?, ended_at=?, updated_at=? WHERE task_id=?",
                (reason, db.now_iso(), db.now_iso(), task_id),
            )
            c.execute("UPDATE task_queue SET status='done' WHERE task_id=?", (task_id,))
            _append_runtime_event(c, task_id, "done", {"status": "canceled", "reason": reason}, source="control")
    _audit("runtime_task_cancel_requested", actor_id=principal["user_id"], task_id=task_id,
           detail={"reason": reason, "has_active_lease": bool(lease)})
    return db.get_task(task_id) or task


def expected_report_seq(task_id: str, worker_id: str, attempt: int = 1) -> int:
    """Next report_seq the server expects (last accepted + 1; initial 1)."""
    with db.conn() as c:
        row = c.execute(
            "SELECT expected_report_seq FROM task_report_cursors WHERE task_id=? AND worker_id=? AND attempt=?",
            (task_id, worker_id, attempt),
        ).fetchone()
    return (int(row["expected_report_seq"]) + 1) if row else 1


def max_task_seq(task_id: str) -> int:
    with db.conn() as c:
        row = c.execute("SELECT COALESCE(MAX(task_seq),0) AS s FROM runtime_events WHERE task_id=?", (task_id,)).fetchone()
    return int(row["s"]) if row else 0


def restore_leases_for_late_frame(device_id: str, now: Optional[int] = None) -> list[dict]:
    """WP2 same-WS late-frame recovery: renew active / restore grace leases within deadline.

    Returns only leases restored from grace (for broker_lease_resume downlink).
    """
    now = now_ms() if now is None else int(now)
    restored: list[dict] = []
    with db.conn() as c:
        rows = c.execute(
            "SELECT * FROM task_leases WHERE device_id=? AND state IN ('active','grace')",
            (device_id,),
        ).fetchall()
        for r in rows:
            if r["state"] == "active":
                c.execute(
                    "UPDATE task_leases SET expires_at=?, renewed_at=? WHERE lease_id=?",
                    (now + LEASE_TTL_MS, now, r["lease_id"]),
                )
                c.execute("UPDATE tasks SET connection_state='connected', updated_at=? WHERE task_id=?",
                          (db.now_iso(), r["task_id"]))
                continue
            # grace: only recover before grace_deadline
            deadline = r["grace_deadline"]
            if deadline is not None and now >= int(deadline):
                continue
            expires_at = now + LEASE_TTL_MS
            c.execute(
                "UPDATE task_leases SET state='active', expires_at=?, renewed_at=?, grace_deadline=NULL"
                " WHERE lease_id=? AND state='grace'",
                (expires_at, now, r["lease_id"]),
            )
            c.execute("UPDATE tasks SET connection_state='connected', updated_at=? WHERE task_id=?",
                      (db.now_iso(), r["task_id"]))
            restored.append({
                "task_id": r["task_id"], "lease_id": r["lease_id"], "worker_id": r["worker_id"],
                "attempt": int(r["attempt"]), "expires_at": expires_at,
            })
            trow = c.execute("SELECT tenant_id, owner_dept_id FROM tasks WHERE task_id=?",
                             (r["task_id"],)).fetchone()
            c.execute(
                "INSERT INTO runtime_audit(ts, tenant_id, dept_id, actor_id, actor_role, device_id, task_id,"
                " action, result, detail_json) VALUES(?,?,?,?,?,?,?,?,?,?)",
                (db.now_iso(), trow["tenant_id"] if trow else None,
                 trow["owner_dept_id"] if trow else None,
                 device_id, "device", device_id, r["task_id"],
                 "lease_resumed_late_frame", "ok",
                 json.dumps({"lease_id": r["lease_id"], "expires_at": expires_at}, ensure_ascii=False)),
            )
    return restored


def mark_device_disconnected(device_id: str, ws_close_at: int, last_valid_at: Optional[int] = None) -> None:
    """Observe WS close: active leases -> grace; offline_at=min(ws_close_at, last_valid+45s)."""
    close_at = int(ws_close_at)
    with db.conn() as c:
        rows = c.execute("SELECT * FROM task_leases WHERE device_id=? AND state='active'", (device_id,)).fetchall()
        for r in rows:
            lv = int(last_valid_at if last_valid_at is not None else (r["renewed_at"] or r["issued_at"]))
            offline_at = min(close_at, lv + DEVICE_TIMEOUT_S * 1000)
            grace_deadline = offline_at + OFFLINE_GRACE_S * 1000
            c.execute(
                "UPDATE task_leases SET state='grace', offline_at=?, grace_deadline=? WHERE lease_id=? AND state='active'",
                (offline_at, grace_deadline, r["lease_id"]),
            )
            c.execute("UPDATE tasks SET connection_state='disconnected', updated_at=? WHERE task_id=?",
                      (db.now_iso(), r["task_id"]))
        # online=false from close; keep last_seen compatible with _device_online timeout formula
        c.execute("UPDATE devices SET last_seen=? WHERE device_id=?",
                  (max(0, close_at - DEVICE_TIMEOUT_S * 1000), device_id))


def fail_task(task_id: str, error_code: str, *, lease_state: str = "expired",
              cancel_reason: Optional[str] = None) -> Optional[dict]:
    """Converge a nonterminal task to failed(error_code) with done event (no re-dispatch)."""
    with db.conn() as c:
        task = c.execute("SELECT * FROM tasks WHERE task_id=?", (task_id,)).fetchone()
        if not task:
            return None
        if task["status"] in TERMINAL_STATUSES:
            return dict(task)
        c.execute(
            "UPDATE tasks SET status='failed', error_code=?, cancel_reason=COALESCE(?, cancel_reason),"
            " ended_at=?, updated_at=? WHERE task_id=? AND status NOT IN ('completed','failed','canceled')",
            (error_code, cancel_reason, db.now_iso(), db.now_iso(), task_id),
        )
        c.execute("UPDATE task_leases SET state=? WHERE task_id=? AND state IN ('active','grace')",
                  (lease_state, task_id))
        c.execute("UPDATE task_queue SET status='done' WHERE task_id=?", (task_id,))
        _append_runtime_event(c, task_id, "done",
                              {"status": "failed", "error_code": error_code, "reason": error_code},
                              source="control")
        _refresh_busy(c, task["device_id"])
    return db.get_task(task_id)


def list_runtime_events(task_id: str, after_seq: int = 0) -> list[dict]:
    with db.conn() as c:
        rows = c.execute(
            "SELECT * FROM runtime_events WHERE task_id=? AND task_seq>? ORDER BY task_seq",
            (task_id, after_seq),
        ).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["payload"] = json.loads(d["payload_json"])
        out.append(d)
    return out


# ---------------- device report / events ----------------

def report_event(device_id: str, task_id: str, body: dict) -> dict:
    worker_id = body.get("worker_id")
    lease_id = body.get("lease_id")
    attempt = body.get("attempt")
    report_seq = body.get("report_seq")
    event_type = body.get("event_type")
    payload = body.get("payload")
    if not all([worker_id, lease_id, event_type]) or not isinstance(attempt, int) or isinstance(attempt, bool) \
            or attempt < 1 or not isinstance(report_seq, int) or isinstance(report_seq, bool) \
            or report_seq < 1 or not isinstance(payload, dict):
        raise RuntimeErrorCode(422, "invalid_report")
    event_type = _validate_runtime_event_type(event_type)
    claimed_digest = payload.get("action_digest") if isinstance(payload.get("action_digest"), str) else None
    sweep_leases()
    dev = get_device(device_id)
    if not dev or dev.get("disabled_at"):
        raise RuntimeErrorCode(403, "device_disabled")
    with db.conn() as c:
        task = c.execute("SELECT * FROM tasks WHERE task_id=?", (task_id,)).fetchone()
        if not task:
            raise RuntimeErrorCode(404, "task_not_found")
        if task["device_id"] != device_id:
            _reject_identity(c, status_code=403, code="task_device_mismatch", reason="task_device_mismatch",
                             device_id=device_id, worker_id=str(worker_id or ""), task_id=task_id,
                             trigger="runtime_event", action_digest=claimed_digest)
        lease = c.execute(
            "SELECT * FROM task_leases WHERE lease_id=? AND task_id=? AND worker_id=? AND attempt=?",
            (lease_id, task_id, worker_id, attempt),
        ).fetchone()
        if not lease:
            _reject_identity(c, status_code=404, code="lease_not_found", reason="lease_not_found",
                             device_id=device_id, worker_id=str(worker_id or ""), task_id=task_id,
                             trigger="runtime_event", action_digest=claimed_digest)
        if lease["device_id"] != device_id:
            _reject_identity(c, status_code=403, code="lease_device_mismatch", reason="lease_device_mismatch",
                             device_id=device_id, worker_id=str(worker_id or ""), task_id=task_id,
                             trigger="runtime_event", action_digest=claimed_digest)
        if attempt != 1:
            raise RuntimeErrorCode(409, "attempt_not_allowed")
        # P2-01: check report_seq duplicate BEFORE terminal/lease-state checks so a retried
        # `done` (after task terminal + lease released) gets the idempotent duplicate ack.
        payload_hash = hashlib.sha256(
            b"rc-report-payload-v1\n" + canonical_bytes(payload)
        ).hexdigest()
        event_id = f"{task_id}:{worker_id}:{attempt}:{report_seq}"
        prev = c.execute(
            "SELECT * FROM task_report_events WHERE task_id=? AND worker_id=? AND attempt=? AND report_seq=?",
            (task_id, worker_id, attempt, report_seq),
        ).fetchone()
        cursor = c.execute(
            "SELECT * FROM task_report_cursors WHERE task_id=? AND worker_id=? AND attempt=?",
            (task_id, worker_id, attempt),
        ).fetchone()
        expected = int(cursor["expected_report_seq"]) if cursor else 0
        if prev:
            if prev["payload_hash"] != payload_hash or prev["event_type"] != event_type:
                raise RuntimeErrorCode(409, "report_seq_conflict")
            try:
                prev_seqs = json.loads(prev["task_seqs_json"]) if prev["task_seqs_json"] else (
                    [prev["task_seq"]] if prev["task_seq"] is not None else []
                )
            except Exception:
                prev_seqs = [prev["task_seq"]] if prev["task_seq"] is not None else []
            return {"ack": True, "duplicate": True, "expected_report_seq": expected,
                    "ack_report_seq": report_seq, "task_seq": prev["task_seq"],
                    "task_seqs": prev_seqs, "event_id": event_id,
                    "task_id": task_id, "worker_id": worker_id, "attempt": attempt}
        if task["status"] in TERMINAL_STATUSES:
            raise RuntimeErrorCode(409, "task_terminal")
        if lease["state"] == "expired" or (lease["state"] == "grace" and lease["grace_deadline"]
                                           and now_ms() >= int(lease["grace_deadline"])):
            raise RuntimeErrorCode(409, "lease_expired")
        if lease["state"] == "revoked" or lease["state"] == "released":
            raise RuntimeErrorCode(409, "lease_not_active")
        if event_type == "done":
            final_status = payload.get("status")
            if final_status not in ("completed", "failed", "canceled"):
                raise RuntimeErrorCode(422, "invalid_done_status")
            # P0-01: same-transaction approval guard before any state change.
            _guard_completion_approval(c, task, body, "runtime_event_done")
        elif event_type in ("agent_step", "step_completed") and str(
                payload.get("status") or payload.get("step_status") or "").lower() in (
                "completed", "complete", "done", "succeeded", "success"):
            # R-05: non-done step-completion events must not bypass a pending approval.
            pending_step = c.execute(
                "SELECT * FROM runtime_approvals WHERE task_id=? AND status='pending'"
                " ORDER BY created_at DESC LIMIT 1", (task_id,)).fetchone()
            if pending_step or task["status"] == "waiting_approval":
                _reject_approval(
                    c, code="approval_pending", audit_action="approval_bypass_rejected",
                    reason="approval_pending", task=task, device_id=device_id,
                    worker_id=str(worker_id or ""),
                    step_id=pending_step["step_id"] if pending_step else None,
                    approval_id=pending_step["approval_id"] if pending_step else None,
                    action_digest=pending_step["action_digest"] if pending_step else None,
                    detail={"trigger": f"runtime_event_{event_type}_complete",
                            "event_type": event_type, "task_status": task["status"]},
                )
        # valid late frame on same authenticated device/channel restores active lease (v2.2 R3-P1-05)
        now = now_ms()
        c.execute(
            "UPDATE task_leases SET state='active', expires_at=?, renewed_at=?, grace_deadline=NULL WHERE lease_id=?",
            (now + LEASE_TTL_MS, now, lease_id),
        )
        c.execute("UPDATE tasks SET connection_state='connected', updated_at=? WHERE task_id=?",
                  (db.now_iso(), task_id))

        if report_seq != expected + 1:
            raise RuntimeErrorCode(409, "report_seq_gap")
        if event_type == "done":
            final_status = payload.get("status")
            if final_status not in ("completed", "failed", "canceled"):
                raise RuntimeErrorCode(422, "invalid_done_status")
        # v2.1 §5.1 E: `log` occupies report_seq but is not projected to SSE (task_seq null).
        if event_type == "log":
            task_seq: Optional[int] = None
            task_seqs: list[int] = []
        else:
            task_seq = _append_runtime_event(c, task_id, event_type, payload, source="device",
                                             source_report_seq=report_seq)
            task_seqs = [task_seq]
        c.execute(
            "INSERT INTO task_report_events(task_id, worker_id, attempt, report_seq, event_id,"
            " payload_hash, event_type, task_seq, task_seqs_json, received_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
            (task_id, worker_id, attempt, report_seq, event_id, payload_hash, event_type, task_seq,
             json.dumps(task_seqs), db.now_iso()),
        )
        if cursor:
            c.execute(
                "UPDATE task_report_cursors SET expected_report_seq=?, updated_at=? WHERE task_id=? AND worker_id=? AND attempt=?",
                (report_seq, db.now_iso(), task_id, worker_id, attempt),
            )
        else:
            c.execute(
                "INSERT INTO task_report_cursors(task_id, worker_id, attempt, expected_report_seq, updated_at)"
                " VALUES(?,?,?,?,?)",
                (task_id, worker_id, attempt, report_seq, db.now_iso()),
            )
        if event_type == "done":
            final_status = payload.get("status")
            error_code = payload.get("error_code") if final_status == "failed" else None
            c.execute(
                "UPDATE tasks SET status=?, error_code=?, ended_at=?, updated_at=? WHERE task_id=?",
                (final_status, error_code, db.now_iso(), db.now_iso(), task_id),
            )
            c.execute("UPDATE task_leases SET state='released' WHERE lease_id=?", (lease_id,))
            c.execute("UPDATE task_queue SET status='done' WHERE task_id=?", (task_id,))
            _refresh_busy(c, device_id)
    _audit("runtime_event_reported", actor_id=worker_id, actor_role="worker", device_id=device_id,
           tenant_id=task["tenant_id"], dept_id=task["owner_dept_id"], task_id=task_id,
           action_digest=str(payload.get("action_digest") or "") or None,
           detail={"event_type": event_type, "report_seq": report_seq,
                   "event_id": event_id, "task_seq": task_seq})
    return {"ack": True, "duplicate": False, "expected_report_seq": report_seq,
            "ack_report_seq": report_seq, "task_seq": task_seq, "task_seqs": task_seqs,
            "event_id": event_id, "task_id": task_id, "worker_id": worker_id, "attempt": attempt}


def finalize_runtime_result(device_id: str, task_id: str, body: dict) -> dict:
    """v2.1 §5.1 E: accept upstream `runtime_result` request.

    In one transaction update terminal task state and append two independently
    sequenced SSE projections: `runtime_result` then `done`.  Replays after the
    task is terminal are idempotent (`accepted=false, code=task_terminal`) and
    never add events or change state.
    """
    worker_id = body.get("worker_id")
    lease_id = body.get("lease_id")
    attempt = body.get("attempt")
    payload = body.get("payload") if isinstance(body.get("payload"), dict) else {}
    final_status = body.get("status") or payload.get("status")
    summary = body.get("summary") if isinstance(body.get("summary"), str) else payload.get("summary")
    error_code = body.get("error_code") if isinstance(body.get("error_code"), str) else payload.get("error_code")
    reason = body.get("reason") if isinstance(body.get("reason"), str) else payload.get("reason")
    claimed_digest = body.get("action_digest") if isinstance(body.get("action_digest"), str) else (
        payload.get("action_digest") if isinstance(payload.get("action_digest"), str) else None)
    if not isinstance(task_id, str) or not task_id or not isinstance(worker_id, str) or not worker_id \
            or not isinstance(lease_id, str) or not lease_id or not isinstance(attempt, int) \
            or isinstance(attempt, bool) or attempt != 1 \
            or final_status not in ("completed", "failed", "canceled"):
        raise RuntimeErrorCode(422, "invalid_frame", "invalid runtime_result fields")
    sweep_leases()
    dev = get_device(device_id)
    if not dev or dev.get("disabled_at"):
        raise RuntimeErrorCode(403, "device_disabled")
    with db.conn() as c:
        task = c.execute("SELECT * FROM tasks WHERE task_id=?", (task_id,)).fetchone()
        if not task:
            raise RuntimeErrorCode(404, "task_not_found")
        if task["device_id"] != device_id:
            _reject_identity(c, status_code=403, code="task_device_mismatch", reason="task_device_mismatch",
                             device_id=device_id, worker_id=str(worker_id or ""), task_id=task_id,
                             trigger="runtime_result", action_digest=claimed_digest)
        if task["status"] in TERMINAL_STATUSES:
            done = c.execute(
                "SELECT task_seq FROM runtime_events WHERE task_id=? AND event_type='done'"
                " ORDER BY task_seq DESC LIMIT 1",
                (task_id,),
            ).fetchone()
            return {
                "accepted": False, "duplicate": True, "code": "task_terminal",
                "terminal_status": task["status"],
                "terminal_task_seq": int(done["task_seq"]) if done else None,
                "task_id": task_id, "worker_id": worker_id, "attempt": attempt,
            }
        lease = c.execute(
            "SELECT * FROM task_leases WHERE lease_id=? AND task_id=? AND worker_id=? AND attempt=?",
            (lease_id, task_id, worker_id, attempt),
        ).fetchone()
        if not lease:
            _reject_identity(c, status_code=404, code="lease_not_found", reason="lease_not_found",
                             device_id=device_id, worker_id=str(worker_id or ""), task_id=task_id,
                             trigger="runtime_result", action_digest=claimed_digest)
        if lease["device_id"] != device_id:
            _reject_identity(c, status_code=403, code="lease_device_mismatch", reason="lease_device_mismatch",
                             device_id=device_id, worker_id=str(worker_id or ""), task_id=task_id,
                             trigger="runtime_result", action_digest=claimed_digest)
        now = now_ms()
        if lease["state"] == "expired" or (lease["state"] == "grace" and lease["grace_deadline"]
                                           and now >= int(lease["grace_deadline"])):
            raise RuntimeErrorCode(409, "lease_expired")
        if lease["state"] in ("revoked", "released"):
            raise RuntimeErrorCode(409, "lease_not_active")
        # P0-01: verify pending/allowed approvals inside the finalize transaction before writes.
        _guard_completion_approval(c, task, body, "runtime_result")
        # A valid runtime_result is a valid frame: renew the lease then finalize.
        c.execute(
            "UPDATE task_leases SET state='active', expires_at=?, renewed_at=?, grace_deadline=NULL"
            " WHERE lease_id=?",
            (now + LEASE_TTL_MS, now, lease_id),
        )
        effective_error = error_code if final_status == "failed" else None
        c.execute(
            "UPDATE tasks SET status=?, error_code=?, ended_at=?, updated_at=?,"
            " connection_state='connected' WHERE task_id=?",
            (final_status, effective_error, db.now_iso(), db.now_iso(), task_id),
        )
        c.execute("UPDATE task_leases SET state='released' WHERE lease_id=?", (lease_id,))
        c.execute("UPDATE task_queue SET status='done' WHERE task_id=?", (task_id,))
        result_payload = {
            "status": final_status,
            "worker_id": worker_id,
            "attempt": attempt,
            "summary": summary,
            "error_code": effective_error,
        }
        done_payload = {
            "status": final_status,
            "summary": summary,
            "error_code": effective_error,
            "reason": reason or "runtime_result",
        }
        ru_seq = _append_runtime_event(c, task_id, "runtime_result", result_payload, source="device")
        done_seq = _append_runtime_event(c, task_id, "done", done_payload, source="device")
        _refresh_busy(c, device_id)
        tenant_id, dept_id = _task_audit_fields(task)
        c.execute(
            "INSERT INTO runtime_audit(ts, tenant_id, dept_id, ip, device_id, task_id, step_id,"
            " approval_id, actor_id, actor_role, action, action_digest, result, detail_json)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (db.now_iso(), tenant_id, dept_id, None, device_id, task_id,
             body.get("step_id") or payload.get("step_id"),
             body.get("approval_id") or payload.get("approval_id"),
             worker_id, "worker", "runtime_result_accepted",
             body.get("action_digest") or payload.get("action_digest"), "ok",
             json.dumps({"terminal_status": final_status, "runtime_result_task_seq": ru_seq,
                         "done_task_seq": done_seq, "lease_id": lease_id}, ensure_ascii=False)),
        )
    return {
        "accepted": True, "duplicate": False, "code": None,
        "terminal_status": final_status, "terminal_task_seq": done_seq,
        "runtime_result_task_seq": ru_seq, "task_seqs": [ru_seq, done_seq],
        "task_id": task_id, "worker_id": worker_id, "attempt": attempt,
    }


# ---------------- approvals ----------------

def create_approval_request(device_id: str, body: dict) -> dict:
    task_id = body.get("task_id")
    step_id = body.get("step_id") or ""
    action = body.get("action")
    digest = body.get("action_digest")
    risk = body.get("risk_level")
    summary = body.get("summary") or ""
    if not task_id or not action or not isinstance(digest, str) or not digest.startswith("sha256:") \
            or len(digest) != 71 or any(ch not in "0123456789abcdef" for ch in digest[7:]) \
            or risk not in VALID_RISK:
        raise RuntimeErrorCode(422, "invalid_approval_request")
    expires_in_s = body.get("expires_in_s", 300)
    if not isinstance(expires_in_s, int) or not (30 <= expires_in_s <= 900):
        expires_in_s = 300
    sweep_leases()
    dev = get_device(device_id)
    if not dev or dev.get("disabled_at"):
        raise RuntimeErrorCode(403, "device_disabled")
    with db.conn() as c:
        task = c.execute("SELECT * FROM tasks WHERE task_id=?", (task_id,)).fetchone()
        if not task:
            raise RuntimeErrorCode(404, "task_not_found")
        if task["device_id"] != device_id:
            raise RuntimeErrorCode(403, "task_device_mismatch")
        if task["status"] in TERMINAL_STATUSES:
            raise RuntimeErrorCode(409, "task_terminal")
        lease = c.execute("SELECT * FROM task_leases WHERE task_id=? AND state IN ('active','grace')", (task_id,)).fetchone()
        if not lease or lease["device_id"] != device_id:
            raise RuntimeErrorCode(409, "lease_not_active")
        if body.get("lease_id") is not None:
            if lease["lease_id"] != body.get("lease_id"):
                raise RuntimeErrorCode(409, "lease_not_active")
            if body.get("worker_id") is not None and lease["worker_id"] != body.get("worker_id"):
                raise RuntimeErrorCode(409, "worker_mismatch")
            if body.get("attempt") is not None and int(body.get("attempt")) != int(lease["attempt"]):
                raise RuntimeErrorCode(409, "attempt_mismatch")
        if task["status"] == "canceling":
            raise RuntimeErrorCode(409, "task_canceling")
        pending = c.execute(
            "SELECT approval_id FROM runtime_approvals WHERE task_id=? AND status='pending'", (task_id,)
        ).fetchone()
        if pending:
            raise RuntimeErrorCode(409, "approval_already_pending")
        approval_id = "apr_" + secrets.token_hex(12)
        now = now_ms()
        expires_at = now + expires_in_s * 1000
        c.execute(
            "INSERT INTO runtime_approvals(approval_id, task_id, step_id, action, action_digest,"
            " risk_level, status, version, expires_at, target_json, summary, created_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (approval_id, task_id, step_id, action, digest, risk, "pending", 0,
             expires_at, json.dumps(body.get("target") or {}, ensure_ascii=False),
             summary, db.now_iso()),
        )
        c.execute("UPDATE tasks SET status='waiting_approval', updated_at=? WHERE task_id=?",
                  (db.now_iso(), task_id))
        # SSE approval_required never carries any token/sensitive raw target.
        _append_runtime_event(c, task_id, "approval_required", {
            "approval_id": approval_id,
            "step_id": step_id,
            "action": action,
            "action_digest": digest,
            "risk_level": risk,
            "summary": summary,
            "expires_at": expires_at,
        }, source="control")
    tenant_id, dept_id = _task_audit_fields(task)
    _audit("approval_requested", actor_id=device_id, actor_role="device", tenant_id=tenant_id,
           dept_id=dept_id, device_id=device_id, task_id=task_id, step_id=step_id,
           approval_id=approval_id, action_digest=digest,
           detail={"risk_level": risk})
    return get_approval(approval_id) or {}


def get_approval(approval_id: str) -> Optional[dict]:
    with db.conn() as c:
        row = c.execute("SELECT * FROM runtime_approvals WHERE approval_id=?", (approval_id,)).fetchone()
    return dict(row) if row else None


def _tenant_self_approval_mode(c: Any, tenant_id: str) -> str:
    row = c.execute(
        "SELECT self_approval_mode FROM runtime_tenant_policies WHERE tenant_id=?", (tenant_id,)
    ).fetchone()
    if row and row["self_approval_mode"] in ("never", "admin_high", "admin_all"):
        return str(row["self_approval_mode"])
    return "never"


def _approval_actor_allowed(principal: dict, task: dict) -> bool:
    """Same-tenant ACL for approval decisions (second approver member2/admin allowed)."""
    role = principal.get("role") or "member"
    if role == "platform_admin":
        return True
    if role == "platform_ops":
        return False
    p_tenant = principal.get("tenant_id") or config.DEFAULT_TENANT
    t_tenant = task.get("tenant_id") or config.DEFAULT_TENANT
    if p_tenant != t_tenant:
        return False
    if principal.get("user_id") == task.get("owner_user_id"):
        return True
    if role == "tenant_admin":
        return True
    if role in ("member", "dept_admin"):
        p_dept = principal.get("dept_id") or db.ROOT_DEPT_ID
        return p_dept == (task.get("owner_dept_id") or db.ROOT_DEPT_ID)
    return False


def _self_approval_allowed(c: Any, principal: dict, task: dict, ap: Any) -> bool:
    """P1-06: contract v2 §5.3 effective_self_allow."""
    ap_d = dict(ap) if not isinstance(ap, dict) else ap
    role = principal.get("role") or "member"
    if role not in ("tenant_admin", "platform_admin"):
        return False
    if role == "tenant_admin":
        p_tenant = principal.get("tenant_id") or config.DEFAULT_TENANT
        t_tenant = task.get("tenant_id") or config.DEFAULT_TENANT
        if p_tenant != t_tenant:
            return False
    try:
        policy = json.loads(task.get("policy_json") or "{}")
    except Exception:
        policy = {}
    if policy.get("allow_self_approval") is not True:
        return False
    mode = _tenant_self_approval_mode(c, task.get("tenant_id") or config.DEFAULT_TENANT)
    risk = str(ap_d.get("risk_level") or "low")
    if mode == "admin_all":
        return True
    if mode == "admin_high":
        return risk != "critical"
    return False


def set_tenant_self_approval_mode(principal: dict, tenant_id: str, mode: str, reason: str = "") -> dict:
    if mode not in ("never", "admin_high", "admin_all"):
        raise RuntimeErrorCode(422, "invalid_self_approval_mode")
    role = principal.get("role") or "member"
    p_tenant = principal.get("tenant_id") or config.DEFAULT_TENANT
    if role == "platform_admin":
        pass
    elif role == "tenant_admin" and p_tenant == tenant_id:
        pass
    else:
        raise RuntimeErrorCode(403, "forbidden")
    with db.conn() as c:
        old = c.execute("SELECT self_approval_mode FROM runtime_tenant_policies WHERE tenant_id=?",
                        (tenant_id,)).fetchone()
        old_mode = old["self_approval_mode"] if old else "never"
        c.execute(
            "INSERT INTO runtime_tenant_policies(tenant_id, self_approval_mode, updated_by, updated_at, reason)"
            " VALUES(?,?,?,?,?) ON CONFLICT(tenant_id) DO UPDATE SET"
            " self_approval_mode=excluded.self_approval_mode, updated_by=excluded.updated_by,"
            " updated_at=excluded.updated_at, reason=excluded.reason",
            (tenant_id, mode, principal["user_id"], db.now_iso(), reason),
        )
    _audit("tenant_self_approval_policy_set", actor_id=principal["user_id"],
           actor_role=principal.get("role"), tenant_id=tenant_id, ip=principal.get("ip"),
           detail={"old_mode": old_mode, "new_mode": mode, "reason": reason})
    return {"tenant_id": tenant_id, "self_approval_mode": mode, "old_mode": old_mode,
            "updated_by": principal["user_id"]}


def _public_approval(ap: Any, already_decided: bool) -> dict:
    out = dict(ap) if not isinstance(ap, dict) else dict(ap)
    out.pop("approval_token", None)
    out.pop("token", None)
    out["already_decided"] = bool(already_decided)
    return out


def decide_approval_with_grant(principal: dict, approval_id: str, decision: str) -> tuple[dict, Optional[dict]]:
    """Decide approval; returns (public_approval_without_token, broker_grant_material_or_None).

    Fix2:
    - P2-05: same-decision replay returns 200 with already_decided=true; opposite decision
      returns 409 approval_already_decided; single decision/audit via in-process lock +
      conditional pending->final UPDATE.
    - R-01: if mint rotates the device key, matching key_bundle/key_status frames are
      persisted in the same transaction BEFORE broker_grant and pushed together.
    - R-06: device_outbox payload stores approval_token encrypted (AES-GCM), never plaintext.
    - P2-06: audit row carries tenant/dept/ip/actor/role/action_digest.
    """
    if decision not in ("allow", "deny"):
        raise RuntimeErrorCode(422, "invalid_decision")
    grant: Optional[dict] = None
    with _DECISION_LOCK:
        sweep_approvals()
        try:
            with db.conn() as c:
                ap = c.execute("SELECT * FROM runtime_approvals WHERE approval_id=?", (approval_id,)).fetchone()
                if not ap:
                    raise RuntimeErrorCode(404, "approval_not_found")
                task = c.execute("SELECT * FROM tasks WHERE task_id=?", (ap["task_id"],)).fetchone()
                if not task:
                    raise RuntimeErrorCode(404, "task_not_found")
                task_d = dict(task)
                if not _approval_actor_allowed(principal, task_d):
                    raise RuntimeErrorCode(403, "forbidden")
                if ap["status"] in ("allowed", "denied"):
                    same = (decision == "allow" and ap["status"] == "allowed") or \
                           (decision == "deny" and ap["status"] == "denied")
                    if not same:
                        raise RuntimeErrorCode(409, "approval_already_decided",
                                               "approval already decided with opposite decision")
                    return _public_approval(ap, True), None
                if ap["status"] == "expired":
                    raise RuntimeErrorCode(409, "approval_expired")
                if ap["status"] != "pending":
                    raise RuntimeErrorCode(409, "approval_not_pending")
                if task["status"] in TERMINAL_STATUSES:
                    raise RuntimeErrorCode(409, "task_terminal")
                if now_ms() >= int(ap["expires_at"]):
                    raise _ExpiredInTx()
                if task["status"] == "canceling":
                    raise RuntimeErrorCode(409, "task_canceling")
                tenant_id, dept_id = _task_audit_fields(task_d)
                is_self = principal.get("user_id") == task["owner_user_id"]
                if is_self and not _self_approval_allowed(c, principal, task_d, ap):
                    detail = {
                        "decision": decision, "risk_level": ap["risk_level"],
                        "role": principal.get("role") or "member",
                        "self_approval_mode": _tenant_self_approval_mode(
                            c, task["tenant_id"] or config.DEFAULT_TENANT),
                        "task_allow_self_approval": False,
                    }
                    try:
                        pol = json.loads(task["policy_json"] or "{}")
                        detail["task_allow_self_approval"] = pol.get("allow_self_approval") is True
                    except Exception:
                        pass
                    c.execute(
                        "INSERT INTO runtime_audit(ts, tenant_id, dept_id, ip, actor_id, actor_role,"
                        " device_id, task_id, step_id, approval_id, action, action_digest, result,"
                        " detail_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        (db.now_iso(), tenant_id, dept_id, principal.get("ip"),
                         principal["user_id"], principal.get("role"),
                         task["device_id"], task["task_id"], ap["step_id"], approval_id,
                         "approval_self_rejected", ap["action_digest"], "denied",
                         json.dumps(detail, ensure_ascii=False)),
                    )
                    c.commit()
                    raise RuntimeErrorCode(403, "approval_self_not_allowed")
                new_status = "allowed" if decision == "allow" else "denied"
                cur = c.execute(
                    "UPDATE runtime_approvals SET status=?, decided_by=?, decided_at=?, version=version+1"
                    " WHERE approval_id=? AND status='pending' AND version=?",
                    (new_status, principal["user_id"], db.now_iso(), approval_id, int(ap["version"])),
                )
                if cur.rowcount != 1:
                    raise RuntimeErrorCode(409, "approval_already_decided")
                ap_d = dict(ap)
                if decision == "allow":
                    c.execute("UPDATE tasks SET status='running', updated_at=? WHERE task_id=?",
                              (db.now_iso(), task["task_id"]))
                    grant = signing.mint_approval_grant(c, task_d, ap_d)
                    out_frames: list[dict] = []
                    if grant.get("key_update"):
                        out_frames.extend(_broker_key_update_frames(task["device_id"], grant["key_update"]))
                    out_frames.extend(_approval_grant_frames(task_d, ap_d, grant))
                    exp_iso = signing.iso_from_ms(int(grant["expires_at"]) * 1000)
                    for f in out_frames:
                        _outbox_insert_frame(c, task["device_id"], task["task_id"], f, exp_iso)
                    _append_runtime_event(c, task["task_id"], "approval_result", {
                        "approval_id": approval_id, "status": "allowed", "decision": "allow",
                        "step_id": ap["step_id"], "action": ap["action"],
                        "action_digest": ap["action_digest"],
                    }, source="control")
                else:
                    c.execute("UPDATE tasks SET status='canceled', cancel_reason='approval_denied',"
                              " ended_at=?, updated_at=? WHERE task_id=?",
                              (db.now_iso(), db.now_iso(), task["task_id"]))
                    c.execute("UPDATE task_leases SET state='released' WHERE task_id=? AND state IN ('active','grace')",
                              (task["task_id"],))
                    _append_runtime_event(c, task["task_id"], "approval_result", {
                        "approval_id": approval_id, "status": "denied", "decision": "deny",
                        "step_id": ap["step_id"], "action": ap["action"],
                        "action_digest": ap["action_digest"], "reason": "user_denied",
                    }, source="control")
                    _append_runtime_event(c, task["task_id"], "done", {"status": "canceled", "reason": "approval_denied"},
                                          source="control")
                    _refresh_busy(c, task["device_id"])
        except _ExpiredInTx:
            sweep_approvals()
            raise RuntimeErrorCode(409, "approval_expired")
        _audit("approval_decided", actor_id=principal["user_id"], actor_role=principal.get("role"),
               tenant_id=tenant_id, dept_id=dept_id, ip=principal.get("ip"),
               device_id=task["device_id"], task_id=ap["task_id"], approval_id=approval_id,
               step_id=ap["step_id"], action_digest=ap["action_digest"],
               detail={"decision": decision, "version": int(ap["version"]) + 1,
                       "key_rotated": bool(grant and grant.get("key_rotated"))})
        ap_out = _public_approval(get_approval(approval_id) or ap_d, False)
        return ap_out, grant


def decide_approval(principal: dict, approval_id: str, decision: str) -> dict:
    ap, _ = decide_approval_with_grant(principal, approval_id, decision)
    return ap


# ---------------- idempotency ----------------

def _idem_expiry_iso(now_s: Optional[int] = None) -> str:
    now_s = int(time.time()) if now_s is None else int(now_s)
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(now_s + 86400))


def _idem_is_expired(row: Any, now_s: Optional[int] = None) -> bool:
    now_s = int(time.time()) if now_s is None else int(now_s)
    cur = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(now_s))
    return str(row["expires_at"] or "")[:19] <= cur


def _idem_cached(row: Any, request_hash: str) -> Optional[dict]:
    if row["request_hash"] != request_hash:
        raise RuntimeErrorCode(409, "idempotency_conflict")
    if row["response_json"] and row["response_status"]:
        return {"status": int(row["response_status"]), "body": json.loads(row["response_json"])}
    return None


def idem_get(tenant_id: str, user_id: str, endpoint: str, key: str, request_hash: str) -> Optional[dict]:
    with db.conn() as c:
        row = c.execute(
            "SELECT * FROM idempotency_keys WHERE tenant_id=? AND user_id=? AND endpoint=? AND idem_key=?",
            (tenant_id, user_id, endpoint, key),
        ).fetchone()
        if not row:
            return None
        if _idem_is_expired(row):
            c.execute("DELETE FROM idempotency_keys WHERE tenant_id=? AND user_id=? AND endpoint=? AND idem_key=?",
                      (tenant_id, user_id, endpoint, key))
            return None
    return _idem_cached(row, request_hash)


def idem_claim(tenant_id: str, user_id: str, endpoint: str, key: str, request_hash: str) -> Optional[dict]:
    """P2-08: atomically reserve/replay an idempotency key before task creation.

    - completed row -> return cached response (or 409 idempotency_conflict on hash mismatch);
    - expired row -> replace with a fresh pending placeholder;
    - pending row (another request in flight) -> 409 idempotency_in_progress (never create twice).
    """
    with db.conn() as c:
        c.execute("BEGIN IMMEDIATE")
        row = c.execute(
            "SELECT * FROM idempotency_keys WHERE tenant_id=? AND user_id=? AND endpoint=? AND idem_key=?",
            (tenant_id, user_id, endpoint, key),
        ).fetchone()
        if row:
            if row["request_hash"] != request_hash:
                raise RuntimeErrorCode(409, "idempotency_conflict")
            if _idem_is_expired(row):
                c.execute("DELETE FROM idempotency_keys WHERE tenant_id=? AND user_id=? AND endpoint=? AND idem_key=?",
                          (tenant_id, user_id, endpoint, key))
            else:
                cached = _idem_cached(row, request_hash)
                if cached:
                    return cached
                raise RuntimeErrorCode(409, "idempotency_in_progress")
        c.execute(
            "INSERT INTO idempotency_keys(tenant_id, user_id, endpoint, idem_key, request_hash,"
            " response_status, response_json, task_id, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
            (tenant_id, user_id, endpoint, key, request_hash, None, None, None,
             db.now_iso(), _idem_expiry_iso()),
        )
    return None


def idem_release_claim(tenant_id: str, user_id: str, endpoint: str, key: str, request_hash: str) -> None:
    """Release an incomplete placeholder when task creation fails, allowing a clean retry."""
    with db.conn() as c:
        c.execute(
            "DELETE FROM idempotency_keys WHERE tenant_id=? AND user_id=? AND endpoint=? AND idem_key=?"
            " AND request_hash=? AND response_status IS NULL",
            (tenant_id, user_id, endpoint, key, request_hash),
        )


def idem_put(tenant_id: str, user_id: str, endpoint: str, key: str, request_hash: str,
             status: int, response: dict, task_id: Optional[str] = None) -> None:
    now_s = int(time.time())
    with db.conn() as c:
        c.execute("BEGIN IMMEDIATE")
        row = c.execute(
            "SELECT * FROM idempotency_keys WHERE tenant_id=? AND user_id=? AND endpoint=? AND idem_key=?",
            (tenant_id, user_id, endpoint, key),
        ).fetchone()
        if row and row["request_hash"] != request_hash:
            raise RuntimeErrorCode(409, "idempotency_conflict")
        if row:
            c.execute(
                "UPDATE idempotency_keys SET response_status=?, response_json=?, task_id=?, expires_at=?"
                " WHERE tenant_id=? AND user_id=? AND endpoint=? AND idem_key=?",
                (status, json.dumps(response, ensure_ascii=False), task_id, _idem_expiry_iso(now_s),
                 tenant_id, user_id, endpoint, key),
            )
        else:
            c.execute(
                "INSERT INTO idempotency_keys(tenant_id, user_id, endpoint, idem_key, request_hash,"
                " response_status, response_json, task_id, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                (tenant_id, user_id, endpoint, key, request_hash, status,
                 json.dumps(response, ensure_ascii=False), task_id, db.now_iso(), _idem_expiry_iso(now_s)),
            )