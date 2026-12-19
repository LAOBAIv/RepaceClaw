# Phase 1 回滚、监控告警与开关关闭断言（WP4，未部署/未演练生产）

> 本文件是 G2 上线前的待审清单与流程目标；**WP4 未修改生产、未接入监控、未演练生产回滚**。文中的 RTO ≤15 分钟是流程设计目标，仅在本地隔离库验证了“备份→两遍迁移→校验→恢复基线→再迁移”脚本链路，不等于生产 RTO 实测。

## 1. 开关默认关与“无启用接口”断言

| 断言 | 代码/数据依据（本地受控副本） | 上线前核对方式（G2） |
|---|---|---|
| `SERVER_EXECUTOR_ENABLED` 默认 false | `app/config.py:50-52`（缺省 `"false"`） | `systemctl show desktop-agent.service -p Environment` 含 `SERVER_EXECUTOR_ENABLED=false`；`GET /api/v1/runtime/status` 返回 `server_executor_enabled=false` |
| `ServerExecutorProvider` 恒禁用 | `app/phase1/providers.py:74-93`（`enabled=false`、`available=false`、`selectable=false`、`hard_disabled=true`、`reason=reserved_not_implemented`） | `GET /api/v1/executor-providers` 中 `server_reserved` 字段逐一核对；即使把 env 设为 true 仍为 `enabled=false`（单测/评审证据，不要求生产改 env 验证） |
| 无启用路由/管理接口 | 路由清单无修改 `SERVER_EXECUTOR_ENABLED` 或切换 provider 可用性的接口；`router.py:65-79` 仅只读状态 | 对路由表/OpenAPI 审阅；尝试以 `provider=server_reserved` 创建任务应 409 `provider_unavailable`（`store.py:719-721`），不落 `task_queue` |
| 全局 runtime 开关默认 0 | `app/phase1/schema.py:385-390` `INSERT OR IGNORE ... enabled=0` | DB 只读查询：`SELECT ... FROM runtime_switches WHERE enabled != 0` 返回 0 行（`monitoring/phase1-alert-queries.sql` A1/A4） |
| 设备默认未批准/未启用 | `schema.py:340-341` `runtime_enabled DEFAULT 0`、`approved DEFAULT 0` | `SELECT COUNT(*) FROM devices WHERE runtime_enabled=1`；上线后应为 0（除非 G2 另行批准某台设备，需单独记录审批） |
| v2 通道 token 不入 URL query | `app/phase1/ws.py:371` 401 `token_in_query_forbidden` 并审计 `ws_query_token_forbidden` | 代码评审 + 回归测试；nginx access log 不打印 query（复核现有日志格式） |

> 已知差距（不在 WP4 改代码）：`provider=server_reserved` 拒绝路径未写 `runtime_audit`（AC-32 原要求落 1 条审计）；上线前应由服务端主责在 G2 前补齐或书面评审接受，并启用 A2/A3 监控补位。

## 2. 监控信号与告警规则（模板，未接入生产）

SQL 文件：`deploy/monitoring/phase1-alert-queries.sql`（只读查询；在只读副本或维护窗口执行，不得在高负载生产主库直接做全表扫描）。下方为应接入现有监控/值班的规则建议，具体指标采集器未部署。

| 编号 | 级别 | 触发条件 | 查询/信号 | 立即动作 |
|---|---|---|---|---|
| A1 | P0 | 任意 `runtime_switches.enabled != 0`（global/tenant/device/task） | SQL A1 | 立即关闭该开关（三级停用），核对 `runtime_switch_set` 审计是谁/何时打开，暂停放量 |
| A2 | P0 | 出现 `runtime='resident' AND provider != 'device_local'` 的任务 | SQL A2 | 立即停止派发、取消任务、排查是否出现 `server_reserved` 实际执行；命中即回滚触发 |
| A3 | P0 | `runtime_audit` 出现 `server_reserved`/`server_executor`/`provider_unavailable` 记录 | SQL A3 | 人工复核每一条；若是绕过尝试/误调用，按安全事件处理，保留证据 |
| A4 | P1 | 缺失 `runtime_switches` global 默认关行 | SQL A4 | 迁移/种子异常；按 DB 备份回滚或补种子前先停服务 |
| A5 | P1 | 已批准启用设备在线率 <80% 持续 5 分钟 | SQL A5（online 阈值 45s，约 3 个心跳周期） | 按 QA §12.6 追加回滚触发评估；检查 WS 代理/心跳/服务健康 |
| A6 | P1 | active/grace lease 超过 `grace_deadline` 仍未释放 | SQL A6 | 检查 sweeper/时钟同步，必要时由管理员取消任务 |
| A7 | P1 | pending 审批已过 `expires_at` | SQL A7 | 检查过期清扫与时钟；拒绝/关闭悬挂审批 |
| A8 | P1 | 15 分钟内 WS 鉴权/claim 拒绝或错误突增 | SQL A8 | 排查 token 泄漏尝试、旧客户端重连风暴、代理 401/400；必要时封禁来源 |
| A9 | P1 | `canceling` 超过 `cancel_deadline`（10s 强停）未终态 | SQL A9 | 检查 device 连接/强制执行链路；记录故障任务 |
| A10 | 信息 | 24h 审批拒绝/取消/吊销/停用/开关变更计数 | SQL A10 | 值班日审计巡检 |
| H1 | P1 | `/health` 非 200 或 `desktop-agent.service` 非 active | 外部探针/`systemctl is-active` | 按回滚流程处理 |
| H2 | P1 | nginx 5xx/502 或 `/agent-channel-v2` 返回 404/502（应为 401/403 无 token） | nginx 日志/黑盒探针 | 核对 nginx 片段是否合并错误，执行 nginx 回滚 |
| H3 | P1 | 日志出现 `clock_unsynced` / `server_time_invalid` / `token_rejected` 突增 | 应用日志 | 检查时钟/签名 attestation/设备 token，fail-closed 期间不强行绕开 |

**日志/审计不落敏感值**：审批 token、device token、密钥种子、`JWT_SECRET`、请求 body 中的凭据不得进入告警文本或值班群；SQL A3 的 `detail_json` 输出仅限内部受控排查。

## 3. 回滚触发条件（任一命中即启动，不等待人工讨论）

1. A2/A3 命中：出现 `server_reserved` 实际任务或执行记录。
2. A1 命中：任何 runtime 开关被非预期打开，或 `SERVER_EXECUTOR_ENABLED` 被改为 true / provider 变为可选。
3. 迁移校验失败、服务启动失败、`/health` 持续非 200、旧 native `/agent-channel` 回归失败（影响现网 PC）。
4. 跨租户/越权、审批绕过、token 泄露、审批 token 经 worker 可见等 P0 安全事件。
5. 在线率 <80% 持续 5 分钟（QA §12.6）。
6. 上线后 15 分钟内出现无法在 5 分钟内定位并止血的 P0/P1 回归。

## 4. 回滚步骤与 RTO ≤15 分钟时间盒（计划目标）

**T+0～2 min｜发现与宣布**
- 值班确认触发条件，宣布回滚；通知服务端/PC 主责与 QA；保留现场日志与证据（不回滚删除证据）。
- 停止新任务派发；若存在开关打开，先执行三级停用（租户/设备/任务）并记录。

**T+2～5 min｜应用层止血**
- 视影响选择：`systemctl stop desktop-agent.service`（切断新连接；旧 native 设备会短暂断连，需窗口说明）
- 或先恢复 nginx 到变更前备份并 `reload`，阻断 v2 流量（`/agent-channel-v2` 不再对外）。
- 采集 `systemctl status`、`journalctl -u desktop-agent --since` 最近日志、备份 manifest、nginx diff。

**T+5～10 min｜回退变更（按触发面取最小集）**
1. **DB**：`phase1_db_ops.py rollback --db /opt/server/data/agent.db --backup <verified-backup> --apply --confirm-service-stopped --allow-production`（整库恢复；自动校验 digest 与备份一致、清 `-wal/-shm`）。
2. **systemd**：删除 `/etc/systemd/system/desktop-agent.service.d/10-phase1.conf` → `systemctl daemon-reload`。
3. **nginx**：恢复 `/opt/server/backups/phase1/nginx-sso-domains.pre-phase1` 到 `/etc/nginx/sites-available/sso-domains` → `nginx -t` → `systemctl reload nginx`。
4. **应用代码**（若已部署新版）：从 `/opt/server/_bak-YYYYMMDD-phase1/` 恢复变更前文件（或回切上一发布目录），核对 SHA-256 与备份一致；重启服务。
5. 若仅 DB 迁移问题且应用代码完全向后兼容：可先停服务恢复 DB 再启动旧版，无需回退代码。

**T+10～13 min｜启动与验证**
- `systemctl start desktop-agent.service`；`systemctl is-active desktop-agent.service` = `active`。
- `curl -fsS http://127.0.0.1:8090/health` → `{"status":"ok","version":"0.1.0"}`。
- 若回退到旧版：验证旧 native `/agent-channel` 受控测试设备重连/心跳；`/agent-channel-v2` 如仍由旧版 nginx 暴露应返回 404 或由 nginx 回退关闭。
- 若仅回退 DB 而保留新代码：DB 只读查询确认 Phase1 表消失/恢复基线（或 `rollback` 输出 `matches_backup_snapshot=true`）；服务启动不报 schema 错误。

**T+13～15 min｜收口**
- 记录：触发时间、触发规则、执行命令、备份路径/sha256、恢复耗时、验证输出、遗留影响；如 15 分钟内未能恢复，升级事故响应并保留现场，不得反复覆盖 DB。
- 回滚后复盘：修复缺陷、补测试、重新走 G2 门禁；未重新评审不得再次部署。

**演练门槛**：G2 前需在隔离环境/预发按本清单完整演练至少 1 次并记录实际耗时（WP4 只完成本地 DB dry-run，**不是**完整回滚演练）。

## 5. 回滚动作清单（可勾选）

- [ ] 触发规则编号：______；发现时间：______；宣布时间：______
- [ ] 已停止新任务 / 三级停用（如适用）并留审计
- [ ] 已备份当前故障现场（DB 副本、日志、nginx 配置、代码版本）
- [ ] DB 已从 `<backup>` 恢复且 `rollback` 输出 `ok=true` / `matches_backup_snapshot=true`
- [ ] systemd drop-in 已移除并 `daemon-reload`（如本次安装）
- [ ] nginx 已恢复并 `nginx -t` 通过、`reload` 成功（如本次修改）
- [ ] 应用代码已回切并启动成功（如本次部署）
- [ ] `/health` 200，旧 native `/agent-channel` 回归通过
- [ ] 开关/提供方禁用态复核：`runtime_switches enabled!=0` 为 0 行；`server_reserved` 仍不可选
- [ ] 证据与复盘记录已归档

> 说明：本文件中的命令与路径需 G2 运维按当日实际生产布局核对后执行；WP4 未在生产运行其中任何一条。