"""Phase1 worker bootstrap client (Windows, WP3, code-only; not installed/enabled).

The worker is started by Supervisor with a single inherited named-pipe client HANDLE
(`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`). It:
  1. adopts that HANDLE as an OS file descriptor (no secret in argv/env/files);
  2. reads one <=4KB length-prefixed UTF-8 frame: `{pipe_b_name, worker_session_secret}`;
  3. closes the bootstrap HANDLE immediately;
  4. connects to Broker's `\\\\.\\pipe\\rc-b-*` server as client.

Never prints or logs the secret or raw payload. Does not touch Chrome/CDP/network/LLM.
"""
from __future__ import annotations

import ctypes
import hashlib
import json
import msvcrt
import os
import sys
import time
from typing import Any

MAX_FRAME = 4096
SECRET_MIN_HEX = 32


class WorkerBootstrapError(ValueError):
    """Sanitized bootstrap error (never includes payload/secret)."""


def _validate_pipe_name(name: Any) -> str:
    if not isinstance(name, str) or not name.startswith(r"\\.\pipe\rc-b-"):
        raise WorkerBootstrapError("invalid_b_pipe_name")
    if len(name) > 200:
        raise WorkerBootstrapError("invalid_b_pipe_name")
    allowed = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.\\:")
    if any(ch not in allowed for ch in name):
        raise WorkerBootstrapError("invalid_b_pipe_name")
    return name


def decode_worker_bootstrap(payload: bytes) -> dict[str, str]:
    if len(payload) == 0 or len(payload) > MAX_FRAME:
        raise WorkerBootstrapError("invalid_bootstrap_frame_size")
    try:
        obj = json.loads(payload.decode("utf-8"))
    except Exception:
        raise WorkerBootstrapError("invalid_bootstrap_json") from None
    if not isinstance(obj, dict) or set(obj.keys()) != {"pipe_b_name", "worker_session_secret"}:
        raise WorkerBootstrapError("invalid_bootstrap_fields")
    _validate_pipe_name(obj["pipe_b_name"])
    secret = obj["worker_session_secret"]
    if not isinstance(secret, str) or len(secret) < SECRET_MIN_HEX or len(secret) % 2 != 0:
        raise WorkerBootstrapError("invalid_worker_session_secret")
    if any(c not in "0123456789abcdefABCDEF" for c in secret):
        raise WorkerBootstrapError("invalid_worker_session_secret")
    return {"pipe_b_name": obj["pipe_b_name"], "worker_session_secret": secret}


def read_exact_fd(fd: int, n: int) -> bytes:
    out = bytearray()
    while len(out) < n:
        chunk = os.read(fd, n - len(out))
        if not chunk:
            raise WorkerBootstrapError("bootstrap_eof")
        out.extend(chunk)
    return bytes(out)


def read_worker_bootstrap_fd(fd: int) -> dict[str, str]:
    header = read_exact_fd(fd, 4)
    length = int.from_bytes(header, "little")
    if length == 0 or length > MAX_FRAME:
        raise WorkerBootstrapError("invalid_bootstrap_frame_size")
    payload = read_exact_fd(fd, length)
    return decode_worker_bootstrap(payload)


def read_worker_bootstrap_handle(handle_value: int) -> dict[str, str]:
    """Adopt an inherited HANDLE, read one bootstrap frame, then close it."""
    if handle_value <= 0:
        raise WorkerBootstrapError("invalid_bootstrap_handle")
    fd = msvcrt.open_osfhandle(int(handle_value), os.O_RDWR)
    try:
        return read_worker_bootstrap_fd(fd)
    finally:
        # Use-after-close: bootstrap HANDLE is closed here and never reused.
        os.close(fd)


def connect_broker_b_pipe(pipe_b_name: str, timeout_s: float = 5.0):
    """Connect (client) to Broker B pipe and return a raw binary file object."""
    _validate_pipe_name(pipe_b_name)
    if os.name != "nt":
        raise WorkerBootstrapError("windows_only")
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateFileW.argtypes = [
        ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p,
        ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p,
    ]
    k32.CreateFileW.restype = ctypes.c_void_p
    k32.WaitNamedPipeW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32]
    k32.WaitNamedPipeW.restype = ctypes.c_int
    GENERIC_READ = 0x80000000
    GENERIC_WRITE = 0x40000000
    FILE_SHARE_READ = 1
    FILE_SHARE_WRITE = 2
    OPEN_EXISTING = 3
    INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
    ERR_FILE_NOT_FOUND = 2
    deadline = time.monotonic() + timeout_s
    last_err = 0
    handle = None
    while time.monotonic() < deadline:
        handle = k32.CreateFileW(
            pipe_b_name, GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE, None, OPEN_EXISTING, 0, None,
        )
        if handle is not None and handle != INVALID_HANDLE_VALUE:
            break
        last_err = ctypes.get_last_error()
        if last_err != ERR_FILE_NOT_FOUND:
            # WaitNamedPipe can block until an instance is free; bounded retry regardless.
            k32.WaitNamedPipeW(pipe_b_name, 50)
        time.sleep(0.02)
    else:
        raise WorkerBootstrapError(f"b_pipe_connect_failed:{last_err}")
    fd = msvcrt.open_osfhandle(int(handle), os.O_RDWR)
    return os.fdopen(fd, "r+b", buffering=0)


def write_framed_json(f, obj: dict[str, Any]) -> None:
    raw = json.dumps(obj, separators=(",", ":"), sort_keys=True).encode("utf-8")
    f.write(len(raw).to_bytes(4, "little") + raw)
    f.flush()


def _probe(handle_value: int) -> int:
    # Probe used by local tests only: never prints secret/raw token, only a digest proof.
    try:
        boot = read_worker_bootstrap_handle(handle_value)
        b_file = connect_broker_b_pipe(boot["pipe_b_name"], timeout_s=5.0)
        try:
            digest = hashlib.sha256(boot["worker_session_secret"].encode("ascii")).hexdigest()
            write_framed_json(b_file, {"worker_ready": True, "secret_sha256": digest})
        finally:
            b_file.close()
        sys.stdout.write("worker_bootstrap_probe_ok")
        return 0
    except Exception as exc:  # sanitized error code only
        sys.stderr.write(f"worker_bootstrap_probe_failed:{type(exc).__name__}:{exc}\n")
        return 2


def main(argv: list[str]) -> int:
    if len(argv) == 3 and argv[1] == "--probe-handle":
        try:
            handle_value = int(argv[2], 10)
        except ValueError:
            return 2
        return _probe(handle_value)
    sys.stderr.write("usage: bootstrap_client.py --probe-handle <inherited_handle>\n")
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))