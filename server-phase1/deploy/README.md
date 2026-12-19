# Phase 1 服务端部署预备与兼容评审包（WP4）

**状态**：待审部署预备包，**未部署、未启用任何开关、未触碰生产 `/opt/server` / 生产 DB / nginx / systemd**。仅用于 G2 评审与后续运维按 `PRELAUNCH_CHECKLIST.md` 执行；G1 阶段禁止将本包应用于生产。

## 内容导航

| 文件 | 用途 |
|---|---|
| `DEPLOY_RUNBOOK.md` | 部署顺序、systemd drop-in 说明、nginx 片段放置/保留旧 `/agent-channel` 说明、旧 native 回归与禁用态断言 |
| `DB_MIGRATION_AND_BACKUP.md` | 备份/幂等迁移/校验/回滚命令，21 张 Phase 1 表清单，隔离 dry-run 证据 |
| `ROLLBACK_AND_MONITORING.md` | 触发条件、监控告警映射（A1–A10/H1–H3）、RTO ≤15 分钟回滚时间盒与清单 |
| `PRELAUNCH_CHECKLIST.md` | 上线前检查表（全部未勾选） |
| `scripts/phase1_db_ops.py` | 可移植（Linux/Windows Python 3）DB 备份、校验、迁移、回滚、隔离 dry-run 工具；生产路径写保护 |
| `scripts/verify_deploy_package.py` | 本包静态校验（文件/开关/nginx 指令/表清单），不访问生产 |
| `systemd/10-phase1.conf` | `desktop-agent.service` drop-in 待审内容（只钉 env，不改 ExecStart） |
| `nginx/agent-channel-v2.conf` | `/agent-channel-v2` WS Upgrade 长连接 + 旧 `/agent-channel` 保留说明/片段 |
| `nginx/runtime-sse.conf` | `/api/v1/runtime/` SSE 禁缓冲/禁缓存/长超时片段 |
| `monitoring/phase1-alert-queries.sql` | 只读监控/告警 SQL 模板（未接入监控） |

## 关键事实速览

- 旧 native `/agent-channel` 保留（`app/routers/agent_ws.py:20`）；新 v2 `/agent-channel-v2`（`app/phase1/ws.py:32`），query token 401 拒绝。
- 开关默认关：`SERVER_EXECUTOR_ENABLED=false`（`app/config.py:50-52`）；`ServerExecutorProvider` 永远禁用占位（`app/phase1/providers.py:74-93`）；`runtime_switches` 种子 `global/'' enabled=0`（`app/phase1/schema.py:385-390`）；无启用接口。
- 迁移：`app.db.init_db()` → `app.phase1.schema.migrate_phase1(c)`，幂等建 21 张 Phase1 表（+ `ws_ticket_consumed`）与补列；校验含 21 表、种子开关 0、`server_executor` 默认 false/硬禁用。
- RTO ≤15 分钟为流程目标；生产演练尚未执行（WP4 禁止触碰生产）。

## 本地已执行的验证（WP4 证据见 `report/dev/assets/phase1-server-wp4/`）

```powershell
cd D:\agent-workspace\server-phase1
# 1) 隔离临时库：备份→迁移两遍→校验→回滚 dry-run→回滚 apply→再迁移
.\.venv\Scripts\python.exe deploy\scripts\phase1_db_ops.py dryrun --workdir D:\agent-workspace\report\dev\assets\phase1-server-wp4\dryrun
# 2) 本包静态校验
.\.venv\Scripts\python.exe deploy\scripts\verify_deploy_package.py
```

结果记录于 WP4 报告 `D:\agent-workspace\report\dev\deploy-phase1-server-wp4-report.md`。所有生产命令（systemctl/nginx/生产 DB）均为待审手册内容，本轮未执行。