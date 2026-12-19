#!/usr/bin/env python3
"""Phase 1 服务端 DB 部署/回滚工具（WP4，默认 dry-run；可在隔离临时库演练）。

安全边界：
- 本脚本从不自行连接/读取生产库路径之外的任何远端；只有显式传入 --db 才操作该文件。
- 对生产库路径 `/opt/server/data/agent.db`（及 `/opt/server/` 下任意 db）写操作需同时给出
  `--apply` 与 `--allow-production`；回滚还要求 `--confirm-service-stopped`。
- `migrate` 不传 `--apply` 时只打印计划，不打开/创建数据库。
- `backup` 以 SQLite 只读 URI 打开源库并调用 online backup API（运行中的服务可安全备份）。
- `rollback` 仅做整库恢复（停止服务后）；G1 阶段禁止在真实生产执行，本脚本供 G2 运维使用。

子命令：backup / validate / migrate / rollback / dryrun
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PHASE1_TABLES = [
    "task_queue", "task_leases", "task_report_cursors", "task_report_events", "runtime_events",
    "task_steps", "idempotency_keys", "runtime_approvals", "approval_tokens", "runtime_switches",
    "runtime_tenant_policies", "control_signing_roots", "control_root_rotations",
    "device_signing_keys", "broker_key_bundles", "broker_key_statuses", "key_revocations",
    "device_tokens", "device_token_refreshes", "device_outbox", "runtime_audit",
]
OPTIONAL_TABLES = ["ws_ticket_consumed"]
PROD_DB_PATH = "/opt/server/data/agent.db"


def _utc_stamp() -> str:
    return time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())


def _norm(path: Path) -> str:
    return str(path).replace("\\", "/").lower()


def _is_production(path: Path) -> bool:
    # P2-10: check both the lexical path and the resolved real path so a symlink pointing into
    # /opt/server cannot bypass the production write guard.
    candidates = {_norm(path)}
    try:
        candidates.add(_norm(path.resolve(strict=False)))
    except Exception:
        try:
            candidates.add(_norm(Path(os.path.abspath(str(path)))))
        except Exception:
            pass
    return any(s == PROD_DB_PATH or s.startswith("/opt/server/") or s.endswith("/opt/server/data/agent.db")
               for s in candidates)


def _guard_write(path: Path, allow_production: bool) -> None:
    if _is_production(path) and not allow_production:
        raise SystemExit(
            "REFUSED: production path requires --allow-production (and this WP4/G1 never authorizes it)"
        )


def _guard_nonprod_output(path: Path, what: str = "output") -> None:
    if _is_production(path):
        raise SystemExit(
            f"REFUSED: {what} path targets production /opt/server without explicit production authorization"
        )


_LABEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")


def _validate_label(label: str) -> str:
    if not isinstance(label, str) or not _LABEL_RE.fullmatch(label) or ".." in label:
        raise SystemExit("REFUSED: --label must match [A-Za-z0-9][A-Za-z0-9_.-]{0,63} without '..'")
    return label


def _ro_conn(path: Path) -> sqlite3.Connection:
    """Open an existing SQLite file read-only (URI mode=ro)."""
    uri = path.resolve().as_uri() + "?mode=ro"
    c = sqlite3.connect(uri, uri=True)
    c.row_factory = sqlite3.Row
    return c


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _table_names(c: sqlite3.Connection) -> list[str]:
    return sorted(r[0] for r in c.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"))


def _table_counts(c: sqlite3.Connection) -> dict[str, int]:
    out = {}
    for t in _table_names(c):
        out[t] = int(c.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0])
    return out


def _schema_snapshot(c: sqlite3.Connection) -> dict:
    tables = _table_names(c)
    cols = {}
    for t in tables:
        cols[t] = [
            {"name": r[1], "type": r[2], "notnull": r[3], "dflt": r[4], "pk": r[5]}
            for r in c.execute(f'PRAGMA table_info("{t}")')
        ]
    indexes = sorted(
        (r[0], r[1], r[2])
        for r in c.execute(
            "SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")
    )
    counts = _table_counts(c)
    canonical = json.dumps({"tables": tables, "cols": cols, "indexes": indexes, "counts": counts},
                           ensure_ascii=False, sort_keys=True)
    return {
        "table_count": len(tables),
        "tables": tables,
        "columns": cols,
        "indexes": [list(x) for x in indexes],
        "row_counts": counts,
        "schema_digest_sha256": hashlib.sha256(canonical.encode("utf-8")).hexdigest(),
    }


def _integrity(c: sqlite3.Connection) -> str:
    rows = [r[0] for r in c.execute("PRAGMA integrity_check")]
    return "ok" if rows == ["ok"] else "; ".join(str(x) for x in rows)


def _emit(obj: dict, ok: bool | None = None) -> int:
    print(json.dumps(obj, ensure_ascii=False, indent=2))
    if ok is None:
        return 0
    return 0 if ok else 1


# ---------------------------- backup ----------------------------

def cmd_backup(args) -> int:
    src = Path(args.db)
    if not src.is_file():
        return _emit({"ok": False, "error": "source_db_not_found", "db": str(src)}, False)
    out_dir = Path(args.out)
    _guard_nonprod_output(out_dir, "backup --out")
    out_dir.mkdir(parents=True, exist_ok=True)
    try:
        out_dir = out_dir.resolve()
    except Exception:
        pass
    label = _validate_label(args.label or "pre-phase1")
    dst = out_dir / f"agent-{label}-{_utc_stamp()}.db"
    _guard_nonprod_output(dst, "backup target")
    try:
        if dst.resolve().parent != out_dir:
            raise SystemExit("REFUSED: backup target escapes --out directory")
    except SystemExit:
        raise
    except Exception:
        pass
    if dst.exists():
        return _emit({"ok": False, "error": "backup_target_exists", "backup": str(dst)}, False)

    src_c = _ro_conn(src)
    try:
        integrity_src = _integrity(src_c)
        src_snap = _schema_snapshot(src_c)
        dst_c = sqlite3.connect(str(dst))
        try:
            src_c.backup(dst_c)
            dst_c.commit()
        finally:
            dst_c.close()
    finally:
        src_c.close()

    check_c = _ro_conn(dst)
    try:
        integrity_dst = _integrity(check_c)
        dst_count = int(check_c.execute("SELECT COUNT(*) FROM sqlite_master WHERE type='table'").fetchone()[0])
    finally:
        check_c.close()

    manifest = {
        "ok": integrity_src == "ok" and integrity_dst == "ok",
        "kind": "phase1-db-backup",
        "created_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "source": str(src),
        "backup": str(dst),
        "size_bytes": dst.stat().st_size,
        "sha256": _sha256_file(dst),
        "source_integrity_check": integrity_src,
        "backup_integrity_check": integrity_dst,
        "source_table_count": src_snap["table_count"],
        "backup_table_count": dst_count,
        "source_tables": src_snap["tables"],
        "audit_note": "source opened read-only via sqlite URI mode=ro; backup via online backup API",
    }
    manifest_path = dst.with_suffix(".manifest.json")
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    manifest["manifest"] = str(manifest_path)
    return _emit(manifest, manifest["ok"])


# ---------------------------- validate ----------------------------

def _validate_db(db: Path) -> dict:
    result = {"ok": False, "db": str(db), "mode": "post_migration"}
    if not db.is_file():
        result["error"] = "db_not_found"
        return result
    c = _ro_conn(db)
    try:
        result["integrity_check"] = _integrity(c)
        tables = set(_table_names(c))
        missing = [t for t in PHASE1_TABLES if t not in tables]
        result["phase1_tables_expected"] = 21
        result["phase1_tables_present"] = [t for t in PHASE1_TABLES if t in tables]
        result["phase1_tables_missing"] = missing
        result["ws_ticket_consumed_present"] = "ws_ticket_consumed" in tables
        result["table_count_total"] = len(tables)

        sw_rows = [dict(r) for r in c.execute(
            "SELECT scope, scope_id, enabled, in_flight_policy, reason FROM runtime_switches "
            "ORDER BY scope, scope_id")]
        result["runtime_switches_rows"] = sw_rows
        result["runtime_switches_enabled_count"] = sum(1 for r in sw_rows if int(r["enabled"]) != 0)
        global_row = next((r for r in sw_rows if r["scope"] == "global" and r["scope_id"] == ""), None)
        result["global_switch_seed"] = global_row
        result["global_switch_enabled_zero"] = bool(global_row is not None and int(global_row["enabled"]) == 0)

        # runtime config / provider hard gate (pure in-memory checks, no DB access)
        os.environ.setdefault("DB_PATH", str(db))
        if str(ROOT) not in sys.path:
            sys.path.insert(0, str(ROOT))
        from app import config as app_config
        from app.phase1.providers import ServerExecutorProvider
        server_desc = ServerExecutorProvider().describe({})
        result["server_executor_enabled_env_default"] = bool(app_config.SERVER_EXECUTOR_ENABLED)
        result["server_provider"] = {
            "provider": server_desc.get("provider"),
            "implemented": server_desc.get("implemented"),
            "enabled": server_desc.get("enabled"),
            "available": server_desc.get("available"),
            "selectable": server_desc.get("selectable"),
            "hard_disabled": server_desc.get("hard_disabled"),
            "reason": server_desc.get("reason"),
        }
        result["ok"] = (
            result["integrity_check"] == "ok"
            and not missing
            and result["global_switch_enabled_zero"]
            and result["runtime_switches_enabled_count"] == 0
            and result["server_executor_enabled_env_default"] is False
            and result["server_provider"]["enabled"] is False
            and result["server_provider"]["available"] is False
            and result["server_provider"]["selectable"] is False
            and result["server_provider"]["hard_disabled"] is True
            and result["server_provider"]["reason"] == "reserved_not_implemented"
        )
        return result
    finally:
        c.close()


def cmd_validate(args) -> int:
    res = _validate_db(Path(args.db))
    return _emit(res, res["ok"])


# ---------------------------- migrate ----------------------------

def _apply_migration(db_path: Path) -> None:
    os.environ["DB_PATH"] = str(db_path)
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    from app import config as app_config
    from app import db as app_db
    app_config.DB_PATH = str(db_path)
    app_db.config.DB_PATH = str(db_path)
    app_db.init_db()


def cmd_migrate(args) -> int:
    db = Path(args.db)
    if not args.apply:
        plan = {
            "ok": True,
            "dry_run": True,
            "wrote_db": False,
            "target": str(db),
            "target_exists": db.is_file(),
            "would_run": "app.db.init_db() -> app.phase1.schema.migrate_phase1(c) (idempotent)",
            "expected_phase1_tables": PHASE1_TABLES,
            "expected_seed": "runtime_switches(global,'') enabled=0, reason=default_off",
            "apply_requires": ["--apply"] + (["--allow-production"] if _is_production(db) else []),
        }
        return _emit(plan, True)
    _guard_write(db, args.allow_production)
    if not db.is_file():
        return _emit({"ok": False, "error": "db_not_found", "db": str(db)}, False)
    before = _snapshot(db)
    _apply_migration(db)
    after = _snapshot(db)
    val = _validate_db(db)
    out = {
        "ok": val["ok"],
        "dry_run": False,
        "migration_applied": True,
        "db": str(db),
        "before_schema_digest": before["schema_digest_sha256"],
        "after_schema_digest": after["schema_digest_sha256"],
        "after_table_count": after["table_count"],
        "validation": val,
    }
    return _emit(out, out["ok"])


def _snapshot(db: Path) -> dict:
    c = _ro_conn(db)
    try:
        return _schema_snapshot(c)
    finally:
        c.close()


# ---------------------------- rollback ----------------------------

def _restore_backup(backup: Path, target: Path) -> None:
    src_c = _ro_conn(backup)
    try:
        dst_c = sqlite3.connect(str(target), timeout=15)
        try:
            src_c.backup(dst_c)
            dst_c.commit()
        finally:
            dst_c.close()
    finally:
        src_c.close()
    # After a full restore, stale WAL/SHM files from the old content must not survive.
    for suffix in ("-wal", "-shm"):
        side = Path(str(target) + suffix)
        if side.exists():
            side.unlink()


def cmd_rollback(args) -> int:
    db = Path(args.db)
    backup = Path(args.backup)
    if not db.is_file():
        return _emit({"ok": False, "error": "db_not_found", "db": str(db)}, False)
    if not backup.is_file():
        return _emit({"ok": False, "error": "backup_not_found", "backup": str(backup)}, False)
    bc = _ro_conn(backup)
    try:
        backup_integrity = _integrity(bc)
        backup_schema = _schema_snapshot(bc)
    finally:
        bc.close()
    current = _snapshot(db)
    plan = {
        "db": str(db),
        "backup": str(backup),
        "backup_sha256": _sha256_file(backup),
        "backup_integrity_check": backup_integrity,
        "backup_table_count": backup_schema["table_count"],
        "backup_has_phase1_tables": all(t in backup_schema["tables"] for t in PHASE1_TABLES),
        "current_table_count": current["table_count"],
        "current_schema_digest": current["schema_digest_sha256"],
        "steps": [
            "1. systemctl stop desktop-agent.service (confirm stopped; no connections)",
            "2. verify backup PRAGMA integrity_check == ok",
            "3. restore backup over DB_PATH via SQLite online backup API (script --apply)",
            "4. remove stale agent.db-wal / agent.db-shm",
            "5. verify restored schema digest == backup schema digest + integrity_check ok",
            "6. systemctl start desktop-agent.service; verify /health and legacy /agent-channel regression",
            "7. if restore itself fails: keep failed DB copy, re-run from step 2 with another verified backup",
        ],
    }
    if not args.apply:
        plan.update({"ok": backup_integrity == "ok", "dry_run": True, "wrote_db": False})
        return _emit(plan, plan["ok"])
    if not args.confirm_service_stopped:
        return _emit({"ok": False, "error": "refused_service_must_be_stopped",
                      "hint": "pass --confirm-service-stopped only after stopping desktop-agent"}, False)
    _guard_write(db, args.allow_production)
    if backup_integrity != "ok":
        return _emit({"ok": False, "error": "backup_integrity_failed",
                      "detail": backup_integrity}, False)

    _restore_backup(backup, db)
    restored = _snapshot(db)
    matches = restored["schema_digest_sha256"] == backup_schema["schema_digest_sha256"]
    rc = _ro_conn(db)
    try:
        restored_integrity = _integrity(rc)
    finally:
        rc.close()
    out = {
        "ok": matches and restored_integrity == "ok",
        "dry_run": False,
        "restored": True,
        "db": str(db),
        "restored_from": str(backup),
        "restored_integrity_check": restored_integrity,
        "restored_table_count": restored["table_count"],
        "matches_backup_snapshot": matches,
        "restored_schema_digest": restored["schema_digest_sha256"],
        "backup_schema_digest": backup_schema["schema_digest_sha256"],
    }
    return _emit(out, out["ok"])


# ---------------------------- dryrun ----------------------------

def _create_legacy_db(path: Path) -> dict:
    """Create a pre-Phase1 style DB using only the legacy base schema (no phase1 tables)."""
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    from app import db as app_db
    c = sqlite3.connect(str(path))
    try:
        c.executescript(app_db.SCHEMA)
        now = "2026-12-19T00:00:00+08:00"
        c.execute("INSERT INTO devices(device_id, owner_id, display_name, kind, created_at) VALUES(?,?,?,?,?)",
                  ("dev_legacy_1", "u_legacy_1", "legacy-pc", "remote", now))
        c.execute("INSERT INTO tasks(task_id, session_id, device_id, instruction, status, created_at) "
                  "VALUES(?,?,?,?,?,?)",
                  ("task_legacy_1", "s_legacy_1", "dev_legacy_1", "legacy noop", "done", now))
        c.execute("INSERT INTO task_events(task_id, seq, type, payload, created_at) VALUES(?,?,?,?,?)",
                  ("task_legacy_1", 1, "done", "{}", now))
        c.commit()
    finally:
        c.close()
    snap = _snapshot(path)
    snap["legacy_seed_rows"] = {"devices": 1, "tasks": 1, "task_events": 1}
    return snap


def _run_child(args: list[str]) -> dict:
    proc = subprocess.run([sys.executable, str(Path(__file__).resolve()), *args],
                          capture_output=True, text=True, encoding="utf-8")
    try:
        parsed = json.loads(proc.stdout)
    except Exception:
        parsed = {"raw_stdout": proc.stdout, "raw_stderr": proc.stderr}
    return {"cmd": [Path(sys.executable).name, "deploy/scripts/phase1_db_ops.py", *args],
            "returncode": proc.returncode, "stderr": proc.stderr.strip(), "result": parsed}


def cmd_dryrun(args) -> int:
    if args.workdir:
        _guard_nonprod_output(Path(args.workdir), "dryrun --workdir")
    base_dir = Path(args.workdir) if args.workdir else Path(tempfile.mkdtemp(prefix="rc_phase1_wp4_"))
    base_dir.mkdir(parents=True, exist_ok=True)
    try:
        base_dir = base_dir.resolve()
    except Exception:
        pass
    run_dir = base_dir / f"run-{_utc_stamp()}"
    n = 1
    while run_dir.exists():
        n += 1
        run_dir = base_dir / f"run-{_utc_stamp()}-{n}"
    run_dir.mkdir(parents=True, exist_ok=False)
    db = run_dir / "agent.db"
    backup_dir = run_dir / "backups"

    baseline = _create_legacy_db(db)
    evidences = []
    evidences.append({"step": "0_create_legacy_db",
                      "tables": baseline["table_count"],
                      "has_phase1_tables": all(t in baseline["tables"] for t in PHASE1_TABLES),
                      "schema_digest": baseline["schema_digest_sha256"]})

    r_backup = _run_child(["backup", "--db", str(db), "--out", str(backup_dir), "--label", "baseline"])
    evidences.append({"step": "1_backup_baseline", **r_backup})
    backup_file = r_backup["result"].get("backup") if r_backup["returncode"] == 0 else None

    r_mig1 = _run_child(["migrate", "--db", str(db), "--apply"])
    snap1 = _snapshot(db)
    evidences.append({"step": "2_migrate_run_1", **r_mig1, "schema_digest": snap1["schema_digest_sha256"]})

    r_val1 = _run_child(["validate", "--db", str(db)])
    evidences.append({"step": "3_validate_after_migrate_1", **r_val1})

    r_mig2 = _run_child(["migrate", "--db", str(db), "--apply"])
    snap2 = _snapshot(db)
    evidences.append({"step": "4_migrate_run_2", **r_mig2, "schema_digest": snap2["schema_digest_sha256"],
                      "identical_to_run_1": snap1["schema_digest_sha256"] == snap2["schema_digest_sha256"]})

    r_val2 = _run_child(["validate", "--db", str(db)])
    evidences.append({"step": "5_validate_after_migrate_2", **r_val2})

    r_rb_dry = _run_child(["rollback", "--db", str(db), "--backup", str(backup_file)])
    evidences.append({"step": "6_rollback_dry_run", **r_rb_dry})
    after_dry_snap = _snapshot(db)
    dry_unchanged = after_dry_snap["schema_digest_sha256"] == snap2["schema_digest_sha256"]

    r_rb = _run_child(["rollback", "--db", str(db), "--backup", str(backup_file), "--apply",
                       "--confirm-service-stopped"])
    restored = _snapshot(db)
    restored_matches_baseline = restored["schema_digest_sha256"] == baseline["schema_digest_sha256"]
    evidences.append({"step": "7_rollback_apply", **r_rb,
                      "restored_matches_baseline": restored_matches_baseline})

    r_mig3 = _run_child(["migrate", "--db", str(db), "--apply"])
    snap3 = _snapshot(db)
    r_val3 = _run_child(["validate", "--db", str(db)])
    evidences.append({"step": "8_reapply_after_rollback", **r_mig3,
                      "schema_digest": snap3["schema_digest_sha256"],
                      "matches_post_migration_snapshot": snap3["schema_digest_sha256"] == snap2["schema_digest_sha256"]})
    evidences.append({"step": "9_validate_after_reapply", **r_val3})

    summary = {
        "ok": False,
        "dry_run_scope": "isolated temp SQLite under workdir; no production connection, no deployment",
        "workdir": str(run_dir),
        "db": str(db),
        "backup": backup_file,
        "baseline": {"table_count": baseline["table_count"],
                     "schema_digest": baseline["schema_digest_sha256"],
                     "has_phase1_tables": all(t in baseline["tables"] for t in PHASE1_TABLES)},
        "post_migration": {
            "table_count": snap2["table_count"],
            "schema_digest": snap2["schema_digest_sha256"],
            "phase1_tables_present": sum(1 for t in PHASE1_TABLES if t in snap2["tables"]),
            "migrate_run_1_equals_run_2": snap1["schema_digest_sha256"] == snap2["schema_digest_sha256"],
            "validation_ok": bool(r_val2["result"].get("ok")),
            "global_switch": r_val2["result"].get("global_switch_seed"),
            "runtime_switches_enabled_count": r_val2["result"].get("runtime_switches_enabled_count"),
            "server_executor_enabled_env_default": r_val2["result"].get("server_executor_enabled_env_default"),
            "server_provider": r_val2["result"].get("server_provider"),
        },
        "rollback": {
            "dry_run_returncode": r_rb_dry["returncode"],
            "dry_run_unchanged": dry_unchanged,
            "apply_returncode": r_rb["returncode"],
            "restored_matches_baseline": restored_matches_baseline,
            "restored_table_count": restored["table_count"],
            "restored_phase1_tables_present": sum(1 for t in PHASE1_TABLES if t in restored["tables"]),
        },
        "reapply_after_rollback": {
            "returncode": r_mig3["returncode"],
            "validate_ok": bool(r_val3["result"].get("ok")),
            "matches_post_migration_snapshot": snap3["schema_digest_sha256"] == snap2["schema_digest_sha256"],
        },
        "evidence_file": str(run_dir / "dryrun-evidence.json"),
        "steps": evidences,
    }
    summary["ok"] = all([
        r_backup["returncode"] == 0,
        r_mig1["returncode"] == 0,
        r_val1["returncode"] == 0,
        r_mig2["returncode"] == 0,
        r_val2["returncode"] == 0,
        r_rb_dry["returncode"] == 0,
        dry_unchanged,
        r_rb["returncode"] == 0,
        restored_matches_baseline,
        r_mig3["returncode"] == 0,
        r_val3["returncode"] == 0,
        snap3["schema_digest_sha256"] == snap2["schema_digest_sha256"],
    ])
    (run_dir / "dryrun-evidence.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2),
                                                  encoding="utf-8")
    return _emit(summary, summary["ok"])


# ---------------------------- CLI ----------------------------

def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Phase 1 DB ops (dry-run by default)")
    sub = p.add_subparsers(dest="command", required=True)

    b = sub.add_parser("backup")
    b.add_argument("--db", required=True)
    b.add_argument("--out", required=True)
    b.add_argument("--label", default="pre-phase1")
    b.set_defaults(func=cmd_backup)

    v = sub.add_parser("validate")
    v.add_argument("--db", required=True)
    v.set_defaults(func=cmd_validate)

    m = sub.add_parser("migrate")
    m.add_argument("--db", required=True)
    m.add_argument("--apply", action="store_true")
    m.add_argument("--allow-production", action="store_true")
    m.set_defaults(func=cmd_migrate)

    r = sub.add_parser("rollback")
    r.add_argument("--db", required=True)
    r.add_argument("--backup", required=True)
    r.add_argument("--apply", action="store_true")
    r.add_argument("--confirm-service-stopped", action="store_true")
    r.add_argument("--allow-production", action="store_true")
    r.set_defaults(func=cmd_rollback)

    d = sub.add_parser("dryrun")
    d.add_argument("--workdir", default="")
    d.set_defaults(func=cmd_dryrun)
    return p


if __name__ == "__main__":
    args = build_parser().parse_args()
    sys.exit(args.func(args))