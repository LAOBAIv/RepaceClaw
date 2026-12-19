# Phase 1 服务端部署/回滚 Runbook（WP4 预备包，未部署）

> **硬边界**：本文件是 G2 评审用的待审变更说明与操作手册。WP4 未修改生产 `/opt/server`、`/etc/systemd/system`、`/etc/nginx`、生产 DB，也未启用任何开关或重启服务。G1（契约 v2.3 §1.4）仅允许编码与测试；G2 需 v2.2 §5.4 七项证据 + QA/安全/法务书面复签，才可合并/发布/安装/真实执行。`SERVER_EXECUTOR_ENABLED=false` 与 `ServerExecutorProvider` 禁用不随 G2 解除，任何启用需另立契约评审。

## 1. 基线事实（来自既有运维记录；本轮未连生产复核）

| 项 | 值 | 来源 |
|---|---|---|
| 主机/目录 | `ssh volc`（root@118.196.72.0），控制面 `/opt/server` | 既有报告（如 `deploy-plan-qa.md`、`deploy-phase1-server-wp3-report.md`） |
| 服务 | systemd `desktop-agent.service`；`EnvironmentFile=/opt/server/.env`；`ExecStart=/opt/server/.venv/bin/python -m uvicorn app.main:app --host 0.0.0.0 --port 8090 --log-level info` | `server-browser-eval-tool-report.md:151-163`、`server-admin-password-report.md:16` |
| 生产 DB | `/opt/server/data/agent.db`（SQLite WAL；仅 G2 窗口由运维操作） | 既有报告；WP4 未连接 |
| nginx | `/etc/nginx/sites-available/sso-domains`；`ai.repaceclaw.com` 的 `location ^~ /api/` 反代 `127.0.0.1:8090`，已有 `proxy_buffering off` / `proxy_read_timeout 3600s` / `proxy_cache off`；设备通道域名 `agent.repaceclaw.com` | `account-avatar-server-report.md:13-20`、`avatar-sync-server-report.md:24,51-69`、`deploy-plan-qa.md:42` |
| 现有通道 | 旧 native `/agent-channel`（`app/routers/agent_ws.py:20`）仍兼容；Phase 1 v2 为 `/agent-channel-v2`（`app/phase1/ws.py:32`） | WP3 报告、代码 |
| 开关默认 | `SERVER_EXECUTOR_ENABLED=false`（`app/config.py:50-52`）；`ServerExecutorProvider.describe()` 恒 `enabled/available/selectable=false`、`hard_disabled=true`（`app/phase1/providers.py:74-93`）；全局 runtime 开关种子 `enabled=0`（`app/phase1/schema.py:385-390`） | 本轮只读代码 + 隔离 dry-run |

> 上表用于评审对齐，不代表本轮重新读取过生产配置；正式应用前必须由运维重新核对单元、nginx、端口与 DB 状态。

## 2. 部署包布局（G2 时复制到 `/opt/server/deploy/`，本轮仅在本地 `server-phase1/deploy/`）

```text
deploy/
├── README.md
├── DEPLOY_RUNBOOK.md                 # 本文件
├── DB_MIGRATION_AND_BACKUP.md        # DB 备份/幂等迁移/校验/回滚
├── ROLLBACK_AND_MONITORING.md        # 触发、告警、RTO ≤15min 清单
├── PRELAUNCH_CHECKLIST.md            # 上线前检查表（全部未勾选）
├── scripts/phase1_db_ops.py          # 备份/迁移/校验/回滚/dryrun
├── systemd/10-phase1.conf            # systemd drop-in 待审内容
├── nginx/agent-channel-v2.conf       # v2 WS + 旧 /agent-channel 兼容片段
├── nginx/runtime-sse.conf            # /api/v1/runtime/ 无缓冲 SSE 片段
└── monitoring/phase1-alert-queries.sql
```

另需 G2 发布包携带已评审的应用代码与依赖清单（来自受控副本 `server-phase1`，WP4 不改代码/不打包）。生产代码备份命名沿用既有习惯（如 `/opt/server/_bak-YYYYMMDD-phase1/`），由运维在部署前创建并记录 SHA-256。

## 3. systemd 变更说明（`deploy/systemd/10-phase1.conf`）

**变更性质**：新增 drop-in，不改原 unit 的 `ExecStart`、`User`、端口或 `EnvironmentFile`。

**安装路径（仅 G2 执行）**：`/etc/systemd/system/desktop-agent.service.d/10-phase1.conf`

**内容效果**：
- `Environment="SERVER_EXECUTOR_ENABLED=false"`：显式钉死硬闸；即使 `/opt/server/.env` 或环境里误配为 true，systemd 注入的环境优先（`app/config.py:24` 对已有环境变量不覆盖），应用内 `ServerExecutorProvider` 亦独立硬编码禁用（`providers.py:74-93`）。
- `APPROVAL_KEY_PROTECTOR=local_file`、`APPROVAL_KEY_DIR=/opt/server/secrets/approval_keys`、`ROOT_SIGNING_DIR=/opt/server/secrets/root_signing`：固定审批密钥与根签名密钥目录在 `/opt/server/secrets` 之外独立目录树，避免随发布覆盖。

**密钥目录准备（G2）**：
```bash
install -d -m 0700 -o root -g root /opt/server/secrets
install -d -m 0700 -o root -g root /opt/server/secrets/approval_keys
install -d -m 0700 -o root -g root /opt/server/secrets/root_signing
# 根签名密钥与审批密钥由 G2 流程按契约 §4 生成/导入；不得放入 git、日志、备份公共目录
```
> `local_file` 保护器是 G1/测试默认；生产上线前应按安全评审决定是否改用 KMS/DPAPI 适配器。本包**不**提供/不声称生产 KMS 集成。

**安装与核对（G2；本轮不执行）**：
```bash
install -d -m 0755 /etc/systemd/system/desktop-agent.service.d
install -m 0644 /opt/server/deploy/systemd/10-phase1.conf \
  /etc/systemd/system/desktop-agent.service.d/10-phase1.conf
systemctl daemon-reload
systemctl cat desktop-agent.service desktop-agent.service.d/10-phase1.conf
# 确认环境值（不打印 JWT_SECRET 等秘密）
systemctl show desktop-agent.service -p Environment | tr ' ' '\n' | grep -E 'SERVER_EXECUTOR_ENABLED|APPROVAL_KEY|ROOT_SIGNING'
```
核对 `SERVER_EXECUTOR_ENABLED=false` 后再按第 5 节执行 DB 迁移与启动。`systemctl daemon-reload` / `restart` 均属于部署动作，**WP4 未执行**。

**回滚**：删除 drop-in 文件 → `systemctl daemon-reload` → 重启服务（并配合 DB/nginx 回滚，见 `ROLLBACK_AND_MONITORING.md`）。删除 drop-in 后 `config.py` 环境默认仍为 false。

## 4. nginx 变更说明（片段待审，未应用）

### 4.1 设备通道 `deploy/nginx/agent-channel-v2.conf`

- 放到 **`agent.repaceclaw.com` 的 443 server 块**内。
- 新增 `location = /agent-channel-v2`：`proxy_pass http://127.0.0.1:8090`、`proxy_http_version 1.1`、`Upgrade`/`Connection "upgrade"`、`proxy_read_timeout/proxy_send_timeout 3600s`、关闭缓冲/缓存。
- **保留旧 `/agent-channel`**：若现有配置已有 `location /agent-channel` 或 `location = /agent-channel`，原样保留，**不要**粘贴片段里第 2 段（重复 location 会导致 `nginx -t` 失败，且改变旧 PC 升级路径）；只有确认缺失时才补齐。应用前后均需验证旧代理仍在。
- v2 应用层拒绝 URL query token/ticket（401），只接受 `Authorization: Bearer` 或一次性 ticket header；nginx 不记录 query string 到访问日志的既有配置需另行复核（G2 安全项）。

### 4.2 运行时 API/SSE `deploy/nginx/runtime-sse.conf`

- 放到承载 `/api/v1/runtime/*` 的 443 server 块（以线上 `nginx -T` 的 host→server 映射为准；现有 `ai.repaceclaw.com` 已有 `^~ /api/` SSE 相关配置，但需确认任务 SSE 实际走哪个域名，避免只改了一个域名）。
- `location ^~ /api/v1/runtime/` 比 `^~ /api/` 更长，优先命中；`proxy_buffering off`、`proxy_request_buffering off`、`proxy_cache off`、`proxy_read_timeout/proxy_send_timeout 3600s`、`proxy_http_version 1.1`、`Connection ""`。应用 SSE 响应已带 `Cache-Control: no-cache`、`X-Accel-Buffering: no`（`app/phase1/router.py:326-329`），keepalive `: ping` 15s（`router.py:322-324`）。
- 不要影响既有静态资源、`/console/`、`/api/` 的其他路由。

### 4.3 应用前核对/应用/回滚命令（G2；本轮不执行）

```bash
# 备份 nginx 现有配置（含 sites-enabled 实际引用）
cp -a /etc/nginx/sites-available/sso-domains /opt/server/backups/phase1/nginx-sso-domains.pre-phase1
nginx -T > /opt/server/backups/phase1/nginx-before.txt 2>&1
grep -nE 'server_name|location .*agent-channel|location .*api/' /etc/nginx/sites-available/sso-domains

# 按上面位置人工合并片段（保留原 /agent-channel）；然后：
nginx -t
systemctl reload nginx
systemctl is-active nginx

# 路由冒烟（不携带 token，不探测旧 /agent-channel 在线设备连接）
curl -s -o /dev/null -w '%{http_code}\n' https://agent.repaceclaw.com/health           # 期望 200 JSON
curl -s -o /dev/null -w '%{http_code}\n' https://agent.repaceclaw.com/agent-channel-v2 # 期望 401/403，非 404/502
# 旧 /agent-channel 回归：不在生产用 curl 造 WS 连接（同 device 单连接语义可能踢掉在线 PC）；
# 使用既有 native 回归测试（pytest）与 G2 维护窗口内的受控测试设备验证。
```

回滚 nginx：恢复备份文件 → `nginx -t` → `systemctl reload nginx`；核对 `nginx -T` 与备份一致。

## 5. 部署顺序（仅 G2 窗口；与 `DB_MIGRATION_AND_BACKUP.md` 配套）

1. 核对 `PRELAUNCH_CHECKLIST.md` A 段（G2 七项证据与三方复签已归档）。
2. 备份现有生产代码与 nginx 配置；准备 `/opt/server/deploy/` 包与密钥目录。
3. 停止 `desktop-agent.service`；做 DB 备份（`phase1_db_ops.py backup`），记录 manifest/sha256。
4. 安装应用代码与 drop-in；运行 `phase1_db_ops.py migrate --apply --allow-production` 两遍；运行 `validate`；必须 `ok=true`。
5. 启动 `desktop-agent.service`；确认 `/health` 与旧 native `/agent-channel` 回归（pytest/受控测试设备）。
6. 合并 nginx 片段 → `nginx -t` → `reload`；验证 v2 路由返回 401/403、SSE 经代理无缓冲（用本地测试任务 + 计时观察 ping）。
7. 启用观察：确认全局开关仍 0、`/api/v1/executor-providers` 中 `server_reserved` 不可选且 `enabled=false`；**不开启任何 runtime 开关**（是否在 G2 后另行授权开放属独立决定）。
8. 记录证据到 `report/dev/assets/phase1-server-wp4/` 风格目录并更新运维记录。

## 6. 旧 native 回归与无启用接口断言（G2 验收必查）

- 旧 `/agent-channel`：`app/routers/agent_ws.py:20` 注册原路径，旧 `?token=` 行为保留；测试 `tests/test_phase1_ws.py::test_legacy_native_agent_channel_query_token_still_works` 覆盖。
- v2 `/agent-channel-v2`：`app/phase1/ws.py:32`；query token 401 `token_in_query_forbidden`。
- 无启用路由：路由表无任何打开 `SERVER_EXECUTOR_ENABLED` 或把 `server_reserved` 置为可用的接口；`GET /api/v1/executor-providers` 由 `providers.list_providers` 返回禁用占位（`router.py:65-67`、`providers.py:74-115`）。
- 创建任务指向 `server_reserved`：`store.create_runtime_task` 对非 `device_local` 的 provider 返回 409 `provider_unavailable`（`app/phase1/store.py:719-721`），不落 `task_queue`。**已知差距**：该拒绝分支当前未写 `runtime_audit`（AC-32 要求“落 1 条审计”）；WP4 不改代码，列为 G2 前待补齐项或评审接受项，监控查询 A2/A3 可用于发现异常落库。
- `GET /api/v1/runtime/status` 返回 `server_executor_enabled=false`、`server_executor_hard_disabled=true`（`router.py:70-79`）。

## 7. 本轮未做/不能声称

- 未部署、未安装 drop-in、未 reload nginx、未重启 `desktop-agent`、未连接/修改生产 DB、未启用任何开关。
- 未实测生产 nginx/systemd 当前配置；片段为按既有运维记录编写的待审模板，应用前需 `nginx -t` 与人工合并核对。
- 未生产演练回滚，RTO≤15 分钟是流程目标与本地隔离 dry-run 支持，不是生产实测值。