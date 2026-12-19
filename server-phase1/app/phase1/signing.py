"""Phase 1 control-plane signing helpers (G1 local/test only; no production deployment).

- `server_time_attestation`: RC-SIG-CANON-1 Ed25519 envelope signed by the active
  control-plane root read from `config.ROOT_SIGNING_DIR/<key_ref>` (private key never in DB).
- `mint_approval_grant`: Ed25519 compact JWS approval token for a device approval key.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import secrets
import time
from pathlib import Path
from typing import Any, Optional

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from .. import config, db
from . import key_protection
from .canonical import b64url_decode, b64url_encode, canonical_bytes, make_envelope

ROOT_SEED_BYTES = 32


def _now_ms() -> int:
    return int(time.time() * 1000)


def _iso_from_ms(ms: int) -> str:
    base = time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(ms / 1000))
    return base[:-2] + ":" + base[-2:] if len(base) >= 5 else base


def public_key_b64_from_seed(seed: bytes) -> str:
    pub = Ed25519PrivateKey.from_private_bytes(seed).public_key().public_bytes_raw()
    return b64url_encode(pub)


def _resolve_key_path(key_ref: str) -> Path:
    base = Path(config.ROOT_SIGNING_DIR).resolve()
    candidate = (base / key_ref).resolve()
    if base not in candidate.parents and candidate != base:
        raise ValueError("key_ref_outside_root_signing_dir")
    return candidate


def load_active_root_private_seed(root_kid: Optional[str] = None) -> tuple[str, bytes, dict]:
    """Return (root_kid, seed, row). Raises ValueError if unavailable/mismatched."""
    with db.conn() as c:
        if root_kid:
            row = c.execute("SELECT * FROM control_signing_roots WHERE root_kid=?", (root_kid,)).fetchone()
        else:
            row = c.execute(
                "SELECT * FROM control_signing_roots WHERE status='active'"
                " ORDER BY rotation_seq DESC, created_at DESC LIMIT 1"
            ).fetchone()
    if not row:
        raise ValueError("root_key_unavailable")
    row_d = dict(row)
    now_s = int(time.time())
    nb = row_d.get("not_before")
    na = row_d.get("not_after")
    if nb is not None and now_s < int(nb):
        raise ValueError("root_key_not_yet_valid")
    if na is not None and now_s >= int(na):
        raise ValueError("root_key_expired")
    path = _resolve_key_path(str(row_d["key_ref"]))
    if not path.is_file():
        raise ValueError("root_key_unavailable")
    raw = path.read_bytes()
    if len(raw) != ROOT_SEED_BYTES:
        raise ValueError("root_key_invalid_length")
    pub = public_key_b64_from_seed(raw)
    if not hmac.compare_digest(pub, str(row_d["public_key"])):
        raise ValueError("root_key_public_mismatch")
    return str(row_d["root_kid"]), raw, row_d


def install_dev_root(key_dir: str | Path, kid: str = "root_test_001", seed_hex: Optional[str] = None,
                     status: str = "active") -> dict:
    """G1 test/dev fixture helper: writes a 32-byte seed file and stores only public key + key_ref.

    NOT called automatically by app startup; production root provisioning is an external step.
    """
    seed = bytes.fromhex(seed_hex) if seed_hex else secrets.token_bytes(ROOT_SEED_BYTES)
    if len(seed) != ROOT_SEED_BYTES:
        raise ValueError("seed must be 32 bytes")
    base = Path(key_dir)
    base.mkdir(parents=True, exist_ok=True)
    key_ref = f"{kid}.ed25519"
    path = base / key_ref
    path.write_bytes(seed)
    pub = public_key_b64_from_seed(seed)
    now_s = int(time.time())
    with db.conn() as c:
        c.execute(
            "INSERT INTO control_signing_roots(root_kid, public_key, key_ref, status, not_before,"
            " not_after, rotation_seq, created_at) VALUES(?,?,?,?,?,?,?,?)"
            " ON CONFLICT(root_kid) DO UPDATE SET public_key=excluded.public_key,"
            " key_ref=excluded.key_ref, status=excluded.status, not_before=excluded.not_before,"
            " not_after=excluded.not_after, rotation_seq=excluded.rotation_seq",
            (kid, pub, key_ref, status, now_s - 3600, now_s + 86400 * 30, 1, db.now_iso()),
        )
    return {"root_kid": kid, "public_key": pub, "key_ref": key_ref, "path": str(path)}


def _next_server_time_sequence(device_id: str, now_ms: int) -> tuple[int, int]:
    # P2-07: single atomic UPDATE ... RETURNING avoids duplicate/regressing sequences under
    # concurrent attestation requests (heartbeat REST + WS heartbeat + periodic frames).
    with db.conn() as c:
        row = c.execute(
            "UPDATE devices SET server_time_seq=COALESCE(server_time_seq,0)+1,"
            " server_time_last_ms=CASE WHEN server_time_last_ms IS NOT NULL AND server_time_last_ms>?"
            " THEN server_time_last_ms ELSE ? END"
            " WHERE device_id=? RETURNING server_time_seq, server_time_last_ms",
            (int(now_ms), int(now_ms), device_id),
        ).fetchone()
        if not row:
            raise ValueError("device_not_found")
    return int(row["server_time_seq"]), int(row["server_time_last_ms"])


def server_time_attestation(device_id: str, now_ms: Optional[int] = None) -> Optional[dict]:
    """Create signed server_time envelope for device; returns None if root unavailable.

    Sequence is persisted per device and strictly increasing across reconnects/restarts.
    """
    now_ms = _now_ms() if now_ms is None else int(now_ms)
    try:
        root_kid, seed, _ = load_active_root_private_seed()
    except ValueError:
        return None
    try:
        seq, st_ms = _next_server_time_sequence(device_id, now_ms)
    except ValueError:
        return None
    payload = {
        "v": 1,
        "type": "server_time",
        "root_kid": root_kid,
        "device_id": device_id,
        "server_time_ms": st_ms,
        "server_time_seq": seq,
        "issued_at": st_ms // 1000,
    }
    return make_envelope("server_time", payload, seed.hex(), root_kid=root_kid)


def iso_from_ms(ms: int) -> str:
    return _iso_from_ms(ms)


def _key_refresh_window_s() -> int:
    """P1-04: rotate active device signing key this long before not_after."""
    return int(getattr(config, "BROKER_KEY_REFRESH_WINDOW_S", 3600))


def _key_needs_rotation(row: Any, now_s: int) -> bool:
    if row is None:
        return True
    not_after = row["not_after"] if "not_after" in row.keys() else None
    if not_after is None:
        return False
    return now_s >= int(not_after) - _key_refresh_window_s()


def _device_active_key_needs_rotation(device_id: str, now_s: int) -> bool:
    with db.conn() as c:
        row = c.execute(
            "SELECT kid, not_after FROM device_signing_keys WHERE device_id=? AND status='active'"
            " ORDER BY generation DESC LIMIT 1", (device_id,)
        ).fetchone()
    return _key_needs_rotation(row, now_s)


def _create_device_signing_key_row(c: Any, device_id: str, now_s: int, generation: int) -> Any:
    seed = secrets.token_bytes(32)
    kid = f"{device_id}_k{int(now_s)}_{generation}"
    if c.execute("SELECT 1 FROM device_signing_keys WHERE device_id=? AND kid=?",
                 (device_id, kid)).fetchone():
        kid = f"{kid}_{secrets.token_hex(3)}"
    pub = public_key_b64_from_seed(seed)
    protector = key_protection.get_approval_key_protector()
    wrapped = protector.protect(device_id, kid, seed)
    c.execute(
        "INSERT INTO device_signing_keys(device_id, kid, generation, public_key, private_key_enc,"
        " status, issued_at, not_before, not_after, bundle_seq) VALUES(?,?,?,?,?,?,?,?,?,?)",
        (device_id, kid, int(generation), pub, wrapped, "active", now_s, now_s - 60,
         now_s + max(3600, int(config.BROKER_KEY_REFRESH_AGE_S)), 0),
    )
    return c.execute("SELECT * FROM device_signing_keys WHERE device_id=? AND kid=?",
                     (device_id, kid)).fetchone()


def _ensure_device_signing_key(c: Any, device_id: str, now_s: int) -> tuple[str, bytes, bool]:
    """Return active (kid, seed, rotated), wrapping seeds through the configured key protector.

    `rotated` is True when this call created a new active key (no key or refresh-window
    rotation). The caller (mint) must then issue a matching root-signed bundle/status in
    the same transaction so no token is ever minted for a kid absent from the latest bundle.
    Legacy G1 rows with `g1hex:` seeds are migrated once to the configured protector
    so the plaintext seed is no longer stored in the DB.
    """
    row = c.execute(
        "SELECT kid, private_key_enc, status, not_after FROM device_signing_keys"
        " WHERE device_id=? AND status='active' ORDER BY generation DESC LIMIT 1",
        (device_id,),
    ).fetchone()
    rotated = False
    if row is not None and _key_needs_rotation(row, now_s):
        # P1-04: active key expiring/in refresh window -> rotate before minting.
        c.execute("UPDATE device_signing_keys SET status='previous' WHERE device_id=? AND status='active'",
                  (device_id,))
        max_gen = c.execute(
            "SELECT COALESCE(MAX(generation),0) AS g FROM device_signing_keys WHERE device_id=?",
            (device_id,),
        ).fetchone()["g"]
        row = _create_device_signing_key_row(c, device_id, now_s, int(max_gen) + 1)
        rotated = True
    if row and row["private_key_enc"]:
        kid = str(row["kid"])
        wrapped = str(row["private_key_enc"])
        if wrapped.startswith("g1hex:"):
            seed = bytes.fromhex(wrapped[6:])
            new_wrapped = key_protection.get_approval_key_protector().protect(device_id, kid, seed)
            c.execute(
                "UPDATE device_signing_keys SET private_key_enc=? WHERE device_id=? AND kid=?",
                (new_wrapped, device_id, kid),
            )
            return kid, seed, rotated
        seed = key_protection.get_approval_key_protector().unprotect(device_id, kid, wrapped)
        return kid, seed, rotated
    max_gen = c.execute(
        "SELECT COALESCE(MAX(generation),0) AS g FROM device_signing_keys WHERE device_id=?",
        (device_id,),
    ).fetchone()["g"]
    new_row = _create_device_signing_key_row(c, device_id, now_s, int(max_gen) + 1)
    seed = key_protection.get_approval_key_protector().unprotect(
        device_id, str(new_row["kid"]), str(new_row["private_key_enc"]))
    return str(new_row["kid"]), seed, True


def _b64url_json(obj: dict) -> str:
    return b64url_encode(json.dumps(obj, ensure_ascii=False, separators=(",", ":"),
                                    sort_keys=True).encode("utf-8"))


def mint_approval_grant(c: Any, task: Any, ap: Any, now_s: Optional[int] = None,
                        ttl_s: int = 120) -> dict:
    """Mint an Ed25519 compact-JWS approval token inside caller's DB transaction.

    WP3: the device signing seed is wrapped via the replaceable key protector
    (`local_file` isolated dir for G1/tests, optional `dpapi` or registered KMS
    adapter). Legacy `g1hex:` rows are migrated on first use.
    """
    now_s = int(time.time()) if now_s is None else int(now_s)
    device_id = task["device_id"]
    kid, seed, rotated = _ensure_device_signing_key(c, device_id, now_s)
    jti = "at_" + secrets.token_hex(16)
    exp = min(int(ap["expires_at"]) // 1000 if ap["expires_at"] > 10_000_000_000 else int(ap["expires_at"]),
              now_s + ttl_s)
    claims = {
        "iss": "repaceclaw-control",
        "aud": "repaceclaw-broker",
        "v": 1,
        "task_id": task["task_id"],
        "worker_id": task["worker_id"],
        "step_id": ap["step_id"],
        "lease_id": task["lease_id"],
        "attempt": int(task["attempt"] if task["attempt"] is not None else 1),
        "approval_id": ap["approval_id"],
        "action": ap["action"],
        "action_digest": ap["action_digest"],
        "jti": jti,
        "iat": now_s,
        "exp": exp,
    }
    header = {"alg": "EdDSA", "typ": "JWT", "kid": kid}
    h_b64 = _b64url_json(header)
    p_b64 = b64url_encode(canonical_bytes(claims))
    signing_input = (h_b64 + "." + p_b64).encode("ascii")
    sig = Ed25519PrivateKey.from_private_bytes(seed).sign(signing_input)
    token = h_b64 + "." + p_b64 + "." + b64url_encode(sig)
    c.execute(
        "INSERT INTO approval_tokens(jti, approval_id, task_id, worker_id, lease_id, attempt,"
        " step_id, kid, approval_kid, issued_at, expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        (jti, ap["approval_id"], task["task_id"], task["worker_id"], task["lease_id"],
         int(task["attempt"] if task["attempt"] is not None else 1), ap["step_id"], kid, kid, now_s, exp),
    )
    grant = {
        "grant_id": "gr_" + secrets.token_hex(12),
        "approval_token": token,
        "jti": jti,
        "kid": kid,
        "token_expires_at": exp,
        "expires_at": exp,
        "key_rotated": rotated,
    }
    if rotated:
        # R-01 / P1-04R: mint created a new active signing key inside this transaction.
        # Issue a matching root-signed bundle + status on the SAME connection so the token
        # kid is present in the latest broker bundle before any grant downlink/commit.
        # If no root signing key has been provisioned yet (bare control-plane tests), skip
        # bundle issuance; production/G2 environments always have an active root.
        root_row = c.execute(
            "SELECT root_kid FROM control_signing_roots WHERE status='active'"
            " ORDER BY rotation_seq DESC, created_at DESC LIMIT 1"
        ).fetchone()
        if root_row is not None:
            root_kid, root_seed, _ = load_active_root_private_seed(str(root_row["root_kid"]))
            bundle = _issue_broker_key_bundle_in_conn(
                c, device_id, now_s, root_kid, root_seed, rotate=False, revoke_previous=False)
            status = _issue_broker_key_status_in_conn(
                c, device_id, now_s, root_kid, root_seed, bundle)
            grant["key_update"] = {"bundle": bundle, "status": status}
    return grant


# ---------------- WP3: root-signed broker key bundle / status / rotation ----------------

_FP_RE = re.compile(r"^[0-9a-f]{64}$")


def device_fingerprint_sha256(c: Any, device_id: str) -> str:
    row = c.execute("SELECT device_fingerprint_sha256 FROM devices WHERE device_id=?",
                    (device_id,)).fetchone()
    if row and row["device_fingerprint_sha256"]:
        fp = str(row["device_fingerprint_sha256"])
        if _FP_RE.fullmatch(fp):
            return fp
    fp = hashlib.sha256(("rc-device-fingerprint-v1\n" + device_id).encode("utf-8")).hexdigest()
    c.execute("UPDATE devices SET device_fingerprint_sha256=? WHERE device_id=?", (fp, device_id))
    return fp


def _key_item(row: Any, status: str) -> dict:
    return {
        "kid": str(row["kid"]),
        "approval_pub": str(row["public_key"]),
        "not_before": int(row["not_before"] if row["not_before"] is not None else row["issued_at"]),
        "not_after": int(row["not_after"] if row["not_after"] is not None else int(row["issued_at"]) + 86400),
        "status": status,
    }


def _issue_broker_key_bundle_in_conn(c: Any, device_id: str, now_s: int, root_kid: str,
                                     root_seed: bytes, *, rotate: bool = False,
                                     revoke_previous: bool = False) -> dict:
    """Internal bundle issuer using an existing DB transaction/connection."""
    dev = c.execute("SELECT * FROM devices WHERE device_id=?", (device_id,)).fetchone()
    if not dev:
        raise ValueError("device_not_found")
    rows = c.execute(
        "SELECT * FROM device_signing_keys WHERE device_id=? ORDER BY generation DESC",
        (device_id,),
    ).fetchall()
    active = None
    for r in rows:
        if r["status"] == "active":
            active = r
            break
    if active is not None and _key_needs_rotation(active, now_s):
        rotate = True
    if active is None or rotate:
        if active is not None:
            c.execute(
                "UPDATE device_signing_keys SET status='previous' WHERE device_id=? AND kid=?",
                (device_id, active["kid"]),
            )
        if revoke_previous:
            c.execute(
                "UPDATE device_signing_keys SET status='revoked', revoked_at=? "
                "WHERE device_id=? AND status='previous'",
                (now_s, device_id),
            )
        max_gen = max([int(r["generation"] or 0) for r in rows], default=0)
        _create_device_signing_key_row(c, device_id, now_s, max_gen + 1)

    rows = c.execute(
        "SELECT * FROM device_signing_keys WHERE device_id=? ORDER BY generation DESC",
        (device_id,),
    ).fetchall()
    active_rows = [r for r in rows if r["status"] == "active"]
    if not active_rows:
        raise ValueError("active_device_key_missing")
    prev_rows = [
        r for r in rows
        if r["status"] == "previous"
        and (r["not_after"] is None or int(r["not_after"]) > now_s)
    ]
    keys = [_key_item(r, "active") for r in active_rows] + [_key_item(r, "previous") for r in prev_rows]
    if not keys:
        raise ValueError("bundle_keys_empty")
    row = c.execute(
        "SELECT COALESCE(MAX(bundle_seq),0) AS s FROM broker_key_bundles WHERE device_id=?",
        (device_id,),
    ).fetchone()
    bundle_seq = int(row["s"]) + 1
    fingerprint = device_fingerprint_sha256(c, device_id)
    tenant_id = str(dev["tenant_id"] or config.DEFAULT_TENANT)
    payload = {
        "v": 1,
        "type": "broker_key_bundle",
        "root_kid": root_kid,
        "device_id": device_id,
        "tenant_id": tenant_id,
        "device_fingerprint_sha256": fingerprint,
        "bundle_seq": bundle_seq,
        "issued_at": now_s,
        "keys": keys,
    }
    envelope = make_envelope("bundle", payload, root_seed.hex(), root_kid=root_kid)
    not_after = max(int(k["not_after"]) for k in keys)
    c.execute(
        "INSERT INTO broker_key_bundles(device_id, bundle_seq, root_kid, payload_b64, signature,"
        " issued_at, not_after, created_at, verified_at) VALUES(?,?,?,?,?,?,?,?,NULL)",
        (device_id, bundle_seq, root_kid, envelope["payload"], envelope["signature"],
         now_s, not_after, db.now_iso()),
    )
    for k in keys:
        c.execute(
            "UPDATE device_signing_keys SET bundle_seq=? WHERE device_id=? AND kid=?",
            (bundle_seq, device_id, k["kid"]),
        )
    c.execute(
        "INSERT INTO runtime_audit(ts, device_id, action, result, detail_json) VALUES(?,?,?,?,?)",
        (db.now_iso(), device_id, "broker_key_bundle_issued", "ok",
         json.dumps({"bundle_seq": bundle_seq, "root_kid": root_kid, "kids": [k["kid"] for k in keys]},
                    ensure_ascii=False)),
    )
    return {
        "envelope": envelope,
        "payload": payload,
        "bundle_seq": bundle_seq,
        "root_kid": root_kid,
        "not_after": not_after,
        "device_fingerprint_sha256": fingerprint,
    }


def issue_broker_key_bundle(device_id: str, now_s: Optional[int] = None, *,
                            rotate: bool = False, revoke_previous: bool = False) -> dict:
    """Issue and persist a root-signed `broker_key_bundle` (envelope+payload)."""
    now_s = int(time.time()) if now_s is None else int(now_s)
    root_kid, root_seed, _ = load_active_root_private_seed()
    with db.conn() as c:
        return _issue_broker_key_bundle_in_conn(
            c, device_id, now_s, root_kid, root_seed,
            rotate=rotate, revoke_previous=revoke_previous)


def get_latest_broker_key_bundle(device_id: str) -> Optional[dict]:
    with db.conn() as c:
        row = c.execute(
            "SELECT * FROM broker_key_bundles WHERE device_id=? ORDER BY bundle_seq DESC LIMIT 1",
            (device_id,),
        ).fetchone()
    if not row:
        return None
    payload = json.loads(b64url_decode(str(row["payload_b64"])).decode("utf-8"))
    return {
        "envelope": {
            "payload": str(row["payload_b64"]),
            "root_kid": str(row["root_kid"]),
            "signature": str(row["signature"]),
        },
        "payload": payload,
        "bundle_seq": int(row["bundle_seq"]),
        "root_kid": str(row["root_kid"]),
        "not_after": int(row["not_after"] or 0),
    }


def _issue_broker_key_status_in_conn(c: Any, device_id: str, now_s: int, root_kid: str,
                                     root_seed: bytes, bundle: dict) -> dict:
    if bundle["root_kid"] != root_kid:
        raise ValueError("broker_key_root_mismatch")
    rows = c.execute(
        "SELECT kid, status, revoked_at, not_after FROM device_signing_keys WHERE device_id=?",
        (device_id,),
    ).fetchall()
    active_kids = sorted(
        str(r["kid"]) for r in rows
        if r["status"] == "active" and (r["not_after"] is None or int(r["not_after"]) > now_s)
    )
    revoked_map: dict[str, int] = {}
    for r in rows:
        if r["status"] == "revoked":
            kid = str(r["kid"])
            rev_at = int(r["revoked_at"] if r["revoked_at"] is not None else now_s)
            revoked_map[kid] = min(rev_at, revoked_map.get(kid, rev_at))
    for r in c.execute(
        "SELECT kid, revoke_at FROM key_revocations WHERE device_id=?", (device_id,)
    ).fetchall():
        kid = str(r["kid"])
        rev_at = int(r["revoke_at"])
        revoked_map[kid] = min(rev_at, revoked_map.get(kid, rev_at))
    revoked = [{"kid": kid, "revoke_at": revoked_map[kid]} for kid in sorted(revoked_map)]
    row = c.execute(
        "SELECT COALESCE(MAX(status_seq),0) AS s FROM broker_key_statuses WHERE device_id=?",
        (device_id,),
    ).fetchone()
    status_seq = int(row["s"]) + 1
    payload = {
        "v": 1,
        "type": "broker_key_status",
        "root_kid": root_kid,
        "device_id": device_id,
        "status_seq": status_seq,
        "issued_at": now_s,
        "bundle_seq": int(bundle["bundle_seq"]),
        "max_age_s": int(config.KEY_STATUS_MAX_AGE_S),
        "active_kids": active_kids,
        "revoked": revoked,
    }
    envelope = make_envelope("status", payload, root_seed.hex(), root_kid=root_kid)
    c.execute(
        "INSERT INTO broker_key_statuses(device_id, status_seq, root_kid, payload_b64, signature,"
        " issued_at, max_age_s, created_at, verified_at) VALUES(?,?,?,?,?,?,?,?,NULL)",
        (device_id, status_seq, root_kid, envelope["payload"], envelope["signature"],
         now_s, int(config.KEY_STATUS_MAX_AGE_S), db.now_iso()),
    )
    for entry in revoked:
        exists = c.execute(
            "SELECT 1 FROM key_revocations WHERE device_id=? AND kid=?",
            (device_id, entry["kid"]),
        ).fetchone()
        if not exists:
            c.execute(
                "INSERT INTO key_revocations(device_id, kid, revoke_at, root_kid, payload_json,"
                " signature, created_at) VALUES(?,?,?,?,?,NULL,?)",
                (device_id, entry["kid"], int(entry["revoke_at"]), root_kid,
                 json.dumps(entry, ensure_ascii=False, separators=(",", ":")), db.now_iso()),
            )
    c.execute(
        "INSERT INTO runtime_audit(ts, device_id, action, result, detail_json) VALUES(?,?,?,?,?)",
        (db.now_iso(), device_id, "broker_key_status_issued", "ok",
         json.dumps({"status_seq": status_seq, "bundle_seq": int(bundle["bundle_seq"]),
                     "active_kids": active_kids, "revoked_count": len(revoked)}, ensure_ascii=False)),
    )
    return {
        "envelope": envelope,
        "payload": payload,
        "status_seq": status_seq,
        "bundle_seq": int(bundle["bundle_seq"]),
        "root_kid": root_kid,
    }


def issue_broker_key_status(device_id: str, now_s: Optional[int] = None) -> dict:
    """Issue and persist the next monotonic root-signed `broker_key_status`."""
    now_s = int(time.time()) if now_s is None else int(now_s)
    root_kid, root_seed, _ = load_active_root_private_seed()
    bundle = get_latest_broker_key_bundle(device_id)
    if not bundle:
        raise ValueError("broker_key_bundle_missing")
    if bundle["root_kid"] != root_kid:
        raise ValueError("broker_key_root_mismatch")
    with db.conn() as c:
        return _issue_broker_key_status_in_conn(c, device_id, now_s, root_kid, root_seed, bundle)


def sync_broker_keys(device_id: str, now_s: Optional[int] = None) -> dict:
    """Return current signed bundle (issuing one if absent/root changed/active key needs rotation) + fresh status."""
    now_s = int(time.time()) if now_s is None else int(now_s)
    root_kid, _, _ = load_active_root_private_seed()
    bundle = get_latest_broker_key_bundle(device_id)
    need_rotate = _device_active_key_needs_rotation(device_id, now_s)
    if bundle is None or bundle["root_kid"] != root_kid or (need_rotate and bundle is not None):
        bundle = issue_broker_key_bundle(device_id, now_s=now_s,
                                         rotate=bool(need_rotate and bundle is not None))
    status = issue_broker_key_status(device_id, now_s=now_s)
    return {"bundle": bundle, "status": status}


def rotate_broker_keys(device_id: str, now_s: Optional[int] = None, *,
                       revoke_previous: bool = False) -> dict:
    """Rotate active approval key and emit a new root-signed bundle + status."""
    now_s = int(time.time()) if now_s is None else int(now_s)
    bundle = issue_broker_key_bundle(device_id, now_s=now_s, rotate=True,
                                     revoke_previous=revoke_previous)
    status = issue_broker_key_status(device_id, now_s=now_s)
    return {"bundle": bundle, "status": status, "rotate": True}