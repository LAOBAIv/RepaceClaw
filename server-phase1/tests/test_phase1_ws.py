"""WP2/WP3 Phase 1 `/agent-channel-v2` WebSocket tests (isolated tmp SQLite only)."""
import json
import os
import subprocess
import time

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from fastapi.testclient import TestClient

from app import config, db, security
from app.phase1 import key_protection, signing, store
from app.phase1 import ws as ws_mod
from app.phase1.clock import TrustClockState, apply_server_time_attestation, server_time_healthy
from app.phase1.canonical import b64url_decode, verify_envelope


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
    root = signing.install_dev_root(tmp_path / "root_signing", kid="root_test_001")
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
    assert client.post(f"/api/v1/runtime/devices/{dev_id}/heartbeat", json={"boot_id": "boot_001"}, headers=dh).status_code == 200
    return {"client": client, "h": headers, "ap_h": ap_headers, "dh": dh, "dev_id": dev_id, "token": token,
            "root": root, "tmp_path": tmp_path,
            "approval_dir": str(tmp_path / "approval_keys")}


def _hello(dev_id, boot_id="boot_001", workers=("browser_use-1",), active_tasks=None):
    return {
        "type": "device_hello",
        "msg_id": "hello_1",
        "protocol_version": 2,
        "device_id": dev_id,
        "boot_id": boot_id,
        "mode": "local",
        "provider": "device_local",
        "workers": [{"worker_id": w, "runtime": "browser_use", "ready": True} for w in workers],
        "active_tasks": active_tasks or [],
    }


def _new_task(client, h, dev_id, instruction="打开 ERP 并提交订单"):
    r = client.post("/api/v1/runtime/tasks", json={
        "device_id": dev_id, "instruction": instruction, "runtime": "resident",
        "provider": "device_local",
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


def _recv_allow_frames(ws, limit=12):
    """Collect allow-related downlink frames until broker_grant (inclusive).

    R-01 mint-before-rotate emits key_bundle/key_status before approval_result, so a
    fixed 3-frame receive is no longer valid.
    """
    frames = []
    for _ in range(limit):
        f = ws.receive_json()
        frames.append(f)
        if f.get("type") == "broker_grant":
            return frames
    raise AssertionError(f"broker_grant not received: {[f.get('type') for f in frames]}")


def test_query_token_forbidden_and_ticket_header_auth(env):
    client, token, dev_id = env["client"], env["token"], env["dev_id"]
    # URL query token/ticket must be rejected with HTTP 401 (never accepted).
    for q in (f"?token={token}", "?ticket=abc"):
        with pytest.raises(Exception) as ei:
            with client.websocket_connect(f"/agent-channel-v2{q}") as ws:
                ws.receive_json()
        exc = ei.value
        assert getattr(exc, "status_code", None) == 401, (type(exc), exc)
    # ticket issued via authenticated device REST, consumed by header only (never query).
    r = client.post(f"/api/v1/runtime/devices/{dev_id}/ws-ticket", headers=env["dh"])
    assert r.status_code == 200, r.text
    ticket = r.json()["data"]["ticket"]
    with client.websocket_connect("/agent-channel-v2", headers={"X-RC-Ticket": ticket}) as ws:
        ws.send_json(_hello(dev_id))
        ack = ws.receive_json()
        assert ack["type"] == "hello_ack", ack
    # one-time ticket cannot be replayed
    with pytest.raises(Exception) as ei2:
        with client.websocket_connect("/agent-channel-v2", headers={"X-RC-Ticket": ticket}) as ws:
            ws.receive_json()
    assert getattr(ei2.value, "code", None) == 4401 or "ticket" in str(ei2.value)


def test_hello_heartbeat_signed_server_time_attestation(env):
    assert store.LEASE_TTL_MS == 30000 and store.CANCEL_GRACE_S == 10 and store.OFFLINE_GRACE_S == 60
    client, token, dev_id, root = env["client"], env["token"], env["dev_id"], env["root"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        ack = ws.receive_json()
        assert ack["type"] == "hello_ack"
        assert ack["protocol_version"] == 2 and ack["device_id"] == dev_id
        assert ack["runtime_enabled"] is True and ack["tenant_runtime_enabled"] is True
        att1 = ack["server_time_attestation"]
        # signature + schema + clock freshness verification using root public key
        payload1 = verify_envelope("server_time", att1, {"root_test_001": root["public_key"]})
        assert payload1["device_id"] == dev_id and payload1["server_time_seq"] == 1
        st = TrustClockState()
        rx = int(time.time() * 1000)
        apply_server_time_attestation(st, att1, {"root_test_001": root["public_key"]}, dev_id, rx)
        assert server_time_healthy(st, rx) is True
        assert st.last_server_time_seq == 1 and st.clock_skew_ms is not None and abs(st.clock_skew_ms) < 5000

        ws.send_json({"type": "heartbeat", "msg_id": "hb_1", "boot_id": "boot_001"})
        hb = ws.receive_json()
        assert hb["type"] == "heartbeat_ack" and hb["heartbeat_interval"] == 15
        payload2 = verify_envelope("server_time", hb["server_time_attestation"], {"root_test_001": root["public_key"]})
        assert payload2["server_time_seq"] == 2
        assert payload2["server_time_ms"] >= payload1["server_time_ms"]
        # protocol epoch persisted as 2 after v2 hello
        assert store.get_device(dev_id)["protocol_epoch"] == 2


def test_full_flow_hello_lease_event_ack_approval_broker_grant_done(env):
    client, h, dh, dev_id, token = env["client"], env["h"], env["dh"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id)
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        grant = _lease_acquire(ws, tid)
        lid = grant["lease_id"]
        assert grant["state"] == "active" and grant["attempt"] == 1
        assert grant["expires_at"] - grant["issued_at"] == 30000

        # report_seq=1
        ev1 = {"type": "runtime_event", "msg_id": "ev_1", "task_id": tid, "worker_id": "browser_use-1",
               "lease_id": lid, "attempt": 1, "report_seq": 1, "event_type": "observe",
               "event_id": f"{tid}:browser_use-1:1:1",
               "payload": {"summary": "页面已打开", "seq": 1}}
        ws.send_json(ev1)
        ack1 = ws.receive_json()
        assert ack1["type"] == "runtime_event_ack" and ack1["code"] is None
        assert ack1["ack_report_seq"] == 1 and ack1["task_seq"] == 1 and ack1["task_seqs"] == [1]
        assert ack1["expected_report_seq"] is None and ack1["duplicate"] is False

        # duplicate same seq/payload -> duplicate ack, same task_seq
        ws.send_json(ev1)
        dup = ws.receive_json()
        assert dup["duplicate"] is True and dup["task_seq"] == 1 and dup["task_seqs"] == [1]

        # same seq different payload -> conflict
        ws.send_json({**ev1, "payload": {"x": 2}})
        conf = ws.receive_json()
        assert conf["code"] == "report_seq_conflict" and conf["ack_report_seq"] == 1

        # gap -> seq_gap with expected_report_seq only non-null here
        ws.send_json({**ev1, "msg_id": "ev_3", "report_seq": 3, "event_id": f"{tid}:browser_use-1:1:3"})
        gap = ws.receive_json()
        assert gap["code"] == "seq_gap" and gap["expected_report_seq"] == 2 and gap["task_seq"] is None
        assert gap["task_seqs"] == []

        # event_id mismatch rejected without consuming seq
        ws.send_json({**ev1, "msg_id": "ev_bad", "report_seq": 2, "event_id": "bad-event-id"})
        bad = ws.receive_json()
        assert bad["code"] == "event_id_mismatch" and bad["ack_report_seq"] == 2

        # log consumes report_seq but does not project to SSE task_seq
        ws.send_json({**ev1, "msg_id": "ev_log", "report_seq": 2, "event_type": "log",
                      "event_id": f"{tid}:browser_use-1:1:2", "payload": {"message": "debug"}})
        log_ack = ws.receive_json()
        assert log_ack["code"] is None and log_ack["task_seq"] is None and log_ack["task_seqs"] == []

        # approval_request -> pending ack; SSE approval_required exists but no token
        ws.send_json({
            "type": "approval_request", "msg_id": "ap_req_1", "task_id": tid, "worker_id": "browser_use-1",
            "step_id": "step_1", "lease_id": lid, "attempt": 1, "action": "browser.click",
            "target": {"selector": "#submit"}, "action_digest": "sha256:" + "a" * 64,
            "risk_level": "high", "summary": "点击提交订单按钮", "expires_in_s": 120,
        })
        ap_ack = ws.receive_json()
        assert ap_ack["type"] == "approval_request_ack" and ap_ack["status"] == "pending", ap_ack
        ap_id = ap_ack["approval_id"]
        principal = {"user_id": "u_test", "role": "member", "tenant_id": "repaceclaw"}
        assert store.get_runtime_task(principal, tid)["status"] == "waiting_approval"

        # user approves over HTTP -> WS receives broker_grant (token) + worker-visible frames (no token)
        dec = client.post(f"/api/v1/runtime/approvals/{ap_id}/decision", json={"decision": "allow"}, headers=env["ap_h"])
        assert dec.status_code == 200, dec.text
        assert "approval_token" not in dec.json()["data"] and "token" not in dec.json()["data"]
        allow_frames = _recv_allow_frames(ws)
        by_type = {}
        for f in allow_frames:
            by_type.setdefault(f["type"], []).append(f)
        assert {"runtime_approval_result", "approval_resume", "broker_grant"}.issubset(set(by_type))
        assert "approval_token" not in by_type["runtime_approval_result"][0]
        assert "approval_token" not in by_type["approval_resume"][0]
        bg = by_type["broker_grant"][0]
        assert "approval_token" in bg and bg["approval_token"]
        assert bg["approval_id"] == ap_id
        # token persisted in approval_tokens metadata (not in SSE/HTTP)
        with db.conn() as c:
            row = c.execute("SELECT * FROM approval_tokens WHERE approval_id=?", (ap_id,)).fetchone()
        assert row and row["worker_id"] == "browser_use-1" and row["lease_id"] == lid and row["attempt"] == 1
        # events projection contains approval events, never approval_token
        evs = store.list_runtime_events(tid)
        ev_types = [e["event_type"] for e in evs]
        assert "approval_required" in ev_types and "approval_result" in ev_types
        assert "approval_token" not in str(evs)

        # done report_seq=3 -> terminal + SSE done closes
        ws.send_json({**ev1, "msg_id": "ev_done", "report_seq": 3, "event_type": "done",
                      "event_id": f"{tid}:browser_use-1:1:3",
                      "payload": {"status": "completed", "summary": "已提交",
                                  "approval_id": ap_id, "step_id": "step_1",
                                  "action_digest": "sha256:" + "a" * 64, "attempt": 1}})
        done_ack = ws.receive_json()
        assert done_ack["code"] is None and done_ack["ack_report_seq"] == 3 and done_ack["task_seq"] == 4
        task_final = client.get(f"/api/v1/runtime/tasks/{tid}", headers=h).json()["data"]
        assert task_final["status"] == "completed"
        sse_done = client.get(f"/api/v1/runtime/tasks/{tid}/events", headers=h)
        assert "event: done" in sse_done.text and "approval_token" not in sse_done.text
        # post-terminal report -> task_terminal
        ws.send_json({**ev1, "msg_id": "ev_after", "report_seq": 4, "event_id": f"{tid}:browser_use-1:1:4"})
        term = ws.receive_json()
        assert term["code"] == "task_terminal" and term["terminal_status"] == "completed"


def test_approval_deny_sends_no_token_and_cancels(env):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id, "拒绝测试")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        grant = _lease_acquire(ws, tid)
        lid = grant["lease_id"]
        ws.send_json({
            "type": "approval_request", "msg_id": "ap_deny", "task_id": tid, "worker_id": "browser_use-1",
            "step_id": "step_deny", "lease_id": lid, "attempt": 1, "action": "browser.click",
            "target": {"selector": "#delete"}, "action_digest": "sha256:" + "b" * 64,
            "risk_level": "high", "summary": "点击删除", "expires_in_s": 120,
        })
        ap_ack = ws.receive_json()
        assert ap_ack["status"] == "pending"
        dec = client.post(f"/api/v1/runtime/approvals/{ap_ack['approval_id']}/decision",
                          json={"decision": "deny"}, headers=env["ap_h"])
        assert dec.status_code == 200 and dec.json()["data"]["status"] == "denied"
        frames = [ws.receive_json(), ws.receive_json()]
        types = [f["type"] for f in frames]
        assert types == ["runtime_approval_result", "runtime_cancel"], frames
        assert all("approval_token" not in f for f in frames)
        assert frames[0]["decision"] == "deny" and frames[1]["reason"] == "approval_denied"
        assert client.get(f"/api/v1/runtime/tasks/{tid}", headers=h).json()["data"]["status"] == "canceled"
        sse = client.get(f"/api/v1/runtime/tasks/{tid}/events", headers=h)
        assert "event: done" in sse.text and "approval_token" not in sse.text
        with db.conn() as c:
            n = c.execute("SELECT COUNT(*) FROM approval_tokens WHERE approval_id=?", (ap_ack["approval_id"],)).fetchone()[0]
        assert n == 0


def test_disconnect_reconnect_resume_and_unknown_task(env):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id, "断线重连测试")
    tid = task["task_id"]
    ws = _ws_connect(client, token)
    ctx = ws.__enter__()
    try:
        ctx.send_json(_hello(dev_id))
        assert ctx.receive_json()["type"] == "hello_ack"
        grant = _lease_acquire(ctx, tid)
        lid = grant["lease_id"]
        ctx.send_json({"type": "runtime_event", "msg_id": "ev_1", "task_id": tid,
                       "worker_id": "browser_use-1", "lease_id": lid, "attempt": 1,
                       "report_seq": 1, "event_type": "observe",
                       "payload": {"summary": "step1"}})
        assert ctx.receive_json()["code"] is None
        ctx.close()
    finally:
        try:
            ws.__exit__(None, None, None)
        except Exception:
            pass
    # close -> lease grace, grace_deadline = offline_at + 60s; offline_at=min(close, last_valid+45s)
    with db.conn() as c:
        lease_row = c.execute("SELECT * FROM task_leases WHERE lease_id=?", (lid,)).fetchone()
    assert lease_row["state"] == "grace"
    assert lease_row["grace_deadline"] - lease_row["offline_at"] == 60000
    assert lease_row["offline_at"] - lease_row["renewed_at"] <= 45000
    # reconnect with active_tasks includes real task + unknown task
    with _ws_connect(client, token) as ws2:
        ws2.send_json(_hello(dev_id, active_tasks=[
            {"task_id": tid, "worker_id": "browser_use-1", "lease_id": lid, "attempt": 1},
            {"task_id": "t_unknown", "worker_id": "browser_use-1", "lease_id": "lease_x", "attempt": 1},
        ]))
        ack = ws2.receive_json()
        assert ack["type"] == "hello_ack"
        items = {i["task_id"]: i for i in ack["resume"]}
        assert items[tid]["action"] == "resume" and items[tid]["expected_report_seq"] == 2
        assert items[tid]["resume_after_task_seq"] == 1
        assert items["t_unknown"]["action"] == "reject" and items["t_unknown"]["reason"] == "unknown_task"
        resume = ws2.receive_json()
        assert resume["type"] == "runtime_resume" and resume["task_id"] == tid
        assert resume["expected_report_seq"] == 2 and resume["resume_after_task_seq"] == 1
        lres = ws2.receive_json()
        assert lres["type"] == "broker_lease_resume" and lres["reason"] == "reconnect"
        err = ws2.receive_json()
        assert err["type"] == "error" and err["code"] == "unknown_task" and err["task_id"] == "t_unknown"
        lease2 = store.get_lease(lid)
        assert lease2["state"] == "active" and lease2["grace_deadline"] is None
        assert lease2["expires_at"] - lease2["renewed_at"] == 30000
        # seq continues from 2 (cursor not reset)
        ws2.send_json({"type": "runtime_event", "msg_id": "ev_2", "task_id": tid,
                       "worker_id": "browser_use-1", "lease_id": lid, "attempt": 1,
                       "report_seq": 2, "event_type": "observe", "payload": {"summary": "step2"}})
        ack2 = ws2.receive_json()
        assert ack2["code"] is None and ack2["ack_report_seq"] == 2


def test_same_ws_late_frame_grace_recovery_and_heartbeat(env):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id, "同WS迟到帧测试")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        grant = _lease_acquire(ws, tid)
        lid = grant["lease_id"]
        base = grant["renewed_at"]
        # 32s after last valid: sweep to grace (not yet offline)
        store.sweep_leases(base + 32_000)
        mid = store.get_lease(lid)
        assert mid["state"] == "grace" and mid["grace_deadline"] == base + 105_000
        # same WS heartbeat late frame within grace -> restore active + broker_lease_resume
        ws.send_json({"type": "heartbeat", "msg_id": "hb_late", "boot_id": "boot_001"})
        f1 = ws.receive_json()
        assert f1["type"] == "heartbeat_ack"
        f2 = ws.receive_json()
        assert f2["type"] == "broker_lease_resume" and f2["reason"] == "late_frame"
        assert f2["lease_id"] == lid and f2["task_id"] == tid
        after = store.get_lease(lid)
        assert after["state"] == "active" and after["grace_deadline"] is None
        assert after["expires_at"] - after["renewed_at"] == 30000
        # no reset of report_seq expected cursor (still 1)
        assert store.expected_report_seq(tid, "browser_use-1", 1) == 1

        # past grace_deadline: late event must be rejected (lease_expired) and task converges
        store.sweep_leases(base + 106_000)
        ws.send_json({"type": "runtime_event", "msg_id": "ev_late", "task_id": tid,
                      "worker_id": "browser_use-1", "lease_id": lid, "attempt": 1,
                      "report_seq": 1, "event_type": "observe", "payload": {"summary": "too late"}})
        late = ws.receive_json()
        assert late["type"] == "runtime_event_ack" and late["code"] in ("lease_expired", "task_terminal")
        task_final = client.get(f"/api/v1/runtime/tasks/{tid}", headers=h).json()["data"]
        assert task_final["status"] == "failed" and task_final["error_code"] == "device_offline"


def test_cancel_10s_force_and_runtime_cancel_downlink(env, monkeypatch):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    monkeypatch.setattr(store, "CANCEL_GRACE_S", 1)
    task = _new_task(client, h, dev_id, "取消10s强制测试")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        grant = _lease_acquire(ws, tid)
        lid = grant["lease_id"]
        r = client.post(f"/api/v1/runtime/tasks/{tid}/cancel", json={"reason": "user_canceled"}, headers=h)
        assert r.status_code == 200 and r.json()["data"]["status"] == "canceling"
        cd = r.json()["data"]["cancel_deadline"]
        assert 0 < cd - int(time.time() * 1000) <= 1000
        cancel = ws.receive_json()
        assert cancel["type"] == "runtime_cancel" and cancel["force"] is True
        assert cancel["task_id"] == tid and cancel["lease_id"] == lid and cancel["reason"] == "user_canceled"
        # no device report; sweeper inside WS loop forces canceled at cancel_deadline (<=~1.5s)
        deadline = time.time() + 4
        final = None
        while time.time() < deadline:
            final = client.get(f"/api/v1/runtime/tasks/{tid}", headers=h).json()["data"]
            if final["status"] == "canceled":
                break
            time.sleep(0.1)
        assert final["status"] == "canceled" and final["cancel_reason"] == "user_canceled"
        assert final["error_code"] is None  # not device_offline
        lease_after = store.get_lease(lid)
        assert lease_after["state"] in ("revoked", "released", "expired")
        sse = client.get(f"/api/v1/runtime/tasks/{tid}/events", headers=h)
        assert "event: done" in sse.text


def test_runtime_event_late_frame_restores_lease_and_broker_resume(env):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id, "同WS迟到事件恢复")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        grant = _lease_acquire(ws, tid)
        lid = grant["lease_id"]
        base = grant["renewed_at"]
        store.sweep_leases(base + 40_000)  # grace, deadline=base+105s
        assert store.get_lease(lid)["state"] == "grace"
        ws.send_json({"type": "runtime_event", "msg_id": "ev_late_ok", "task_id": tid,
                      "worker_id": "browser_use-1", "lease_id": lid, "attempt": 1,
                      "report_seq": 1, "event_type": "observe",
                      "event_id": f"{tid}:browser_use-1:1:1", "payload": {"summary": "late but valid"}})
        ack = ws.receive_json()
        assert ack["type"] == "runtime_event_ack" and ack["code"] is None
        assert ack["ack_report_seq"] == 1 and ack["task_seq"] == 1 and ack["task_seqs"] == [1]
        lres = ws.receive_json()
        assert lres["type"] == "broker_lease_resume" and lres["reason"] == "late_frame"
        assert lres["lease_id"] == lid and lres["task_id"] == tid
        after = store.get_lease(lid)
        assert after["state"] == "active" and after["grace_deadline"] is None
        assert after["expires_at"] - after["renewed_at"] == 30000
        assert store.expected_report_seq(tid, "browser_use-1", 1) == 2


def test_boot_change_device_rebooted_and_unclaimed_worker_lost(env):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    t1 = _new_task(client, h, dev_id, "重启前任务")
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id, boot_id="boot_001"))
        assert ws.receive_json()["type"] == "hello_ack"
        lease = _lease_acquire(ws, t1["task_id"])
    # reconnect with a new boot_id claiming old task -> fail device_rebooted (no resume)
    with _ws_connect(client, token) as ws2:
        ws2.send_json(_hello(dev_id, boot_id="boot_002", active_tasks=[
            {"task_id": t1["task_id"], "worker_id": "browser_use-1", "lease_id": lease["lease_id"], "attempt": 1},
        ]))
        ack = ws2.receive_json()
        assert ack["type"] == "hello_ack"
        item = ack["resume"][0]
        assert item["task_id"] == t1["task_id"] and item["action"] == "fail"
        assert item["reason"] == "device_rebooted"
        tf = client.get(f"/api/v1/runtime/tasks/{t1['task_id']}", headers=h).json()["data"]
        assert tf["status"] == "failed" and tf["error_code"] == "device_rebooted"
        assert store.get_lease(lease["lease_id"])["state"] == "expired"
    # unclaimed live task on same boot -> worker_lost
    assert client.post(f"/api/v1/runtime/devices/{dev_id}/heartbeat",
                       json={"boot_id": "boot_002"}, headers=env["dh"]).status_code == 200
    t2 = _new_task(client, h, dev_id, "未认领任务")
    with _ws_connect(client, token) as ws3:
        ws3.send_json(_hello(dev_id, boot_id="boot_002"))
        assert ws3.receive_json()["type"] == "hello_ack"
        lease2 = _lease_acquire(ws3, t2["task_id"])
    with _ws_connect(client, token) as ws4:
        ws4.send_json(_hello(dev_id, boot_id="boot_002", active_tasks=[]))
        ack4 = ws4.receive_json()
        assert ack4["type"] == "hello_ack" and ack4["resume"] == []
        tf2 = client.get(f"/api/v1/runtime/tasks/{t2['task_id']}", headers=h).json()["data"]
        assert tf2["status"] == "failed" and tf2["error_code"] == "worker_lost"
        assert store.get_lease(lease2["lease_id"])["state"] == "revoked"


def test_runtime_status_valid_late_frame_and_invalid_frames(env):
    """P1-03/P2-02: runtime_status is a valid same-WS late frame; invalid frames do not renew liveness."""
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id, "runtime_status 迟到帧")
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        # unknown task is rejected with task_not_found, not deprecated_frame
        ws.send_json({"type": "runtime_status", "msg_id": "st_1", "task_id": "t_x", "worker_id": "w",
                      "attempt": 1, "status": "running"})
        r = ws.receive_json()
        assert r["type"] == "runtime_ack" and r["accepted"] is False and r["code"] == "task_not_found"
        ws.send_text("not-json")
        e = ws.receive_json()
        assert e["type"] == "error" and e["code"] == "invalid_frame"
        ws.send_json({"type": "lease_acquire", "msg_id": "l_bad", "task_id": "no_such", "worker_id": "browser_use-1"})
        e2 = ws.receive_json()
        assert e2["type"] == "runtime_ack" and e2["accepted"] is False and e2["code"] == "task_not_found"
        # invalid frames must not refresh conn.last_valid_at / devices.last_seen (P2-02)
        with db.conn() as c:
            before_seen = c.execute("SELECT last_seen FROM devices WHERE device_id=?", (dev_id,)).fetchone()["last_seen"]
        time.sleep(0.05)
        ws.send_json({"type": "unknown_type", "msg_id": "u_1"})
        e3 = ws.receive_json()
        assert e3["type"] == "error" and e3["code"] == "invalid_frame"
        ws.send_json({"type": "heartbeat", "msg_id": "hb_bad", "boot_id": "wrong_boot"})
        e4 = ws.receive_json()
        assert e4["type"] == "error" and e4["code"] == "boot_id_mismatch"
        with db.conn() as c:
            after_seen = c.execute("SELECT last_seen FROM devices WHERE device_id=?", (dev_id,)).fetchone()["last_seen"]
        assert after_seen == before_seen

        # establish a lease at t0, then move to grace at +32s/50s and send valid runtime_status
        lease = _lease_acquire(ws, task["task_id"], msg_id="lease_st")
        base = lease["renewed_at"]
        store.sweep_leases(base + 32_000)
        assert store.get_lease(lease["lease_id"])["state"] == "grace"
        ws.send_json({"type": "runtime_status", "msg_id": "st_ok_32", "task_id": task["task_id"],
                      "worker_id": "browser_use-1", "attempt": 1, "status": "running"})
        frames = [ws.receive_json(), ws.receive_json()]
        by_type = {f["type"]: f for f in frames}
        assert by_type["runtime_ack"]["accepted"] is True
        assert by_type["broker_lease_resume"]["reason"] == "late_frame"
        restored = store.get_lease(lease["lease_id"])
        assert restored["state"] == "active" and restored["grace_deadline"] is None
        assert restored["expires_at"] - restored["renewed_at"] == 30_000

        # second cycle: at +50s (grace before deadline 105s) runtime_status recovers again
        base2 = restored["renewed_at"]
        store.sweep_leases(base2 + 50_000)
        assert store.get_lease(lease["lease_id"])["state"] == "grace"
        ws.send_json({"type": "runtime_status", "msg_id": "st_ok_50", "task_id": task["task_id"],
                      "worker_id": "browser_use-1", "attempt": 1, "status": "running"})
        frames2 = [ws.receive_json(), ws.receive_json()]
        assert frames2[0]["accepted"] is True and frames2[1]["reason"] == "late_frame"
        assert store.get_lease(lease["lease_id"])["state"] == "active"

        # past grace deadline -> sweep expires lease/task; runtime_status rejected lease_expired
        base3 = store.get_lease(lease["lease_id"])["renewed_at"]
        store.sweep_leases(base3 + 46_000 + 61_000)
        assert store.get_lease(lease["lease_id"])["state"] == "expired"
        ws.send_json({"type": "runtime_status", "msg_id": "st_late_expired", "task_id": task["task_id"],
                      "worker_id": "browser_use-1", "attempt": 1, "status": "running"})
        rej = ws.receive_json()
        assert rej["type"] == "runtime_ack" and rej["accepted"] is False and rej["code"] in ("lease_expired", "task_terminal")


# ---------------- WP3 additions ----------------

def _ready_device(client, h, device_id, boot_id="boot_001"):
    store.set_runtime_switch("global", "", True)
    r = client.post("/api/v1/runtime/devices/register", json={
        "display_name": "WP3 测试 PC", "device_id": device_id, "mode": "local",
        "provider": "device_local", "os": "windows",
        "capabilities": ["observe", "request_action", "finish"],
        "capability_details": {"browser": "chrome", "native_apps": []},
        "protocol_epoch": 1, "boot_id": boot_id, "agent_version": "1.0.12",
    }, headers=h)
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    dev_id = data["device"]["device_id"]
    token = data["device_token"]
    dh = {"Authorization": f"Bearer {token}"}
    assert client.post(f"/api/v1/runtime/devices/{dev_id}/approve", headers=h).status_code == 200
    assert client.post(f"/api/v1/runtime/devices/{dev_id}/heartbeat",
                       json={"boot_id": boot_id}, headers=dh).status_code == 200
    return dev_id, token, dh, data["device"]["current_jti"]


def test_legacy_native_agent_channel_query_token_still_works(env):
    """WP3 regression: old PC native `/agent-channel?token=...` stays on `/agent-channel`."""
    client, h = env["client"], env["h"]
    r = client.post("/api/v1/devices/register", json={
        "device_id": "legacy_native_ws_1", "display_name": "旧版 PC",
        "kind": "remote", "os": "windows", "capabilities": ["tool_call"],
        "agent_version": "1.0.12",
    }, headers=h)
    assert r.status_code == 200, r.text
    data = r.json()
    assert data["device_id"] == "legacy_native_ws_1"
    token = data["device_token"]
    with client.websocket_connect(f"/agent-channel?token={token}") as ws:
        reg = ws.receive_json()
        assert reg["type"] == "registered" and reg["device_id"] == "legacy_native_ws_1"
        assert reg["heartbeat_interval"] == 15
        ws.send_json({"type": "heartbeat"})
        hb = ws.receive_json()
        assert hb["type"] == "heartbeat_ack" and "ts" in hb
    # v2 remains separate and still forbids query token even for the legacy token.
    with pytest.raises(Exception) as ei:
        with client.websocket_connect(f"/agent-channel-v2?token={token}") as ws2:
            ws2.receive_json()
    assert getattr(ei.value, "status_code", None) == 401


def test_runtime_result_done_dual_projection_and_sse_terminal_idempotent(env):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id, "runtime_result 双投影")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        grant = _lease_acquire(ws, tid)
        lid = grant["lease_id"]
        ws.send_json({"type": "runtime_event", "msg_id": "ev_observe", "task_id": tid,
                      "worker_id": "browser_use-1", "lease_id": lid, "attempt": 1,
                      "report_seq": 1, "event_type": "observe",
                      "event_id": f"{tid}:browser_use-1:1:1", "payload": {"summary": "观察"}})
        ack = ws.receive_json()
        assert ack["type"] == "runtime_event_ack" and ack["task_seq"] == 1

        result_msg = {"type": "runtime_result", "msg_id": "rr_1", "task_id": tid,
                      "worker_id": "browser_use-1", "lease_id": lid, "attempt": 1,
                      "status": "completed", "summary": "任务完成"}
        ws.send_json(result_msg)
        rr_ack = ws.receive_json()
        assert rr_ack["type"] == "runtime_ack" and rr_ack["accepted"] is True, rr_ack
        assert rr_ack["code"] is None and rr_ack["duplicate"] is False
        assert rr_ack["terminal_status"] == "completed"
        ru_seq = rr_ack["runtime_result_task_seq"]
        done_seq = rr_ack["terminal_task_seq"]
        assert ru_seq == 2 and done_seq == 3 and ru_seq < done_seq
        assert rr_ack["task_seqs"] == [2, 3]
        assert store.get_runtime_task({"user_id": "u_test", "role": "member",
                                       "tenant_id": "repaceclaw"}, tid)["status"] == "completed"
        assert store.get_lease(lid)["state"] == "released"

        # replay after terminal: no state change, no new events, same terminal_task_seq
        ws.send_json({**result_msg, "msg_id": "rr_2"})
        replay = ws.receive_json()
        assert replay["type"] == "runtime_ack" and replay["accepted"] is False
        assert replay["code"] == "task_terminal" and replay["duplicate"] is True
        assert replay["terminal_status"] == "completed" and replay["terminal_task_seq"] == done_seq
        evs = store.list_runtime_events(tid)
        assert [e["event_type"] for e in evs] == ["observe", "runtime_result", "done"]
        assert [e["task_seq"] for e in evs] == [1, 2, 3]

    # SSE: ids are task_seq; repeated terminal reads are byte-identical and close.
    s1 = client.get(f"/api/v1/runtime/tasks/{tid}/events", headers=h)
    s2 = client.get(f"/api/v1/runtime/tasks/{tid}/events", headers=h)
    assert s1.status_code == 200 and s2.status_code == 200 and s1.text == s2.text
    assert "id: 2\nevent: runtime_result" in s1.text
    assert "id: 3\nevent: done" in s1.text
    assert "approval_token" not in s1.text
    # caught-up cursor returns empty and terminates (no duplicate projection)
    empty = client.get(f"/api/v1/runtime/tasks/{tid}/events", headers={**h, "Last-Event-ID": "3"})
    assert empty.status_code == 200 and empty.text == ""
    # since_seq aliases Last-Event-ID; invalid/negative normalize to 0
    since1 = client.get(f"/api/v1/runtime/tasks/{tid}/events?since_seq=1", headers=h)
    assert "event: runtime_result" in since1.text and "event: observe" not in since1.text
    neg = client.get(f"/api/v1/runtime/tasks/{tid}/events?since_seq=-5", headers=h)
    assert neg.text == s1.text
    bad = client.get(f"/api/v1/runtime/tasks/{tid}/events?since_seq=abc", headers=h)
    assert bad.text == s1.text
    conflict = client.get(f"/api/v1/runtime/tasks/{tid}/events?since_seq=1",
                          headers={**h, "Last-Event-ID": "2"})
    assert conflict.status_code == 400 and conflict.json()["error"]["code"] == "since_seq_conflict"


def test_device_token_refresh_auto_ack_resend_and_old_jti_rejected(env):
    client, h = env["client"], env["h"]
    dev_id, old_token, dh, old_jti = _ready_device(client, h, "dev_refresh_auto_1")
    with db.conn() as c:
        c.execute("UPDATE device_tokens SET expires_at=? WHERE device_id=? AND jti=?",
                  (int(time.time()) + 3600, dev_id, old_jti))
    with _ws_connect(client, old_token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        # expiring <=48h -> refresh pushed right after hello_ack
        ref = ws.receive_json()
        assert ref["type"] == "device_token_refresh", ref
        assert ref["refresh_id"].startswith("rf_") and ref["jti"] != old_jti
        assert ref["token_version"] == 1 and ref["token"] != old_token
        new_jti, refresh_id, new_token = ref["jti"], ref["refresh_id"], ref["token"]
        dev = store.get_device(dev_id)
        assert dev["current_jti"] == old_jti  # not switched until ack
        with db.conn() as c:
            old_row = c.execute("SELECT * FROM device_tokens WHERE jti=?", (old_jti,)).fetchone()
            new_row = c.execute("SELECT * FROM device_tokens WHERE jti=?", (new_jti,)).fetchone()
            rf_row = c.execute("SELECT * FROM device_token_refreshes WHERE refresh_id=?", (refresh_id,)).fetchone()
        assert old_row["status"] == "active" and new_row["status"] == "active"
        assert new_row["token_version"] == 1 and rf_row["acked_at"] is None
        assert old_row["successor_jti"] == new_jti and old_row["refresh_id"] == refresh_id

        # heartbeat re-sends the same refresh_id and token until ack
        ws.send_json({"type": "heartbeat", "msg_id": "hb_r1", "boot_id": "boot_001"})
        assert ws.receive_json()["type"] == "heartbeat_ack"
        resend = ws.receive_json()
        assert resend["type"] == "device_token_refresh"
        assert resend["refresh_id"] == refresh_id and resend["jti"] == new_jti
        assert resend["token"] == new_token
        ws.send_json({"type": "device_token_refresh_ack", "msg_id": "rf_ack_1",
                      "refresh_id": refresh_id, "jti": new_jti})
        # next heartbeat confirms ack was processed and no further refresh is pending
        ws.send_json({"type": "heartbeat", "msg_id": "hb_r2", "boot_id": "boot_001"})
        assert ws.receive_json()["type"] == "heartbeat_ack"
        dev = store.get_device(dev_id)
        assert dev["current_jti"] == new_jti and dev["token_version"] == 1
        with db.conn() as c:
            old_row = c.execute("SELECT * FROM device_tokens WHERE jti=?", (old_jti,)).fetchone()
            rf_row = c.execute("SELECT * FROM device_token_refreshes WHERE refresh_id=?", (refresh_id,)).fetchone()
        assert old_row["status"] == "rotated" and old_row["rotated_at"] is not None
        assert old_row["revoked_at"] is not None and old_row["refresh_ack_at"] is not None
        assert rf_row["acked_at"] is not None and rf_row["retry_count"] >= 1
        # current WS stays open after old jti rotation
        ws.send_json({"type": "heartbeat", "msg_id": "hb_r3", "boot_id": "boot_001"})
        assert ws.receive_json()["type"] == "heartbeat_ack"

    # old jti reconnect -> 4401 token_rotated
    with pytest.raises(Exception) as ei:
        with _ws_connect(client, old_token) as ws_old:
            ws_old.receive_json()
    assert getattr(ei.value, "code", None) == 4401 or "4401" in str(ei.value) or "token_rotated" in str(ei.value)
    # new jti handshake works
    with _ws_connect(client, new_token) as ws_new:
        ws_new.send_json(_hello(dev_id, boot_id="boot_001"))
        assert ws_new.receive_json()["type"] == "hello_ack"


def test_admin_token_refresh_first_handshake_without_ack_and_revoke(env):
    client, h = env["client"], env["h"]
    dev_id, old_token, dh, old_jti = _ready_device(client, h, "dev_refresh_admin_1")
    ws = _ws_connect(client, old_token)
    ctx = ws.__enter__()
    try:
        ctx.send_json(_hello(dev_id))
        assert ctx.receive_json()["type"] == "hello_ack"
        r = client.post(f"/api/v1/runtime/devices/{dev_id}/tokens/refresh", json={}, headers=h)
        assert r.status_code == 200, r.text
        rd = r.json()["data"]
        assert "token" not in rd and rd["delivered"] is True
        ref = ctx.receive_json()
        assert ref["type"] == "device_token_refresh"
        new_jti, new_token = ref["jti"], ref["token"]
        assert rd["refresh_id"] == ref["refresh_id"] and rd["jti"] == new_jti
    finally:
        try:
            ws.__exit__(None, None, None)
        except Exception:
            pass
    # no ack: current_jti stays old; new jti first handshake still switches + rotates old
    assert store.get_device(dev_id)["current_jti"] == old_jti
    with _ws_connect(client, new_token) as ws2:
        ws2.send_json(_hello(dev_id))
        assert ws2.receive_json()["type"] == "hello_ack"
        dev = store.get_device(dev_id)
        assert dev["current_jti"] == new_jti
        with db.conn() as c:
            old_row = c.execute("SELECT * FROM device_tokens WHERE jti=?", (old_jti,)).fetchone()
            ref_row = c.execute("SELECT * FROM device_token_refreshes WHERE refresh_id=?",
                                (ref["refresh_id"],)).fetchone()
        assert old_row["status"] == "rotated" and ref_row["acked_at"] is not None
    # revoke increments token_version and invalidates current/new tokens
    rv = client.post(f"/api/v1/runtime/devices/{dev_id}/tokens/revoke", headers=h)
    assert rv.status_code == 200
    dev = store.get_device(dev_id)
    assert dev["token_version"] == 2 and dev["current_jti"] is None
    with pytest.raises(Exception) as ei:
        with _ws_connect(client, new_token) as ws3:
            ws3.receive_json()
    assert getattr(ei.value, "code", None) in (4401, 4403) or "token" in str(ei.value)


def test_broker_key_bundle_status_sync_rotation_and_revocation(env):
    client, h, dev_id, token, root = env["client"], env["h"], env["dev_id"], env["token"], env["root"]
    root_pubs = {"root_test_001": root["public_key"]}
    task = _new_task(client, h, dev_id, "密钥轮换测试")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        ws.send_json({"type": "broker_key_sync", "msg_id": "ks_1"})
        kb = ws.receive_json()
        ks = ws.receive_json()
        assert kb["type"] == "key_bundle" and ks["type"] == "key_status"
        bp = verify_envelope("bundle", kb["envelope"], root_pubs)
        sp = verify_envelope("status", ks["envelope"], root_pubs)
        assert bp["device_id"] == dev_id and bp["bundle_seq"] == 1
        assert len(bp["device_fingerprint_sha256"]) == 64
        assert bp["keys"][0]["status"] == "active"
        kid1 = bp["keys"][0]["kid"]
        assert sp["bundle_seq"] == 1 and sp["status_seq"] == 1
        assert sp["max_age_s"] == 300 and sp["active_kids"] == [kid1] and sp["revoked"] == []
        with db.conn() as c:
            b_row = c.execute("SELECT * FROM broker_key_bundles WHERE device_id=? AND bundle_seq=1",
                              (dev_id,)).fetchone()
            s_row = c.execute("SELECT * FROM broker_key_statuses WHERE device_id=? AND status_seq=1",
                              (dev_id,)).fetchone()
        assert b_row["payload_b64"] == kb["envelope"]["payload"]
        assert b_row["signature"] == kb["envelope"]["signature"]
        assert s_row["payload_b64"] == ks["envelope"]["payload"]

        # rotate (keep previous in bundle, active_kids only new kid)
        r = client.post(f"/api/v1/runtime/devices/{dev_id}/broker-keys/rotate", json={}, headers=h)
        assert r.status_code == 200, r.text
        assert r.json()["data"]["bundle_seq"] == 2
        kb2 = ws.receive_json()
        ks2 = ws.receive_json()
        assert kb2["type"] == "key_bundle" and ks2["type"] == "key_status"
        bp2 = verify_envelope("bundle", kb2["envelope"], root_pubs)
        sp2 = verify_envelope("status", ks2["envelope"], root_pubs)
        assert bp2["bundle_seq"] == 2 and len(bp2["keys"]) == 2
        kid2 = bp2["keys"][0]["kid"]
        assert kid2 != kid1 and bp2["keys"][0]["status"] == "active"
        assert bp2["keys"][1]["kid"] == kid1 and bp2["keys"][1]["status"] == "previous"
        assert sp2["bundle_seq"] == 2 and sp2["status_seq"] == 2
        assert sp2["active_kids"] == [kid2] and sp2["revoked"] == []

        # rotate again with revoke_previous=true -> key_revocation frame + revoked status
        r2 = client.post(f"/api/v1/runtime/devices/{dev_id}/broker-keys/rotate",
                         json={"revoke_previous": True}, headers=h)
        assert r2.status_code == 200, r2.text
        f1 = ws.receive_json()
        f2 = ws.receive_json()
        f3 = ws.receive_json()
        assert [f1["type"], f2["type"], f3["type"]] == ["key_bundle", "key_status", "key_revocation"]
        bp3 = verify_envelope("bundle", f1["envelope"], root_pubs)
        sp3 = verify_envelope("status", f2["envelope"], root_pubs)
        kid3 = bp3["keys"][0]["kid"]
        assert bp3["bundle_seq"] == 3 and len(bp3["keys"]) == 1
        assert bp3["keys"][0]["status"] == "active" and kid3 not in (kid1, kid2)
        assert sp3["active_kids"] == [kid3]
        revoked_kids = {x["kid"] for x in sp3["revoked"]}
        assert {kid1, kid2} <= revoked_kids
        assert {x["kid"] for x in f3["revoked"]} == revoked_kids

        # approval after rotation is minted with the new active kid
        grant = _lease_acquire(ws, tid, msg_id="lease_rot")
        ws.send_json({
            "type": "approval_request", "msg_id": "ap_rot", "task_id": tid, "worker_id": "browser_use-1",
            "step_id": "step_rot", "lease_id": grant["lease_id"], "attempt": 1, "action": "browser.click",
            "target": {"selector": "#ok"}, "action_digest": "sha256:" + "c" * 64,
            "risk_level": "high", "summary": "轮换后审批", "expires_in_s": 120,
        })
        ap_ack = ws.receive_json()
        assert ap_ack["type"] == "approval_request_ack" and ap_ack["status"] == "pending"
        dec = client.post(f"/api/v1/runtime/approvals/{ap_ack['approval_id']}/decision",
                          json={"decision": "allow"}, headers=env["ap_h"])
        assert dec.status_code == 200, dec.text
        frames = _recv_allow_frames(ws)
        by_type = {f["type"]: f for f in frames}
        assert {"runtime_approval_result", "approval_resume", "broker_grant"}.issubset(set(by_type))
        with db.conn() as c:
            ap_row = c.execute("SELECT kid, approval_kid FROM approval_tokens WHERE approval_id=?",
                               (ap_ack["approval_id"],)).fetchone()
        assert ap_row["kid"] == kid3 and ap_row["approval_kid"] == kid3


def test_broker_key_status_periodic_downlink(env, monkeypatch):
    client, dev_id, token, root = env["client"], env["dev_id"], env["token"], env["root"]
    monkeypatch.setattr(config, "BROKER_KEY_STATUS_INTERVAL_S", 0.2)
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        # first periodic sync emits key_bundle then key_status
        kb = ws.receive_json()
        ks = ws.receive_json()
        assert kb["type"] == "key_bundle" and ks["type"] == "key_status"
        sp = verify_envelope("status", ks["envelope"], {"root_test_001": root["public_key"]})
        assert sp["status_seq"] >= 1 and sp["max_age_s"] == 300


def test_approval_seed_uses_replaceable_protector_and_isolated_dir(env):
    client, h, dev_id, token, approval_dir = (
        env["client"], env["h"], env["dev_id"], env["token"], env["approval_dir"])
    task = _new_task(client, h, dev_id, "审批密钥保护测试")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        grant = _lease_acquire(ws, tid)
        ws.send_json({
            "type": "approval_request", "msg_id": "ap_prot", "task_id": tid, "worker_id": "browser_use-1",
            "step_id": "step_prot", "lease_id": grant["lease_id"], "attempt": 1, "action": "browser.click",
            "target": {"selector": "#prot"}, "action_digest": "sha256:" + "d" * 64,
            "risk_level": "high", "summary": "保护器测试", "expires_in_s": 120,
        })
        ap_ack = ws.receive_json()
        assert ap_ack["status"] == "pending"
        dec = client.post(f"/api/v1/runtime/approvals/{ap_ack['approval_id']}/decision",
                          json={"decision": "allow"}, headers=env["ap_h"])
        assert dec.status_code == 200, dec.text
        frames = _recv_allow_frames(ws)
        by_type = {f["type"]: f for f in frames}
        approval_token = by_type["broker_grant"]["approval_token"]
        with db.conn() as c:
            key_row = c.execute(
                "SELECT * FROM device_signing_keys WHERE device_id=? AND status='active'", (dev_id,)
            ).fetchone()
            ap_row = c.execute("SELECT * FROM approval_tokens WHERE approval_id=?",
                               (ap_ack["approval_id"],)).fetchone()
        wrapped = key_row["private_key_enc"]
        assert wrapped.startswith("localfile:v1:") and not wrapped.startswith("g1hex:")
        key_file = env["tmp_path"] / "approval_keys" / f"{dev_id}" / f"{key_row['kid']}.key"
        assert key_file.is_file() and str(key_file).startswith(approval_dir)
        seed = key_file.read_bytes()
        assert len(seed) == 32 and seed.hex() not in wrapped
        assert ap_row["kid"] == key_row["kid"]
        # approval token is verifiable with the DB public key (raw 32-byte Ed25519)
        h_b64, p_b64, s_b64 = approval_token.split(".")
        pub = Ed25519PublicKey.from_public_bytes(b64url_decode(key_row["public_key"]))
        pub.verify(b64url_decode(s_b64), (h_b64 + "." + p_b64).encode("ascii"))
        header = json.loads(b64url_decode(h_b64).decode("utf-8"))
        assert header["kid"] == key_row["kid"] and header["alg"] == "EdDSA"
    # protector rejects path traversal identifiers
    prot = key_protection.LocalFileKeyProtector(approval_dir)
    with pytest.raises(ValueError):
        prot.protect("../escape", "k", b"0" * 32)
    with pytest.raises(ValueError):
        prot.protect(dev_id, "../k", b"0" * 32)


# ---------------- Fix1 regression tests (QA M-08/M-09/M-12/M-13/M-15) ----------------

def _audit_actions(task_id, actions):
    with db.conn() as c:
        rows = c.execute(
            f"SELECT action, result, detail_json FROM runtime_audit WHERE task_id=? AND action IN"
            f" ({','.join('?' * len(actions))})", (task_id, *actions)
        ).fetchall()
    return [dict(r) for r in rows]


def _pending_approval_task(client, h, dev_id, ws, tid, *, risk="high", msg_id="ap_fix"):
    grant = _lease_acquire(ws, tid)
    ws.send_json({
        "type": "approval_request", "msg_id": msg_id, "task_id": tid, "worker_id": "browser_use-1",
        "step_id": "step_fix", "lease_id": grant["lease_id"], "attempt": 1, "action": "browser.click",
        "target": {"selector": "#fix"}, "action_digest": "sha256:" + "f" * 64,
        "risk_level": risk, "summary": "Fix1 审批", "expires_in_s": 120,
    })
    ack = ws.receive_json()
    assert ack["type"] == "approval_request_ack" and ack["status"] == "pending"
    return grant, ack["approval_id"]


def test_fix1_m09_approval_guard_blocks_bypass_and_verifies_mismatch(env):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id, "M-09 审批绕过负向")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        grant, ap_id = _pending_approval_task(client, h, dev_id, ws, tid)
        lid = grant["lease_id"]
        rr = {"type": "runtime_result", "msg_id": "rr_bypass", "task_id": tid,
              "worker_id": "browser_use-1", "lease_id": lid, "attempt": 1,
              "status": "completed", "summary": "绕过尝试"}
        ws.send_json(rr)
        r1 = ws.receive_json()
        assert r1["type"] == "runtime_ack" and r1["accepted"] is False and r1["code"] == "approval_pending"
        ev = {"type": "runtime_event", "msg_id": "ev_bypass", "task_id": tid, "worker_id": "browser_use-1",
              "lease_id": lid, "attempt": 1, "report_seq": 1, "event_type": "done",
              "event_id": f"{tid}:browser_use-1:1:1",
              "payload": {"status": "completed", "summary": "绕过 done"}}
        ws.send_json(ev)
        r2 = ws.receive_json()
        assert r2["type"] == "runtime_event_ack" and r2["code"] == "approval_pending"
        assert client.get(f"/api/v1/runtime/tasks/{tid}", headers=h).json()["data"]["status"] == "waiting_approval"
        with db.conn() as c:
            ap_row = c.execute("SELECT status FROM runtime_approvals WHERE approval_id=?", (ap_id,)).fetchone()
            dones = c.execute("SELECT COUNT(*) AS n FROM runtime_events WHERE task_id=? AND event_type='done'", (tid,)).fetchone()
        assert ap_row["status"] == "pending" and dones["n"] == 0
        aud = _audit_actions(tid, ["approval_bypass_rejected"])
        assert len(aud) >= 2 and all(a["result"] == "denied" for a in aud)

        dec = client.post(f"/api/v1/runtime/approvals/{ap_id}/decision",
                          json={"decision": "allow"}, headers=env["ap_h"])
        assert dec.status_code == 200, dec.text
        _recv_allow_frames(ws)
        assert client.get(f"/api/v1/runtime/tasks/{tid}", headers=h).json()["data"]["status"] == "running"

        base = {"type": "runtime_result", "msg_id": "rr_bad", "task_id": tid,
                "worker_id": "browser_use-1", "lease_id": lid, "attempt": 1,
                "status": "completed", "summary": "错配尝试"}
        for bad in (
            # R-03: omitting binding fields entirely is rejected fail-closed (no allowed[0] compat).
            base,
            {**base, "approval_id": ap_id, "step_id": "wrong_step",
             "action_digest": "sha256:" + "f" * 64},
            {**base, "approval_id": ap_id, "step_id": "step_fix", "action_digest": "sha256:" + "0" * 64},
            {**base, "approval_id": ap_id, "step_id": "step_fix",
             "action_digest": "sha256:" + "f" * 64, "payload": {"attempt": 2}},
            {**base, "approval_id": "apr_wrong", "step_id": "step_fix",
             "action_digest": "sha256:" + "f" * 64},
        ):
            ws.send_json(bad)
            rb = ws.receive_json()
            assert rb["type"] == "runtime_ack" and rb["accepted"] is False and rb["code"] == "approval_mismatch", rb
        assert client.get(f"/api/v1/runtime/tasks/{tid}", headers=h).json()["data"]["status"] == "running"
        mism = _audit_actions(tid, ["approval_mismatch"])
        assert len(mism) >= 5

        ok = {**base, "msg_id": "rr_ok", "approval_id": ap_id, "step_id": "step_fix",
              "action_digest": "sha256:" + "f" * 64}
        ws.send_json(ok)
        rok = ws.receive_json()
        assert rok["type"] == "runtime_ack" and rok["accepted"] is True, rok
        assert client.get(f"/api/v1/runtime/tasks/{tid}", headers=h).json()["data"]["status"] == "completed"


def test_fix1_m09_expired_allowed_approval_rejects_completion(env):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id, "过期 allowed 完成")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        grant, ap_id = _pending_approval_task(client, h, dev_id, ws, tid, msg_id="ap_exp_ok")
        lid = grant["lease_id"]
        assert client.post(f"/api/v1/runtime/approvals/{ap_id}/decision",
                           json={"decision": "allow"}, headers=env["ap_h"]).status_code == 200
        _recv_allow_frames(ws)
        with db.conn() as c:
            c.execute("UPDATE runtime_approvals SET expires_at=? WHERE approval_id=?",
                      (store.now_ms() - 1000, ap_id))
        # R-04: allowed expiry is auto-converged by sweeper; device receives expiry + stop signal.
        frames = [ws.receive_json(), ws.receive_json()]
        by_type = {f["type"]: f for f in frames}
        assert set(by_type) == {"runtime_approval_result", "runtime_cancel"}, frames
        assert by_type["runtime_approval_result"]["decision"] == "expired"
        assert by_type["runtime_cancel"]["reason"] == "approval_expired"
        assert "approval_token" not in json.dumps(frames)
        trow = client.get(f"/api/v1/runtime/tasks/{tid}", headers=h).json()["data"]
        assert trow["status"] == "failed" and trow["error_code"] == "approval_expired"
        assert store.get_lease(lid)["state"] == "released"
        with db.conn() as c:
            ap_status = c.execute("SELECT status FROM runtime_approvals WHERE approval_id=?",
                                  (ap_id,)).fetchone()["status"]
            done_n = c.execute("SELECT COUNT(*) AS n FROM runtime_events WHERE task_id=? AND event_type='done'",
                               (tid,)).fetchone()["n"]
        assert ap_status == "expired" and done_n == 1
        assert _audit_actions(tid, ["approval_expired"])
        # late completion after auto-convergence is rejected as task_terminal (no state change)
        ws.send_json({"type": "runtime_result", "msg_id": "rr_exp", "task_id": tid,
                      "worker_id": "browser_use-1", "lease_id": lid, "attempt": 1,
                      "status": "completed", "approval_id": ap_id, "step_id": "step_fix",
                      "action_digest": "sha256:" + "f" * 64, "summary": "过期完成"})
        r = ws.receive_json()
        assert r["type"] == "runtime_ack" and r["accepted"] is False and r["code"] == "task_terminal", r


def test_fix1_m08_approval_expiry_sweeper_persists_and_notifies_device(env):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id, "M-08 审批过期")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        grant, ap_id = _pending_approval_task(client, h, dev_id, ws, tid, msg_id="ap_exp")
        with db.conn() as c:
            c.execute("UPDATE runtime_approvals SET expires_at=? WHERE approval_id=?",
                      (store.now_ms() + 300, ap_id))
        frames = [ws.receive_json(), ws.receive_json()]
        by_type = {f["type"]: f for f in frames}
        assert set(by_type) == {"runtime_approval_result", "runtime_cancel"}, frames
        assert by_type["runtime_approval_result"]["status"] == "expired"
        assert by_type["runtime_approval_result"]["decision"] == "expired"
        assert by_type["runtime_cancel"]["reason"] == "approval_expired"
        assert "approval_token" not in json.dumps(frames)
        with db.conn() as c:
            ap_row = c.execute("SELECT status, version FROM runtime_approvals WHERE approval_id=?", (ap_id,)).fetchone()
            t_row = c.execute("SELECT status, error_code FROM tasks WHERE task_id=?", (tid,)).fetchone()
            done = c.execute("SELECT COUNT(*) AS n FROM runtime_events WHERE task_id=? AND event_type='done'", (tid,)).fetchone()
            lease = c.execute("SELECT state FROM task_leases WHERE lease_id=?", (grant["lease_id"],)).fetchone()
        assert ap_row["status"] == "expired", dict(ap_row)
        assert t_row["status"] == "failed" and t_row["error_code"] == "approval_expired"
        assert done["n"] == 1 and lease["state"] == "released"
        assert _audit_actions(tid, ["approval_expired"])
        # decide after expiry: 409 approval_expired, persisted expired status unchanged
        dec = client.post(f"/api/v1/runtime/approvals/{ap_id}/decision",
                          json={"decision": "allow"}, headers=env["ap_h"])
        assert dec.status_code == 409 and dec.json()["error"]["code"] == "approval_expired"
        with db.conn() as c:
            assert c.execute("SELECT status FROM runtime_approvals WHERE approval_id=?", (ap_id,)).fetchone()["status"] == "expired"


def test_fix1_m12_disable_and_revoke_close_ws_4403_and_converge_tasks(env):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id, "M-12 禁用")
    tid = task["task_id"]
    ws = _ws_connect(client, token)
    ctx = ws.__enter__()
    try:
        ctx.send_json(_hello(dev_id))
        assert ctx.receive_json()["type"] == "hello_ack"
        grant = _lease_acquire(ctx, tid)
        dis = client.post(f"/api/v1/runtime/devices/{dev_id}/disable", json={"reason": "qa_m12"}, headers=h)
        assert dis.status_code == 200, dis.text
        with pytest.raises(Exception) as ei:
            for _ in range(5):
                ctx.receive_json()
        assert getattr(ei.value, "code", None) == 4403, ei.value
    finally:
        try:
            ws.__exit__(None, None, None)
        except Exception:
            pass
    t = client.get(f"/api/v1/runtime/tasks/{tid}", headers=h).json()["data"]
    assert t["status"] == "failed" and t["error_code"] == "device_disabled"
    assert store.get_lease(grant["lease_id"])["state"] == "revoked"
    # old token REST and WS reconnect are rejected
    hb_disabled = client.post(f"/api/v1/runtime/devices/{dev_id}/heartbeat", json={"boot_id": "boot_001"},
                              headers=env["dh"])
    assert hb_disabled.status_code in (401, 403), hb_disabled.text
    with pytest.raises(Exception):
        with _ws_connect(client, token) as ws2:
            ws2.receive_json()
    with db.conn() as c:
        dis_audits = c.execute(
            "SELECT action, result FROM runtime_audit WHERE device_id=? AND action='device_disabled'",
            (dev_id,)).fetchall()
    # R-05: real audit assertion (replaces `or True` always-true assertion)
    assert len(dis_audits) >= 1 and all(a["result"] == "ok" for a in dis_audits), [dict(a) for a in dis_audits]

    # standalone revoke on a fresh device also closes live WS 4403 and fails in-flight task
    dev2, tok2, dh2, _j = _ready_device(client, h, "dev_fix1_revoke")
    t2 = _new_task(client, h, dev2, "M-12 撤销")
    ws = _ws_connect(client, tok2)
    ctx = ws.__enter__()
    try:
        ctx.send_json(_hello(dev2))
        assert ctx.receive_json()["type"] == "hello_ack"
        _lease_acquire(ctx, t2["task_id"])
        rv = client.post(f"/api/v1/runtime/devices/{dev2}/tokens/revoke", headers=h)
        assert rv.status_code == 200
        with pytest.raises(Exception) as ei2:
            for _ in range(5):
                ctx.receive_json()
        assert getattr(ei2.value, "code", None) == 4403, ei2.value
    finally:
        try:
            ws.__exit__(None, None, None)
        except Exception:
            pass
    t2row = client.get(f"/api/v1/runtime/tasks/{t2['task_id']}", headers=h).json()["data"]
    assert t2row["status"] == "failed" and t2row["error_code"] == "device_disabled"


def test_fix1_m13_pending_refresh_jti_rest_rejected_ws_handshake_allowed(env):
    client, h = env["client"], env["h"]
    dev_id, old_token, dh, old_jti = _ready_device(client, h, "dev_fix1_pending_jti")
    ws = _ws_connect(client, old_token)
    ctx = ws.__enter__()
    try:
        ctx.send_json(_hello(dev_id))
        assert ctx.receive_json()["type"] == "hello_ack"
        r = client.post(f"/api/v1/runtime/devices/{dev_id}/tokens/refresh", json={}, headers=h)
        assert r.status_code == 200, r.text
        ref = ctx.receive_json()
        assert ref["type"] == "device_token_refresh"
        new_token, new_jti = ref["token"], ref["jti"]
        # pending new jti is rejected on ordinary REST but old current still works
        r_new = client.post(f"/api/v1/runtime/devices/{dev_id}/heartbeat", json={"boot_id": "boot_001"},
                            headers={"Authorization": f"Bearer {new_token}"})
        assert r_new.status_code == 401 and r_new.json()["error"]["code"] == "token_pending", r_new.text
        r_old = client.post(f"/api/v1/runtime/devices/{dev_id}/heartbeat", json={"boot_id": "boot_001"}, headers=dh)
        assert r_old.status_code == 200, r_old.text
    finally:
        ws.__exit__(None, None, None)
    # new jti is accepted on WS handshake and becomes current
    with _ws_connect(client, new_token) as ws2:
        ws2.send_json(_hello(dev_id))
        assert ws2.receive_json()["type"] == "hello_ack"
        assert store.get_device(dev_id)["current_jti"] == new_jti


def test_fix1_m15_active_signing_key_auto_rotates_before_expiry(env):
    client, h, dev_id, root = env["client"], env["h"], env["dev_id"], env["root"]
    root_pubs = {"root_test_001": root["public_key"]}
    d1 = signing.sync_broker_keys(dev_id)
    b1 = verify_envelope("bundle", d1["bundle"]["envelope"], root_pubs)
    kid1 = b1["keys"][0]["kid"]
    assert b1["bundle_seq"] == 1
    with db.conn() as c:
        row = c.execute("SELECT not_after FROM device_signing_keys WHERE device_id=? AND kid=?", (dev_id, kid1)).fetchone()
    not_after = int(row["not_after"])
    window = int(getattr(config, "BROKER_KEY_REFRESH_WINDOW_S", 3600))
    # still outside refresh window -> no rotation
    d_same = signing.sync_broker_keys(dev_id, now_s=not_after - window - 10)
    assert verify_envelope("bundle", d_same["bundle"]["envelope"], root_pubs)["bundle_seq"] == 1
    # inside window -> auto rotate, new bundle/status issued
    d2 = signing.sync_broker_keys(dev_id, now_s=not_after - window + 1)
    b2 = verify_envelope("bundle", d2["bundle"]["envelope"], root_pubs)
    s2 = verify_envelope("status", d2["status"]["envelope"], root_pubs)
    assert b2["bundle_seq"] == 2 and len(b2["keys"]) == 2
    kid2 = b2["keys"][0]["kid"]
    assert kid2 != kid1 and b2["keys"][0]["status"] == "active"
    assert b2["keys"][1]["kid"] == kid1 and b2["keys"][1]["status"] == "previous"
    assert s2["active_kids"] == [kid2] and s2["bundle_seq"] == 2
    # far past not_after -> bundle still rotated (not expired active kid advertised)
    d3 = signing.sync_broker_keys(dev_id, now_s=not_after + 100000)
    b3 = verify_envelope("bundle", d3["bundle"]["envelope"], root_pubs)
    kid3 = b3["keys"][0]["kid"]
    assert kid3 not in (kid1, kid2) and b3["bundle_seq"] == 3


def test_fix1_p105_offline_allow_outbox_reconnect_exactly_once(env):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id, "P1-05 离线 allow")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        grant, ap_id = _pending_approval_task(client, h, dev_id, ws, tid, msg_id="ap_offline")
    # device offline: allow persists grant frames to device_outbox
    dec = client.post(f"/api/v1/runtime/approvals/{ap_id}/decision",
                      json={"decision": "allow"}, headers=env["ap_h"])
    assert dec.status_code == 200, dec.text
    assert "approval_token" not in dec.text
    pending = store.outbox_list_pending(dev_id, task_id=tid)
    # R-01: first mint creates active key -> matching bundle/status frames precede broker_grant.
    assert [p["frame_type"] for p in pending] == [
        "key_bundle", "key_status", "runtime_approval_result", "approval_resume", "broker_grant"]
    assert "approval_token" not in json.dumps(pending[2]["frame"]) and "approval_token" not in json.dumps(pending[3]["frame"])
    assert pending[4]["frame"].get("approval_token")
    with db.conn() as c:
        raw_rows = c.execute("SELECT payload_json FROM device_outbox WHERE device_id=? AND task_id=?",
                             (dev_id, tid)).fetchall()
    raw = "\n".join(r["payload_json"] for r in raw_rows)
    # R-06: approval_token in SQLite payload_json is AES-GCM ciphertext (enc:v1:), never plaintext JWT.
    assert pending[4]["frame"]["approval_token"] not in raw
    assert "enc:v1:" in raw and raw.count("approval_token") == 1
    assert db.get_task(tid)["status"] == "running"
    # reconnect: hello_ack + resume followups + exactly the 3 persisted frames (token only in broker_grant)
    with _ws_connect(client, token) as ws2:
        ws2.send_json(_hello(dev_id, active_tasks=[
            {"task_id": tid, "worker_id": "browser_use-1", "lease_id": grant["lease_id"], "attempt": 1},
        ]))
        got = {}
        for _ in range(10):
            f = ws2.receive_json()
            if f.get("type") in ("runtime_approval_result", "approval_resume", "broker_grant"):
                got[f["type"]] = f
                if len(got) == 3:
                    break
        assert set(got) == {"runtime_approval_result", "approval_resume", "broker_grant"}, got.keys()
        assert "approval_token" not in json.dumps(got["runtime_approval_result"])
        assert "approval_token" not in json.dumps(got["approval_resume"])
        assert got["broker_grant"].get("approval_token")
        # ack outbox frames (optional client ack)
        ws2.send_json({"type": "device_outbox_ack", "msg_id": "ack_ob",
                       "msg_ids": [got["broker_grant"]["msg_id"]]})
        ws2.send_json({"type": "heartbeat", "msg_id": "hb_after_ob", "boot_id": "boot_001"})
        for _ in range(5):
            f = ws2.receive_json()
            if f.get("type") == "heartbeat_ack":
                break
    assert store.outbox_list_pending(dev_id, task_id=tid) == []
    with db.conn() as c:
        rows = c.execute("SELECT delivered_at, ack_at FROM device_outbox WHERE device_id=? AND task_id=?",
                         (dev_id, tid)).fetchall()
    assert len(rows) == 5 and all(r["delivered_at"] for r in rows)
    assert sum(1 for r in rows if r["ack_at"]) == 1


def test_fix1_p106_self_approval_policy_matrix(env):
    client = env["client"]
    tadmin_token = _make_user("u_tadmin", role="tenant_admin")
    platform_token = _make_user("u_platform", tenant="platform", role="platform_admin")
    tadmin_h = {"Authorization": f"Bearer {tadmin_token}"}
    platform_h = {"Authorization": f"Bearer {platform_token}"}
    # tenant-admin-owned device
    reg = client.post("/api/v1/runtime/devices/register", json={
        "display_name": "管理员 PC", "mode": "local", "provider": "device_local", "os": "windows",
        "capabilities": ["observe", "request_action", "finish"],
        "capability_details": {"browser": "chrome", "native_apps": []},
        "protocol_epoch": 1, "boot_id": "boot_admin_1", "agent_version": "1.0.12",
    }, headers=tadmin_h)
    assert reg.status_code == 200, reg.text
    dev_a = reg.json()["data"]["device"]["device_id"]
    tok_a = reg.json()["data"]["device_token"]
    dha = {"Authorization": f"Bearer {tok_a}"}
    assert client.post(f"/api/v1/runtime/devices/{dev_a}/approve", headers=tadmin_h).status_code == 200
    assert client.post(f"/api/v1/runtime/devices/{dev_a}/heartbeat", json={"boot_id": "boot_admin_1"}, headers=dha).status_code == 200

    def make_task(owner_h, device_id, policy=None, risk="high"):
        body = {"device_id": device_id, "instruction": "自批矩阵", "runtime": "resident",
                "provider": "device_local"}
        if policy is not None:
            body["policy"] = policy
        r = client.post("/api/v1/runtime/tasks", json=body, headers=owner_h)
        assert r.status_code == 200, r.text
        return r.json()["data"]["task_id"]

    with _ws_connect(client, tok_a) as ws:
        ws.send_json(_hello(dev_a, boot_id="boot_admin_1"))
        assert ws.receive_json()["type"] == "hello_ack"
        # default policy never: tenant_admin self high -> 403 + audit
        tid = make_task(tadmin_h, dev_a, risk="high")
        g, ap_id = _pending_approval_task(client, tadmin_h, dev_a, ws, tid, msg_id="ap_self_1")
        r = client.post(f"/api/v1/runtime/approvals/{ap_id}/decision", json={"decision": "allow"}, headers=tadmin_h)
        assert r.status_code == 403 and r.json()["error"]["code"] == "approval_self_not_allowed"
        assert _audit_actions(tid, ["approval_self_rejected"])
        # set admin_high
        p = client.put("/api/v1/admin/runtime/tenants/repaceclaw/approval-policy",
                       json={"self_approval_mode": "admin_high", "confirm": True, "reason": "matrix"},
                       headers=tadmin_h)
        assert p.status_code == 200, p.text
        # admin_high but task policy allow_self_approval missing -> still 403
        tid2 = make_task(tadmin_h, dev_a, risk="high")
        g2, ap2 = _pending_approval_task(client, tadmin_h, dev_a, ws, tid2, msg_id="ap_self_2")
        r2 = client.post(f"/api/v1/runtime/approvals/{ap2}/decision", json={"decision": "allow"}, headers=tadmin_h)
        assert r2.status_code == 403 and r2.json()["error"]["code"] == "approval_self_not_allowed"
        # admin_high + task policy allow_self_approval + high -> allowed (self)
        tid3 = make_task(tadmin_h, dev_a, policy={"allow_self_approval": True}, risk="high")
        g3, ap3 = _pending_approval_task(client, tadmin_h, dev_a, ws, tid3, msg_id="ap_self_3")
        r3 = client.post(f"/api/v1/runtime/approvals/{ap3}/decision", json={"decision": "allow"}, headers=tadmin_h)
        assert r3.status_code == 200, r3.text
        _recv_allow_frames(ws)
        # critical still denied under admin_high
        tid4 = make_task(tadmin_h, dev_a, policy={"allow_self_approval": True}, risk="critical")
        g4, ap4 = _pending_approval_task(client, tadmin_h, dev_a, ws, tid4, msg_id="ap_self_4", risk="critical")
        r4 = client.post(f"/api/v1/runtime/approvals/{ap4}/decision", json={"decision": "allow"}, headers=tadmin_h)
        assert r4.status_code == 403 and r4.json()["error"]["code"] == "approval_self_not_allowed"

    # platform_admin switches its tenant policy to admin_all; critical self allowed with policy flag
    p2 = client.put("/api/v1/admin/runtime/tenants/platform/approval-policy",
                    json={"self_approval_mode": "admin_all", "confirm": True, "reason": "matrix all"},
                    headers=platform_h)
    assert p2.status_code == 200, p2.text
    tid5 = make_task(platform_h, env["dev_id"], policy={"allow_self_approval": True}, risk="critical")
    with _ws_connect(client, env["token"]) as ws5:
        ws5.send_json(_hello(env["dev_id"]))
        assert ws5.receive_json()["type"] == "hello_ack"
        g5, ap5 = _pending_approval_task(client, platform_h, env["dev_id"], ws5, tid5, msg_id="ap_self_5", risk="critical")
        r5 = client.post(f"/api/v1/runtime/approvals/{ap5}/decision", json={"decision": "allow"}, headers=platform_h)
        assert r5.status_code == 200, r5.text
        _recv_allow_frames(ws5)
    # member owner self still denied even under admin_all
    hb = client.post(f"/api/v1/runtime/devices/{env['dev_id']}/heartbeat",
                     json={"boot_id": "boot_001"}, headers=env["dh"])
    assert hb.status_code == 200, hb.text
    tid6 = make_task(env["h"], env["dev_id"], policy={"allow_self_approval": True}, risk="low")
    with _ws_connect(client, env["token"]) as ws6:
        ws6.send_json(_hello(env["dev_id"]))
        assert ws6.receive_json()["type"] == "hello_ack"
        g6, ap6 = _pending_approval_task(client, env["h"], env["dev_id"], ws6, tid6, msg_id="ap_self_6", risk="low")
        r6 = client.post(f"/api/v1/runtime/approvals/{ap6}/decision", json={"decision": "allow"}, headers=env["h"])
        assert r6.status_code == 403 and r6.json()["error"]["code"] == "approval_self_not_allowed"


def test_fix1_p204_key_protector_binding_and_fail_closed(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "APPROVAL_KEY_PROTECTOR", "")
    with pytest.raises(key_protection.KeyProtectorUnavailable):
        key_protection.get_approval_key_protector()
    prot = key_protection.LocalFileKeyProtector(str(tmp_path))
    w = prot.protect("dev_a", "kid_1", b"1" * 32)
    assert prot.unprotect("dev_a", "kid_1", w) == b"1" * 32
    with pytest.raises(key_protection.KeyProtectorUnavailable):
        prot.unprotect("dev_b", "kid_1", w)
    with pytest.raises(key_protection.KeyProtectorUnavailable):
        prot.unprotect("dev_a", "kid_2", w)


def test_fix1_p204_key_protector_fail_closed_maps_503_and_audits(env, monkeypatch):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id, "P2-04 保护器 fail-closed")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        grant, ap_id = _pending_approval_task(client, h, dev_id, ws, tid, msg_id="ap_key_unavail")
        monkeypatch.setattr(config, "APPROVAL_KEY_PROTECTOR", "")
        dec = client.post(f"/api/v1/runtime/approvals/{ap_id}/decision",
                          json={"decision": "allow"}, headers=env["ap_h"])
        assert dec.status_code == 503, dec.text
        assert dec.json()["error"]["code"] == "approval_key_unavailable"
        with db.conn() as c:
            ap_row = c.execute("SELECT status FROM runtime_approvals WHERE approval_id=?", (ap_id,)).fetchone()
            t_row = c.execute("SELECT status FROM tasks WHERE task_id=?", (tid,)).fetchone()
            aud = c.execute("SELECT COUNT(*) AS n FROM runtime_audit WHERE approval_id=? AND action='approval_key_unavailable'",
                            (ap_id,)).fetchone()
        assert ap_row["status"] == "pending" and t_row["status"] == "waiting_approval"
        assert aud["n"] == 1


# ---------------- Fix2 regression tests (QA R-01..R-08 / P2-03/05/06/07) ----------------

def test_fix2_r01_mint_before_sync_rotation_issues_matching_bundle_and_status(env):
    client, h, dev_id, token, root = (
        env["client"], env["h"], env["dev_id"], env["token"], env["root"])
    root_pubs = {"root_test_001": root["public_key"]}
    task = _new_task(client, h, dev_id, "R-01 mint 先轮换")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        grant, ap_id = _pending_approval_task(client, h, dev_id, ws, tid, msg_id="ap_r01")
        # establish kid1 bundle_seq=1, then move active kid into refresh window
        d1 = signing.sync_broker_keys(dev_id)
        b1 = verify_envelope("bundle", d1["bundle"]["envelope"], root_pubs)
        kid1 = b1["keys"][0]["kid"]
        assert b1["bundle_seq"] == 1
        window = int(getattr(config, "BROKER_KEY_REFRESH_WINDOW_S", 3600))
        now_s = int(time.time())
        with db.conn() as c:
            c.execute("UPDATE device_signing_keys SET not_after=? WHERE device_id=? AND kid=?",
                      (now_s + window - 5, dev_id, kid1))
        dec = client.post(f"/api/v1/runtime/approvals/{ap_id}/decision",
                          json={"decision": "allow"}, headers=env["ap_h"])
        assert dec.status_code == 200, dec.text
        frames = _recv_allow_frames(ws)
        types = [f["type"] for f in frames]
        assert types.index("key_bundle") < types.index("broker_grant"), types
        assert types.index("key_status") < types.index("broker_grant"), types
        bg = next(f for f in frames if f["type"] == "broker_grant")
        tok = bg["approval_token"]
        h_b64, p_b64, s_b64 = tok.split(".")
        token_kid = json.loads(b64url_decode(h_b64).decode("utf-8"))["kid"]
        assert token_kid != kid1
        kb = next(f for f in frames if f["type"] == "key_bundle")
        ks = next(f for f in frames if f["type"] == "key_status")
        b2 = verify_envelope("bundle", kb["envelope"], root_pubs)
        s2 = verify_envelope("status", ks["envelope"], root_pubs)
        bundle_kids = [k["kid"] for k in b2["keys"]]
        assert b2["bundle_seq"] == 2 and token_kid in bundle_kids
        assert s2["bundle_seq"] == 2 and token_kid in s2["active_kids"]
        # Broker verifies the grant token using the bundle entry for token_kid.
        key_entry = next(k for k in b2["keys"] if k["kid"] == token_kid)
        pub = Ed25519PublicKey.from_public_bytes(b64url_decode(key_entry["approval_pub"]))
        pub.verify(b64url_decode(s_b64), (h_b64 + "." + p_b64).encode("ascii"))
        # persisted latest bundle/status also contain the new kid (not just wire frames)
        latest = signing.get_latest_broker_key_bundle(dev_id)
        b_latest = verify_envelope("bundle", latest["envelope"], root_pubs)
        assert token_kid in [k["kid"] for k in b_latest["keys"]]
        assert latest["bundle_seq"] == 2


def test_fix2_r02_outbox_take_without_send_remains_pending_and_resends(env):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id, "R-02 取走未发断连重发")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        grant, ap_id = _pending_approval_task(client, h, dev_id, ws, tid, msg_id="ap_r02")
    dec = client.post(f"/api/v1/runtime/approvals/{ap_id}/decision",
                      json={"decision": "allow"}, headers=env["ap_h"])
    assert dec.status_code == 200, dec.text
    pending_before = store.outbox_list_pending(dev_id, task_id=tid)
    assert len(pending_before) == 5
    # "take" frames while device is offline / before send: delivery MUST NOT be marked.
    taken = store.outbox_take_frames(dev_id, task_id=tid)
    assert len(taken) == 5
    assert len(store.outbox_list_pending(dev_id, task_id=tid)) == 5
    assert ws_mod.push_outbox_for_task(dev_id, tid) is False
    assert len(store.outbox_list_pending(dev_id, task_id=tid)) == 5
    # reconnect must resend all frames (取走后断连必须重发)
    with _ws_connect(client, token) as ws2:
        ws2.send_json(_hello(dev_id, active_tasks=[
            {"task_id": tid, "worker_id": "browser_use-1", "lease_id": grant["lease_id"], "attempt": 1},
        ]))
        got_types = []
        for _ in range(12):
            f = ws2.receive_json()
            got_types.append(f["type"])
            if f["type"] == "broker_grant":
                break
        assert got_types.count("broker_grant") == 1
        assert {"approval_resume", "broker_grant", "key_bundle", "key_status"}.issubset(set(got_types))
    assert store.outbox_list_pending(dev_id, task_id=tid) == []
    # ack-only path also counts as delivered even if no send timestamp existed
    with db.conn() as c:
        c.execute("UPDATE device_outbox SET delivered_at=NULL, ack_at=NULL WHERE device_id=? AND task_id=?",
                  (dev_id, tid))
    mids = [r["msg_id"] for r in store.outbox_list_pending(dev_id, task_id=tid)]
    assert len(mids) == 5
    store.outbox_ack(dev_id, mids[:1])
    assert len(store.outbox_list_pending(dev_id, task_id=tid)) == 4


def test_fix2_r05_step_completion_pending_guard_and_wrong_lease_audit(env):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id, "R-05 步骤完成 pending guard")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        grant, ap_id = _pending_approval_task(client, h, dev_id, ws, tid, msg_id="ap_r05")
        lid = grant["lease_id"]
        # non-done step completion event while approval pending -> rejected + audited
        ws.send_json({"type": "runtime_event", "msg_id": "ev_step_done", "task_id": tid,
                      "worker_id": "browser_use-1", "lease_id": lid, "attempt": 1, "report_seq": 1,
                      "event_type": "agent_step", "event_id": f"{tid}:browser_use-1:1:1",
                      "payload": {"status": "completed", "step_id": "step_fix",
                                  "action_digest": "sha256:" + "f" * 64}})
        r = ws.receive_json()
        assert r["type"] == "runtime_event_ack" and r["code"] == "approval_pending", r
        assert client.get(f"/api/v1/runtime/tasks/{tid}", headers=h).json()["data"]["status"] == "waiting_approval"
        assert len(_audit_actions(tid, ["approval_bypass_rejected"])) >= 1
        with db.conn() as c:
            evs = c.execute("SELECT COUNT(*) AS n FROM runtime_events WHERE task_id=?"
                            " AND event_type NOT IN ('approval_required')", (tid,)).fetchone()["n"]
        assert evs == 0
        # wrong lease on completion -> lease_mismatch error code + approval_mismatch audit (R-05b)
        ws.send_json({"type": "runtime_result", "msg_id": "rr_wrong_lease", "task_id": tid,
                      "worker_id": "browser_use-1", "lease_id": "lease_not_mine", "attempt": 1,
                      "status": "completed"})
        rr = ws.receive_json()
        assert rr["type"] == "runtime_ack" and rr["code"] == "lease_mismatch", rr
        mismatch = _audit_actions(tid, ["approval_mismatch"])
        assert any("lease_not_found" in (a["detail_json"] or "") for a in mismatch), mismatch


def test_fix2_p206_audit_fields_and_runtime_status_protocol_epoch(env):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id, "P2-06 审计字段")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        grant, ap_id = _pending_approval_task(client, h, dev_id, ws, tid, msg_id="ap_p206")
        dec = client.post(f"/api/v1/runtime/approvals/{ap_id}/decision",
                          json={"decision": "allow"}, headers=env["ap_h"])
        assert dec.status_code == 200, dec.text
        _recv_allow_frames(ws)
        ws.send_json({"type": "runtime_result", "msg_id": "rr_p206", "task_id": tid,
                      "worker_id": "browser_use-1", "lease_id": grant["lease_id"], "attempt": 1,
                      "status": "completed", "approval_id": ap_id, "step_id": "step_fix",
                      "action_digest": "sha256:" + "f" * 64, "summary": "done p206"})
        assert ws.receive_json()["accepted"] is True
        with db.conn() as c:
            rows = {r["action"]: dict(r) for r in c.execute(
                "SELECT * FROM runtime_audit WHERE task_id=? AND action IN"
                " ('approval_requested','approval_decided','runtime_result_accepted')", (tid,)).fetchall()}
        assert set(rows) == {"approval_requested", "approval_decided", "runtime_result_accepted"}
        for action, row in rows.items():
            assert row["tenant_id"] == "repaceclaw", (action, row)
            assert row["dept_id"], (action, row)
        assert rows["approval_requested"]["action_digest"] == "sha256:" + "f" * 64
        assert rows["approval_decided"]["action_digest"] == "sha256:" + "f" * 64
        assert rows["approval_decided"]["ip"], rows["approval_decided"]
        assert rows["runtime_result_accepted"]["action_digest"] == "sha256:" + "f" * 64
        assert rows["runtime_result_accepted"]["approval_id"] == ap_id
        assert rows["runtime_result_accepted"]["step_id"] == "step_fix"
    # P2-05/P2-06: decision idempotency + audit uniqueness
    with db.conn() as c:
        n_dec_audit = c.execute(
            "SELECT COUNT(*) AS n FROM runtime_audit WHERE approval_id=? AND action='approval_decided'",
            (ap_id,)).fetchone()["n"]
        n_tokens = c.execute("SELECT COUNT(*) AS n FROM approval_tokens WHERE approval_id=?",
                             (ap_id,)).fetchone()["n"]
    assert n_dec_audit == 1 and n_tokens == 1
    st = client.get("/api/v1/runtime/status", headers=h).json()["data"]
    assert st["protocol_epoch"] >= 2 and st["protocol_epoch"] != 1  # P2-07: not hard-coded
    assert st["protocol_version"] == 2 and st["server_executor_hard_disabled"] is True
    assert st["server_executor_enabled"] is False and st["deploy_switch_default"] == "off"


def test_fix2_r06_outbox_expired_cleanup_sweeper(env):
    client, h, dev_id, token = env["client"], env["h"], env["dev_id"], env["token"]
    task = _new_task(client, h, dev_id, "R-06 outbox 清理")
    tid = task["task_id"]
    with _ws_connect(client, token) as ws:
        ws.send_json(_hello(dev_id))
        assert ws.receive_json()["type"] == "hello_ack"
        _pending_approval_task(client, h, dev_id, ws, tid, msg_id="ap_r06")
    with db.conn() as c:
        c.execute("INSERT INTO device_outbox(msg_id, device_id, task_id, frame_type, payload_json,"
                  " created_at, expires_at) VALUES(?,?,?,?,?,?,?)",
                  ("ob_expired_fix2", dev_id, tid, "broker_grant",
                   json.dumps({"approval_token": "enc:v1:dummy"}), "2020-01-01T00:00:00Z",
                   "2020-01-01T00:00:01Z"))
    with db.conn() as c:
        n = c.execute("SELECT COUNT(*) AS n FROM device_outbox WHERE msg_id='ob_expired_fix2'").fetchone()["n"]
    assert n == 1
    removed = store.outbox_cleanup_expired()
    assert removed >= 1
    with db.conn() as c:
        n2 = c.execute("SELECT COUNT(*) AS n FROM device_outbox WHERE msg_id='ob_expired_fix2'").fetchone()["n"]
    assert n2 == 0
    # sweep_leases also invokes outbox cleanup
    with db.conn() as c:
        c.execute("INSERT INTO device_outbox(msg_id, device_id, task_id, frame_type, payload_json,"
                  " created_at, expires_at) VALUES(?,?,?,?,?,?,?)",
                  ("ob_expired_fix2b", dev_id, tid, "broker_grant",
                   json.dumps({"approval_token": "enc:v1:dummy"}), "2020-01-01T00:00:00Z",
                   "2020-01-01T00:00:01Z"))
    store.sweep_leases()
    with db.conn() as c:
        n3 = c.execute("SELECT COUNT(*) AS n FROM device_outbox WHERE msg_id='ob_expired_fix2b'").fetchone()["n"]
    assert n3 == 0


@pytest.mark.skipif(os.name != "nt", reason="Windows-only DPAPI/NTFS ACL real test")
def test_fix2_r07_windows_dpapi_and_ntfs_acl_real(env):
    # DPAPI real call: ciphertext != plaintext, unprotect round-trip, cross-device/kid rejected
    prot = key_protection.DpapiKeyProtector()
    seed = bytes(range(32))
    wrapped = prot.protect("dev_dpapi", "kid_dpapi_1", seed)
    assert wrapped.startswith("dpapi1:")
    assert seed.hex() not in wrapped
    assert prot.unprotect("dev_dpapi", "kid_dpapi_1", wrapped) == seed
    with pytest.raises(key_protection.KeyProtectorUnavailable):
        prot.unprotect("other_dev", "kid_dpapi_1", wrapped)
    with pytest.raises(key_protection.KeyProtectorUnavailable):
        prot.unprotect("dev_dpapi", "kid_other", wrapped)
    # NTFS ACL real check via icacls: only current user, no inherited broad principals
    base = env["tmp_path"] / "acl_check"
    lp = key_protection.LocalFileKeyProtector(base)
    lp.protect("dev_acl", "kid_acl_1", seed)
    for p in (base, base / "dev_acl", base / "dev_acl" / "kid_acl_1.key"):
        out = subprocess.run(["icacls", str(p)], capture_output=True, text=True, check=True).stdout
        assert os.environ.get("USERNAME", "").lower() in out.lower(), out
        for broad in ("Everyone", "BUILTIN\\Users", "Authenticated Users"):
            assert broad.lower() not in out.lower(), (p, broad, out)
        # inheritance removed: no "(I)" inherited ACE markers in icacls output
        assert "(I)" not in out, (p, out)


def test_fix2_r07_broker_keys_503_mapping_for_sync_and_rotate(env, monkeypatch):
    client, h = env["client"], env["h"]
    dev2, tok2, dh2, _j = _ready_device(client, h, "dev_fix2_broker_key_503")
    with _ws_connect(client, tok2) as ws:
        ws.send_json(_hello(dev2))
        assert ws.receive_json()["type"] == "hello_ack"
        monkeypatch.setattr(config, "APPROVAL_KEY_PROTECTOR", "")
        for op in ("sync", "rotate"):
            r = client.post(f"/api/v1/runtime/devices/{dev2}/broker-keys/{op}", json={}, headers=h)
            assert r.status_code == 503, r.text
            assert r.json()["error"]["code"] == "key_bundle_unavailable", r.text
    # decision path still maps to approval_key_unavailable 503 (checked in fix1 test)
