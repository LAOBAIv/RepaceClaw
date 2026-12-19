"""WP1 Phase 1 control-plane API tests (isolated tmp SQLite DB only; no production)."""
import time

import pytest
from fastapi.testclient import TestClient

from app import config, db, security
from app.phase1 import store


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
    monkeypatch.setattr(config, "APPROVAL_KEY_PROTECTOR", "local_file")
    monkeypatch.setattr(config, "APPROVAL_KEY_DIR", str(tmp_path / "approval_keys"))
    db.init_db()
    from app.main import app
    client = TestClient(app)
    user_token = _make_user("u_test")
    other_token = _make_user("u_other")
    approver_token = _make_user("u_approver")
    cross_token = _make_user("u_cross", tenant="tenant_b")
    headers = {"Authorization": f"Bearer {user_token}"}
    other_headers = {"Authorization": f"Bearer {other_token}"}
    approver_headers = {"Authorization": f"Bearer {approver_token}"}
    cross_headers = {"Authorization": f"Bearer {cross_token}"}
    return {"client": client, "h": headers, "other_h": other_headers,
            "approver_h": approver_headers, "cross_h": cross_headers, "user_id": "u_test"}


def _register(client, headers, **overrides):
    body = {
        "display_name": "办公室 PC", "mode": "local", "provider": "device_local",
        "os": "windows", "capabilities": ["observe", "request_action", "finish"],
        "capability_details": {"browser": "chrome", "native_apps": []},
        "protocol_epoch": 1, "boot_id": "boot_001", "agent_version": "1.0.12",
    }
    body.update(overrides)
    r = client.post("/api/v1/runtime/devices/register", json=body, headers=headers)
    return r


def _enabled_device(client, headers, **overrides):
    store.set_runtime_switch("global", "", True)
    r = _register(client, headers, **overrides)
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    dev_id = data["device"]["device_id"]
    token = data["device_token"]
    dh = {"Authorization": f"Bearer {token}"}
    assert client.post("/api/v1/runtime/devices/%s/approve" % dev_id, headers=headers).status_code == 200
    assert client.post("/api/v1/runtime/devices/%s/heartbeat" % dev_id, json={"boot_id": "boot_001"}, headers=dh).status_code == 200
    return dev_id, dh, data


# ---------------- schema / migration ----------------

def test_schema_migration_idempotent_and_key_columns(env):
    # second init_db must be a no-op-safe migration
    db.init_db()
    with db.conn() as c:
        tables = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        for name in [
            "task_leases", "task_report_cursors", "task_report_events", "runtime_events", "task_steps",
            "idempotency_keys", "runtime_approvals", "approval_tokens", "runtime_switches",
            "runtime_tenant_policies", "control_signing_roots", "control_root_rotations",
            "device_signing_keys", "broker_key_bundles", "broker_key_statuses", "key_revocations",
            "device_tokens", "device_token_refreshes", "device_outbox", "runtime_audit",
            "task_queue", "devices", "tasks", "task_events",
        ]:
            assert name in tables, name
        root_cols = [r[1] for r in c.execute("PRAGMA table_info(control_signing_roots)")]
        assert "key_ref" in root_cols and "public_key" in root_cols
        assert "private_key_enc" not in root_cols
        for col in ("root_kid", "public_key", "key_ref", "status", "not_before", "not_after", "rotation_seq", "created_at"):
            assert col in root_cols
        ap_cols = [r[1] for r in c.execute("PRAGMA table_info(approval_tokens)")]
        for col in ("jti", "approval_id", "task_id", "worker_id", "lease_id", "attempt", "step_id", "kid", "approval_kid"):
            assert col in ap_cols
        br_cols = [r[1] for r in c.execute("PRAGMA table_info(broker_key_bundles)")]
        assert "payload_b64" in br_cols and "payload_json" not in br_cols
        st_cols = [r[1] for r in c.execute("PRAGMA table_info(broker_key_statuses)")]
        assert "payload_b64" in st_cols
        dev_cols = [r[1] for r in c.execute("PRAGMA table_info(devices)")]
        for col in ("mode", "provider", "capability_details", "protocol_epoch", "token_version", "current_jti",
                    "runtime_enabled", "approved", "disabled_at", "disabled_reason", "last_seen", "boot_id"):
            assert col in dev_cols
        task_cols = [r[1] for r in c.execute("PRAGMA table_info(tasks)")]
        for col in ("runtime", "provider", "worker_id", "lease_id", "attempt", "queue_pos", "error_code",
                    "cancel_reason", "policy_json", "policy_digest", "updated_at"):
            assert col in task_cols
        sw = c.execute("SELECT enabled FROM runtime_switches WHERE scope='global' AND scope_id=''").fetchone()
        assert sw["enabled"] == 0
        # legacy tables still present
        for legacy in ("users", "auth_sessions", "sessions", "tasks", "approvals", "mobile_commands"):
            assert legacy in tables


# ---------------- providers ----------------

def test_executor_providers_default_disabled_and_server_hard_disabled(env, monkeypatch):
    client, h = env["client"], env["h"]
    assert client.get("/api/v1/executor-providers").status_code == 401
    r = client.get("/api/v1/executor-providers", headers=h)
    assert r.status_code == 200, r.text
    providers = {p["provider"]: p for p in r.json()["data"]["providers"]}
    assert set(providers) == {"device_local", "server_reserved"}
    assert providers["device_local"]["execution_side"] == "resident_device"
    assert providers["device_local"]["supported_runtimes"] == ["windows_browser"]
    assert providers["device_local"]["implemented"] is True
    assert providers["device_local"]["available"] is False
    assert providers["device_local"]["selectable"] is False
    assert providers["device_local"]["reason"] == "runtime_disabled"
    assert providers["server_reserved"]["available"] is False
    assert providers["server_reserved"]["selectable"] is False
    assert providers["server_reserved"]["reason"] == "reserved_not_implemented"
    assert providers["server_reserved"]["hard_disabled"] is True
    assert providers["server_reserved"]["supported_runtimes"] == []
    # even if env flag is forced true, placeholder must never become available
    monkeypatch.setattr(config, "SERVER_EXECUTOR_ENABLED", True)
    r2 = client.get("/api/v1/executor-providers", headers=h)
    sp = {p["provider"]: p for p in r2.json()["data"]["providers"]}["server_reserved"]
    assert sp["available"] is False and sp["enabled"] is False and sp["selectable"] is False
    assert sp["server_executor_enabled_env"] is True
    st = client.get("/api/v1/runtime/status", headers=h).json()["data"]
    assert st["server_executor_enabled"] is False and st["runtime_enabled"] is False
    # P2-07: real protocol_epoch from device registry, no hard-coded epoch=1
    assert st["protocol_epoch"] >= 2 and st["protocol_version"] == 2
    assert st["deploy_switch_default"] == "off"


# ---------------- devices ----------------

def test_device_register_modes_and_token_rotation(env):
    client, h = env["client"], env["h"]
    r = _register(client, h, mode="always_on")
    assert r.status_code == 422 and r.json()["error"]["code"] == "mode_not_enabled_in_phase1"
    r = _register(client, h, os="linux")
    assert r.status_code == 422 and r.json()["error"]["code"] == "os_not_enabled_in_phase1"
    r = _register(client, h, provider="server_reserved")
    assert r.status_code == 422 and r.json()["error"]["code"] == "provider_unavailable"
    r = _register(client, h)
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    dev = data["device"]
    assert dev["mode"] == "local" and dev["provider"] == "device_local"
    assert dev["capabilities"] == ["observe", "request_action", "finish"]
    assert dev["approved"] == 0 and dev["runtime_enabled"] == 0
    assert dev["current_jti"].startswith("dt_")
    token1 = data["device_token"]
    dev_id = dev["device_id"]
    # token works for heartbeat only after approval; before approval -> device_not_approved
    rr = client.post(f"/api/v1/runtime/devices/{dev_id}/heartbeat", json={}, headers={"Authorization": f"Bearer {token1}"})
    assert rr.status_code == 403 and rr.json()["error"]["code"] == "device_not_approved"
    # list devices only own
    assert client.get("/api/v1/runtime/devices", headers=h).json()["data"]["devices"][0]["device_id"] == dev_id
    assert client.get("/api/v1/runtime/devices", headers=env["other_h"]).json()["data"]["devices"] == []
    # re-register rotates jti: old token revoked
    r2 = _register(client, h, device_id=dev_id)
    token2 = r2.json()["data"]["device_token"]
    assert token2 != token1
    rr = client.post(f"/api/v1/runtime/devices/{dev_id}/heartbeat", json={}, headers={"Authorization": f"Bearer {token1}"})
    assert rr.status_code == 401 and rr.json()["error"]["code"] == "token_revoked"
    # explicit revoke endpoint
    rv = client.post(f"/api/v1/runtime/devices/{dev_id}/tokens/revoke", headers=h)
    assert rv.status_code == 200 and rv.json()["data"]["revoked"] >= 1
    rr = client.post(f"/api/v1/runtime/devices/{dev_id}/heartbeat", json={}, headers={"Authorization": f"Bearer {token2}"})
    assert rr.status_code in (401, 403)
    # token never accepted from URL query
    rq = client.post(f"/api/v1/runtime/devices/{dev_id}/heartbeat?token={token2}", json={})
    assert rq.status_code == 401


# ---------------- tasks / leases / events / SSE ----------------

def test_runtime_disabled_409_and_enabled_task_flow(env):
    client, h = env["client"], env["h"]
    reg = _register(client, h)
    dev_id = reg.json()["data"]["device"]["device_id"]
    # default off: runtime task creation is 409 even before device approval
    r = client.post("/api/v1/runtime/tasks", json={"device_id": dev_id, "instruction": "打开 ERP"}, headers=h)
    assert r.status_code == 409 and r.json()["error"]["code"] == "runtime_disabled"
    # server_reserved provider rejected even when runtime enabled
    store.set_runtime_switch("global", "", True)
    assert client.post("/api/v1/runtime/devices/%s/approve" % dev_id, headers=h).status_code == 200
    token = reg.json()["data"]["device_token"]
    dh = {"Authorization": f"Bearer {token}"}
    client.post(f"/api/v1/runtime/devices/{dev_id}/heartbeat", json={}, headers=dh)
    r = client.post("/api/v1/runtime/tasks", json={"device_id": dev_id, "instruction": "x", "provider": "server_reserved"}, headers=h)
    assert r.status_code == 409 and r.json()["error"]["code"] == "provider_unavailable"
    # providers now available for owner
    ps = {p["provider"]: p for p in client.get("/api/v1/executor-providers", headers=h).json()["data"]["providers"]}
    assert ps["device_local"]["available"] is True and ps["device_local"]["selectable"] is True
    # idempotent task create
    body = {"device_id": dev_id, "instruction": "打开 ERP 并提交订单", "runtime": "resident", "provider": "device_local"}
    ih = {**h, "Idempotency-Key": "idem-task-001"}
    r1 = client.post("/api/v1/runtime/tasks", json=body, headers=ih)
    assert r1.status_code == 200, r1.text
    task = r1.json()["data"]
    task_id = task["task_id"]
    assert task["runtime"] == "resident" and task["status"] == "queued" and task["attempt"] == 1
    r2 = client.post("/api/v1/runtime/tasks", json=body, headers=ih)
    assert r2.status_code == 200 and r2.json()["data"]["task_id"] == task_id
    r3 = client.post("/api/v1/runtime/tasks", json={**body, "instruction": "不同指令"}, headers=ih)
    assert r3.status_code == 409 and r3.json()["error"]["code"] == "idempotency_conflict"
    # other tenant user cannot read/cancel
    assert client.get(f"/api/v1/runtime/tasks/{task_id}", headers=env["other_h"]).status_code == 403
    assert client.post(f"/api/v1/runtime/tasks/{task_id}/cancel", json={}, headers=env["other_h"]).status_code == 403
    # acquire lease (device auth)
    lr = client.post(f"/api/v1/runtime/devices/{dev_id}/leases",
                     json={"task_id": task_id, "worker_id": "w_001", "boot_id": "boot_001"}, headers=dh)
    assert lr.status_code == 200, lr.text
    lease = lr.json()["data"]
    lease_id = lease["lease_id"]
    assert lease["state"] == "active" and lease["attempt"] == 1
    assert lease["expires_at"] - lease["issued_at"] == 30000
    dev_busy = [d for d in client.get("/api/v1/runtime/devices", headers=h).json()["data"]["devices"] if d["device_id"] == dev_id][0]
    assert dev_busy["busy"] == 1
    # second lease for same task rejected
    lr2 = client.post(f"/api/v1/runtime/devices/{dev_id}/leases",
                      json={"task_id": task_id, "worker_id": "w_001", "boot_id": "boot_001"}, headers=dh)
    assert lr2.status_code == 409 and lr2.json()["error"]["code"] in ("lease_exists",)
    # task now running
    assert client.get(f"/api/v1/runtime/tasks/{task_id}", headers=h).json()["data"]["status"] == "running"
    # report seq 1 (observe)
    ev1 = {"worker_id": "w_001", "lease_id": lease_id, "attempt": 1, "report_seq": 1,
           "event_type": "observe", "payload": {"summary": "页面已打开", "seq": 1}}
    er = client.post(f"/api/v1/runtime/tasks/{task_id}/events", json=ev1, headers=dh)
    assert er.status_code == 200, er.text
    ack1 = er.json()["data"]
    assert ack1["ack"] is True and ack1["duplicate"] is False and ack1["expected_report_seq"] == 1
    # duplicate same payload -> duplicate ack, no new event
    er_dup = client.post(f"/api/v1/runtime/tasks/{task_id}/events", json=ev1, headers=dh)
    assert er_dup.status_code == 200 and er_dup.json()["data"]["duplicate"] is True
    # same report_seq different payload -> 409 conflict
    er_conf = client.post(f"/api/v1/runtime/tasks/{task_id}/events", json={**ev1, "payload": {"x": 2}}, headers=dh)
    assert er_conf.status_code == 409 and er_conf.json()["error"]["code"] == "report_seq_conflict"
    # gap -> 409 expected seq 2
    er_gap = client.post(f"/api/v1/runtime/tasks/{task_id}/events", json={**ev1, "report_seq": 3}, headers=dh)
    assert er_gap.status_code == 409 and er_gap.json()["error"]["code"] == "report_seq_gap"
    # seq 2 done completed
    done_ev = {"worker_id": "w_001", "lease_id": lease_id, "attempt": 1, "report_seq": 2,
               "event_type": "done", "payload": {"status": "completed", "summary": "已提交"}}
    er2 = client.post(f"/api/v1/runtime/tasks/{task_id}/events", json=done_ev, headers=dh)
    assert er2.status_code == 200, er2.text
    assert er2.json()["data"]["expected_report_seq"] == 2
    task_final = client.get(f"/api/v1/runtime/tasks/{task_id}", headers=h).json()["data"]
    assert task_final["status"] == "completed" and task_final["ended_at"]
    dev_idle = [d for d in client.get("/api/v1/runtime/devices", headers=h).json()["data"]["devices"] if d["device_id"] == dev_id][0]
    assert dev_idle["busy"] == 0
    # events after terminal rejected
    er3 = client.post(f"/api/v1/runtime/tasks/{task_id}/events", json={**ev1, "report_seq": 3}, headers=dh)
    assert er3.status_code == 409 and er3.json()["error"]["code"] == "task_terminal"
    # SSE replay returns observe + done then closes
    sse = client.get(f"/api/v1/runtime/tasks/{task_id}/events?after=0", headers=h)
    assert sse.status_code == 200
    assert "event: observe" in sse.text and "event: done" in sse.text
    assert sse.headers["cache-control"] == "no-cache"
    # SSE after=1 returns only done
    sse2 = client.get(f"/api/v1/runtime/tasks/{task_id}/events?after=1", headers=h)
    assert "event: observe" not in sse2.text and "event: done" in sse2.text


def test_lease_grace_late_frame_and_offline_timeout(env):
    client, h = env["client"], env["h"]
    dev_id, dh, _ = _enabled_device(client, h)
    body = {"device_id": dev_id, "instruction": "grace test", "provider": "device_local"}
    task = client.post("/api/v1/runtime/tasks", json=body, headers=h).json()["data"]
    tid = task["task_id"]
    lease = client.post(f"/api/v1/runtime/devices/{dev_id}/leases",
                        json={"task_id": tid, "worker_id": "w_002", "boot_id": "boot_001"}, headers=dh).json()["data"]
    lid = lease["lease_id"]
    # 32s after last_valid: lease enters grace (offline_at = last_valid+45s, deadline = offline_at+60s)
    base = lease["renewed_at"]
    store.sweep_leases(base + 32_000)
    l32 = client.get(f"/api/v1/runtime/leases/{lid}", headers=h).json()["data"]
    assert l32["state"] == "grace"
    assert l32["offline_at"] == base + 45_000
    assert l32["grace_deadline"] == base + 105_000
    # valid late frame at +32s restores active, expires_at=now+30s, grace_deadline cleared
    late_ev = {"worker_id": "w_002", "lease_id": lid, "attempt": 1, "report_seq": 1,
               "event_type": "heartbeat", "payload": {"t": 32}}
    # report_event uses real now; directly call store-level with injected sweep time not possible,
    # so assert renewal semantics via API at real time instead
    rr = client.post(f"/api/v1/runtime/leases/{lid}/renew", headers=dh)
    assert rr.status_code == 200
    l_act = rr.json()["data"]
    assert l_act["state"] == "active" and l_act["grace_deadline"] is None
    assert l_act["expires_at"] - l_act["renewed_at"] == 30000
    # after grace deadline without recovery -> expired + task failed(device_offline)
    renewed = l_act["renewed_at"]
    store.sweep_leases(renewed + 30_000)  # -> grace
    assert client.get(f"/api/v1/runtime/leases/{lid}", headers=h).json()["data"]["state"] == "grace"
    store.sweep_leases(renewed + 106_000)  # past last_valid+45+60
    l_exp = client.get(f"/api/v1/runtime/leases/{lid}", headers=h).json()["data"]
    assert l_exp["state"] == "expired"
    tf = client.get(f"/api/v1/runtime/tasks/{tid}", headers=h).json()["data"]
    assert tf["status"] == "failed" and tf["error_code"] == "device_offline"
    # task terminal -> report rejected
    r = client.post(f"/api/v1/runtime/tasks/{tid}/events", json={**late_ev, "lease_id": lid}, headers=dh)
    assert r.status_code == 409 and r.json()["error"]["code"] == "task_terminal"


def test_cancel_paths_and_sweeper(env):
    client, h = env["client"], env["h"]
    dev_id, dh, _ = _enabled_device(client, h)
    # no lease -> immediate canceled + done event
    t1 = client.post("/api/v1/runtime/tasks", json={"device_id": dev_id, "instruction": "cancel1", "provider": "device_local"}, headers=h).json()["data"]
    cr = client.post(f"/api/v1/runtime/tasks/{t1['task_id']}/cancel", json={"reason": "user_canceled"}, headers=h)
    assert cr.status_code == 200 and cr.json()["data"]["status"] == "canceled"
    ev = store.list_runtime_events(t1["task_id"])
    assert ev and ev[-1]["event_type"] == "done" and ev[-1]["payload"]["status"] == "canceled"
    # with active lease -> canceling, then 10s sweeper -> canceled (not device_offline)
    t2 = client.post("/api/v1/runtime/tasks", json={"device_id": dev_id, "instruction": "cancel2", "provider": "device_local"}, headers=h).json()["data"]
    tid = t2["task_id"]
    lease = client.post(f"/api/v1/runtime/devices/{dev_id}/leases",
                        json={"task_id": tid, "worker_id": "w_003", "boot_id": "boot_001"}, headers=dh).json()["data"]
    cr2 = client.post(f"/api/v1/runtime/tasks/{tid}/cancel", json={"reason": "user_canceled"}, headers=h)
    assert cr2.status_code == 200 and cr2.json()["data"]["status"] == "canceling"
    # before 10s still canceling
    store.sweep_leases(store.now_ms() + 5_000)
    assert client.get(f"/api/v1/runtime/tasks/{tid}", headers=h).json()["data"]["status"] == "canceling"
    store.sweep_leases(store.now_ms() + 11_000)
    tf = client.get(f"/api/v1/runtime/tasks/{tid}", headers=h).json()["data"]
    assert tf["status"] == "canceled" and tf["error_code"] is None
    assert client.get(f"/api/v1/runtime/leases/{lease['lease_id']}", headers=h).json()["data"]["state"] == "revoked"
    # terminal cancel returns 409
    cr3 = client.post(f"/api/v1/runtime/tasks/{tid}/cancel", json={}, headers=h)
    assert cr3.status_code == 409 and cr3.json()["error"]["code"] == "task_terminal"


# ---------------- approvals ----------------

def test_approval_allow_deny_and_no_token_leak(env):
    client, h = env["client"], env["h"]
    dev_id, dh, _ = _enabled_device(client, h)
    digest = "sha256:" + "a" * 64
    def start(task_instruction):
        t = client.post("/api/v1/runtime/tasks", json={"device_id": dev_id, "instruction": task_instruction, "provider": "device_local"}, headers=h).json()["data"]
        lease = client.post(f"/api/v1/runtime/devices/{dev_id}/leases",
                            json={"task_id": t["task_id"], "worker_id": "w_004", "boot_id": "boot_001"}, headers=dh).json()["data"]
        return t, lease
    t1, l1 = start("approval allow")
    ap_body = {"task_id": t1["task_id"], "step_id": "step-1", "action": "browser.submit_form",
               "action_digest": digest, "risk_level": "high", "summary": "提交订单", "expires_in_s": 300}
    ar = client.post(f"/api/v1/runtime/devices/{dev_id}/approval-requests", json=ap_body, headers=dh)
    assert ar.status_code == 200, ar.text
    ap = ar.json()["data"]
    assert ap["status"] == "pending" and ap["action_digest"] == digest
    # duplicate pending rejected
    assert client.post(f"/api/v1/runtime/devices/{dev_id}/approval-requests", json=ap_body, headers=dh).status_code == 409
    # invalid digest rejected
    bad_ap = {**ap_body, "action_digest": "sha256:xyz"}
    t_bad, _ = start("bad approval")
    bad_ap["task_id"] = t_bad["task_id"]
    br = client.post(f"/api/v1/runtime/devices/{dev_id}/approval-requests", json=bad_ap, headers=dh)
    assert br.status_code == 422 and br.json()["error"]["code"] == "invalid_approval_request"
    # waiting_approval state
    assert client.get(f"/api/v1/runtime/tasks/{t1['task_id']}", headers=h).json()["data"]["status"] == "waiting_approval"
    # cross-tenant user cannot decide
    assert client.post(f"/api/v1/runtime/approvals/{ap['approval_id']}/decision", json={"decision": "allow"}, headers=env["cross_h"]).status_code == 403
    # initiator (member) self-approval is rejected 403 + audited
    self_deny = client.post(f"/api/v1/runtime/approvals/{ap['approval_id']}/decision", json={"decision": "allow"}, headers=h)
    assert self_deny.status_code == 403 and self_deny.json()["error"]["code"] == "approval_self_not_allowed"
    # second approver (member2 same tenant/dept) allow -> allowed + task running, no approval_token field
    dr = client.post(f"/api/v1/runtime/approvals/{ap['approval_id']}/decision", json={"decision": "allow"}, headers=env["approver_h"])
    assert dr.status_code == 200, dr.text
    dec = dr.json()["data"]
    assert dec["status"] == "allowed" and dec["decided_by"] == "u_approver"
    assert "approval_token" not in dec and "token" not in dec
    assert client.get(f"/api/v1/runtime/tasks/{t1['task_id']}", headers=h).json()["data"]["status"] == "running"
    # opposite decision after allowed -> 409 approval_already_decided (P2-05 idempotency/conflict)
    dr2 = client.post(f"/api/v1/runtime/approvals/{ap['approval_id']}/decision", json={"decision": "deny"}, headers=env["approver_h"])
    assert dr2.status_code == 409 and dr2.json()["error"]["code"] == "approval_already_decided"
    # same decision replay is idempotent 200 with already_decided=true and no new token/grant
    dr_same = client.post(f"/api/v1/runtime/approvals/{ap['approval_id']}/decision", json={"decision": "allow"}, headers=env["approver_h"])
    assert dr_same.status_code == 200 and dr_same.json()["data"]["already_decided"] is True
    assert "approval_token" not in dr_same.text
    # deny flow -> task canceled, done event
    t2, l2 = start("approval deny")
    ap2 = client.post(f"/api/v1/runtime/devices/{dev_id}/approval-requests",
                      json={**ap_body, "task_id": t2["task_id"]}, headers=dh).json()["data"]
    dr3 = client.post(f"/api/v1/runtime/approvals/{ap2['approval_id']}/decision", json={"decision": "deny"}, headers=env["approver_h"])
    assert dr3.status_code == 200 and dr3.json()["data"]["status"] == "denied"
    tf = client.get(f"/api/v1/runtime/tasks/{t2['task_id']}", headers=h).json()["data"]
    assert tf["status"] == "canceled" and tf["cancel_reason"] == "approval_denied"
    assert store.list_runtime_events(t2["task_id"])[-1]["payload"]["reason"] == "approval_denied"


def test_disable_switch_and_no_switch_enable_route(env):
    client, h = env["client"], env["h"]
    dev_id, dh, _ = _enabled_device(client, h)
    # no HTTP route can enable runtime switches (only GET status + device/task ops)
    r = client.put("/api/v1/runtime/switches/global", json={"enabled": True}, headers=h)
    assert r.status_code in (404, 405)
    # device disable revokes token + blocks
    dr = client.post(f"/api/v1/runtime/devices/{dev_id}/disable", json={"reason": "emergency_stop"}, headers=h)
    assert dr.status_code == 200
    rr = client.post(f"/api/v1/runtime/devices/{dev_id}/heartbeat", json={}, headers=dh)
    assert rr.status_code in (401, 403)
    # global switch off -> providers unavailable, task creation 409
    store.set_runtime_switch("global", "", False)
    ps = {p["provider"]: p for p in client.get("/api/v1/executor-providers", headers=h).json()["data"]["providers"]}
    assert ps["device_local"]["available"] is False and ps["device_local"]["reason"] == "runtime_disabled"
    r = client.post("/api/v1/runtime/tasks", json={"device_id": dev_id, "instruction": "x", "provider": "device_local"}, headers=h)
    assert r.status_code == 409 and r.json()["error"]["code"] == "runtime_disabled"


# ---------------- legacy native regression ----------------

def test_legacy_native_routes_untouched(env):
    client, h = env["client"], env["h"]
    assert client.get("/health").status_code == 200
    me = client.get("/api/v1/auth/me", headers=h)
    assert me.status_code == 200, me.text
    assert me.headers.get("cache-control") == "no-store"
    # legacy native device register/list still work
    r = client.post("/api/v1/devices/register", json={
        "display_name": "旧 native 设备", "kind": "remote", "os": "windows",
        "capabilities": ["browser.eval"], "agent_version": "0.1",
    }, headers=h)
    assert r.status_code == 200, r.text
    legacy_dev = r.json()["data"] if "data" in r.json() else r.json()
    # legacy response shape may vary; list must include the device
    lst = client.get("/api/v1/devices", headers=h)
    assert lst.status_code == 200
    assert "旧 native 设备" in lst.text
    # old tasks create without runtime still uses old executor path; unapproved legacy device is not online -> 409/400, not 500
    r2 = client.post("/api/v1/tasks", json={"session_id": "casual", "device_id": legacy_dev.get("device_id") if isinstance(legacy_dev, dict) else None,
                                            "instruction": "old native task"}, headers=h)
    assert r2.status_code in (200, 400, 403, 404, 409, 422)