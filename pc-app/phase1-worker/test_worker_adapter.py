"""Mock-only regression for the Phase1 PC worker adapter (no Chrome/CDP, no real LLM)."""
from __future__ import annotations

import asyncio
import json
import os
import pathlib
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = pathlib.Path(__file__).resolve().parent
D_SPIKE = pathlib.Path(r"D:\agent-workspace\_spike\bu-browseruse-1012")
EVIDENCE = D_SPIKE / "evidence"
EVIDENCE.mkdir(parents=True, exist_ok=True)
ISOLATION = EVIDENCE / "phase1-worker-isolation"
if ISOLATION.exists():
    shutil.rmtree(ISOLATION)
ISOLATION.mkdir(parents=True)

os.environ["BU_PATCHED_TREE"] = str(D_SPIKE / "patch-proto" / "patched")
os.environ["RC_WORKER_ISOLATION_DIR"] = str(ISOLATION)

sys.path.insert(0, str(HERE))
import worker_adapter  # noqa: E402

TASK_PROXY_TOKEN = "local-task-token-wp1"
DEVICE_TOKEN_CANARY = "device-token-must-not-appear"
APPROVAL_TOKEN_CANARY = "approval-token-must-not-appear"
TIMEOUT_SECONDS = 60
BANNED_RE = re.compile(r"python|shell|http|cdp|repl", re.I)


def banned_tokens(text: str) -> list[str]:
    return sorted({m.group(0).lower() for m in BANNED_RE.finditer(text or "")})


action_log = EVIDENCE / "phase1-worker-action-proxy.jsonl"
model_log = EVIDENCE / "phase1-worker-model-requests.jsonl"
worker_event_log = EVIDENCE / "phase1-worker-events.jsonl"
for p in (action_log, model_log, worker_event_log):
    p.unlink(missing_ok=True)

state = {"observed": False, "action_seq": 0}
lock = threading.Lock()


class ActionProxyHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        return

    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0"))
        req = json.loads(self.rfile.read(n) or b"{}")
        with lock:
            rec = {
                "ts": time.time(),
                "path": self.path,
                "method": "POST",
                "worker_id": req.get("worker_id"),
                "task_id": req.get("task_id"),
                "lease_id": req.get("lease_id"),
                "step_id": req.get("step_id"),
                "action": req.get("action"),
                "params": req.get("params"),
                "has_token_field": any("token" in k.lower() for k in req),
            }
            if self.path == "/v1/actions" and req.get("action") == "observe":
                state["observed"] = True
                status, resp = 200, {
                    "ok": True,
                    "status": "ok",
                    "observation": {
                        "url": "https://example.test/wp1",
                        "title": "WP1 Mock",
                        "controls": [{"role": "button", "name": "Submit", "selector": "#submit"}],
                    },
                }
            elif self.path == "/v1/actions" and req.get("action") == "click":
                params = req.get("params") or {}
                if not state["observed"] or params.get("selector") != "#submit":
                    status, resp = 409, {"ok": False, "status": "error", "code": "selector_not_observed"}
                else:
                    state["action_seq"] += 1
                    status, resp = 200, {
                        "ok": True,
                        "status": "ok",
                        "action_id": f"act-{state['action_seq']}",
                        "result": {"clicked": "#submit", "approval_state": "mock-approved"},
                    }
            else:
                status, resp = 404, {"ok": False, "status": "error", "code": "unknown_action"}
            rec["status_code"] = status
            with action_log.open("a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        out = json.dumps(resp).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)


action_server = ThreadingHTTPServer(("127.0.0.1", 0), ActionProxyHandler)
action_port = action_server.server_address[1]
threading.Thread(target=action_server.serve_forever, daemon=True).start()


class MockModelHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        return

    def _json(self, status: int, payload: dict):
        out = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def do_GET(self):
        if self.path.endswith("/models"):
            self._json(200, {"object": "list", "data": [{"id": "wp1-mock-model", "object": "model"}]})
        else:
            self._json(404, {"error": {"message": "not found"}})

    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(n) or b"{}")
        messages = body.get("messages") or []
        tool_defs = body.get("tools") or []
        tool_names: list[str] = []
        tool_descs: dict[str, str] = {}
        for t in tool_defs:
            fn = t.get("function") if isinstance(t, dict) and t.get("type") == "function" else t
            if isinstance(fn, dict) and fn.get("name"):
                tool_names.append(fn["name"])
                tool_descs[fn["name"]] = (fn.get("description") or "") + " " + json.dumps(
                    fn.get("parameters") or {}, ensure_ascii=False
                )
        system_texts: list[str] = []
        for m in messages:
            if m.get("role") in ("system", "developer"):
                c = m.get("content")
                if isinstance(c, str):
                    system_texts.append(c)
                elif isinstance(c, list):
                    system_texts += [x.get("text", "") for x in c if isinstance(x, dict)]
        system_text = "\n".join(system_texts)
        tool_msgs = [m for m in messages if m.get("role") == "tool"]
        rec = {
            "ts": time.time(),
            "path": self.path,
            "model": body.get("model"),
            "auth_present": bool(self.headers.get("Authorization")),
            "auth_is_local_task_token": self.headers.get("Authorization") == f"Bearer {TASK_PROXY_TOKEN}",
            "tool_names": tool_names,
            "tool_descriptions_banned_tokens": banned_tokens(" ".join(tool_descs.values())),
            "system_prompt_chars": len(system_text),
            "system_prompt_banned_tokens": banned_tokens(system_text),
            "tool_result_count": len(tool_msgs),
        }
        with lock:
            with model_log.open("a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")

        def call(name: str, args: dict):
            return {
                "id": "chatcmpl-wp1",
                "object": "chat.completion",
                "created": int(time.time()),
                "model": body.get("model") or "wp1-mock-model",
                "choices": [{
                    "index": 0,
                    "message": {
                        "role": "assistant",
                        "content": None,
                        "tool_calls": [{
                            "id": f"call_wp1_{len(tool_msgs) + 1}",
                            "type": "function",
                            "function": {"name": name, "arguments": json.dumps(args)},
                        }],
                    },
                    "finish_reason": "tool_calls",
                }],
                "usage": {"prompt_tokens": 80, "completion_tokens": 16, "total_tokens": 96},
            }

        if self.path != "/v1/chat/completions":
            self._json(404, {"error": {"message": "unexpected path"}})
            return
        if len(tool_msgs) == 0:
            resp = call("observe", {"target": "current_tab"})
        elif len(tool_msgs) == 1:
            resp = call(
                "request_action",
                {"action": "click", "params": {"selector": "#submit"}, "reason": "wp1 mock regression"},
            )
        else:
            resp = call(
                "finish",
                {"result": "observed page, clicked #submit via Action Proxy, finished", "success": True},
            )
        self._json(200, resp)


model_server = ThreadingHTTPServer(("127.0.0.1", 0), MockModelHandler)
model_port = model_server.server_address[1]
threading.Thread(target=model_server.serve_forever, daemon=True).start()

# Instrumentation: block subprocess and non-loopback sockets before browser_use import.
subprocess_calls: list[str] = []
_orig_popen = subprocess.Popen


def _blocked_popen(*args, **kwargs):
    subprocess_calls.append(repr(args)[:300])
    raise RuntimeError("subprocess.Popen blocked in worker adapter regression")


subprocess.Popen = _blocked_popen  # type: ignore[assignment]

net_events: list[dict] = []
_orig_getaddrinfo = socket.getaddrinfo
_orig_connect = socket.socket.connect


def is_loopback(host) -> bool:
    if isinstance(host, bytes):
        host = host.decode("utf-8", "replace")
    h = str(host).strip("[]").lower()
    return h in ("127.0.0.1", "::1", "localhost", "0.0.0.0", "") or h.startswith("127.")


def guarded_getaddrinfo(host, port, *args, **kwargs):
    ok = is_loopback(host)
    net_events.append({"op": "getaddrinfo", "host": str(host), "port": port, "allowed": ok})
    if not ok:
        raise RuntimeError(f"non-loopback DNS blocked: {host!r}")
    return _orig_getaddrinfo(host, port, *args, **kwargs)


def guarded_connect(self, address):
    host = address[0] if isinstance(address, tuple) else address
    ok = is_loopback(host)
    net_events.append({"op": "connect", "address": repr(address)[:200], "allowed": ok})
    if not ok:
        raise RuntimeError(f"non-loopback connect blocked: {address!r}")
    return _orig_connect(self, address)


socket.getaddrinfo = guarded_getaddrinfo  # type: ignore[assignment]
socket.socket.connect = guarded_connect  # type: ignore[method-assign]


async def main():
    action_url = f"http://127.0.0.1:{action_port}/v1/actions"
    model_base = f"http://127.0.0.1:{model_port}/v1"
    ws = EVIDENCE / "phase1-worker-workspace"
    if ws.exists():
        shutil.rmtree(ws)
    ws.mkdir(parents=True)

    w = worker_adapter.build_worker(
        task="Observe page, click #submit through the Action Proxy, finish.",
        model="wp1-mock-model",
        model_base_url=model_base,
        task_proxy_token=TASK_PROXY_TOKEN,
        action_proxy_url=action_url,
        workspace=ws,
        log_path=worker_event_log,
    )
    agent = w["agent"]
    browser = w["browser"]
    proxy = w["proxy"]
    bootstrap = w["bootstrap"]
    agent._build()
    pyd = agent._agent
    registered = sorted(pyd._function_toolset.tools.keys())
    instructions = str(getattr(pyd, "_instructions", "") or "")
    t0 = time.monotonic()
    result = await agent.run(max_steps=6, timeout=TIMEOUT_SECONDS)
    elapsed = round(time.monotonic() - t0, 3)
    await agent.close()

    mreq = [json.loads(x) for x in model_log.read_text(encoding="utf-8").splitlines() if x.strip()]
    alog = [json.loads(x) for x in action_log.read_text(encoding="utf-8").splitlines() if x.strip()]
    all_tool_names = sorted({n for r in mreq for n in r["tool_names"]})
    summary = {
        "ok": False,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "python": sys.version,
        "browser_use_version": bootstrap["version"],
        "patched_tree": bootstrap["patched_tree"],
        "isolation_root": bootstrap["isolation_root"],
        "registered_function_tools": registered,
        "model_tool_names": all_tool_names,
        "instructions_chars": len(instructions),
        "instructions_banned_tokens": banned_tokens(instructions),
        "model_requests": mreq,
        "action_proxy_log": alog,
        "browser": {
            "class": type(browser).__name__,
            "kind": browser.kind,
            "use_cloud": browser.use_cloud,
            "cdp_url": browser.cdp_url,
            "start_calls": browser.start_calls,
            "stop_calls": browser.stop_calls,
        },
        "subprocess_calls": subprocess_calls,
        "network": {
            "events_total": len(net_events),
            "non_loopback": [e for e in net_events if not e.get("allowed")],
            "hosts": sorted({str(e.get("host")) for e in net_events if e.get("op") == "getaddrinfo"}),
        },
        "worker_events": proxy.events,
        "result": {
            "status": result.status,
            "error": result.error,
            "steps": result.steps,
            "output": result.output,
            "elapsed_s": elapsed,
        },
        "env_after_import": {
            "ANONYMIZED_TELEMETRY": os.environ.get("ANONYMIZED_TELEMETRY"),
            "BROWSER_USE_AUTO_LOGIN": os.environ.get("BROWSER_USE_AUTO_LOGIN"),
            "BROWSER_USE_OFFLINE": os.environ.get("BROWSER_USE_OFFLINE"),
            "BROWSER_USE_API_KEY_present": "BROWSER_USE_API_KEY" in os.environ,
            "OPENAI_API_KEY_present": "OPENAI_API_KEY" in os.environ,
        },
    }

    # Pydantic's function toolset holds the two Action-Proxy tools; `finish` is the output tool.
    assert registered == ["observe", "request_action"], registered
    assert all_tool_names == ["finish", "observe", "request_action"], all_tool_names
    assert len(mreq) >= 3, len(mreq)
    assert all(not r["system_prompt_banned_tokens"] for r in mreq), mreq
    assert all(not r["tool_descriptions_banned_tokens"] for r in mreq), mreq
    assert all(r["auth_is_local_task_token"] for r in mreq), "local task token not used"
    assert not summary["instructions_banned_tokens"], summary["instructions_banned_tokens"]
    assert len(alog) == 2, alog
    assert [a["action"] for a in alog] == ["observe", "click"], alog
    assert all(not a["has_token_field"] for a in alog), alog
    assert result.status == "completed", summary["result"]
    assert "clicked #submit via Action Proxy" in str(result.output), summary["result"]
    assert browser.start_calls == 1 and browser.stop_calls >= 1
    assert browser.use_cloud is False and browser.kind == "cdp"
    assert subprocess_calls == [], subprocess_calls
    assert summary["network"]["non_loopback"] == [], summary["network"]
    assert summary["env_after_import"]["ANONYMIZED_TELEMETRY"] == "false"
    assert summary["env_after_import"]["BROWSER_USE_AUTO_LOGIN"] == "false"
    assert summary["env_after_import"]["BROWSER_USE_OFFLINE"] == "1"
    assert summary["env_after_import"]["BROWSER_USE_API_KEY_present"] is False
    assert summary["env_after_import"]["OPENAI_API_KEY_present"] is False
    # No local task token / device token / approval token canary in any log.
    all_logs = "\n".join(
        p.read_text(encoding="utf-8")
        for p in (action_log, model_log, worker_event_log)
        if p.exists()
    )
    for canary in (TASK_PROXY_TOKEN, DEVICE_TOKEN_CANARY, APPROVAL_TOKEN_CANARY):
        assert canary not in all_logs, f"token leaked in log: {canary}"
    summary["token_leak_scan"] = {
        "task_proxy_token_found": False,
        "device_token_found": False,
        "approval_token_found": False,
        "logs_checked": [str(action_log), str(model_log), str(worker_event_log)],
    }
    summary["ok"] = True
    (EVIDENCE / "phase1-worker-regression.json").write_text(
        json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    print(json.dumps({
        "ok": True,
        "browser_use_version": bootstrap["version"],
        "tools": all_tool_names,
        "registered": registered,
        "model_requests": len(mreq),
        "actions": [a["action"] for a in alog],
        "result": summary["result"],
        "subprocess_calls": len(subprocess_calls),
        "non_loopback": summary["network"]["non_loopback"],
        "browser": summary["browser"],
        "env_after_import": summary["env_after_import"],
    }, indent=2, ensure_ascii=False))


try:
    asyncio.run(main())
finally:
    action_server.shutdown()
    model_server.shutdown()
    action_server.server_close()
    model_server.server_close()