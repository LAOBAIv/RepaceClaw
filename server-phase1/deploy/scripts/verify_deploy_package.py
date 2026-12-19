#!/usr/bin/env python3
"""WP4 部署包静态干跑校验：只读取本包文件，不连接生产、不执行部署命令。"""
from __future__ import annotations

import ast
import json
import sys
from pathlib import Path

DEPLOY = Path(__file__).resolve().parent.parent
CHECKS: list[tuple[str, bool, str]] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    CHECKS.append((name, bool(cond), detail))


REQUIRED_FILES = [
    "README.md", "DEPLOY_RUNBOOK.md", "DB_MIGRATION_AND_BACKUP.md",
    "ROLLBACK_AND_MONITORING.md", "PRELAUNCH_CHECKLIST.md",
    "scripts/phase1_db_ops.py", "systemd/10-phase1.conf",
    "nginx/agent-channel-v2.conf", "nginx/runtime-sse.conf",
    "monitoring/phase1-alert-queries.sql",
]
for rel in REQUIRED_FILES:
    check(f"file_exists:{rel}", (DEPLOY / rel).is_file())

ops_src = (DEPLOY / "scripts/phase1_db_ops.py").read_text(encoding="utf-8")
tree = ast.parse(ops_src)
tables = None
for node in tree.body:
    if isinstance(node, ast.Assign) and any(
        isinstance(t, ast.Name) and t.id == "PHASE1_TABLES" for t in node.targets
    ):
        tables = ast.literal_eval(node.value)
check("phase1_tables_count_21", isinstance(tables, list) and len(tables) == 21, str(len(tables or [])))
check("phase1_tables_unique", isinstance(tables, list) and len(set(tables)) == len(tables or []))
check("ops_has_prod_path_guard", "PROD_DB_PATH = \"/opt/server/data/agent.db\"" in ops_src and "--allow-production" in ops_src)
check("ops_rollback_requires_stop_confirm", "--confirm-service-stopped" in ops_src)
check("ops_no_shell_deploy_commands", "systemctl restart" not in ops_src and "subprocess" in ops_src)

systemd = (DEPLOY / "systemd/10-phase1.conf").read_text(encoding="utf-8")
for needle in [
    'Environment="SERVER_EXECUTOR_ENABLED=false"',
    'Environment="APPROVAL_KEY_PROTECTOR=local_file"',
    'Environment="APPROVAL_KEY_DIR=/opt/server/secrets/approval_keys"',
    'Environment="ROOT_SIGNING_DIR=/opt/server/secrets/root_signing"',
]:
    check(f"systemd_has:{needle}", needle in systemd)

ws = (DEPLOY / "nginx/agent-channel-v2.conf").read_text(encoding="utf-8")
for needle in [
    "location = /agent-channel-v2",
    "proxy_pass http://127.0.0.1:8090;",
    "proxy_http_version 1.1;",
    "proxy_set_header Upgrade $http_upgrade;",
    'proxy_set_header Connection "upgrade";',
    "proxy_read_timeout 3600s;",
    "proxy_send_timeout 3600s;",
    "proxy_buffering off;",
    "proxy_cache off;",
    "location = /agent-channel",
]:
    check(f"nginx_ws_has:{needle}", needle in ws)
check("nginx_ws_comment_preserves_legacy", "原样保留" in ws)

sse = (DEPLOY / "nginx/runtime-sse.conf").read_text(encoding="utf-8")
for needle in [
    "location ^~ /api/v1/runtime/",
    "proxy_pass http://127.0.0.1:8090;",
    "proxy_http_version 1.1;",
    "proxy_buffering off;",
    "proxy_request_buffering off;",
    "proxy_cache off;",
    "proxy_read_timeout 3600s;",
    "proxy_send_timeout 3600s;",
]:
    check(f"nginx_sse_has:{needle}", needle in sse)
sse_code_lines = "\n".join(ln for ln in sse.splitlines() if not ln.lstrip().startswith("#"))
check("nginx_sse_not_global_http", "server {" not in sse_code_lines and "http {" not in sse_code_lines)

sql = (DEPLOY / "monitoring/phase1-alert-queries.sql").read_text(encoding="utf-8")
for tag in [f"A{i}_" for i in range(1, 11)]:
    check(f"monitoring_has:{tag}", tag in sql)

checklist = (DEPLOY / "PRELAUNCH_CHECKLIST.md").read_text(encoding="utf-8")
check("checklist_has_unchecked_items", "- [ ]" in checklist and "全部未勾选" in checklist)

failed = [c for c in CHECKS if not c[1]]
out = {"ok": not failed, "total": len(CHECKS), "failed": [{"name": n, "detail": d} for n, ok, d in failed if not ok],
       "checks": [{"name": n, "ok": ok, "detail": d} for n, ok, d in CHECKS]}
print(json.dumps(out, ensure_ascii=False, indent=2))
sys.exit(0 if out["ok"] else 1)