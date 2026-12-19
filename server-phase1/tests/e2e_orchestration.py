"""M5 验收：LangGraph 编排（多步执行 + 失败重试）。

场景 1：三步全部成功
场景 2：第二步选择器不存在，触发重试，超过上限后失败

运行：cd server && .venv/bin/python tests/e2e_orchestration.py
"""
import asyncio
import json
import os
import sys
from pathlib import Path

import httpx

BASE = os.getenv("BASE", "http://127.0.0.1:8090")
WS_BASE = os.getenv("WS_BASE", "ws://127.0.0.1:8090")
TEST_PORT = int(os.getenv("TEST_PORT", "8002"))
SERVER_DIR = Path(__file__).resolve().parent.parent
SITE_DIR = Path("/tmp/agent-test-site")


async def collect(c, auth, device_id, instruction, tag):
    r = await c.post("/api/v1/tasks", headers=auth, json={
        "instruction": instruction, "session_id": f"orch-{tag}", "device_id": device_id,
    })
    r.raise_for_status()
    task_id = r.json()["task_id"]

    types, final = [], None
    async with c.stream("GET", f"/api/v1/tasks/{task_id}/events", timeout=90) as resp:
        resp.raise_for_status()
        etype = None
        async for line in resp.aiter_lines():
            if line.startswith("event: "):
                etype = line[7:]
                types.append(etype)
            elif line.startswith("data: ") and etype == "done":
                final = json.loads(line[6:])
                break
    return task_id, types, final


async def main() -> int:
    SITE_DIR.mkdir(parents=True, exist_ok=True)
    (SITE_DIR / "test.html").write_text(
        "<!doctype html><html><head><meta charset='utf-8'><title>编排测试页</title></head>"
        "<body><h1 id='head'>多步编排已就绪</h1></body></html>", encoding="utf-8")

    site = await asyncio.create_subprocess_exec(
        sys.executable, "-m", "http.server", str(TEST_PORT), "--bind", "127.0.0.1",
        "--directory", str(SITE_DIR),
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
    await asyncio.sleep(1.2)

    agent = None
    try:
        async with httpx.AsyncClient(base_url=BASE, timeout=30) as c:
            r = await c.post("/api/v1/auth/login", json={"username": "admin", "password": "admin"})
            r.raise_for_status()
            auth = {"Authorization": f"Bearer {r.json()['token']}"}

            r = await c.post("/api/v1/devices/register", headers=auth, json={
                "display_name": "编排测试机", "kind": "remote", "os": "linux",
                "capabilities": ["browser.open", "browser.text", "shell.exec", "echo"],
            })
            r.raise_for_status()
            d = r.json()
            device_id, device_token = d["device_id"], d["device_token"]

            env = {**os.environ, "SERVER": WS_BASE, "TOKEN": device_token}
            agent = await asyncio.create_subprocess_exec(
                sys.executable, "agent_sim.py", cwd=str(SERVER_DIR / "client"), env=env,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
            await asyncio.sleep(3)

            # 场景 1：三步成功
            ins1 = (f"http:http://127.0.0.1:{TEST_PORT}/test.html | "
                    f"browser.text:#head | shell:echo done")
            t1, types1, final1 = await collect(c, auth, device_id, ins1, "ok")
            print(f"[场景1] task={t1} events={types1}")
            assert final1 and final1["status"] == "completed", final1
            assert final1["steps_done"] == 3, final1
            assert types1.count("observation") == 3, types1
            print(f"[场景1] PASS steps={final1['steps_done']}")

            # 场景 2：第二步失败 → 重试 → 失败
            ins2 = (f"http:http://127.0.0.1:{TEST_PORT}/test.html | "
                    f"browser.text:#not-exist")
            t2, types2, final2 = await collect(c, auth, device_id, ins2, "fail")
            print(f"[场景2] task={t2} events={types2}")
            assert final2 and final2["status"] == "failed", final2
            assert types2.count("retry") >= 1, types2
            print(f"[场景2] PASS retries={types2.count('retry')}")

            print("[PASS] LangGraph 编排验证通过：多步执行 + 失败重试")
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
