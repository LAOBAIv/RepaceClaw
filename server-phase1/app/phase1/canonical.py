"""Phase 1 契约基础：RC-CANON-1 / RC-SIG-CANON-1 / RC-URL-1 与签名 schema。

本模块只做纯函数协议计算，不读写数据库、不发起网络请求。
"""
from __future__ import annotations

import base64
import hashlib
import json
import re
import unicodedata
from typing import Any
from urllib.parse import urlsplit

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

MAX_SAFE_INT = (1 << 53) - 1
HEX64 = re.compile(r"^[0-9a-f]{64}$")
KID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")

SIG_DOMAINS = {
    "bundle": "rc-broker-key-bundle-v1\n",
    "status": "rc-broker-key-status-v1\n",
    "root_rotation": "rc-root-rotation-v1\n",
    "server_time": "rc-server-time-v1\n",
}


class ContractError(ValueError):
    def __init__(self, code: str, message: str = ""):
        super().__init__(f"{code}: {message}" if message else code)
        self.code = code
        self.message = message or code


def _nfc(value: str) -> str:
    return unicodedata.normalize("NFC", value)


def _escape_string(value: str) -> str:
    out = ['"']
    for ch in value:
        code = ord(ch)
        if ch == '"':
            out.append('\\"')
        elif ch == "\\":
            out.append("\\\\")
        elif ch == "\b":
            out.append("\\b")
        elif ch == "\f":
            out.append("\\f")
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        elif code < 0x20:
            out.append(f"\\u{code:04x}")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _serialize(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        if value < -MAX_SAFE_INT or value > MAX_SAFE_INT:
            raise ContractError("canonical_int_range", "integer outside ±(2^53-1)")
        return str(value)
    if isinstance(value, float):
        raise ContractError("canonical_float_forbidden", "float is not allowed")
    if isinstance(value, str):
        return _escape_string(_nfc(value))
    if isinstance(value, list):
        return "[" + ",".join(_serialize(item) for item in value) + "]"
    if isinstance(value, dict):
        normalized: dict[str, Any] = {}
        for k, v in value.items():
            if not isinstance(k, str):
                raise ContractError("canonical_key_not_string", "object key must be string")
            nk = _nfc(k)
            if nk in normalized:
                raise ContractError("canonical_duplicate_key", f"duplicate key after NFC: {nk}")
            normalized[nk] = v
        items = sorted(normalized.items(), key=lambda kv: kv[0].encode("utf-8"))
        return "{" + ",".join(
            _escape_string(k) + ":" + _serialize(v) for k, v in items
        ) + "}"
    raise ContractError("canonical_type_forbidden", type(value).__name__)


def canonical_dumps(obj: Any) -> str:
    """RC-CANON-1 / RC-SIG-CANON-1 canonical JSON text (UTF-8, no extra whitespace)."""
    return _serialize(obj)


def canonical_bytes(obj: Any) -> bytes:
    return canonical_dumps(obj).encode("utf-8")


def _pairs_hook(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in pairs:
        if not isinstance(k, str):
            raise ContractError("canonical_key_not_string", "object key must be string")
        nk = _nfc(k)
        if nk in out:
            raise ContractError("canonical_duplicate_key", f"duplicate key: {nk}")
        out[nk] = v
    return out


def _reject_float(token: str) -> Any:
    raise ContractError("canonical_float_forbidden", f"float not allowed: {token}")


def canonical_from_json(text: str) -> str:
    """Parse JSON strictly (NFC duplicate keys / float rejected) then canonicalize."""
    try:
        obj = json.loads(text, object_pairs_hook=_pairs_hook, parse_float=_reject_float)
    except ContractError:
        raise
    except Exception as exc:
        raise ContractError("canonical_json_invalid", str(exc))
    return canonical_dumps(obj)


def sensitive_sha256(raw_value: str) -> str:
    return hashlib.sha256(
        b"rc-action-sensitive-v1\n" + _nfc(raw_value).encode("utf-8")
    ).hexdigest()


def action_digest(envelope: dict[str, Any]) -> str:
    return "sha256:" + hashlib.sha256(
        b"rc-action-digest-v1\n" + canonical_bytes(envelope)
    ).hexdigest()


def b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def b64url_decode(value: str, expected_len: int | None = None) -> bytes:
    if not isinstance(value, str) or "=" in value or not re.fullmatch(r"[A-Za-z0-9_-]+", value):
        raise ContractError("sig_encoding_invalid", "base64url without padding required")
    try:
        raw = base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
    except Exception as exc:
        raise ContractError("sig_encoding_invalid", str(exc))
    if expected_len is not None and len(raw) != expected_len:
        raise ContractError("sig_encoding_invalid", f"expected {expected_len} bytes, got {len(raw)}")
    return raw


def public_key_from_seed_hex(seed_hex: str) -> str:
    try:
        seed = bytes.fromhex(seed_hex)
    except ValueError as exc:
        raise ContractError("sig_seed_invalid", str(exc))
    if len(seed) != 32:
        raise ContractError("sig_seed_invalid", "Ed25519 seed must be 32 bytes")
    pub = Ed25519PrivateKey.from_private_bytes(seed).public_key().public_bytes_raw()
    return b64url_encode(pub)


def sign_payload(domain: str, payload: Any, seed_hex: str) -> str:
    if domain not in SIG_DOMAINS.values():
        raise ContractError("sig_domain_invalid", domain)
    try:
        seed = bytes.fromhex(seed_hex)
    except ValueError as exc:
        raise ContractError("sig_seed_invalid", str(exc))
    if len(seed) != 32:
        raise ContractError("sig_seed_invalid", "Ed25519 seed must be 32 bytes")
    msg = domain.encode("utf-8") + canonical_bytes(payload)
    sig = Ed25519PrivateKey.from_private_bytes(seed).sign(msg)
    return b64url_encode(sig)


def verify_payload(domain: str, payload: Any, signature_b64: str, public_b64: str) -> bool:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    if domain not in SIG_DOMAINS.values():
        return False
    try:
        pub_raw = b64url_decode(public_b64, 32)
        sig = b64url_decode(signature_b64, 64)
        pub = Ed25519PublicKey.from_public_bytes(pub_raw)
        pub.verify(sig, domain.encode("utf-8") + canonical_bytes(payload))
        return True
    except Exception:
        return False


def verify_payload_bytes(domain: str, payload_bytes: bytes, signature_b64: str, public_b64: str) -> bool:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    if domain not in SIG_DOMAINS.values():
        return False
    try:
        pub_raw = b64url_decode(public_b64, 32)
        sig = b64url_decode(signature_b64, 64)
        pub = Ed25519PublicKey.from_public_bytes(pub_raw)
        pub.verify(sig, domain.encode("utf-8") + payload_bytes)
        return True
    except Exception:
        return False


def _require_exact_keys(obj: Any, keys: set[str], name: str) -> None:
    if not isinstance(obj, dict) or set(obj.keys()) != keys:
        raise ContractError("sig_payload_schema_invalid", f"{name} keys must be exactly {sorted(keys)}")


def _is_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _require_str(v: Any, name: str, max_len: int = 256) -> str:
    if not isinstance(v, str) or not v or len(v) > max_len:
        raise ContractError("sig_payload_schema_invalid", f"{name} must be non-empty string")
    return v


def validate_payload(kind: str, payload: Any) -> None:
    if kind == "bundle":
        _require_exact_keys(payload, {
            "v", "type", "root_kid", "device_id", "tenant_id",
            "device_fingerprint_sha256", "bundle_seq", "issued_at", "keys",
        }, "bundle")
        if payload["v"] != 1 or payload["type"] != "broker_key_bundle":
            raise ContractError("sig_payload_schema_invalid", "bundle v/type")
        _require_str(payload["root_kid"], "root_kid")
        _require_str(payload["device_id"], "device_id")
        _require_str(payload["tenant_id"], "tenant_id")
        if not isinstance(payload["device_fingerprint_sha256"], str) or not HEX64.fullmatch(payload["device_fingerprint_sha256"]):
            raise ContractError("sig_payload_schema_invalid", "device_fingerprint_sha256")
        if not _is_int(payload["bundle_seq"]) or payload["bundle_seq"] < 0:
            raise ContractError("sig_payload_schema_invalid", "bundle_seq")
        if not _is_int(payload["issued_at"]) or payload["issued_at"] <= 0:
            raise ContractError("sig_payload_schema_invalid", "issued_at")
        keys = payload["keys"]
        if not isinstance(keys, list) or not keys:
            raise ContractError("sig_payload_schema_invalid", "keys must be non-empty list")
        seen = set()
        for item in keys:
            _require_exact_keys(item, {"kid", "approval_pub", "not_before", "not_after", "status"}, "bundle.keys[]")
            kid = _require_str(item["kid"], "kid")
            if kid in seen:
                raise ContractError("sig_payload_schema_invalid", "duplicate kid")
            seen.add(kid)
            b64url_decode(item["approval_pub"], 32)
            if not _is_int(item["not_before"]) or not _is_int(item["not_after"]) or item["not_after"] <= item["not_before"]:
                raise ContractError("sig_payload_schema_invalid", "key validity")
            if item["status"] not in ("active", "previous"):
                raise ContractError("sig_payload_schema_invalid", "key status")
        return

    if kind == "status":
        _require_exact_keys(payload, {
            "v", "type", "root_kid", "device_id", "status_seq", "issued_at",
            "bundle_seq", "max_age_s", "active_kids", "revoked",
        }, "status")
        if payload["v"] != 1 or payload["type"] != "broker_key_status":
            raise ContractError("sig_payload_schema_invalid", "status v/type")
        _require_str(payload["root_kid"], "root_kid")
        _require_str(payload["device_id"], "device_id")
        for name in ("status_seq", "issued_at", "bundle_seq"):
            if not _is_int(payload[name]) or payload[name] < 0 or (name == "issued_at" and payload[name] <= 0):
                raise ContractError("sig_payload_schema_invalid", name)
        if payload["max_age_s"] != 300:
            raise ContractError("sig_payload_schema_invalid", "max_age_s must be 300")
        active = payload["active_kids"]
        if not isinstance(active, list) or not all(isinstance(x, str) and x for x in active) or active != sorted(active) or len(set(active)) != len(active):
            raise ContractError("sig_payload_schema_invalid", "active_kids sorted unique strings required")
        revoked = payload["revoked"]
        if not isinstance(revoked, list):
            raise ContractError("sig_payload_schema_invalid", "revoked must be list")
        kids = []
        for item in revoked:
            _require_exact_keys(item, {"kid", "revoke_at"}, "revoked[]")
            kid = _require_str(item["kid"], "kid")
            if not _is_int(item["revoke_at"]) or item["revoke_at"] < 0:
                raise ContractError("sig_payload_schema_invalid", "revoke_at")
            kids.append(kid)
        if kids != sorted(kids) or len(set(kids)) != len(kids):
            raise ContractError("sig_payload_schema_invalid", "revoked sorted unique kid required")
        return

    if kind == "root_rotation":
        _require_exact_keys(payload, {
            "v", "type", "old_root_kid", "new_root_kid", "new_root_pub",
            "issued_at", "activate_at", "old_not_after", "rotation_seq",
        }, "root_rotation")
        if payload["v"] != 1 or payload["type"] != "root_rotation":
            raise ContractError("sig_payload_schema_invalid", "root_rotation v/type")
        old = _require_str(payload["old_root_kid"], "old_root_kid")
        new = _require_str(payload["new_root_kid"], "new_root_kid")
        if old == new:
            raise ContractError("sig_payload_schema_invalid", "old/new root must differ")
        b64url_decode(payload["new_root_pub"], 32)
        for name in ("issued_at", "activate_at", "old_not_after", "rotation_seq"):
            if not _is_int(payload[name]) or payload[name] < 0:
                raise ContractError("sig_payload_schema_invalid", name)
        if payload["rotation_seq"] < 1:
            raise ContractError("sig_payload_schema_invalid", "rotation_seq")
        if not (payload["old_not_after"] > payload["activate_at"] >= payload["issued_at"]):
            raise ContractError("sig_payload_schema_invalid", "rotation time ordering")
        if payload["old_not_after"] - payload["issued_at"] > 604800:
            raise ContractError("sig_payload_schema_invalid", "rotation overlap > 7d")
        return

    if kind == "server_time":
        _require_exact_keys(payload, {
            "v", "type", "root_kid", "device_id", "server_time_ms",
            "server_time_seq", "issued_at",
        }, "server_time")
        if payload["v"] != 1 or payload["type"] != "server_time":
            raise ContractError("sig_payload_schema_invalid", "server_time v/type")
        _require_str(payload["root_kid"], "root_kid")
        _require_str(payload["device_id"], "device_id")
        if not _is_int(payload["server_time_ms"]) or payload["server_time_ms"] <= 0:
            raise ContractError("sig_payload_schema_invalid", "server_time_ms")
        if not _is_int(payload["server_time_seq"]) or payload["server_time_seq"] < 1:
            raise ContractError("sig_payload_schema_invalid", "server_time_seq")
        if not _is_int(payload["issued_at"]) or payload["issued_at"] != payload["server_time_ms"] // 1000:
            raise ContractError("sig_payload_schema_invalid", "issued_at must equal server_time_ms//1000")
        return

    raise ContractError("sig_payload_schema_invalid", f"unknown kind: {kind}")


def make_envelope(kind: str, payload: dict[str, Any], seed_hex: str, root_kid: str | None = None) -> dict[str, str]:
    validate_payload(kind, payload)
    domain = SIG_DOMAINS[kind]
    payload_b64 = b64url_encode(canonical_bytes(payload))
    sig = sign_payload(domain, payload, seed_hex)
    if kind == "root_rotation":
        signer = payload["old_root_kid"]
        if root_kid is not None and root_kid != signer:
            raise ContractError("sig_envelope_invalid", "signer_root_kid mismatch")
        return {"payload": payload_b64, "signer_root_kid": signer, "signature": sig}
    rk = payload["root_kid"]
    if root_kid is not None and root_kid != rk:
        raise ContractError("sig_envelope_invalid", "root_kid mismatch")
    return {"payload": payload_b64, "root_kid": rk, "signature": sig}


def verify_envelope(kind: str, envelope: dict[str, Any], root_pubs: dict[str, str]) -> dict[str, Any]:
    """Verify an online envelope; returns parsed payload or raises ContractError."""
    if kind == "root_rotation":
        _require_exact_keys(envelope, {"payload", "signer_root_kid", "signature"}, "root_rotation envelope")
    else:
        _require_exact_keys(envelope, {"payload", "root_kid", "signature"}, f"{kind} envelope")
    raw = b64url_decode(envelope["payload"])
    try:
        obj = json.loads(raw.decode("utf-8"), object_pairs_hook=_pairs_hook, parse_float=_reject_float)
    except ContractError:
        raise
    except Exception as exc:
        raise ContractError("sig_payload_schema_invalid", str(exc))
    validate_payload(kind, obj)
    if canonical_bytes(obj) != raw:
        raise ContractError("sig_payload_not_canonical", "payload bytes differ from RC-SIG-CANON-1")
    if kind == "root_rotation":
        expected_kid = obj["old_root_kid"]
        if envelope["signer_root_kid"] != expected_kid:
            raise ContractError("sig_envelope_invalid", "signer_root_kid mismatch")
    else:
        if envelope["root_kid"] != obj["root_kid"]:
            raise ContractError("sig_envelope_invalid", "envelope.root_kid != payload.root_kid")
        expected_kid = obj["root_kid"]
    pub = root_pubs.get(expected_kid)
    if not pub or not verify_payload_bytes(SIG_DOMAINS[kind], raw, envelope["signature"], pub):
        raise ContractError("sig_invalid", "signature verification failed")
    return obj


# ---------------- RC-URL-1 (minimum frozen rules used by GV-5) ----------------

_UNRESERVED = set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
_HEX = set("0123456789abcdefABCDEF")
_UNSAFE_ASCII = set('"<>\\^`{|}')


def _normalize_component(part: str) -> str:
    s = _nfc(part)
    out: list[str] = []
    i = 0
    while i < len(s):
        ch = s[i]
        if ch == "%" and i + 2 < len(s) and s[i + 1] in _HEX and s[i + 2] in _HEX:
            byte = int(s[i + 1:i + 3], 16)
            c = chr(byte) if byte < 128 else None
            if c is not None and c in _UNRESERVED:
                out.append(c)
            else:
                out.append(f"%{byte:02X}")
            i += 3
            continue
        code = ord(ch)
        if code >= 128:
            for b in ch.encode("utf-8"):
                out.append(f"%{b:02X}")
        elif ch == " ":
            out.append("%20")
        elif ch in _UNSAFE_ASCII:
            for b in ch.encode("utf-8"):
                out.append(f"%{b:02X}")
        else:
            out.append(ch)
        i += 1
    return "".join(out)


def normalize_url(raw: str) -> str:
    """RC-URL-1 for external http(s) action targets; rejects userinfo/non-http(s)/IP literals."""
    if not isinstance(raw, str) or not raw:
        raise ContractError("invalid_target", "empty url")
    try:
        sp = urlsplit(raw)
    except Exception as exc:
        raise ContractError("invalid_target", str(exc))
    scheme = sp.scheme.lower()
    if scheme not in ("https", "http"):
        raise ContractError("invalid_target", "scheme not allowed")
    if sp.username is not None or sp.password is not None or "@" in sp.netloc:
        raise ContractError("invalid_target", "userinfo not allowed")
    if not sp.hostname:
        raise ContractError("invalid_target", "missing host")
    if sp.hostname.startswith("[") or ":" in sp.hostname or re.fullmatch(r"[0-9.]+", sp.hostname):
        raise ContractError("invalid_target", "IP literal not allowed in target")
    try:
        host = sp.hostname.encode("idna").decode("ascii").lower()
    except Exception as exc:
        raise ContractError("invalid_target", str(exc))
    try:
        port = sp.port
    except ValueError as exc:
        raise ContractError("invalid_target", str(exc))
    if port is not None and port == (443 if scheme == "https" else 80):
        port = None
    path_raw = sp.path or "/"
    segments = path_raw.split("/")
    norm_segments: list[str] = []
    for seg in segments:
        nseg = _normalize_component(seg)
        if nseg == ".":
            continue
        if nseg == "..":
            if norm_segments:
                norm_segments.pop()
            continue
        norm_segments.append(nseg)
    path = "/".join(norm_segments)
    if not path.startswith("/"):
        path = "/" + path
    query = ""
    if sp.query:
        parts = []
        for part in sp.query.split("&"):
            if "=" in part:
                k, v = part.split("=", 1)
                parts.append(_normalize_component(k) + "=" + _normalize_component(v))
            else:
                parts.append(_normalize_component(part))
        query = "&".join(parts)
    host_port = host if port is None else f"{host}:{port}"
    result = f"{scheme}://{host_port}{path}"
    if query:
        result += "?" + query
    return _nfc(result)


def url_redacted(url: str) -> str:
    """v2.3 R4-P2-01: RC-URL-1 normalized URL with every query value literal `%3Credacted%3E`."""
    norm = normalize_url(url)
    sp = urlsplit(norm)
    out = f"{sp.scheme}://{sp.netloc}{sp.path}"
    if sp.query:
        pairs = []
        for part in sp.query.split("&"):
            if not part:
                continue
            if "=" in part:
                k, _ = part.split("=", 1)
                pairs.append(f"{k}=%3Credacted%3E")
            else:
                pairs.append(f"{part}=%3Credacted%3E")
        if pairs:
            out += "?" + "&".join(pairs)
    return out