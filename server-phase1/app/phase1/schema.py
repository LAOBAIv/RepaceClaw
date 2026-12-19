"""Phase 1 §5.6 控制面表迁移（幂等；只建新表/补列，不改旧列，不启用任何开关）。

由 app.db.init_db() 在受控测试库/隔离库中调用；生产是否部署由主控另行审批。
"""
from __future__ import annotations

import sqlite3
import time


def _now_iso() -> str:
    base = time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime())
    return base[:-2] + ":" + base[-2:] if len(base) >= 5 else base


def _ensure(c: sqlite3.Connection, table: str, column: str, ddl: str) -> None:
    cols = [r[1] for r in c.execute(f"PRAGMA table_info({table})")]
    if column not in cols:
        c.execute(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}")


PHASE1_SCHEMA = """
CREATE TABLE IF NOT EXISTS task_queue (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id      TEXT NOT NULL UNIQUE,
    device_id    TEXT NOT NULL,
    tenant_id    TEXT,
    enqueued_at  TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'queued',
    order_key    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS task_leases (
    lease_id       TEXT PRIMARY KEY,
    task_id        TEXT NOT NULL,
    device_id      TEXT NOT NULL,
    worker_id      TEXT NOT NULL,
    attempt        INTEGER NOT NULL DEFAULT 1,
    boot_id        TEXT NOT NULL,
    state          TEXT NOT NULL,
    issued_at      INTEGER NOT NULL,
    expires_at     INTEGER NOT NULL,
    grace_deadline INTEGER,
    renewed_at     INTEGER,
    offline_at     INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_leases_active_unique
    ON task_leases(task_id) WHERE state IN ('active','grace');

CREATE TABLE IF NOT EXISTS task_report_cursors (
    task_id             TEXT NOT NULL,
    worker_id           TEXT NOT NULL,
    attempt             INTEGER NOT NULL DEFAULT 1,
    expected_report_seq INTEGER NOT NULL DEFAULT 0,
    updated_at          TEXT NOT NULL,
    PRIMARY KEY (task_id, worker_id, attempt)
);

CREATE TABLE IF NOT EXISTS task_report_events (
    task_id         TEXT NOT NULL,
    worker_id       TEXT NOT NULL,
    attempt         INTEGER NOT NULL DEFAULT 1,
    report_seq      INTEGER NOT NULL,
    event_id        TEXT NOT NULL UNIQUE,
    payload_hash    TEXT NOT NULL,
    event_type      TEXT NOT NULL,
    task_seq        INTEGER,
    task_seqs_json  TEXT,
    received_at     TEXT NOT NULL,
    PRIMARY KEY (task_id, worker_id, attempt, report_seq)
);

CREATE TABLE IF NOT EXISTS runtime_events (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id          TEXT NOT NULL UNIQUE,
    task_id           TEXT NOT NULL,
    task_seq          INTEGER NOT NULL,
    event_type        TEXT NOT NULL,
    payload_json      TEXT NOT NULL,
    source            TEXT NOT NULL DEFAULT 'device',
    source_report_seq INTEGER,
    created_at        TEXT NOT NULL,
    UNIQUE (task_id, task_seq)
);
CREATE INDEX IF NOT EXISTS idx_runtime_events_task_seq ON runtime_events(task_id, task_seq);

CREATE TABLE IF NOT EXISTS task_steps (
    task_id       TEXT NOT NULL,
    step_id       TEXT NOT NULL,
    idx           INTEGER NOT NULL DEFAULT 0,
    status        TEXT NOT NULL DEFAULT 'pending',
    action        TEXT,
    action_digest TEXT,
    attempt       INTEGER NOT NULL DEFAULT 1,
    error_code    TEXT,
    updated_at    TEXT NOT NULL,
    PRIMARY KEY (task_id, step_id)
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
    tenant_id       TEXT NOT NULL,
    user_id         TEXT NOT NULL,
    endpoint        TEXT NOT NULL,
    idem_key        TEXT NOT NULL,
    request_hash    TEXT NOT NULL,
    response_status INTEGER,
    response_json   TEXT,
    task_id         TEXT,
    created_at      TEXT NOT NULL,
    expires_at      TEXT NOT NULL,
    PRIMARY KEY (tenant_id, user_id, endpoint, idem_key)
);

CREATE TABLE IF NOT EXISTS runtime_approvals (
    approval_id   TEXT PRIMARY KEY,
    task_id       TEXT NOT NULL,
    step_id       TEXT,
    action        TEXT NOT NULL,
    action_digest TEXT NOT NULL,
    risk_level    TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'pending',
    version       INTEGER NOT NULL DEFAULT 0,
    expires_at    INTEGER NOT NULL,
    decided_by    TEXT,
    decided_at    TEXT,
    break_glass_id TEXT,
    target_json   TEXT,
    summary       TEXT,
    created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runtime_approvals_task ON runtime_approvals(task_id, status);

CREATE TABLE IF NOT EXISTS approval_tokens (
    jti           TEXT PRIMARY KEY,
    approval_id   TEXT NOT NULL,
    task_id       TEXT NOT NULL,
    worker_id     TEXT,
    lease_id      TEXT,
    attempt       INTEGER,
    step_id       TEXT,
    kid           TEXT,
    approval_kid  TEXT,
    issued_at     INTEGER,
    expires_at    INTEGER,
    revoked_at    INTEGER,
    consumed_at   INTEGER
);

CREATE TABLE IF NOT EXISTS runtime_switches (
    scope            TEXT NOT NULL,
    scope_id         TEXT NOT NULL DEFAULT '',
    enabled          INTEGER NOT NULL DEFAULT 0,
    in_flight_policy TEXT NOT NULL DEFAULT 'drain',
    reason           TEXT,
    updated_by       TEXT,
    updated_at       TEXT NOT NULL,
    PRIMARY KEY (scope, scope_id)
);

CREATE TABLE IF NOT EXISTS runtime_tenant_policies (
    tenant_id           TEXT PRIMARY KEY,
    self_approval_mode  TEXT NOT NULL DEFAULT 'never',
    updated_by          TEXT,
    updated_at          TEXT NOT NULL,
    reason              TEXT
);

CREATE TABLE IF NOT EXISTS control_signing_roots (
    root_kid     TEXT PRIMARY KEY,
    public_key   TEXT NOT NULL,
    key_ref      TEXT NOT NULL,
    status       TEXT NOT NULL,
    not_before   INTEGER,
    not_after    INTEGER,
    rotation_seq INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS control_root_rotations (
    rotation_seq  INTEGER PRIMARY KEY,
    old_root_kid  TEXT NOT NULL,
    new_root_kid  TEXT NOT NULL,
    new_root_pub  TEXT NOT NULL,
    issued_at     INTEGER NOT NULL,
    activate_at   INTEGER NOT NULL,
    old_not_after INTEGER NOT NULL,
    payload_b64   TEXT NOT NULL,
    signature     TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    delivered_at  TEXT
);

CREATE TABLE IF NOT EXISTS device_signing_keys (
    device_id       TEXT NOT NULL,
    kid             TEXT NOT NULL,
    generation      INTEGER NOT NULL DEFAULT 1,
    public_key      TEXT NOT NULL,
    private_key_enc TEXT,
    status          TEXT NOT NULL DEFAULT 'active',
    issued_at       INTEGER,
    not_before      INTEGER,
    not_after       INTEGER,
    revoked_at      INTEGER,
    bundle_seq      INTEGER,
    PRIMARY KEY (device_id, kid)
);

CREATE TABLE IF NOT EXISTS broker_key_bundles (
    device_id   TEXT NOT NULL,
    bundle_seq  INTEGER NOT NULL,
    root_kid    TEXT NOT NULL,
    payload_b64 TEXT NOT NULL,
    signature   TEXT NOT NULL,
    issued_at   INTEGER,
    not_after   INTEGER,
    created_at  TEXT NOT NULL,
    verified_at TEXT,
    PRIMARY KEY (device_id, bundle_seq)
);

CREATE TABLE IF NOT EXISTS broker_key_statuses (
    device_id   TEXT NOT NULL,
    status_seq  INTEGER NOT NULL,
    root_kid    TEXT NOT NULL,
    payload_b64 TEXT NOT NULL,
    signature   TEXT NOT NULL,
    issued_at   INTEGER,
    max_age_s   INTEGER NOT NULL DEFAULT 300,
    created_at  TEXT NOT NULL,
    verified_at TEXT,
    PRIMARY KEY (device_id, status_seq)
);

CREATE TABLE IF NOT EXISTS key_revocations (
    revocation_seq INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id      TEXT NOT NULL,
    kid            TEXT NOT NULL,
    revoke_at      INTEGER NOT NULL,
    root_kid       TEXT,
    payload_json   TEXT,
    signature      TEXT,
    created_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS device_tokens (
    jti             TEXT PRIMARY KEY,
    device_id       TEXT NOT NULL,
    token_version   INTEGER NOT NULL DEFAULT 1,
    status          TEXT NOT NULL DEFAULT 'active',
    issued_at       INTEGER NOT NULL,
    expires_at      INTEGER NOT NULL,
    rotated_at      INTEGER,
    revoked_at      INTEGER,
    not_after       INTEGER,
    successor_jti   TEXT,
    refresh_id      TEXT,
    refresh_ack_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_device_tokens_device ON device_tokens(device_id, status);

CREATE TABLE IF NOT EXISTS device_token_refreshes (
    refresh_id  TEXT PRIMARY KEY,
    device_id   TEXT NOT NULL,
    old_jti     TEXT NOT NULL,
    new_jti     TEXT NOT NULL,
    sent_at     INTEGER,
    acked_at    INTEGER,
    expires_at  INTEGER,
    retry_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS device_outbox (
    msg_id      TEXT PRIMARY KEY,
    device_id   TEXT NOT NULL,
    task_id     TEXT,
    frame_type  TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    delivered_at TEXT,
    ack_at      TEXT,
    expires_at  TEXT
);

CREATE TABLE IF NOT EXISTS runtime_audit (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    ts          TEXT NOT NULL,
    tenant_id   TEXT,
    dept_id     TEXT,
    ip          TEXT,
    actor_id    TEXT,
    actor_role  TEXT,
    device_id   TEXT,
    task_id     TEXT,
    step_id     TEXT,
    approval_id TEXT,
    action      TEXT NOT NULL,
    action_digest TEXT,
    result      TEXT,
    detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_runtime_audit_task ON runtime_audit(task_id);
CREATE INDEX IF NOT EXISTS idx_runtime_audit_device ON runtime_audit(device_id);

-- WP2: one-time short-lived WebSocket tickets (consumed jti only; ticket itself is self-contained)
CREATE TABLE IF NOT EXISTS ws_ticket_consumed (
    jti         TEXT PRIMARY KEY,
    device_id   TEXT NOT NULL,
    consumed_at TEXT NOT NULL
);
"""


def migrate_phase1(c: sqlite3.Connection) -> None:
    """Idempotent §5.6 migration. Never enables runtime switches."""
    c.executescript(PHASE1_SCHEMA)

    # tasks extension (legacy rows stay native; new runtime rows are explicit)
    _ensure(c, "tasks", "runtime", "TEXT NOT NULL DEFAULT 'native'")
    _ensure(c, "tasks", "provider", "TEXT")
    _ensure(c, "tasks", "worker_id", "TEXT")
    _ensure(c, "tasks", "lease_id", "TEXT")
    _ensure(c, "tasks", "attempt", "INTEGER NOT NULL DEFAULT 1")
    _ensure(c, "tasks", "queue_pos", "INTEGER")
    _ensure(c, "tasks", "error_code", "TEXT")
    _ensure(c, "tasks", "cancel_reason", "TEXT")
    _ensure(c, "tasks", "policy_json", "TEXT")
    _ensure(c, "tasks", "policy_digest", "TEXT")
    _ensure(c, "tasks", "updated_at", "TEXT")
    _ensure(c, "tasks", "tenant_id", "TEXT")
    _ensure(c, "tasks", "connection_state", "TEXT")
    _ensure(c, "tasks", "boot_id", "TEXT")
    _ensure(c, "tasks", "cancel_deadline", "INTEGER")

    # devices extension
    _ensure(c, "devices", "mode", "TEXT")
    _ensure(c, "devices", "provider", "TEXT")
    _ensure(c, "devices", "capability_details", "TEXT")
    _ensure(c, "devices", "protocol_epoch", "INTEGER NOT NULL DEFAULT 1")
    _ensure(c, "devices", "token_version", "INTEGER NOT NULL DEFAULT 1")
    _ensure(c, "devices", "current_jti", "TEXT")
    _ensure(c, "devices", "runtime_enabled", "INTEGER NOT NULL DEFAULT 0")
    _ensure(c, "devices", "approved", "INTEGER NOT NULL DEFAULT 0")
    _ensure(c, "devices", "disabled_at", "TEXT")
    _ensure(c, "devices", "disabled_reason", "TEXT")
    _ensure(c, "devices", "last_seen", "INTEGER")
    _ensure(c, "devices", "busy", "INTEGER NOT NULL DEFAULT 0")
    _ensure(c, "devices", "boot_id", "TEXT")
    _ensure(c, "devices", "tenant_id", "TEXT")
    # WP2: persisted per-device signed server_time attestation sequence (R4-P1-02)
    _ensure(c, "devices", "server_time_seq", "INTEGER NOT NULL DEFAULT 0")
    _ensure(c, "devices", "server_time_last_ms", "INTEGER")
    # WP3: stable device fingerprint used by root-signed broker_key_bundle
    _ensure(c, "devices", "device_fingerprint_sha256", "TEXT")

    # legacy task_events: additive columns so old /api/v1/tasks/{id}/events keeps working untouched
    _ensure(c, "task_events", "task_seq", "INTEGER")
    _ensure(c, "task_events", "event_type", "TEXT")
    _ensure(c, "task_events", "payload_json", "TEXT")
    _ensure(c, "task_events", "source", "TEXT")
    _ensure(c, "task_events", "source_report_seq", "INTEGER")
    try:
        c.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_task_events_done_once "
            "ON task_events(task_id) WHERE event_type='done'"
        )
    except sqlite3.OperationalError:
        # Existing production-like data could contain duplicate legacy done rows; migration must not fail.
        pass

    # approval_tokens v2.1→v2.2 additive columns if an older draft table exists
    for col, ddl in [
        ("worker_id", "TEXT"), ("lease_id", "TEXT"), ("attempt", "INTEGER"),
        ("step_id", "TEXT"), ("kid", "TEXT"), ("approval_kid", "TEXT"),
        ("issued_at", "INTEGER"), ("expires_at", "INTEGER"),
        ("revoked_at", "INTEGER"), ("consumed_at", "INTEGER"),
    ]:
        _ensure(c, "approval_tokens", col, ddl)
    for col, ddl in [
        ("root_kid", "TEXT"), ("issued_at", "INTEGER"), ("not_after", "INTEGER"),
        ("created_at", "TEXT"), ("verified_at", "TEXT"),
    ]:
        _ensure(c, "broker_key_bundles", col, ddl)
    for col, ddl in [("root_kid", "TEXT"), ("issued_at", "INTEGER"), ("created_at", "TEXT"), ("verified_at", "TEXT")]:
        _ensure(c, "broker_key_statuses", col, ddl)
    # Fix2 P2-06: audit action_digest kept as a first-class column (additive for legacy DBs).
    _ensure(c, "runtime_audit", "action_digest", "TEXT")

    # Seed global emergency-stop switch OFF; INSERT OR IGNORE never overwrites an existing value.
    c.execute(
        "INSERT OR IGNORE INTO runtime_switches(scope, scope_id, enabled, in_flight_policy, reason, updated_by, updated_at)"
        " VALUES('global','',0,'drain','default_off','system',?)",
        (_now_iso(),),
    )