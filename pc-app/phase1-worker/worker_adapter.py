"""Phase 1 PC worker adapter skeleton (G1 code-only; mock/unit tests only).

The adapter runs the vendor-patched browser-use 1.0.12 tree with:
- NoCdpBrowser: never starts Chrome, never opens a CDP connection;
- exactly {observe, request_action, finish} model tools;
- observe/request_action only through the local Broker Action Proxy endpoint;
- ChatOpenAI pointed at the local modelproxy /v1 endpoint with a task-scoped token.

It does not install anything, does not read device/approval tokens, and does not enable
real browser execution. `initialize_browser_use` must be called before constructing an
agent; it isolates env/config/cwd before importing browser_use.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any

import bootstrap_client

# WP7: production build ships the vendor-patched browser-use 1.0.12 tree next to this
# module (phase1-worker/vendor/browser_use_1_0_12). No dependency on _spike paths.
DEFAULT_PATCHED_TREE = (
    pathlib.Path(__file__).resolve().parent / "vendor" / "browser_use_1_0_12"
)
EDGE_EXE_DEFAULT = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"


@dataclass(frozen=True)
class EdgeLaunchConfig:
    """Production Edge launch parameters (isolated temp profile, loopback CDP only)."""

    action_proxy_url: str
    edge_exe: str = EDGE_EXE_DEFAULT
    profile_dir: str = ""
    debug_port: int = 0
    page_url: str = ""
    launch_log_path: str | pathlib.Path | None = None


_BOOTSTRAPPED: dict[str, Any] | None = None


class WorkerIsolationError(RuntimeError):
    pass


def _clear_environment() -> None:
    for key in list(os.environ):
        if (
            key.startswith("BROWSER_USE_")
            or key.startswith("BH_")
            or key
            in {
                "OPENAI_API_KEY",
                "OPENAI_BASE_URL",
                "ANTHROPIC_API_KEY",
                "GOOGLE_API_KEY",
                "DEFAULT_LLM",
                "HTTP_PROXY",
                "HTTPS_PROXY",
                "ALL_PROXY",
                "http_proxy",
                "https_proxy",
                "all_proxy",
            }
        ):
            os.environ.pop(key, None)


def _isolate_environment(config_root: pathlib.Path) -> None:
    _clear_environment()
    os.environ.update(
        {
            "ANONYMIZED_TELEMETRY": "false",
            "BH_TELEMETRY": "0",
            "BROWSER_HARNESS_TELEMETRY": "0",
            "BROWSER_USE_OFFLINE": "1",
            "BROWSER_USE_NO_UPDATE_CHECK": "1",
            "BROWSER_USE_AUTO_LOGIN": "false",
            "CI": "1",
            "BROWSER_USE_CONFIG_DIR": str(config_root / "browser_use"),
            "BH_CONFIG_DIR": str(config_root / "harness"),
            "BH_HOME": str(config_root / "harness"),
            "BH_AUTH_PATH": str(config_root / "no-auth.json"),
            "NO_PROXY": "127.0.0.1,localhost,::1",
        }
    )


def initialize_browser_use(
    patched_tree: str | pathlib.Path | None = None,
    isolation_root: str | pathlib.Path | None = None,
) -> dict[str, Any]:
    """Fail-closed isolation before importing the patched browser-use tree."""
    global _BOOTSTRAPPED
    if _BOOTSTRAPPED is not None:
        return _BOOTSTRAPPED

    tree = pathlib.Path(
        patched_tree or os.environ.get("BU_PATCHED_TREE") or DEFAULT_PATCHED_TREE
    ).resolve()
    if not (tree / "browser_use" / "__init__.py").exists():
        raise WorkerIsolationError(f"patched tree missing: {tree}")

    root = pathlib.Path(
        isolation_root
        or os.environ.get("RC_WORKER_ISOLATION_DIR")
        or (pathlib.Path.cwd() / ".worker-isolation")
    ).resolve()
    root.mkdir(parents=True, exist_ok=True)
    _isolate_environment(root)
    # Clean cwd: no .env auto-discovery from caller directory.
    os.chdir(root)

    sys.path.insert(0, str(tree))
    import browser_use  # type: ignore
    from browser_use import Agent, Browser, Tools  # type: ignore
    from browser_use.llm import ChatOpenAI  # type: ignore

    imported = pathlib.Path(browser_use.__file__).resolve()
    if not imported.is_relative_to(tree):
        raise WorkerIsolationError(f"browser_use imported outside patched tree: {imported}")
    version = getattr(browser_use, "__version__", None)
    if version != "1.0.12":
        raise WorkerIsolationError(f"unexpected browser-use version: {version!r}")

    class NoCdpBrowser(Browser):
        """Browser type adapter that never touches Chrome/CDP; only returns Action Proxy handle."""

        def __init__(self, action_proxy_url: str):
            self.action_proxy_url = action_proxy_url
            self.start_calls = 0
            self.stop_calls = 0
            super().__init__(cdp_url="ws://127.0.0.1:1/devtools/browser/no-cdp-worker")

        async def start(self) -> dict[str, str]:
            self.start_calls += 1
            # Pure handle/URL return; no network, no Chrome, no CDP connection.
            self._env = {"RC_ACTION_PROXY_URL": self.action_proxy_url}
            return self._env

        async def stop(self, downloads_dir=None) -> list[pathlib.Path]:
            self.stop_calls += 1
            return []

        async def kill(self) -> list[pathlib.Path]:
            return await self.stop()

        close = kill

    class EdgeLaunchingBrowser(Browser):
        """Production worker-owned Edge launcher (isolated profile, no worker CDP).

        The worker launches exactly the configured Microsoft Edge executable once, then
        tells the local Broker Action Proxy to attach to loopback CDP. The worker itself
        never connects to CDP, cloud, or telemetry. The profile directory is fresh and
        removed on stop.
        """

        def __init__(self, action_proxy_url: str, edge_launch: EdgeLaunchConfig):
            self.action_proxy_url = action_proxy_url
            self.edge_exe = edge_launch.edge_exe
            self.profile_dir = pathlib.Path(edge_launch.profile_dir)
            self.debug_port = int(edge_launch.debug_port)
            self.page_url = edge_launch.page_url
            self.launch_log_path = (
                pathlib.Path(edge_launch.launch_log_path)
                if edge_launch.launch_log_path
                else None
            )
            self.start_calls = 0
            self.stop_calls = 0
            self.edge_pid: int | None = None
            self.profile_created = False
            self.profile_removed = False
            self.process_exit_code: int | None = None
            self._proc = None
            self._stdout = None
            self._closed = False
            self._env: dict[str, str] = {}
            super().__init__(
                cdp_url="ws://127.0.0.1:1/devtools/browser/phase1-worker-launched-edge"
            )

        def _log(self, event: str, **kw: Any) -> None:
            if not self.launch_log_path:
                return
            self.launch_log_path.parent.mkdir(parents=True, exist_ok=True)
            with self.launch_log_path.open("a", encoding="utf-8") as f:
                f.write(
                    json.dumps(
                        {"ts": round(time.time(), 3), "event": event, **kw},
                        ensure_ascii=False,
                    )
                    + "\n"
                )

        def _post_control(self, path: str, payload: dict[str, Any], timeout: float) -> dict[str, Any]:
            base = self.action_proxy_url
            if base.endswith("/v1/actions"):
                base = base[: -len("/v1/actions")]
            req = urllib.request.Request(
                base + path,
                data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode("utf-8"))

        async def start(self) -> dict[str, str]:
            self.start_calls += 1
            if self.start_calls != 1:
                raise WorkerIsolationError("EdgeLaunchingBrowser.start called more than once")
            if os.path.normcase(os.path.abspath(self.edge_exe)) != os.path.normcase(
                os.path.abspath(EDGE_EXE_DEFAULT)
            ):
                raise WorkerIsolationError("edge exe path mismatch")
            if not pathlib.Path(self.edge_exe).is_file():
                raise WorkerIsolationError("edge exe missing")
            if not self.page_url or not self.profile_dir or not (1 <= self.debug_port <= 65535):
                raise WorkerIsolationError("invalid Edge launch config")
            if self.profile_dir.exists():
                raise WorkerIsolationError(
                    f"isolated profile dir already exists: {self.profile_dir}"
                )
            self.profile_dir.mkdir(parents=True, exist_ok=False)
            self.profile_created = True
            env = os.environ.copy()
            for k in list(env):
                if k.startswith(("BROWSER_USE_", "BH_")) or k in (
                    "HTTP_PROXY",
                    "HTTPS_PROXY",
                    "ALL_PROXY",
                    "http_proxy",
                    "https_proxy",
                    "all_proxy",
                ):
                    env.pop(k, None)
            env["NO_PROXY"] = "127.0.0.1,localhost,::1"
            browser_args = [
                self.edge_exe,
                f"--user-data-dir={self.profile_dir}",
                "--headless=new",
                f"--remote-debugging-port={self.debug_port}",
                "--remote-debugging-address=127.0.0.1",
                "--remote-allow-origins=*",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-networking",
                "--disable-component-update",
                "--disable-sync",
                "--disable-extensions",
                "--disable-default-apps",
                "--disable-breakpad",
                "--no-pings",
                "--disable-domain-reliability",
                "--disable-client-side-phishing-detection",
                "--metrics-recording-only",
                "--no-proxy-server",
                "--host-resolver-rules=MAP * 127.0.0.1, EXCLUDE localhost",
                "--window-size=1280,800",
                self.page_url,
            ]
            stdout_path = self.profile_dir.parent / "edge-stdout.log"
            self._stdout = stdout_path.open("ab")
            self._log(
                "edge_launch_attempt",
                exe=self.edge_exe,
                profile_dir=str(self.profile_dir),
                debug_port=self.debug_port,
                page_url=self.page_url,
                headless=True,
            )
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
            proc = subprocess.Popen(
                browser_args,
                stdout=self._stdout,
                stderr=subprocess.STDOUT,
                env=env,
                creationflags=flags,
            )
            self._proc = proc
            self.edge_pid = proc.pid
            self._log(
                "edge_launched",
                browser_pid=proc.pid,
                exe=self.edge_exe,
                profile_dir=str(self.profile_dir),
                debug_port=self.debug_port,
                page_url=self.page_url,
            )
            attached = self._post_control(
                "/v1/browser/launched",
                {
                    "pid": proc.pid,
                    "debug_port": self.debug_port,
                    "profile_dir": str(self.profile_dir),
                    "page_url": self.page_url,
                    "exe": self.edge_exe,
                    "kind": "msedge_chromium",
                    "headless": True,
                },
                timeout=25.0,
            )
            if not attached.get("ok"):
                raise WorkerIsolationError(f"Action Proxy attach failed: {attached}")
            self._log(
                "action_proxy_attached",
                response_ok=True,
                attached_pid=attached.get("edge_pid"),
                cdp_port=attached.get("cdp_port"),
                target_url=attached.get("target_url"),
            )
            self._env = {"RC_ACTION_PROXY_URL": self.action_proxy_url}
            return self._env

        async def stop(self, downloads_dir=None) -> list[pathlib.Path]:
            self.stop_calls += 1
            if self._closed:
                return []
            self._closed = True
            if self._proc is not None:
                try:
                    closed = self._post_control(
                        "/v1/browser/close",
                        {"pid": self.edge_pid, "profile_dir": str(self.profile_dir)},
                        timeout=10.0,
                    )
                    self._log(
                        "action_proxy_close_ack",
                        response_ok=bool(closed.get("ok")),
                        final_state=closed.get("final_state"),
                    )
                except Exception as exc:
                    self._log("action_proxy_close_error", error=f"{type(exc).__name__}: {exc}")
                try:
                    self.process_exit_code = self._proc.wait(timeout=8)
                except Exception:
                    try:
                        self._proc.kill()
                    except Exception:
                        pass
                    try:
                        self.process_exit_code = self._proc.wait(timeout=3)
                    except Exception:
                        self.process_exit_code = None
                self._log(
                    "edge_process_exited",
                    browser_pid=self.edge_pid,
                    exit_code=self.process_exit_code,
                )
            if self._stdout is not None:
                try:
                    self._stdout.close()
                except Exception:
                    pass
                self._stdout = None
            for _ in range(15):
                if not self.profile_dir.exists():
                    break
                try:
                    shutil.rmtree(self.profile_dir)
                    break
                except Exception:
                    await asyncio.sleep(0.2)
            self.profile_removed = not self.profile_dir.exists()
            self._log(
                "edge_stopped",
                browser_pid=self.edge_pid,
                profile_removed=self.profile_removed,
                stop_calls=self.stop_calls,
            )
            return []

        async def kill(self) -> list[pathlib.Path]:
            return await self.stop()

        close = kill

    _BOOTSTRAPPED = {
        "browser_use": browser_use,
        "Browser": Browser,
        "Agent": Agent,
        "Tools": Tools,
        "ChatOpenAI": ChatOpenAI,
        "NoCdpBrowser": NoCdpBrowser,
        "EdgeLaunchingBrowser": EdgeLaunchingBrowser,
        "patched_tree": str(tree),
        "isolation_root": str(root),
        "version": version,
    }
    return _BOOTSTRAPPED


def _require_loopback(url: str, what: str) -> None:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https") or parsed.hostname not in (
        "127.0.0.1",
        "localhost",
        "::1",
    ):
        raise WorkerIsolationError(f"{what} must be loopback: {url!r}")


class ActionProxyClient:
    """HTTP client for the local Broker Action Proxy. Never receives or logs tokens."""

    def __init__(
        self,
        url: str,
        worker_id: str,
        task_id: str,
        lease_id: str,
        log_path: str | pathlib.Path | None = None,
    ):
        _require_loopback(url, "action proxy URL")
        self.url = url
        self.worker_id = worker_id
        self.task_id = task_id
        self.lease_id = lease_id
        self.log_path = pathlib.Path(log_path) if log_path else None
        self.events: list[dict[str, Any]] = []
        self._step = 0

    def _log(self, rec: dict[str, Any]) -> None:
        # Whitelist only non-sensitive fields.
        safe = {
            "ts": round(time.time(), 3),
            "worker_id": self.worker_id,
            "task_id": self.task_id,
            "lease_id": self.lease_id,
            "step_id": rec.get("step_id"),
            "action": rec.get("action"),
            "phase": rec.get("phase"),
            "status": rec.get("status"),
            "ok": rec.get("ok"),
        }
        self.events.append(safe)
        if self.log_path:
            self.log_path.parent.mkdir(parents=True, exist_ok=True)
            with self.log_path.open("a", encoding="utf-8") as f:
                f.write(json.dumps(safe, ensure_ascii=False) + "\n")

    def post_action(self, action: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        self._step += 1
        step_id = f"step-{self._step:04d}"
        body = {
            "worker_id": self.worker_id,
            "task_id": self.task_id,
            "lease_id": self.lease_id,
            "step_id": step_id,
            "action": action,
            "params": params or {},
        }
        req = urllib.request.Request(
            self.url,
            data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        self._log({"step_id": step_id, "action": action, "phase": "request"})
        with urllib.request.urlopen(req, timeout=15) as r:
            data = json.loads(r.read().decode("utf-8"))
        self._log(
            {
                "step_id": step_id,
                "action": action,
                "phase": "response",
                "status": data.get("status") or ("ok" if data.get("ok") else "error"),
                "ok": bool(data.get("ok")),
            }
        )
        return data

    def observe(self, target: str = "current_tab") -> dict[str, Any]:
        return self.post_action("observe", {"target": target})

    def request_action(
        self,
        action: str,
        params: dict[str, Any] | None = None,
        reason: str = "",
    ) -> dict[str, Any]:
        payload = dict(params or {})
        if reason:
            payload["reason"] = reason
        return self.post_action(action, payload)


def make_tools(Tools_cls: Any, proxy: ActionProxyClient):
    tools = Tools_cls()

    @tools.action(
        "Observe the current browser tab through the local Broker Action Proxy (read-only)."
    )
    def observe(target: str = "current_tab") -> str:
        """Return page observation JSON via Action Proxy."""
        return json.dumps(proxy.observe(target), ensure_ascii=False)

    @tools.action(
        "Request a browser action through the local Broker Action Proxy; the Broker may deny or require approval."
    )
    def request_action(
        action: str,
        params: dict[str, Any] | None = None,
        reason: str = "",
    ) -> str:
        """Return Action Proxy result JSON (never executes directly, never handles approval tokens)."""
        return json.dumps(proxy.request_action(action, params, reason), ensure_ascii=False)

    return tools


def build_worker(
    task: str,
    model: str,
    model_base_url: str,
    task_proxy_token: str,
    action_proxy_url: str,
    workspace: str | pathlib.Path,
    worker_id: str = "browser_use-1",
    task_id: str = "task-phase1-wp1",
    lease_id: str = "lease-phase1-wp1",
    log_path: str | pathlib.Path | None = None,
    edge_launch: EdgeLaunchConfig | None = None,
) -> dict[str, Any]:
    b = initialize_browser_use()
    _require_loopback(model_base_url, "model proxy base_url")
    if not model_base_url.rstrip("/").endswith("/v1"):
        raise WorkerIsolationError("model proxy base_url must end with /v1")
    if not task_proxy_token:
        raise WorkerIsolationError("local modelproxy task token is required")
    ws = pathlib.Path(workspace).resolve()
    ws.mkdir(parents=True, exist_ok=True)

    proxy = ActionProxyClient(
        action_proxy_url, worker_id, task_id, lease_id, log_path=log_path
    )
    if edge_launch is not None:
        _require_loopback(action_proxy_url, "action proxy URL")
        config = EdgeLaunchConfig(
            action_proxy_url=action_proxy_url,
            edge_exe=edge_launch.edge_exe,
            profile_dir=str(pathlib.Path(edge_launch.profile_dir).resolve()),
            debug_port=edge_launch.debug_port,
            page_url=edge_launch.page_url,
            launch_log_path=edge_launch.launch_log_path,
        )
        browser = b["EdgeLaunchingBrowser"](action_proxy_url, config)
    else:
        browser = b["NoCdpBrowser"](action_proxy_url)
    tools = make_tools(b["Tools"], proxy)
    llm = b["ChatOpenAI"](
        model=model,
        base_url=model_base_url,
        api_key=task_proxy_token,
    )
    agent = b["Agent"](
        task=task,
        llm=llm,
        browser=browser,
        tools=tools,
        judge=False,
        use_vision=False,
        workspace=ws,
    )
    return {
        "agent": agent,
        "browser": browser,
        "proxy": proxy,
        "tools": tools,
        "bootstrap": b,
    }


# --- WP4 bootstrap main path -------------------------------------------------------------
# Supervisor spawns this script with one inherited Layer-2 bootstrap client HANDLE.
# Main path: read {pipe_b_name, worker_session_secret} from inherited handle, close it,
# connect Broker B pipe as client, send worker_ready digest proof, then serve framed
# mock dispatch/receipt/shutdown frames. No Chrome/CDP/cloud/telemetry/LLM is started here.


def _read_exact_file(f, n: int) -> bytes | None:
    out = bytearray()
    while len(out) < n:
        chunk = f.read(n - len(out))
        if not chunk:
            return None if not out else None
        out.extend(chunk)
    return bytes(out)


def _read_framed_json_file(f) -> dict[str, Any] | None:
    header = _read_exact_file(f, 4)
    if header is None:
        return None
    length = int.from_bytes(header, "little")
    if length == 0 or length > 65536:
        raise ValueError("invalid_b_frame_size")
    body = _read_exact_file(f, length)
    if body is None:
        raise ValueError("truncated_b_frame")
    obj = json.loads(body.decode("utf-8"))
    if not isinstance(obj, dict):
        raise ValueError("invalid_b_frame_json")
    return obj


def run_bootstrap_worker(handle_value: int, b_pipe_timeout: float = 5.0) -> int:
    """WP4 main path: inherited handle → close bootstrap → B pipe → ready → mock loop."""
    try:
        boot = bootstrap_client.read_worker_bootstrap_handle(handle_value)
        secret = boot["worker_session_secret"]
        b_file = bootstrap_client.connect_broker_b_pipe(
            boot["pipe_b_name"], timeout_s=b_pipe_timeout
        )
        try:
            digest = hashlib.sha256(secret.encode("ascii")).hexdigest()
            # Digest proof only; the raw session secret is never printed or written to logs.
            bootstrap_client.write_framed_json(
                b_file, {"worker_ready": True, "secret_sha256": digest}
            )
            while True:
                frame = _read_framed_json_file(b_file)
                if frame is None:
                    # Broker/Supervisor closed B after shutdown; clean exit.
                    return 0
                typ = frame.get("type")
                if typ == "shutdown":
                    bootstrap_client.write_framed_json(
                        b_file, {"type": "bye", "status": "ok"}
                    )
                    return 0
                if typ == "ping":
                    bootstrap_client.write_framed_json(
                        b_file, {"type": "pong", "id": frame.get("id")}
                    )
                    continue
                if typ == "dispatch":
                    if frame.get("mock_mode") == "hang":
                        # Test-only path: never send receipt so Supervisor exercises timeout reclaim.
                        while True:
                            time.sleep(1)
                    bootstrap_client.write_framed_json(
                        b_file,
                        {
                            "type": "receipt",
                            "dispatch_id": frame.get("dispatch_id"),
                            "status": "completed",
                            "mock": True,
                            "cdp": False,
                            "cloud": False,
                        },
                    )
                    continue
                return 2
        finally:
            b_file.close()
    except Exception as exc:  # sanitized error only, never payload/secret
        sys.stderr.write(f"worker_bootstrap_main_failed:{type(exc).__name__}:{exc}\n")
        return 2


def main(argv: list[str]) -> int:
    # Preserve the WP3 test-only probe path on bootstrap_client.py and via this script.
    if len(argv) == 3 and argv[1] == "--probe-handle":
        return bootstrap_client.main(["bootstrap_client.py", "--probe-handle", argv[2]])
    if len(argv) >= 3 and argv[1] == "--bootstrap-handle":
        try:
            handle_value = int(argv[2], 10)
        except ValueError:
            return 2
        timeout_s = 5.0
        rest = argv[3:]
        if rest:
            if len(rest) == 2 and rest[0] == "--b-pipe-timeout":
                try:
                    timeout_s = float(rest[1])
                except ValueError:
                    return 2
            else:
                sys.stderr.write("worker_adapter: unknown arguments\n")
                return 2
        return run_bootstrap_worker(handle_value, timeout_s)
    sys.stderr.write(
        "usage: worker_adapter.py --bootstrap-handle <inherited_handle> [--b-pipe-timeout S]\n"
        "       worker_adapter.py --probe-handle <inherited_handle>\n"
    )
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))