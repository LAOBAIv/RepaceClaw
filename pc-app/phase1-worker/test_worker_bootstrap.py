"""WP3 worker bootstrap test: Python reads inherited HANDLE and connects Broker B pipe.

Uses only local Windows named pipes and a child Python process; no Chrome/CDP, no network.
Secret is never printed or logged; assertions compare SHA-256 digests only.
"""
from __future__ import annotations

import ctypes
import hashlib
import json
import os
import secrets
import subprocess
import sys
import threading
import time
from ctypes import wintypes
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import bootstrap_client as bc  # noqa: E402

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
k32.CreateNamedPipeW.argtypes = [
    ctypes.c_wchar_p, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD,
    wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
]
k32.CreateNamedPipeW.restype = ctypes.c_void_p
k32.ConnectNamedPipe.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
k32.ConnectNamedPipe.restype = wintypes.BOOL
k32.CreateFileW.argtypes = [
    ctypes.c_wchar_p, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
    wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
]
k32.CreateFileW.restype = ctypes.c_void_p
k32.CloseHandle.argtypes = [ctypes.c_void_p]
k32.CloseHandle.restype = wintypes.BOOL

INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
ERROR_PIPE_CONNECTED = 535
GENERIC_READ = 0x80000000
GENERIC_WRITE = 0x40000000
FILE_SHARE_READ = 1
FILE_SHARE_WRITE = 2
OPEN_EXISTING = 3
PIPE_ACCESS_DUPLEX = 0x3
PIPE_REJECT_REMOTE_CLIENTS = 0x8


class SECURITY_ATTRIBUTES(ctypes.Structure):
    _fields_ = [
        ("nLength", wintypes.DWORD),
        ("lpSecurityDescriptor", ctypes.c_void_p),
        ("bInheritHandle", wintypes.BOOL),
    ]


def create_server(name: str) -> int:
    h = k32.CreateNamedPipeW(name, PIPE_ACCESS_DUPLEX, PIPE_REJECT_REMOTE_CLIENTS, 1, 4096, 4096, 0, None)
    if h is None or h == INVALID_HANDLE_VALUE:
        raise OSError(f"CreateNamedPipeW failed {ctypes.get_last_error()}")
    return int(h)


def connect_and_run(server_handle: int, fn, errors: list[str]) -> None:
    try:
        ok = k32.ConnectNamedPipe(server_handle, None)
        if not ok and ctypes.get_last_error() != ERROR_PIPE_CONNECTED:
            raise OSError(f"ConnectNamedPipe failed {ctypes.get_last_error()}")
        fd = msvcrt_open(server_handle)
        try:
            fn(fd)
        finally:
            os.close(fd)
    except Exception as exc:  # noqa: BLE001
        errors.append(f"{type(exc).__name__}:{exc}")


def msvcrt_open(handle: int) -> int:
    import msvcrt
    return msvcrt.open_osfhandle(handle, os.O_RDWR)


def read_frame_fd(fd: int) -> bytes:
    lenb = b""
    while len(lenb) < 4:
        c = os.read(fd, 4 - len(lenb))
        if not c:
            raise EOFError("eof header")
        lenb += c
    n = int.from_bytes(lenb, "little")
    if n == 0 or n > 4096:
        raise ValueError("bad frame size")
    body = b""
    while len(body) < n:
        c = os.read(fd, n - len(body))
        if not c:
            raise EOFError("eof body")
        body += c
    return body


def write_frame_fd(fd: int, obj: dict) -> None:
    raw = json.dumps(obj, separators=(",", ":"), sort_keys=True).encode("utf-8")
    data = len(raw).to_bytes(4, "little") + raw
    view = memoryview(data)
    while view:
        n = os.write(fd, view)
        view = view[n:]


def test_decode_validation() -> None:
    ok = bc.decode_worker_bootstrap(json.dumps({
        "pipe_b_name": r"\\.\pipe\rc-b-0123456789abcdef0123456789abcdef",
        "worker_session_secret": "ab" * 32,
    }).encode())
    assert ok["pipe_b_name"].startswith(r"\\.\pipe\rc-b-")
    for bad in [
        {"pipe_b_name": r"\\.\pipe\rc-a-0123456789abcdef0123456789abcdef", "worker_session_secret": "ab" * 32},
        {"pipe_b_name": r"\\.\pipe\rc-b-0123456789abcdef0123456789abcdef", "worker_session_secret": "zz" * 32},
        {"pipe_b_name": r"\\.\pipe\rc-b-0123456789abcdef0123456789abcdef", "worker_session_secret": "ab" * 32, "extra": 1},
    ]:
        try:
            bc.decode_worker_bootstrap(json.dumps(bad).encode())
            raise AssertionError(f"expected reject: {bad.keys()}")
        except bc.WorkerBootstrapError:
            pass
    try:
        bc.connect_broker_b_pipe(r"\\.\pipe\rc-a-deadbeef", timeout_s=0.05)
        raise AssertionError("A pipe name must be rejected")
    except bc.WorkerBootstrapError:
        pass


def test_inherited_handle_to_b_pipe_child_probe() -> None:
    secret = secrets.token_hex(32)
    digest = hashlib.sha256(secret.encode("ascii")).hexdigest()
    boot_pipe = r"\\.\pipe\rc-worker-bootstrap-" + secrets.token_hex(16)
    b_pipe = r"\\.\pipe\rc-b-" + secrets.token_hex(16)
    payload = json.dumps({"pipe_b_name": b_pipe, "worker_session_secret": secret}, separators=(",", ":")).encode()

    boot_server = create_server(boot_pipe)
    b_server = create_server(b_pipe)
    errors: list[str] = []
    b_messages: list[bytes] = []

    def send_boot(fd: int) -> None:
        os.write(fd, len(payload).to_bytes(4, "little") + payload)
        time.sleep(0.05)

    def read_b(fd: int) -> None:
        b_messages.append(read_frame_fd(fd))

    t_boot = threading.Thread(target=connect_and_run, args=(boot_server, send_boot, errors), daemon=True)
    t_b = threading.Thread(target=connect_and_run, args=(b_server, read_b, errors), daemon=True)
    t_boot.start()
    t_b.start()
    time.sleep(0.05)

    # Parent creates the inheritable client HANDLE; child inherits exact same numeric handle.
    sa = SECURITY_ATTRIBUTES(ctypes.sizeof(SECURITY_ATTRIBUTES), None, True)
    client_handle = k32.CreateFileW(
        boot_pipe, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
        ctypes.byref(sa), OPEN_EXISTING, 0, None,
    )
    assert client_handle not in (None, INVALID_HANDLE_VALUE), ctypes.get_last_error()
    cmd = [sys.executable, str(HERE / "bootstrap_client.py"), "--probe-handle", str(int(client_handle))]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=False)
    # Child owns its inherited copy; parent closes its copy so bootstrap is use-and-close.
    k32.CloseHandle(client_handle)
    try:
        out, err = proc.communicate(timeout=8)
    except subprocess.TimeoutExpired:
        proc.kill()
        raise AssertionError("worker bootstrap probe timed out")
    t_boot.join(timeout=3)
    t_b.join(timeout=3)
    assert proc.returncode == 0, f"child rc={proc.returncode} stderr={err.decode(errors='replace')}"
    assert out.decode() == "worker_bootstrap_probe_ok", out
    assert secret not in out.decode(errors="replace") and secret not in err.decode(errors="replace")
    assert not errors, errors
    assert len(b_messages) == 1, b_messages
    proof = json.loads(b_messages[0].decode("utf-8"))
    assert proof == {"worker_ready": True, "secret_sha256": digest}, proof
    print("worker_bootstrap_test=PASS inherited_handle=A/boot→worker b_pipe=B proof_digest_only=true secret_logged=false")


def test_worker_adapter_main_bootstrap_dispatch_receipt_shutdown() -> None:
    """WP4: worker_adapter.py main path: inherited handle → close → B ready → dispatch/receipt."""
    secret = secrets.token_hex(32)
    digest = hashlib.sha256(secret.encode("ascii")).hexdigest()
    boot_pipe = r"\\.\pipe\rc-worker-bootstrap-" + secrets.token_hex(16)
    b_pipe = r"\\.\pipe\rc-b-" + secrets.token_hex(16)
    payload = json.dumps({"pipe_b_name": b_pipe, "worker_session_secret": secret}, separators=(",", ":")).encode()

    boot_server = create_server(boot_pipe)
    b_server = create_server(b_pipe)
    errors: list[str] = []
    seen: dict[str, object] = {}

    def send_boot(fd: int) -> None:
        os.write(fd, len(payload).to_bytes(4, "little") + payload)
        time.sleep(0.05)

    def serve_b(fd: int) -> None:
        ready = json.loads(read_frame_fd(fd).decode("utf-8"))
        seen["ready"] = ready
        write_frame_fd(fd, {"type": "dispatch", "dispatch_id": "d-py-1", "task": "mock observe-only"})
        seen["receipt"] = json.loads(read_frame_fd(fd).decode("utf-8"))
        write_frame_fd(fd, {"type": "ping", "id": 7})
        seen["pong"] = json.loads(read_frame_fd(fd).decode("utf-8"))
        write_frame_fd(fd, {"type": "shutdown"})
        seen["bye"] = json.loads(read_frame_fd(fd).decode("utf-8"))

    t_boot = threading.Thread(target=connect_and_run, args=(boot_server, send_boot, errors), daemon=True)
    t_b = threading.Thread(target=connect_and_run, args=(b_server, serve_b, errors), daemon=True)
    t_boot.start()
    t_b.start()
    time.sleep(0.05)

    sa = SECURITY_ATTRIBUTES(ctypes.sizeof(SECURITY_ATTRIBUTES), None, True)
    client_handle = k32.CreateFileW(
        boot_pipe, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
        ctypes.byref(sa), OPEN_EXISTING, 0, None,
    )
    assert client_handle not in (None, INVALID_HANDLE_VALUE), ctypes.get_last_error()
    cmd = [sys.executable, str(HERE / "worker_adapter.py"), "--bootstrap-handle", str(int(client_handle))]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=False)
    k32.CloseHandle(client_handle)
    try:
        out, err = proc.communicate(timeout=8)
    except subprocess.TimeoutExpired:
        proc.kill()
        raise AssertionError("worker_adapter main path timed out")
    t_boot.join(timeout=3)
    t_b.join(timeout=3)
    out_s = out.decode(errors="replace")
    err_s = err.decode(errors="replace")
    assert proc.returncode == 0, f"child rc={proc.returncode} stderr={err_s}"
    assert secret not in out_s and secret not in err_s
    assert not errors, errors
    assert seen.get("ready") == {"worker_ready": True, "secret_sha256": digest}, seen
    assert seen.get("receipt") == {
        "type": "receipt", "dispatch_id": "d-py-1", "status": "completed",
        "mock": True, "cdp": False, "cloud": False,
    }, seen
    assert seen.get("pong") == {"type": "pong", "id": 7}, seen
    assert seen.get("bye") == {"type": "bye", "status": "ok"}, seen
    print("worker_adapter_main_bootstrap_test=PASS inherited_handle_closed=true ready_proof=digest dispatch_receipt=ok shutdown_exit=0 secret_logged=false")


if __name__ == "__main__":
    test_decode_validation()
    test_inherited_handle_to_b_pipe_child_probe()
    test_worker_adapter_main_bootstrap_dispatch_receipt_shutdown()
    print("ALL_WORKER_BOOTSTRAP_TESTS_PASSED")