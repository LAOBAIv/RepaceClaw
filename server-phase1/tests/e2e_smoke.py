"""端到端冒烟测试：登录 → 注册设备 → WS 上线 → 创建任务 → SSE 收结果。

运行：cd server && .venv/bin/python tests/e2e_smoke.py
"""
import asyncio
import json
import os
import sys

import httpx
import websockets

BASE = os.getenv("BASE", "http://127.0.0.1:8090")
WS_BASE = os.getenv("WS_BASE", "ws://127.0.0.1:8090")


async def agent_loop(url: str, ready: asyncio.Event):
    async with websockets.connect(url, ping_interval=None) as ws:
        ready.set()
        async for raw in ws:
            msg = json.loads(raw)
            if msg.get("type") == "tool_call":
                await ws.send(json.dumps({
                    "type": "tool_result",
                    "msg_id": msg["msg_id"],
                    "status": "ok",
                    "data": {"echo": (msg.get("args") or {}).get("text", ""), "by": "sim"},
                    "elapsed_ms": 5,
                }))


async def main() -> int:
    async with httpx.AsyncClient(base_url=BASE, timeout=20) as c:
        r = await c.post("/api/v1/auth/login", json={"username": "admin", "password": "admin"})
        r.raise_for_status()
        user_token = r.json()["token"]
        auth = {"Authorization": f"Bearer {user_token}"}
        print("[1] login ok")

        r = await c.post("/api/v1/devices/register", headers=auth, json={
            "display_name": "冒烟测试机",
            "kind": "remote",
            "os": "linux",
            "capabilities": ["echo", "shell.exec", "browser.open"],
        })
        r.raise_for_status()
        dev = r.json()
        device_id, device_token = dev["device_id"], dev["device_token"]
        print(f"[2] device registered: {device_id}")

        ready = asyncio.Event()
        agent = asyncio.create_task(agent_loop(f"{WS_BASE}/agent-channel?token={device_token}", ready))
        await asyncio.wait_for(ready.wait(), timeout=5)
        await asyncio.sleep(0.5)

        r = await c.get("/api/v1/devices", headers=auth)
        items = r.json()["devices"]
        target = next(d for d in items if d["device_id"] == device_id)
        assert target["status"] == "online", f"设备未在线: {target}"
        print(f"[3] device online, total={len(items)}")

        r = await c.post("/api/v1/tasks", headers=auth, json={
            "instruction": "hello-desktop-agent",
            "session_id": "smoke",
            "device_id": device_id,
        })
        r.raise_for_status()
        task_id = r.json()["task_id"]
        print(f"[4] task created: {task_id}")

        events = []
        async with c.stream("GET", f"/api/v1/tasks/{task_id}/events") as resp:
            resp.raise_for_status()
            async for line in resp.aiter_lines():
                if line.startswith("event: "):
                    events.append(line[7:])
                if line.startswith("data: ") and events and events[-1] == "done":
                    data = json.loads(line[6:])
                    print(f"[5] done: {data['status']}")
                    break

        assert "plan" in events and "tool_call" in events and "observation" in events, events
        assert events[-1] == "done", events

        r = await c.get(f"/api/v1/tasks/{task_id}", headers=auth)
        assert r.json()["status"] == "completed", r.json()

        agent.cancel()
        print("[6] PASS — 端到端链路验证通过")
        return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
