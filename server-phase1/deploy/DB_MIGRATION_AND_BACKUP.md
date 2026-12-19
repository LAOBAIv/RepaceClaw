# Phase 1 DB 备份、迁移与回滚（WP4 运维手册，未执行于生产）

> 状态：**仅脚本与隔离临时库 dry-run**。本轮未连接/未读取生产 DB `/opt/server/data/agent.db`，未修改生产 `/opt/server`、systemd 或 nginx。G1 阶段禁止把这些命令用于生产；G2 书面批准后才可由运维按 `PRELAUNCH_CHECKLIST.md` 执行。

## 1. 工具与安全闸

脚本：`deploy/scripts/phase1_db_ops.py`（Python 3 标准库 + 仓库内 `app.db.init_db()`；Linux 上用 `/opt/server/.venv/bin/python`，Windows 本地用 `.venv\Scripts\python.exe`）。

| 子命令 | 作用 | 默认是否写库 | 生产路径保护 |
|---|---|---|---|
| `backup` | SQLite **只读 URI** 打开源库，经 online backup API 生成整库备份 + SHA-256/完整性/表清单 manifest | 只写备份目录，不写源库 | 无需 `--apply`；生产执行仍需 G2 |
| `validate` | 只读校验：`integrity_check=ok`、21 张 Phase 1 表齐全、种子开关 `global/''` `enabled=0`、无任何 `enabled!=0` 开关、`SERVER_EXECUTOR_ENABLED=false`、`ServerExecutorProvider` 硬禁用 | 否 | 只读 |
| `migrate` | 未带 `--apply` 只打印计划，不打开/创建 DB；带 `--apply` 则设置 `DB_PATH` 并调用 `app.db.init_db()`（内部执行 `migrate_phase1`，全 `CREATE TABLE IF NOT EXISTS` + `_ensure` 补列 + `INSERT OR IGNORE` 种子） | 否（不带 `--apply`） | `--apply` 命中 `/opt/server/**` 必须显式 `--allow-production`，否则退出码 1 `REFUSED` |
| `rollback` | 不带 `--apply` 仅校验备份并打印恢复步骤；带 `--apply` 要求 `--confirm-service-stopped`（+ 生产 `--allow-production`），用备份整库覆盖目标 DB 并清理 `-wal/-shm`，再比对恢复后 schema digest 与备份一致 | 否（不带 `--apply`） | 同上；无 `--confirm-service-stopped` 直接拒绝 |
| `dryrun` | 在指定 workdir 新建隔离临时库：构造旧基线 → 备份 → 迁移两遍 → 校验 → 回滚 dry-run（不改库）→ 回滚 apply → 比对基线 → 再次迁移校验 | 仅临时目录 | 无生产路径参数；不访问 `/opt/server` |

**回滚策略**：Phase 1 迁移只新增表/列，不删除旧列；生产回滚以**停止服务 + 整库恢复迁移前备份**为准（最稳、可验证），不做逐表 `DROP` 的“反向 DDL”。恢复后运行旧版应用即可（旧表/旧列未变；新增表不阻塞旧代码）。

## 2. 迁移内容（`app/phase1/schema.py:22-389`）

21 张 Phase 1 表（`verify_phase1_migration.py` 与 `phase1_db_ops.py` 校验清单一致）：

`task_queue`, `task_leases`, `task_report_cursors`, `task_report_events`, `runtime_events`, `task_steps`, `idempotency_keys`, `runtime_approvals`, `approval_tokens`, `runtime_switches`, `runtime_tenant_policies`, `control_signing_roots`, `control_root_rotations`, `device_signing_keys`, `broker_key_bundles`, `broker_key_statuses`, `key_revocations`, `device_tokens`, `device_token_refreshes`, `device_outbox`, `runtime_audit`。

另有 WP2 一次性 WS ticket 消耗表 `ws_ticket_consumed`（`schema.py:303-308`，合计 22 张新建表；校验脚本把前 21 张列为必需，`ws_ticket_consumed` 作为附加存在性报告）。

补列（幂等 `_ensure`）：
- `tasks`：`runtime`（默认 `native`，历史行不变）、`provider`, `worker_id`, `lease_id`, `attempt`, `queue_pos`, `error_code`, `cancel_reason`, `policy_json`, `policy_digest`, `updated_at`, `tenant_id`, `connection_state`, `boot_id`, `cancel_deadline`；
- `devices`：`mode`, `provider`, `capability_details`, `protocol_epoch`（默认 1）, `token_version`, `current_jti`, `runtime_enabled`（默认 0）, `approved`（默认 0）, `disabled_at`, `disabled_reason`, `last_seen`, `busy`, `boot_id`, `tenant_id`, `server_time_seq`, `server_time_last_ms`, `device_fingerprint_sha256`；
- `task_events`：`task_seq`, `event_type`, `payload_json`, `source`, `source_report_seq`（及 `done` 唯一部分索引，旧数据有重复 `done` 时迁移不失败）；
- `approval_tokens` / `broker_key_bundles` / `broker_key_statuses` 的兼容补列（`schema.py:369-383`）。

种子开关：`INSERT OR IGNORE INTO runtime_switches('global','',0,'drain','default_off','system',<ts>)`（`schema.py:385-390`）。**只插入不覆盖**；任何已存在值不被迁移改写。

## 3. G2 生产窗口标准命令（本轮未执行）

以下命令供 G2 批准后的运维直接复制；尖括号占位由运维按当日时间/哈希填写。

```bash
# 0) 预检（只读）：确认服务单元、版本、DB 权限/磁盘
systemctl cat desktop-agent.service
systemctl is-active desktop-agent.service
df -h /opt/server
ls -l /opt/server/data/agent.db

# 1) 停止服务（维护窗口，避免写入竞争；记录开始时间）
systemctl stop desktop-agent.service
systemctl is-active desktop-agent.service || true

# 2) 迁移前整库备份（只读源库；输出 manifest 含 sha256/integrity_check/表清单）
/opt/server/.venv/bin/python /opt/server/deploy/scripts/phase1_db_ops.py backup \
  --db /opt/server/data/agent.db --out /opt/server/backups/phase1 --label pre-phase1
# 记录输出中的 backup 路径与 sha256；确认 integrity_check == "ok"

# 3) 幂等迁移（显式确认生产路径；脚本执行两次以证明幂等，第二次应无 schema 变化）
/opt/server/.venv/bin/python /opt/server/deploy/scripts/phase1_db_ops.py migrate \
  --db /opt/server/data/agent.db --apply --allow-production
/opt/server/.venv/bin/python /opt/server/deploy/scripts/phase1_db_ops.py migrate \
  --db /opt/server/data/agent.db --apply --allow-production

# 4) 迁移校验（21 表 + global 开关 enabled=0 + 无任何 enabled!=0 + ServerExecutor 硬禁用）
/opt/server/.venv/bin/python /opt/server/deploy/scripts/phase1_db_ops.py validate \
  --db /opt/server/data/agent.db
# 期望退出码 0 且输出 "ok": true；否则立即走第 7 节回滚，不启动服务

# 5) 启动服务并做旧 native 回归 + 健康检查（详见 DEPLOY_RUNBOOK.md）
systemctl start desktop-agent.service
curl -fsS http://127.0.0.1:8090/health
```

## 4. 回滚（RTO ≤15 分钟，计划目标，未演练生产）

```bash
# 触发后立即停止服务
systemctl stop desktop-agent.service

# 先 dry-run 核对备份完整性与恢复计划（不写库）
/opt/server/.venv/bin/python /opt/server/deploy/scripts/phase1_db_ops.py rollback \
  --db /opt/server/data/agent.db \
  --backup /opt/server/backups/phase1/agent-pre-phase1-<UTCstamp>.db

# 确认 dry-run "ok": true 后执行整库恢复（脚本会校验 digest 匹配备份、清理 -wal/-shm）
/opt/server/.venv/bin/python /opt/server/deploy/scripts/phase1_db_ops.py rollback \
  --db /opt/server/data/agent.db \
  --backup /opt/server/backups/phase1/agent-pre-phase1-<UTCstamp>.db \
  --apply --confirm-service-stopped --allow-production

# 恢复后启动旧版本并回归
systemctl start desktop-agent.service
curl -fsS http://127.0.0.1:8090/health
```

若恢复失败：保留现场 DB 副本（复制为 `agent.db.failed-<stamp>`），不要反复覆盖；换用上一份已验证备份或按 `ROLLBACK_AND_MONITORING.md` 升级处理。

## 5. 本地隔离 dry-run 证据（已执行，WP4）

命令（在 `D:\agent-workspace\server-phase1`）：

```powershell
.\.venv\Scripts\python.exe deploy\scripts\phase1_db_ops.py dryrun --workdir D:\agent-workspace\report\dev\assets\phase1-server-wp4\dryrun
```

结果（完整 JSON：`report\dev\assets\phase1-server-wp4\dryrun-output.json`，进程级明细：`...\dryrun\run-<stamp>\dryrun-evidence.json`）：

| 检查 | 结果 |
|---|---|
| 基线旧库（仅 legacy `app.db.SCHEMA` + 3 条样例行） | 27 表，Phase 1 表 0 张，无 `runtime_switches` |
| 迁移前备份 | exit 0，`integrity_check=ok`，manifest + sha256 生成 |
| 迁移第 1 遍 | exit 0；总表 53（legacy 27 + 新建 Phase1 21 + `ws_ticket_consumed` 1 + `init_db` 其他基础迁移表 4）；Phase1 21 张齐全 |
| 迁移第 2 遍 | exit 0；`schema_digest` 与第 1 遍完全一致（幂等） |
| 迁移校验 | `ok=true`；`global/''` `enabled=0`、`reason=default_off`；`runtime_switches` 启用数 0；`SERVER_EXECUTOR_ENABLED=false`；`server_reserved` `hard_disabled=true`、`reason=reserved_not_implemented` |
| 回滚 dry-run | exit 0，`wrote_db=false`，库 `schema_digest` 未变 |
| 回滚 apply | exit 0；恢复后 27 表、Phase 1 表 0 张、`schema_digest == 基线` |
| 回滚后再迁移 | exit 0；校验通过；`schema_digest` 与首次迁移后一致 |
| 生产路径保护 | `migrate --db /opt/server/data/agent.db --apply`（未给 `--allow-production`）→ exit 1 `REFUSED`；未创建/未打开文件（证据 `prod-guard-apply-refused.txt`、`prod-guard-dryrun.json`） |

> 本地 dry-run 的“旧库”由 `app.db.SCHEMA` 构造，不等于生产库真实数据；生产表数量/数据分布以 G2 窗口的真实备份 manifest 为准。本轮未读取生产库。