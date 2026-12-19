"""Regression tests for report/dev/code-review-server-bughunt.md (P1-01..P1-05, P2-01..P2-12).

Isolated tmp SQLite only; no production paths or deployment.
"""
import io
import json
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import config, db, security
from app.phase1 import key_protection, signing, store
from app.phase1 import ws as ws_mod

ROOT = Path(__file__).resolve().parents[1]


def _make_user(user_id="u_test", tenant="repaceclaw", role="member"):
    db.upsert_user(user_id, display_name=user_id, password_hash="x")
    with db.conn() as c:
        c.execute("UPDATE users SET tenant_id=?, role=?, status='active' WHERE user_id=?", (tenant, role, user_id))
    sid = "sid_" + user_id
    db.create_auth_session(sid, user_id, tenant, "pytest", "127.0.0.1")
    return security.create_user_token(user_id, dept_id="dept_root", role=role, tenant_id=tenant, sid=sid)


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DB_PATH", str(tmp_path / "agent.db"))
    monkeypatch.setattr(config, "JWT_SECRET", "pytest-phase1-secret-0123456789abcdef")
    monkeypatch.setattr(config, "ROOT_SIGNING_DIR", str(tmp_path / "root_signing"))
    monkeypatch.setattr(config, "APPROVAL_KEY_PROTECTOR", "local_file")
    monkeypatch.setattr(config, "APPROVAL_KEY_DIR", str(tmp_path / "approval_keys"))
    monkeypatch.setattr(config, "WS_HELLO_TIMEOUT_S", 2.0)
    db.init_db()
    signing.install_dev_root(tmp_path / "root_signing", kid="root_test_001")
    from app.main import app
    client = TestClient(app)
    user_token = _make_user("u_test")
    approver_token = _make_user("u_approver")
    headers = {"Authorization": f"Bearer {user_token}"}
    ap_headers = {"Authorization": f"Bearer {approver_token}"}
    store.set_runtime_switch("global", "", True)
    reg = client.post("/api/v1/runtime/devices/register", json={
        "display_name": "办公室 PC", "mode": "local", "provider": "device_local",
        "os": "windows", "capabilities": ["observe", "request_action", "finish"],
        "capability_details": {"browser": "chrome", "native_apps": []},
        "protocol_epoch": 1, "boot_id": "boot_001", "agent_version": "1.0.12",
    }, headers=headers)
    assert reg.status_code == 200, reg.text
    data = reg.json()["data"]
    dev_id = data["device"]["device_id"]
    token = data["device_token"]
    dh = {"Authorization": f"Bearer {token}"}
    assert client.post(f"/api/v1/runtime/devices/{dev_id}/approve", headers=headers).status_code == 200
    assert client.post(f"/api/v1/runtime/devices/{dev_id}/heartbeat",
                       json={"boot_id": "boot_001"}, headers=dh).status_code == 200
    return {"client": client, "h": headers, "ap_h": ap_headers, "dh": dh, "dev_id": dev_id,
            "token": token, "tmp_path": tmp_path}


def _hello(dev_id, boot_id="boot_001", workers=("browser_use-1",), active_tasks=None):
    return {
        "type": "device_hello", "msg_id": "hello_1", "protocol_version": 2,
        "device_id": dev_id, "boot_id": boot_id, "mode": "local", "provider": "device_local",
        "workers": [{"worker_id": w, "runtime": "browser_use", "ready": True} for w in workers],
        "active_tasks": active_tasks or [],
    }


def _new_task(client, h, dev_id, instruction="fix3 task"):
    r = client.post("/api/v1/runtime/tasks", json={
        "device_id": dev_id, "instruction": instruction, "runtime": "resident", "provider": "device_local",
    }, headers=h)
    assert r.status_code == 200, r.text
    return r.json()["data"]


def _ws_connect(client, token, **kwargs):
    return client.websocket_connect("/agent-channel-v2", headers={"Authorization": f"Bearer {token}"}, **kwargs)


def _lease_acquire(ws, task_id, worker="browser_use-1", msg_id="lease_1"):
    ws.send_json({"type": "lease_acquire", "msg_id": msg_id, "task_id": task_id,
                  "worker_id": worker, "boot_id": "boot_001"})
    grant = ws.receive_json()
    assert grant["type"] == "broker_lease_grant", grant
    return grant


def _http_task_lease(client, env, instruction="fix3"):
    task = _new_task(client, env["h"], env["dev_id"], instruction)
    tid = task["task_id"]
    lr = client.post(f"/api/v1/runtime/devices/{env['dev_id']}/leases",
                     json={"task_id": tid, "worker_id": "w_fix3", "boot_id": "boot_001"},
                     headers=env["dh"])
    assert lr.status_code == 200, lr.text
    return tid, lr.json()["data"]["lease_id"]


def _event(lease_id, seq, event_type="observe", payload=None, worker="w_fix3"):
    return {"worker_id": worker, "lease_id": lease_id, "attempt": 1, "report_seq": seq,
            "event_type": event_type, "payload": payload if payload is not None else {"summary": "s", "seq": seq}}


def _pending_approval_task(client, h, dev_id, ws, tid, *, msg_id="ap_fix3"):
    grant = _lease_acquire(ws, tid)
    ws.send_json({
        "type": "approval_request", "msg_id": msg_id, "task_id": tid, "worker_id": "browser_use-1",
        "step_id": "step_fix3", "lease_id": grant["lease_id"], "attempt": 1, "action": "browser.click",
        "target": {"selector": "#fix"}, "action_digest": "sha256:" + "e" * 64,
        "risk_level": "high", "summary": "Fix3 审批", "expires_in_s": 120,
    })
    ack = ws.receive_json()
    assert ack["type"] == "approval_request_ack" and ack["status"] == "pending", ack
    return grant, ack["approval_id"]


def _audit_rows(action, task_id=None):
    with db.conn() as c:
        if task_id:
            rows = c.execute("SELECT * FROM runtime_audit WHERE action=? AND task_id=? ORDER BY id DESC",
                             (action, task_id)).fetchall()
        else:
            rows = c.execute("SELECT * FROM runtime_audit WHERE action=? ORDER BY id DESC", (action,)).fetchall()
    return [dict(r) for r in rows]


# ---------------- P1-01 event_type whitelist & SSE injection ----------------

def test_p1_01_event_type_whitelist_rest_ws_and_sse_no_injection(env):
    client, h, dh, dev_id, token = env["client"], env["h"], env["dh"], env["dev_id"], env["token"]
    tid, lid = _http_task_lease(client, env, "p1-01 rest")
    # REST: event_type with CR/LF smuggling "event: done" -> 422 invalid_event_type
    bad = _event(lid, 1, "observe\nevent: done\ndata: {\"status\":\"completed\"}", {"summary": "x"})
    r = client.post(f"/api/v1/runtime/tasks/{tid}/events", json=bad, headers=dh)
    assert r.status_code == 422 and r.json()["error"]["code"] == "invalid_event_type", r.text
    with db.conn() as c:
        assert c.execute("SELECT COUNT(*) n FROM task_report_events WHERE task_id=?", (tid,)).fetchone()["n"] == 0
    # WS: task created/leased AFTER hello so hello does not converge it
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        task2 = _new_task(client, h, dev_id, "p1-01 ws")
        tid2 = task2["task_id"]
        grant = _lease_acquire(ws, tid2, worker="browser_use-1")
        lid2 = grant["lease_id"]
        ws.send_json({"type": "runtime_event", "msg_id": "ev_bad", "task_id": tid2, "worker_id": "browser_use-1",
                      "lease_id": lid2, "attempt": 1, "report_seq": 1,
                      "event_type": "observe\nevent: done", "payload": {"summary": "x"}})
        ack = ws.receive_json()
        assert ack["type"] == "runtime_event_ack" and ack["code"] == "invalid_frame", ack
        # valid observe whose payload contains newline event injection text stays one JSON data line
        ws.send_json({"type": "runtime_event", "msg_id": "ev_ok", "task_id": tid2, "worker_id": "browser_use-1",
                      "lease_id": lid2, "attempt": 1, "report_seq": 1, "event_type": "observe",
                      "payload": {"summary": "\n\nevent: done\ndata: {\"status\":\"completed\"}"}})
        ok = ws.receive_json()
        assert ok["code"] is None and ok["ack_report_seq"] == 1, ok
        ws.send_json({"type": "runtime_event", "msg_id": "ev_done", "task_id": tid2, "worker_id": "browser_use-1",
                      "lease_id": lid2, "attempt": 1, "report_seq": 2, "event_type": "done",
                      "payload": {"status": "completed", "summary": "ok"}})
        dn = ws.receive_json()
        assert dn["code"] is None and dn["ack_report_seq"] == 2, dn
    sse = client.get(f"/api/v1/runtime/tasks/{tid2}/events?after=0", headers=h)
    assert sse.status_code == 200
    # invalid event never projected; payload newlines are JSON-escaped -> only the two real `event:` lines
    ev_lines = [ln for ln in sse.text.splitlines() if ln.startswith("event:")]
    assert ev_lines == ["event: observe", "event: done"], sse.text


# ---------------- P1-02 approval expiry notifier on every sweep path ----------------

def test_p1_02_expiry_notifies_device_from_direct_sweep_and_heartbeat_sweep(env):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    for trigger, instruction in (("direct_sweep", "p1-02 direct"), ("sweep_leases", "p1-02 leases"),
                                 ("heartbeat_sweep", "p1-02 heartbeat")):
        # WS disconnect marks the device not-connected; refresh REST heartbeat before creating a task.
        hb0 = client.post(f"/api/v1/runtime/devices/{dev_id}/heartbeat",
                          json={"boot_id": "boot_001"}, headers=env["dh"])
        assert hb0.status_code == 200, hb0.text
        task = _new_task(client, h, dev_id, instruction)
        tid = task["task_id"]
        with _ws_connect(client, token) as ws:
            ws.send_json(_hello(dev_id))
            assert ws.receive_json()["type"] == "hello_ack"
            _grant, ap_id = _pending_approval_task(client, h, dev_id, ws, tid, msg_id=f"ap_{trigger}")
            with db.conn() as c:
                c.execute("UPDATE runtime_approvals SET expires_at=? WHERE approval_id=?",
                          (store.now_ms() - 1000, ap_id))
            if trigger == "direct_sweep":
                expired = store.sweep_approvals()
                assert [e["approval_id"] for e in expired] == [ap_id]
                frames = [ws.receive_json(), ws.receive_json()]
            elif trigger == "sweep_leases":
                store.sweep_leases()
                frames = [ws.receive_json(), ws.receive_json()]
            else:
                ws.send_json({"type": "heartbeat", "msg_id": "hb_sweep", "boot_id": "boot_001"})
                frames = [ws.receive_json(), ws.receive_json(), ws.receive_json()]
            by_type = {}
            for f in frames:
                by_type.setdefault(f["type"], f)
            assert {"runtime_approval_result", "runtime_cancel"}.issubset(by_type), frames
            assert by_type["runtime_approval_result"]["approval_id"] == ap_id
            assert by_type["runtime_approval_result"]["status"] == "expired"
            assert by_type["runtime_cancel"]["reason"] == "approval_expired"
            assert "approval_token" not in json.dumps(frames)
        t = db.get_task(tid)
        assert t["status"] == "failed" and t["error_code"] == "approval_expired"


# ---------------- P1-03 canceling grace expiry emits done ----------------

def test_p1_03_canceling_lease_grace_expiry_emits_done_and_queue_done(env):
    client, h, dh = env["client"], env["h"], env["dh"]
    tid, lid = _http_task_lease(client, env, "p1-03 canceling grace")
    cr = client.post(f"/api/v1/runtime/tasks/{tid}/cancel", json={"reason": "user_canceled"}, headers=h)
    assert cr.status_code == 200 and cr.json()["data"]["status"] == "canceling"
    with db.conn() as c:
        # lease is in grace, cancel deadline still in the future -> grace-expiry branch handles it
        c.execute("UPDATE task_leases SET state='grace', grace_deadline=? WHERE lease_id=?",
                  (store.now_ms() - 1000, lid))
        c.execute("UPDATE tasks SET cancel_deadline=? WHERE task_id=?", (store.now_ms() + 600_000, tid))
    store.sweep_leases(store.now_ms())
    t = db.get_task(tid)
    assert t["status"] == "canceled" and t["error_code"] is None
    evs = store.list_runtime_events(tid)
    assert evs and evs[-1]["event_type"] == "done"
    assert evs[-1]["payload"]["status"] == "canceled"
    assert evs[-1]["payload"]["reason"] == "user_canceled"
    with db.conn() as c:
        q = c.execute("SELECT status FROM task_queue WHERE task_id=?", (tid,)).fetchone()
        l = c.execute("SELECT state FROM task_leases WHERE lease_id=?", (lid,)).fetchone()
    assert q["status"] == "done" and l["state"] == "expired"
    sse = client.get(f"/api/v1/runtime/tasks/{tid}/events?after=0", headers=h)
    assert sse.status_code == 200 and "event: done" in sse.text


# ---------------- P1-04 expired pending refresh rejected ----------------

def test_p1_04_expired_refresh_ack_rejected_and_repending_recreates(env):
    client, h, dev_id = env["client"], env["h"], env["dev_id"]
    with db.conn() as c:
        jti = c.execute("SELECT current_jti FROM devices WHERE device_id=?", (dev_id,)).fetchone()["current_jti"]
        c.execute("UPDATE device_tokens SET expires_at=? WHERE device_id=? AND jti=?",
                  (int(time.time()) + 3600, dev_id, jti))
    with _ws_connect(client, env["token"]) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        ref = ws.receive_json()
        assert ref["type"] == "device_token_refresh", ref
        refresh_id, new_jti = ref["refresh_id"], ref["jti"]
        with db.conn() as c:
            c.execute("UPDATE device_token_refreshes SET expires_at=? WHERE refresh_id=?",
                      (int(time.time()) - 10, refresh_id))
            c.execute("UPDATE device_tokens SET expires_at=? WHERE jti=?", (int(time.time()) - 10, new_jti))
        ws.send_json({"type": "device_token_refresh_ack", "msg_id": "rf_exp",
                      "refresh_id": refresh_id, "jti": new_jti})
        err = ws.receive_json()
        assert err["type"] == "error" and err["code"] == "refresh_expired", err
        dev = store.get_device(dev_id)
        assert dev["current_jti"] == jti  # never switched to expired token
        with db.conn() as c:
            rf = c.execute("SELECT * FROM device_token_refreshes WHERE refresh_id=?", (refresh_id,)).fetchone()
            tok = c.execute("SELECT status FROM device_tokens WHERE jti=?", (new_jti,)).fetchone()
        assert rf["acked_at"] is None and tok["status"] == "active"  # not accepted
        # P2-06: expired pending refresh is ignored, a fresh refresh is created instead
        fresh = store.create_or_get_token_refresh(dev_id, force=True)
        assert fresh and fresh["refresh_id"] != refresh_id
        assert fresh["jti"] != new_jti


# ---------------- P1-05 refresh ack updates conn jti; token_rotated closes ----------------

def test_p1_05_refresh_ack_updates_conn_jti_and_rotated_token_closes_4403(env):
    client, dev_id = env["client"], env["dev_id"]
    old_jti = store.get_device(dev_id)["current_jti"]
    with db.conn() as c:
        c.execute("UPDATE device_tokens SET expires_at=? WHERE device_id=? AND jti=?",
                  (int(time.time()) + 3600, dev_id, old_jti))
    with _ws_connect(client, env["token"]) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        ref = ws.receive_json()
        assert ref["type"] == "device_token_refresh"
        new_jti = ref["jti"]
        ws.send_json({"type": "device_token_refresh_ack", "msg_id": "rf_ok",
                      "refresh_id": ref["refresh_id"], "jti": new_jti})
        # old jti rotated; ack accepted (no error frame), heartbeat on conn's new jti still works
        ws.send_json({"type": "heartbeat", "msg_id": "hb_after_ack", "boot_id": "boot_001"})
        hb = ws.receive_json()
        assert hb["type"] == "heartbeat_ack", hb
        assert store.get_device(dev_id)["current_jti"] == new_jti
        # rotate the new jti -> next frame must close with 4403 (per-frame revalidation)
        with db.conn() as c:
            c.execute("UPDATE device_tokens SET status='rotated', rotated_at=? WHERE jti=?",
                      (int(time.time()), new_jti))
        ws.send_json({"type": "heartbeat", "msg_id": "hb_rotated", "boot_id": "boot_001"})
        with pytest.raises(Exception) as ei:
            for _ in range(4):
                ws.receive_json()
        assert getattr(ei.value, "code", None) == 4403, ei.value


# ---------------- P2-01 done retry idempotent ----------------

def test_p2_01_done_retry_after_terminal_returns_duplicate_ack(env):
    client, h, dh = env["client"], env["h"], env["dh"]
    tid, lid = _http_task_lease(client, env, "p2-01")
    r1 = client.post(f"/api/v1/runtime/tasks/{tid}/events", json=_event(lid, 1), headers=dh)
    assert r1.status_code == 200 and r1.json()["data"]["ack"] is True
    done = _event(lid, 2, "done", {"status": "completed", "summary": "ok"})
    r2 = client.post(f"/api/v1/runtime/tasks/{tid}/events", json=done, headers=dh)
    assert r2.status_code == 200 and r2.json()["data"]["ack"] is True, r2.text
    # exact retry after terminal + lease released -> idempotent duplicate ack, same task_seq
    r3 = client.post(f"/api/v1/runtime/tasks/{tid}/events", json=done, headers=dh)
    assert r3.status_code == 200, r3.text
    d3 = r3.json()["data"]
    assert d3["duplicate"] is True and d3["ack"] is True
    assert d3["task_seq"] == r2.json()["data"]["task_seq"]
    # same seq but different payload still conflicts
    r4 = client.post(f"/api/v1/runtime/tasks/{tid}/events", json=_event(lid, 2, "done", {"status": "failed"}),
                     headers=dh)
    assert r4.status_code == 409 and r4.json()["error"]["code"] == "report_seq_conflict"
    assert db.get_task(tid)["status"] == "completed"


# ---------------- P2-02 / P2-04 audit completeness ----------------

def test_p2_02_identity_rejection_audit_has_tenant_dept_task_digest(env):
    client, dh = env["client"], env["dh"]
    tid, _lid = _http_task_lease(client, env, "p2-02")
    digest = "sha256:" + "b" * 64
    ev = _event("lease_missing_xyz", 1, payload={"summary": "x", "action_digest": digest})
    r = client.post(f"/api/v1/runtime/tasks/{tid}/events", json=ev, headers=dh)
    assert r.status_code == 404 and r.json()["error"]["code"] == "lease_not_found"
    rows = _audit_rows("approval_mismatch", tid)
    assert rows, "missing rejection audit"
    row = rows[0]
    assert row["tenant_id"] == "repaceclaw"
    assert row["dept_id"] is not None and row["task_id"] == tid
    assert row["action_digest"] == digest and row["device_id"] == env["dev_id"]
    assert row["result"] == "denied"
    detail = json.loads(row["detail_json"])
    assert detail["code"] == "lease_not_found" and detail["trigger"] == "runtime_event"


def test_p2_04_ws_audit_failure_logged_without_payload_and_503_audit_fields(env, monkeypatch, caplog):
    # ws._audit swallows DB errors but records exception type (never secrets)
    orig_conn = db.conn
    def boom(*a, **kw):
        raise RuntimeError("token=SHOULD_NOT_BE_LOGGED")
    monkeypatch.setattr(ws_mod.db, "conn", boom)
    with caplog.at_level("WARNING"):
        ws_mod._audit("test_action", device_id="dev", detail={"token": "secret"})
    monkeypatch.setattr(ws_mod.db, "conn", orig_conn)
    assert any("runtime audit write failed: RuntimeError" in r.message for r in caplog.records)
    assert "secret" not in caplog.text and "SHOULD_NOT_BE_LOGGED" not in caplog.text

    # 503 key protector failure -> HTTP 503 + complete audit fields
    client, h, dev_id = env["client"], env["h"], env["dev_id"]
    digest = "sha256:" + "c" * 64
    with _ws_connect(client, env["token"]) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        task = _new_task(client, h, dev_id, "p2-04 503")
        tid = task["task_id"]
        grant = _lease_acquire(ws, tid)
        lid = grant["lease_id"]
        ws.send_json({
            "type": "approval_request", "msg_id": "ap_503", "task_id": tid, "worker_id": "browser_use-1",
            "step_id": "step_503", "lease_id": lid, "attempt": 1, "action": "browser.click",
            "action_digest": digest, "risk_level": "high", "summary": "503 audit", "expires_in_s": 120,
        })
        ack = ws.receive_json()
        assert ack["type"] == "approval_request_ack" and ack["status"] == "pending"
        ap_id = ack["approval_id"]
        def unavailable(*a, **kw):
            raise key_protection.KeyProtectorUnavailable("protector_down")
        monkeypatch.setattr(store, "decide_approval_with_grant", unavailable)
        r = client.post(f"/api/v1/runtime/approvals/{ap_id}/decision", json={"decision": "allow"},
                        headers=env["ap_h"])
        assert r.status_code == 503, r.text
    rows = _audit_rows("approval_key_unavailable")
    assert rows
    row = rows[0]
    assert row["approval_id"] == ap_id and row["task_id"] == tid
    assert row["tenant_id"] == "repaceclaw" and row["dept_id"] is not None
    assert row["device_id"] == dev_id and row["step_id"] == "step_503"
    assert row["action_digest"] == digest and row["ip"] is not None
    assert "approval_token" not in row["detail_json"]


# ---------------- P2-03 late-frame restore audit context ----------------

def test_p2_03_late_frame_restore_audit_has_tenant_and_dept(env):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id, "p2-03 late")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        grant = _lease_acquire(ws, tid)
        with db.conn() as c:
            c.execute("UPDATE task_leases SET state='grace', grace_deadline=? WHERE lease_id=?",
                      (store.now_ms() + 30_000, grant["lease_id"]))
        ws.send_json({"type": "heartbeat", "msg_id": "hb_late", "boot_id": "boot_001"})
        ack = ws.receive_json()
        assert ack["type"] == "heartbeat_ack"
        lres = ws.receive_json()
        assert lres["type"] == "broker_lease_resume" and lres["reason"] == "late_frame", lres
    rows = _audit_rows("lease_resumed_late_frame", tid)
    assert rows
    assert rows[0]["tenant_id"] == "repaceclaw" and rows[0]["dept_id"] is not None


# ---------------- P2-05 duplicate cancel + queue done ----------------

def test_p2_05_duplicate_cancel_409_does_not_extend_deadline_and_queue_done(env):
    client, h, dh = env["client"], env["h"], env["dh"]
    tid, lid = _http_task_lease(client, env, "p2-05 cancel")
    r1 = client.post(f"/api/v1/runtime/tasks/{tid}/cancel", json={"reason": "first"}, headers=h)
    assert r1.status_code == 200 and r1.json()["data"]["status"] == "canceling"
    deadline1 = r1.json()["data"]["cancel_deadline"]
    time.sleep(0.05)
    r2 = client.post(f"/api/v1/runtime/tasks/{tid}/cancel", json={"reason": "second"}, headers=h)
    assert r2.status_code == 409 and r2.json()["error"]["code"] == "task_canceling", r2.text
    t = client.get(f"/api/v1/runtime/tasks/{tid}", headers=h).json()["data"]
    assert t["cancel_deadline"] == deadline1 and t["cancel_reason"] == "first"
    with db.conn() as c:
        assert c.execute("SELECT status FROM task_queue WHERE task_id=?", (tid,)).fetchone()["status"] != "done"
    store.sweep_leases(store.now_ms() + 11_000)
    assert db.get_task(tid)["status"] == "canceled"
    with db.conn() as c:
        assert c.execute("SELECT status FROM task_queue WHERE task_id=?", (tid,)).fetchone()["status"] == "done"
    evs = store.list_runtime_events(tid)
    assert [e for e in evs if e["event_type"] == "done"][-1]["payload"]["reason"] == "first"


# ---------------- P2-07 atomic server_time_seq ----------------

def test_p2_07_server_time_sequence_atomic_under_concurrency(env):
    dev_id = env["dev_id"]
    now_ms = store.now_ms()
    with ThreadPoolExecutor(max_workers=5) as pool:
        results = list(pool.map(lambda _: signing._next_server_time_sequence(dev_id, now_ms), range(10)))
    seqs = sorted(seq for seq, _ms in results)
    assert seqs == list(range(1, 11)), seqs
    assert all(ms >= now_ms for _seq, ms in results)
    # a later request with an earlier clock keeps last_ms monotonic
    seq, ms = signing._next_server_time_sequence(dev_id, now_ms - 5000)
    assert seq == 11 and ms >= now_ms


# ---------------- P2-08 idempotency expiry / pending claim ----------------

def test_p2_08_idempotency_expired_allows_new_and_pending_returns_409(env):
    client, h, dev_id = env["client"], env["h"], env["dev_id"]
    body = {"device_id": dev_id, "instruction": "p2-08 idem", "runtime": "resident", "provider": "device_local"}
    hdr = {**h, "Idempotency-Key": "idem_fix3_expire"}
    r1 = client.post("/api/v1/runtime/tasks", json=body, headers=hdr)
    assert r1.status_code == 200, r1.text
    tid1 = r1.json()["data"]["task_id"]
    r2 = client.post("/api/v1/runtime/tasks", json=body, headers=hdr)
    assert r2.status_code == 200 and r2.json()["data"]["task_id"] == tid1
    # expire the stored key -> same key produces a fresh task
    with db.conn() as c:
        c.execute("UPDATE idempotency_keys SET expires_at=? WHERE idem_key=?",
                  ("2000-01-01T00:00:00", "idem_fix3_expire"))
    r3 = client.post("/api/v1/runtime/tasks", json=body, headers=hdr)
    assert r3.status_code == 200, r3.text
    assert r3.json()["data"]["task_id"] != tid1
    # a pending placeholder blocks concurrent duplicate (never creates twice)
    endpoint = "POST /api/v1/runtime/tasks"
    from app.phase1.router import _idem_hash
    req_hash = _idem_hash(endpoint, body)
    assert store.idem_claim("repaceclaw", "u_test", endpoint, "idem_fix3_pending", req_hash) is None
    r4 = client.post("/api/v1/runtime/tasks", json=body, headers={**h, "Idempotency-Key": "idem_fix3_pending"})
    assert r4.status_code == 409 and r4.json()["error"]["code"] == "idempotency_in_progress", r4.text
    store.idem_release_claim("repaceclaw", "u_test", endpoint, "idem_fix3_pending", req_hash)
    r5 = client.post("/api/v1/runtime/tasks", json=body, headers={**h, "Idempotency-Key": "idem_fix3_pending"})
    assert r5.status_code == 200, r5.text


# ---------------- P2-09 WS revalidation ordering / hello before kicking old ----------------

def test_p2_09_disabled_device_malformed_frame_closes_4403_not_invalid_frame(env):
    client, dev_id, token = env["client"], env["dev_id"], env["token"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        with db.conn() as c:
            c.execute("UPDATE devices SET disabled_at=?, disabled_reason=? WHERE device_id=?",
                      (db.now_iso(), "p2_09", dev_id))
        # malformed shape that would fail type validation: must still close 4403 first
        ws.send_json({"type": 123})
        with pytest.raises(Exception) as ei:
            for _ in range(3):
                ws.receive_json()
        assert getattr(ei.value, "code", None) == 4403, ei.value


def test_p2_09_invalid_hello_does_not_kick_existing_connection(env):
    client, dev_id, token = env["client"], env["dev_id"], env["token"]
    with _ws_connect(client, token) as ws1:
        ws1.send_json(_hello(dev_id))
        assert ws1.receive_json()["type"] == "hello_ack"
        with _ws_connect(client, token) as ws2:
            ws2.send_json({"type": "not_hello"})
            with pytest.raises(Exception) as ei:
                for _ in range(3):
                    ws2.receive_json()
            assert getattr(ei.value, "code", None) == 4002 or "4002" in str(ei.value)
        # ws1 remains registered and responsive
        ws1.send_json({"type": "heartbeat", "msg_id": "hb_still_ok", "boot_id": "boot_001"})
        ack = ws1.receive_json()
        assert ack["type"] == "heartbeat_ack" and ack["msg_id"] == "hb_still_ok", ack


# ---------------- P2-10 deploy script guards ----------------

def _run_db_ops(*args):
    return subprocess.run(
        [sys.executable, str(ROOT / "deploy" / "scripts" / "phase1_db_ops.py"), *args],
        cwd=str(ROOT), capture_output=True, text=True, timeout=60,
    )


def test_p2_10_deploy_ops_rejects_label_traversal_and_production_paths(tmp_path):
    out = tmp_path / "out"
    db_file = tmp_path / "agent.db"
    db_file.write_bytes(b"")
    r = _run_db_ops("backup", "--db", str(db_file), "--out", str(out), "--label", "../evil")
    assert r.returncode != 0 and "REFUSED" in (r.stdout + r.stderr), (r.returncode, r.stdout, r.stderr)
    assert not list(tmp_path.glob("**/agent-*evil*.db"))
    r2 = _run_db_ops("backup", "--db", str(tmp_path / "agent.db"), "--out", "/opt/server/backups")
    assert r2.returncode != 0 and "REFUSED" in (r2.stdout + r2.stderr), (r2.returncode, r2.stdout, r2.stderr)
    r3 = _run_db_ops("dryrun", "--workdir", "/opt/server/tmp_dryrun")
    assert r3.returncode != 0 and "REFUSED" in (r3.stdout + r3.stderr), (r3.returncode, r3.stdout, r3.stderr)


def test_p2_10_guard_detects_symlink_into_production_path(tmp_path, monkeypatch):
    sys.path.insert(0, str(ROOT / "deploy" / "scripts"))
    import phase1_db_ops as ops
    # build tmp/opt/server/data/agent.db and a symlink whose lexical path looks outside /opt/server
    prod_dir = tmp_path / "opt" / "server" / "data"
    prod_dir.mkdir(parents=True)
    target = prod_dir / "agent.db"
    target.write_bytes(b"")
    link = tmp_path / "innocent_link"
    assert ops._is_production(target) is True  # lexical endswith /opt/server/data/agent.db
    try:
        link.symlink_to(prod_dir, target_is_directory=True)
    except OSError:
        # Windows without symlink privilege: emulate the resolved-target path to prove the resolve branch.
        class _ResolvingPath(type(Path())):
            def resolve(self, strict=False):
                return Path("/opt/server/data/agent.db")
        proxy = _ResolvingPath(tmp_path / "innocent_link" / "agent.db")
        assert ops._is_production(proxy) is True, "resolved target must be checked, not only lexical path"
        return
    proxy = link / "agent.db"
    assert ops._is_production(proxy) is True, "symlink target must be resolved and caught"


# ---------------- P2-11 disabled semantics (documented, not silently re-enabled) ----------------

def test_p2_11_approve_device_does_not_clear_emergency_disable(env):
    client, h, dh, dev_id = env["client"], env["h"], env["dh"], env["dev_id"]
    d = client.post(f"/api/v1/runtime/devices/{dev_id}/disable", json={"reason": "p2_11"}, headers=h)
    assert d.status_code == 200, d.text
    assert store.get_device(dev_id)["disabled_at"] is not None
    # approve_device sets approved/runtime_enabled, but must never erase disabled_at
    a = client.post(f"/api/v1/runtime/devices/{dev_id}/approve", headers=h)
    assert a.status_code in (200, 409), a.text
    dev = store.get_device(dev_id)
    assert dev["disabled_at"] is not None
    hb = client.post(f"/api/v1/runtime/devices/{dev_id}/heartbeat", json={"boot_id": "boot_001"}, headers=dh)
    assert hb.status_code in (401, 403), hb.text


# ---------------- P2-12 expired ws_ticket_consumed cleanup ----------------

def test_p2_12_sweep_prunes_stale_ws_ticket_consumed_rows(env):
    with db.conn() as c:
        c.execute("INSERT INTO ws_ticket_consumed(jti, device_id, consumed_at) VALUES(?,?,?)",
                  ("jti_old_fix3", env["dev_id"], "2020-01-01T00:00:00+00:00"))
        c.execute("INSERT INTO ws_ticket_consumed(jti, device_id, consumed_at) VALUES(?,?,?)",
                  ("jti_fresh_fix3", env["dev_id"], db.now_iso()))
    store.sweep_leases()
    with db.conn() as c:
        old = c.execute("SELECT 1 FROM ws_ticket_consumed WHERE jti=?", ("jti_old_fix3",)).fetchone()
        fresh = c.execute("SELECT 1 FROM ws_ticket_consumed WHERE jti=?", ("jti_fresh_fix3",)).fetchone()
    assert old is None and fresh is not None