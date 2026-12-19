"""M3 验收：真实浏览器打开网页并取回内容。

流程：本地起测试页 → 注册设备 → 起真实 PC 模拟端 → 下发 http: 指令 → SSE 收结果。
运行：cd server && .venv/bin/python tests/e2e_browser.py
"""
import asyncio
import json
import os
import sys
from pathlib import Path

import httpx

BASE = os.getenv("BASE", "http://127.0.0.1:8090")
WS_BASE = os.getenv("WS_BASE", "ws://127.0.0.1:8090")
TEST_PORT = int(os.getenv("TEST_PORT", "8001"))
SERVER_DIR = Path(__file__).resolve().parent.parent
SITE_DIR = Path("/tmp/agent-test-site")


async def main() -> int:
    SITE_DIR.mkdir(parents=True, exist_ok=True)
    (SITE_DIR / "test.html").write_text(
        "<!doctype html><html><head><meta charset='utf-8'><title>桌面智能体测试页</title></head>"
        "<body><h1 id='head'>浏览器能力已就绪</h1><p class='desc'>这是本地测试页面。</p></body></html>",
        encoding="utf-8",
    )

    site = await asyncio.create_subprocess_exec(
        sys.executable, "-m", "http.server", str(TEST_PORT), "--bind", "127.0.0.1",
        "--directory", str(SITE_DIR),
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
    )
    await asyncio.sleep(1.2)

    agent = None
    try:
        async with httpx.AsyncClient(base_url=BASE, timeout=30) as c:
            r = await c.post("/api/v1/auth/login", json={"username": "admin", "password": "admin"})
            r.raise_for_status()
            auth = {"Authorization": f"Bearer {r.json()['token']}"}

            r = await c.post("/api/v1/devices/register", headers=auth, json={
                "display_name": "浏览器测试机", "kind": "remote", "os": "linux",
                "capabilities": ["browser.open", "browser.text", "echo"],
            })
            r.raise_for_status()
            d = r.json()
            device_id, device_token = d["device_id"], d["device_token"]
            print(f"[1] device: {device_id}")

            env = {**os.environ, "SERVER": WS_BASE, "TOKEN": device_token}
            agent = await asyncio.create_subprocess_exec(
                sys.executable, "agent_sim.py",
                cwd=str(SERVER_DIR / "client"), env=env,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
            )
            await asyncio.sleep(3)

            r = await c.post("/api/v1/tasks", headers=auth, json={
                "instruction": f"http:http://127.0.0.1:{TEST_PORT}/test.html",
                "session_id": "browser-smoke",
                "device_id": device_id,
            })
            r.raise_for_status()
            task_id = r.json()["task_id"]
            print(f"[2] task: {task_id}")

            final = None
            async with c.stream("GET", f"/api/v1/tasks/{task_id}/events", timeout=60) as resp:
                resp.raise_for_status()
                etype = None
                async for line in resp.aiter_lines():
                    if line.startswith("event: "):
                        etype = line[7:]
                    elif line.startswith("data: ") and etype == "done":
                        final = json.loads(line[6:])
                        break

            assert final is not None, "未收到 done 事件"
            print(f"[3] done status: {final['status']}")
            assert final["status"] == "completed", final
            data = (final.get("result") or {}).get("data") or {}
            print(f"[4] title: {data.get('title')}")
            print(f"[5] text : {(data.get('text') or '')[:60]}")
            assert data.get("title") == "桌面智能体测试页", data
            assert "浏览器能力已就绪" in (data.get("text") or ""), data

            print("[6] PASS — 真实浏览器能力接入成功")
            return 0
    finally:
        if agent:
            agent.terminate()
            try:
                await asyncio.wait_for(agent.wait(), timeout=5)
            except asyncio.TimeoutError:
                agent.kill()
        site.terminate()
        try:
            await asyncio.wait_for(site.wait(), timeout=5)
        except asyncio.TimeoutError:
            site.kill()


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
