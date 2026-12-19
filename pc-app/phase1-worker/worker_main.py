"""Production Phase 1 worker sidecar entry (WP7).

Runs vendor-patched browser-use 1.0.12 from `phase1-worker/vendor/browser_use_1_0_12`
with only `observe` and `request_action` model tools (plus browser-use's terminal
`finish`), routing both through the local Broker Action Proxy. When `--edge` is given,
the worker launches the single isolated Microsoft Edge process itself and tells the
Action Proxy to attach loopback CDP; the worker never talks to CDP, cloud, or telemetry.

Secrets: the local modelproxy task token is read from `--token-file` (or
RC_TASK_PROXY_TOKEN), never argv. No device pairing token / approval token is accepted.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import pathlib
import re
import socket
import subprocess
import sys
import time
import urllib.request
from typing import Any

HERE = pathlib.Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
import worker_adapter  # noqa: E402

BANNED_RE = re.compile(r"python|shell|http|cdp|repl", re.I)


def banned_tokens(text: str) -> list[str]:
    return sorted({m.group(0).lower() for m in BANNED_RE.finditer(text or "")})


def _read_task_token(token_file: str) -> str:
    if token_file:
        value = pathlib.Path(token_file).read_text(encoding="utf-8").strip()
        if value:
            return value
    value = os.environ.get("RC_TASK_PROXY_TOKEN", "").strip()
    return value


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--action-proxy-url", required=True)
    parser.add_argument("--model-base-url", required=True)
    parser.add_argument("--token-file", default="")
    parser.add_argument("--workspace", required=True)
    parser.add_argument("--isolation-root", required=True)
    parser.add_argument("--log-path", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--worker-id", default="worker-phase1")
    parser.add_argument("--task-id", default="task-phase1")
    parser.add_argument("--lease-id", default="lease-phase1")
    parser.add_argument("--model", default="phase1-model")
    parser.add_argument("--task", default=(
        "Open the local test page in the isolated Microsoft Edge, observe it, request an "
        "approved click on #submit through the Action Proxy, verify the DOM state change, then finish."
    ))
    parser.add_argument("--edge", action="store_true", help="launch isolated Microsoft Edge from the worker")
    parser.add_argument("--edge-exe", default=worker_adapter.EDGE_EXE_DEFAULT)
    parser.add_argument("--profile-dir", default="")
    parser.add_argument("--debug-port", type=int, default=0)
    parser.add_argument("--page-url", default="")
    parser.add_argument("--launch-log", default="")
    parser.add_argument("--debug-http", default="")
    parser.add_argument("--max-steps", type=int, default=6)
    parser.add_argument("--timeout-s", type=int, default=75)
    args = parser.parse_args()

    out_path = pathlib.Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    debug_path = pathlib.Path(args.debug_http) if args.debug_http else None

    def dbg(rec: dict[str, Any]) -> None:
        if not debug_path:
            return
        debug_path.parent.mkdir(parents=True, exist_ok=True)
        with debug_path.open("a", encoding="utf-8") as f:
            f.write(json.dumps({"ts": round(time.time(), 3), **rec}, ensure_ascii=False) + "\n")

    orig_urlopen = urllib.request.urlopen

    def logged_urlopen(req, *a, **kw):
        url = getattr(req, "full_url", str(req))
        try:
            resp = orig_urlopen(req, *a, **kw)
            dbg({"op": "urlopen_ok", "url": url, "status": getattr(resp, "status", None)})
            return resp
        except Exception as exc:
            dbg({"op": "urlopen_error", "url": url, "error": f"{type(exc).__name__}: {exc}"})
            raise

    urllib.request.urlopen = logged_urlopen  # type: ignore[assignment]

    # Guard subprocess creation: only exactly ONE launch of the exact Edge exe is allowed.
    allowed_popen_calls: list[dict[str, Any]] = []
    blocked_subprocess_calls: list[str] = []
    orig_popen = subprocess.Popen
    allowed_abs = os.path.normcase(os.path.abspath(args.edge_exe))

    def guarded_popen(popen_args, *a, **kw):
        exe = popen_args[0] if isinstance(popen_args, (list, tuple)) and popen_args else None
        same_edge = (
            isinstance(exe, str)
            and os.path.normcase(os.path.abspath(exe)) == allowed_abs
        )
        if args.edge and same_edge and not allowed_popen_calls:
            allowed_popen_calls.append(
                {"exe": exe, "argc": len(popen_args), "ts": round(time.time(), 3)}
            )
            return orig_popen(popen_args, *a, **kw)
        blocked_subprocess_calls.append(repr(popen_args)[:240])
        raise RuntimeError("Phase1 worker blocked unexpected subprocess.Popen")

    subprocess.Popen = guarded_popen  # type: ignore[assignment]

    # Block all non-loopback Python sockets in the worker process.
    net_events: list[dict[str, Any]] = []
    orig_getaddrinfo = socket.getaddrinfo
    orig_connect = socket.socket.connect

    def is_loopback(host) -> bool:
        if isinstance(host, bytes):
            host = host.decode("utf-8", "replace")
        h = str(host).strip("[]").lower()
        return h in ("127.0.0.1", "::1", "localhost", "0.0.0.0", "") or h.startswith("127.")

    def guarded_getaddrinfo(host, port, *a, **kw):
        ok = is_loopback(host)
        net_events.append({"op": "getaddrinfo", "host": str(host), "port": port, "allowed": ok})
        if not ok:
            raise RuntimeError(f"non-loopback DNS blocked: {host!r}")
        return orig_getaddrinfo(host, port, *a, **kw)

    def guarded_connect(self, address):
        host = address[0] if isinstance(address, tuple) else address
        ok = is_loopback(host)
        net_events.append({"op": "connect", "address": repr(address)[:160], "allowed": ok})
        if not ok:
            raise RuntimeError(f"non-loopback connect blocked: {address!r}")
        return orig_connect(self, address)

    socket.getaddrinfo = guarded_getaddrinfo  # type: ignore[assignment]
    socket.socket.connect = guarded_connect  # type: ignore[method-assign]

    try:
        token = _read_task_token(args.token_file)
        if not token:
            raise RuntimeError("local modelproxy task token missing (token-file/env)")
        os.environ.pop("BU_PATCHED_TREE", None)
        if args.edge:
            if not (
                os.path.normcase(os.path.abspath(args.edge_exe)) == allowed_abs
                and os.path.normcase(os.path.abspath(args.edge_exe))
                == os.path.normcase(os.path.abspath(worker_adapter.EDGE_EXE_DEFAULT))
            ):
                raise RuntimeError("edge exe path mismatch")
            if not pathlib.Path(args.edge_exe).is_file():
                raise RuntimeError("edge exe missing")
        else:
            args.edge_exe = ""

        async def run() -> dict[str, Any]:
            b = worker_adapter.initialize_browser_use(isolation_root=args.isolation_root)
            edge_cfg = None
            if args.edge:
                edge_cfg = worker_adapter.EdgeLaunchConfig(
                    action_proxy_url=args.action_proxy_url,
                    edge_exe=args.edge_exe,
                    profile_dir=args.profile_dir,
                    debug_port=args.debug_port,
                    page_url=args.page_url,
                    launch_log_path=args.launch_log or None,
                )
            w = worker_adapter.build_worker(
                task=args.task,
                model=args.model,
                model_base_url=args.model_base_url,
                task_proxy_token=token,
                action_proxy_url=args.action_proxy_url,
                workspace=args.workspace,
                worker_id=args.worker_id,
                task_id=args.task_id,
                lease_id=args.lease_id,
                log_path=args.log_path,
                edge_launch=edge_cfg,
            )
            agent = w["agent"]
            browser = w["browser"]
            proxy = w["proxy"]
            agent._build()
            pyd = agent._agent
            registered = sorted(pyd._function_toolset.tools.keys())
            instructions = str(getattr(pyd, "_instructions", "") or "")
            t0 = time.monotonic()
            result = await agent.run(max_steps=args.max_steps, timeout=args.timeout_s)
            elapsed = round(time.monotonic() - t0, 3)
            await agent.close()

            env_after = {
                "ANONYMIZED_TELEMETRY": os.environ.get("ANONYMIZED_TELEMETRY"),
                "BROWSER_USE_AUTO_LOGIN": os.environ.get("BROWSER_USE_AUTO_LOGIN"),
                "BROWSER_USE_OFFLINE": os.environ.get("BROWSER_USE_OFFLINE"),
                "BROWSER_USE_NO_UPDATE_CHECK": os.environ.get("BROWSER_USE_NO_UPDATE_CHECK"),
                "BROWSER_USE_API_KEY_present": "BROWSER_USE_API_KEY" in os.environ,
                "OPENAI_API_KEY_present": "OPENAI_API_KEY" in os.environ,
            }
            browser_summary: dict[str, Any] = {
                "class": type(browser).__name__,
                "kind": browser.kind,
                "use_cloud": browser.use_cloud,
                "cdp_url_placeholder": browser.cdp_url,
                "start_calls": browser.start_calls,
                "stop_calls": browser.stop_calls,
            }
            if args.edge:
                browser_summary.update({
                    "edge_launch_mode": True,
                    "edge_exe": args.edge_exe,
                    "edge_pid": browser.edge_pid,
                    "debug_port": browser.debug_port,
                    "profile_dir": args.profile_dir,
                    "profile_created": browser.profile_created,
                    "profile_removed": browser.profile_removed,
                    "edge_process_exit_code": browser.process_exit_code,
                    "page_url": args.page_url,
                })
            else:
                browser_summary["edge_launch_mode"] = False
            summary: dict[str, Any] = {
                "ok": False,
                "worker_entry": str(pathlib.Path(__file__).resolve()),
                "worker_pid": os.getpid(),
                "browser_use_version": b["version"],
                "patched_tree": b["patched_tree"],
                "isolation_root": args.isolation_root,
                "registered_function_tools": registered,
                "system_prompt_chars": len(instructions),
                "instructions_banned_tokens": banned_tokens(instructions),
                "browser": browser_summary,
                "allowed_popen_calls": allowed_popen_calls,
                "blocked_subprocess_calls": blocked_subprocess_calls,
                "non_loopback": [e for e in net_events if not e.get("allowed")],
                "network_hosts": sorted(
                    {str(e.get("host")) for e in net_events if e.get("op") == "getaddrinfo"}
                ),
                "worker_events_count": len(proxy.events),
                "result": {
                    "status": result.status,
                    "error": result.error,
                    "steps": result.steps,
                    "output": result.output,
                    "elapsed_s": elapsed,
                },
                "env_after_import": env_after,
                "token_source": "file" if args.token_file else "env",
                "task_proxy_token_in_argv": False,
            }
            ok = (
                registered == ["observe", "request_action"]
                and summary["instructions_banned_tokens"] == []
                and result.status == "completed"
                and browser.start_calls == 1
                and browser.stop_calls >= 1
                and browser.use_cloud is False
                and allowed_popen_calls and len(allowed_popen_calls) == 1
                and blocked_subprocess_calls == []
                and summary["non_loopback"] == []
                and env_after["ANONYMIZED_TELEMETRY"] == "false"
                and env_after["BROWSER_USE_AUTO_LOGIN"] == "false"
                and env_after["BROWSER_USE_OFFLINE"] == "1"
                and env_after["BROWSER_USE_API_KEY_present"] is False
                and env_after["OPENAI_API_KEY_present"] is False
            ) if args.edge else (
                registered == ["observe", "request_action"]
                and summary["instructions_banned_tokens"] == []
                and result.status == "completed"
                and browser.start_calls == 1
                and browser.stop_calls >= 1
                and browser.use_cloud is False
                and allowed_popen_calls == []
                and blocked_subprocess_calls == []
                and summary["non_loopback"] == []
                and env_after["ANONYMIZED_TELEMETRY"] == "false"
                and env_after["BROWSER_USE_AUTO_LOGIN"] == "false"
                and env_after["BROWSER_USE_OFFLINE"] == "1"
                and env_after["BROWSER_USE_API_KEY_present"] is False
                and env_after["OPENAI_API_KEY_present"] is False
            )
            if args.edge:
                ok = ok and (
                    browser.edge_pid is not None
                    and browser.profile_created is True
                    and browser.profile_removed is True
                )
            summary["ok"] = bool(ok)
            return summary

        summary = asyncio.run(run())
        out_path.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(json.dumps({
            "ok": summary["ok"],
            "registered": summary["registered_function_tools"],
            "result": summary["result"],
            "browser": summary["browser"],
            "allowed_popen_calls": len(allowed_popen_calls),
            "blocked_subprocess_calls": blocked_subprocess_calls,
            "non_loopback": summary["non_loopback"],
        }, ensure_ascii=False))
        return 0 if summary["ok"] else 1
    except Exception as exc:
        out_path.write_text(json.dumps({
            "ok": False,
            "worker_entry": str(pathlib.Path(__file__).resolve()),
            "error": f"{type(exc).__name__}: {exc}",
            "allowed_popen_calls": allowed_popen_calls,
            "blocked_subprocess_calls": blocked_subprocess_calls,
            "non_loopback": [e for e in net_events if not e.get("allowed")],
        }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        sys.stderr.write(f"phase1_worker_failed:{type(exc).__name__}:{exc}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())