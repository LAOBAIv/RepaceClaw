"""Replaceable approval-key protection interface (WP3 G1; no deployment).

The control plane stores only a wrapped reference in
`device_signing_keys.private_key_enc`.  Production can select a KMS or Windows
DPAPI adapter; G1 tests use `LocalFileKeyProtector` with an isolated tmp dir.
"""
from __future__ import annotations

import base64
import ctypes
import getpass
import hashlib
import os
import re
import subprocess
from pathlib import Path
from typing import Callable, Optional

from .. import config

_NAME_RE = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")
_SEED_BYTES = 32


class KeyProtectorUnavailable(RuntimeError):
    pass


class ApprovalKeyProtector:
    """Interface: wrap/unwrap a 32-byte Ed25519 device signing seed."""

    name = "base"

    def protect(self, device_id: str, kid: str, seed: bytes) -> str:
        raise NotImplementedError

    def unprotect(self, device_id: str, kid: str, wrapped: str) -> bytes:
        raise NotImplementedError


def _check_seed(seed: bytes) -> bytes:
    if not isinstance(seed, (bytes, bytearray)) or len(seed) != _SEED_BYTES:
        raise ValueError("approval seed must be 32 bytes")
    return bytes(seed)


def _safe_part(value: str) -> str:
    if not isinstance(value, str) or not _NAME_RE.fullmatch(value):
        raise ValueError("invalid approval key identifier")
    return value


def _apply_windows_acl(path: Path, is_dir: bool) -> None:
    """R-07: on Windows enforce NTFS ACL to the current user only (no inherited Users/Everyone)."""
    if os.name != "nt":
        return
    user = os.environ.get("USERNAME") or getpass.getuser()
    domain = os.environ.get("USERDOMAIN")
    principal = f"{domain}\\{user}" if domain else user
    grant = f"{principal}:(OI)(CI)F" if is_dir else f"{principal}:F"
    proc = subprocess.run(
        ["icacls", str(path), "/inheritance:r", "/grant:r", grant],
        capture_output=True, text=True, check=False,
    )
    if proc.returncode != 0:
        raise KeyProtectorUnavailable("windows_acl_apply_failed")


class LocalFileKeyProtector(ApprovalKeyProtector):
    """G1/test protector: seed file under a dedicated 0700 directory, ref in DB.

    The DB value contains only `localfile:v1:<relative_ref>`, never the seed.
    Tests must point `config.APPROVAL_KEY_DIR` to an isolated tmp directory.
    """

    name = "local_file"
    PREFIX = "localfile:v1:"

    def __init__(self, base_dir: str | Path):
        self.base_dir = Path(base_dir).resolve()

    def _path(self, device_id: str, kid: str) -> tuple[Path, str]:
        device_id = _safe_part(device_id)
        kid = _safe_part(kid)
        rel = f"{device_id}/{kid}.key"
        candidate = (self.base_dir / rel).resolve()
        if self.base_dir not in candidate.parents:
            raise ValueError("approval_key_path_escape")
        return candidate, rel

    def protect(self, device_id: str, kid: str, seed: bytes) -> str:
        seed = _check_seed(seed)
        path, rel = self._path(device_id, kid)
        self.base_dir.mkdir(parents=True, exist_ok=True)
        if os.name == "nt":
            _apply_windows_acl(self.base_dir, is_dir=True)
        path.parent.mkdir(parents=True, exist_ok=True)
        if os.name == "nt":
            _apply_windows_acl(path.parent, is_dir=True)
        else:
            try:
                os.chmod(path.parent, 0o700)
            except OSError:
                pass
        fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC
                            | getattr(os, "O_BINARY", 0), 0o600)
        try:
            os.write(fd, seed)
        finally:
            os.close(fd)
        if os.name == "nt":
            _apply_windows_acl(path, is_dir=False)
        else:
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass
        return self.PREFIX + rel

    def unprotect(self, device_id: str, kid: str, wrapped: str) -> bytes:
        if not isinstance(wrapped, str) or not wrapped.startswith(self.PREFIX):
            raise KeyProtectorUnavailable("wrapped_key_format_invalid")
        rel = wrapped[len(self.PREFIX):]
        # P2-04: the DB reference must be bound to (device_id, kid); reject cross-device/kid reuse.
        try:
            device_safe = _safe_part(device_id)
            kid_safe = _safe_part(kid)
        except ValueError as exc:
            raise KeyProtectorUnavailable("approval_key_binding_invalid") from exc
        expected_rel = f"{device_safe}/{kid_safe}.key"
        if rel != expected_rel:
            raise KeyProtectorUnavailable("approval_key_binding_mismatch")
        candidate = (self.base_dir / rel).resolve()
        if self.base_dir not in candidate.parents or not candidate.is_file():
            raise KeyProtectorUnavailable("approval_key_unavailable")
        raw = candidate.read_bytes()
        return _check_seed(raw)


class DpapiKeyProtector(ApprovalKeyProtector):
    """Windows DPAPI adapter (`APPROVAL_KEY_PROTECTOR=dpapi`), current-user scope.

    G1 tests do not require this adapter; it is provided so production can swap
    the local-file implementation without changing signing call sites.
    """

    name = "dpapi"
    PREFIX = "dpapi1:"

    def __init__(self) -> None:
        if os.name != "nt":
            raise KeyProtectorUnavailable("dpapi_requires_windows")

    @staticmethod
    def _entropy(device_id: str, kid: str) -> bytes:
        # R-07: bind ciphertext to (device_id, kid); cross-device/kid unwrap fails.
        dev = _safe_part(device_id)
        k = _safe_part(kid)
        return hashlib.sha256(f"rc-approval-dpapi-v1|{dev}|{k}".encode("utf-8")).digest()

    @staticmethod
    def _dpapi(data: bytes, protect: bool, entropy: bytes) -> bytes:
        from ctypes import wintypes

        class DATA_BLOB(ctypes.Structure):
            _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

        buf = ctypes.create_string_buffer(data, len(data))
        in_blob = DATA_BLOB(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
        ent_buf = ctypes.create_string_buffer(entropy, len(entropy))
        ent_blob = DATA_BLOB(len(entropy), ctypes.cast(ent_buf, ctypes.POINTER(ctypes.c_char)))
        out_blob = DATA_BLOB()
        crypt32 = ctypes.windll.crypt32
        kernel32 = ctypes.windll.kernel32
        crypt32.CryptProtectData.argtypes = [
            ctypes.POINTER(DATA_BLOB), wintypes.LPCWSTR, ctypes.POINTER(DATA_BLOB),
            ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(DATA_BLOB),
        ]
        crypt32.CryptProtectData.restype = wintypes.BOOL
        crypt32.CryptUnprotectData.argtypes = [
            ctypes.POINTER(DATA_BLOB), ctypes.POINTER(wintypes.LPWSTR), ctypes.POINTER(DATA_BLOB),
            ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(DATA_BLOB),
        ]
        crypt32.CryptUnprotectData.restype = wintypes.BOOL
        kernel32.LocalFree.argtypes = [ctypes.c_void_p]
        kernel32.LocalFree.restype = ctypes.c_void_p
        fn = crypt32.CryptProtectData if protect else crypt32.CryptUnprotectData
        ok = fn(ctypes.byref(in_blob), None, ctypes.byref(ent_blob), None, None, 0x1, ctypes.byref(out_blob))
        if not ok:
            raise KeyProtectorUnavailable("dpapi_failed")
        try:
            return ctypes.string_at(out_blob.pbData, out_blob.cbData)
        finally:
            kernel32.LocalFree(out_blob.pbData)

    def protect(self, device_id: str, kid: str, seed: bytes) -> str:
        seed = _check_seed(seed)
        entropy = self._entropy(device_id, kid)
        blob = self._dpapi(seed, protect=True, entropy=entropy)
        return self.PREFIX + base64.urlsafe_b64encode(blob).decode("ascii").rstrip("=")

    def unprotect(self, device_id: str, kid: str, wrapped: str) -> bytes:
        if not isinstance(wrapped, str) or not wrapped.startswith(self.PREFIX):
            raise KeyProtectorUnavailable("wrapped_key_format_invalid")
        try:
            entropy = self._entropy(device_id, kid)
        except ValueError as exc:
            raise KeyProtectorUnavailable("approval_key_binding_invalid") from exc
        body = wrapped[len(self.PREFIX):]
        try:
            raw = base64.urlsafe_b64decode(body + "=" * (-len(body) % 4))
        except Exception as exc:
            raise KeyProtectorUnavailable("wrapped_key_format_invalid") from exc
        seed = self._dpapi(raw, protect=False, entropy=entropy)
        return _check_seed(seed)


_PROTECTORS: dict[str, Callable[[], ApprovalKeyProtector]] = {}


def register_key_protector(name: str, factory: Callable[[], ApprovalKeyProtector]) -> None:
    """Register an external KMS/custom adapter factory by config name."""
    _PROTECTORS[name.strip().lower()] = factory


def get_approval_key_protector(protector_name: Optional[str] = None) -> ApprovalKeyProtector:
    # P2-04: no implicit fallback; empty configuration is fail-closed.
    name = (protector_name if protector_name is not None else config.APPROVAL_KEY_PROTECTOR) or ""
    name = name.strip().lower()
    if not name:
        raise KeyProtectorUnavailable("approval_key_protector_not_configured")
    if name == "local_file":
        return LocalFileKeyProtector(config.APPROVAL_KEY_DIR)
    if name == "dpapi":
        return DpapiKeyProtector()
    if name in _PROTECTORS:
        return _PROTECTORS[name]()
    raise KeyProtectorUnavailable(f"approval_key_protector_not_configured:{name}")