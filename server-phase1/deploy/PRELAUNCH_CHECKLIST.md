# Phase 1 服务端上线前检查表（G2 门禁；WP4 未执行，全部未勾选）

> 用法：仅当 G2 书面批准后，由运维/服务端主责逐项执行并填写“证据/执行人/时间”。**当前 WP4 状态：仅脚本、模板与隔离 dry-run 完成；下列任何生产项均未执行。**

## A. G2 门禁与批准（全部满足才允许开始部署）

- [ ] 契约 v2.3 §1.4 G2 条件满足：v2.2 §5.4 七项证据（含 `server_time` 篡改/重放负向、observe 命名、审批闭环等）已归档
- [ ] QA + 安全 + 法务书面复签已取得并附链接/编号
- [ ] Phase 1 范围确认：仅本地 Windows 节点（M1）；M2/72h 为 Phase 2，Cua 为 Phase 3
- [ ] 确认本次**不**启用 `SERVER_EXECUTOR_ENABLED`、不启用 `ServerExecutorProvider`、不打开任何 runtime 开关；如计划开放设备任务需另行明确授权与回滚责任人
- [ ] 维护窗口、值班人、回滚决策人、通知对象已确定
- [ ] **已知差距处置**：`provider=server_reserved` 拒绝未写 `runtime_audit`（AC-32）已修复并通过测试，或 QA 书面接受并以监控 A2/A3 补位

## B. 变更前备份与准备

- [ ] 生产单元现状已只读核对：`systemctl cat desktop-agent.service`（ExecStart/EnvironmentFile/User）与本包假设一致
- [ ] 生产 nginx 现状已只读核对：`nginx -T > nginx-before.txt`，确认 `/agent-channel` 现有 location 与 API/SSE 所在 server 块
- [ ] 变更前代码备份已创建（路径/ SHA-256 记录）：`/opt/server/_bak-YYYYMMDD-phase1/`
- [ ] nginx 配置备份已创建：`/opt/server/backups/phase1/nginx-sso-domains.pre-phase1`
- [ ] `/opt/server/deploy/` 包齐全（README、Runbook、DB_MIGRATION、ROLLBACK、Checklist、scripts、systemd、nginx、monitoring）
- [ ] 密钥目录已按 G2 安全评审准备：`/opt/server/secrets/{approval_keys,root_signing}` 权限 0700；根密钥/审批密钥生产保护方案已评审（localfile 是否替换为 KMS/DPAPI 有结论）
- [ ] 磁盘空间 ≥ 备份 + 临时恢复所需（`df -h /opt/server` 记录）

## C. DB 备份、迁移与校验（详见 `DB_MIGRATION_AND_BACKUP.md`）

- [ ] 已停止 `desktop-agent.service`（如采用停机迁移）并确认无新写入
- [ ] 已运行 `phase1_db_ops.py backup --db /opt/server/data/agent.db --out /opt/server/backups/phase1 --label pre-phase1`，退出码 0、`integrity_check=ok`；备份路径/sha256 已记录于值班记录
- [ ] 已运行迁移第 1 遍 `migrate --apply --allow-production`，退出码 0
- [ ] 已运行迁移第 2 遍 `migrate --apply --allow-production`，退出码 0 且无 schema 变更（幂等证据）
- [ ] 已运行 `validate --db /opt/server/data/agent.db`，退出码 0，`ok=true`：
  - [ ] `phase1_tables_missing=[]`（21 张必需表）
  - [ ] `global_switch_seed.enabled=0`、`reason=default_off`
  - [ ] `runtime_switches_enabled_count=0`
  - [ ] `server_executor_enabled_env_default=false`
  - [ ] `server_provider.enabled/available/selectable=false`、`hard_disabled=true`、`reason=reserved_not_implemented`
- [ ] 迁移输出（含 `validate` JSON、备份 manifest）已归档到证据目录

## D. systemd 与环境

- [ ] `/etc/systemd/system/desktop-agent.service.d/10-phase1.conf` 已按 G2 评审安装（若 G2 决定不安装，需记录理由；此时 `.env` 仍必须保证 `SERVER_EXECUTOR_ENABLED=false`）
- [ ] `systemctl daemon-reload` 成功
- [ ] `systemctl show desktop-agent.service -p Environment` 显示 `SERVER_EXECUTOR_ENABLED=false`、`APPROVAL_KEY_PROTECTOR=local_file`、`APPROVAL_KEY_DIR`/`ROOT_SIGNING_DIR` 指向预期路径（输出中不含秘密值）
- [ ] 启动 `desktop-agent.service` 后 `systemctl is-active` = `active`；`curl -fsS http://127.0.0.1:8090/health` 返回 200 JSON
- [ ] 启动日志无 schema/密钥加载错误；`journalctl -u desktop-agent --since` 已留存

## E. nginx 与通道

- [ ] `agent.repaceclaw.com` server 块已添加 `location = /agent-channel-v2`（WS Upgrade、长超时、禁缓冲/缓存）
- [ ] 旧 `/agent-channel` location **保留原配置**（或缺失时按片段补齐）；无重复 location
- [ ] `/api/v1/runtime/` 所在 server 块已添加无缓冲 SSE location（按 `nginx -T` 确认域名映射；如多域名承载 API 均已覆盖）
- [ ] `nginx -t` 通过；`systemctl reload nginx` 成功；`systemctl is-active nginx` = `active`
- [ ] 公网/内网 `/health` 200 JSON
- [ ] `https://agent.repaceclaw.com/agent-channel-v2` 无 token 返回 401/403（非 404/502）；不得在 query 带 token
- [ ] 旧 native 回归通过（受控测试设备连接 `/agent-channel` 成功；**未**用生产 curl 探测在线设备连接）；测试记录归档
- [ ] v2 测试设备 `hello→lease→event→approval→done` 闭环在 G2 环境验证（如 G2 仅部署控制面而暂不开放设备，记录为未启用/不适用，并确认 `/agent-channel-v2` 不接受无效 token）

## F. 禁用态与旧功能回归

- [ ] `GET /api/v1/executor-providers` 返回含 `server_reserved` 且 `available=false`、`selectable=false`、`enabled=false`、`hard_disabled=true`、`reason=reserved_not_implemented`
- [ ] `GET /api/v1/runtime/status` 返回 `server_executor_enabled=false`、`server_executor_hard_disabled=true`
- [ ] 以 `provider=server_reserved` 创建任务被拒绝（409 `provider_unavailable`），无任务落库、无执行
- [ ] 旧 native REST `/api/v1/devices/*`、旧 `/api/v1/tasks`、旧 SSE `/api/v1/tasks/{id}/events` 回归抽测通过
- [ ] `runtime_switches WHERE enabled != 0` 返回 0 行；未新增任何启用接口/开关
- [ ] 全量 Phase 1 测试在发布候选版本上重跑通过（含旧 native WS 测试；记录 pytest 输出与提交/文件哈希）

## G. 监控告警

- [ ] `monitoring/phase1-alert-queries.sql` 已在只读副本/维护窗口试跑并确认语法/输出
- [ ] A1–A3（P0：开关、非 device_local 任务、server_reserved 审计）已接入现有告警/值班巡检，责任人和通知渠道明确
- [ ] A4–A9 及 H1–H3 至少接入健康探针与日常巡检（记录负责人）
- [ ] 告警文本不包含 token/密钥/敏感 body；日志保留与访问权限符合安全要求
- [ ] 告警演练/静默策略已确认，避免维护窗口误报或漏报

## H. 回滚准备与演练

- [ ] 按 `ROLLBACK_AND_MONITORING.md` 第 4 节确认回滚决策人、时间盒与命令路径
- [ ] 回滚所需备份（DB、代码、nginx）路径/哈希已写入值班记录并双人核对
- [ ] 在预发/隔离环境完成一次完整回滚演练（DB+nginx+systemd/代码）并记录实际耗时（目标 ≤15 min）；**WP4 仅做了本地 DB dry-run，此项尚未满足**
- [ ] 回滚验证命令（`/health`、旧 native 回归、禁用态查询、`enabled!=0=0`）已列在值班卡片
- [ ] 回滚后不得自动重试部署；复盘与重新 G2 评审流程明确

## I. 交付后收口

- [ ] 部署/验证/监控输出归档到 `report/dev/assets/phase1-server-wp4/` 风格证据目录
- [ ] 更新运维记录与 `deploy-plan-qa.md`/契约相关外部文档版本记录（不覆盖历史，按修订追加）
- [ ] 未声称任何未实测项；若发生例外（如未安装 drop-in / 未接监控）已在交付说明中明确标注并取得 QA 接受

---

**WP4 执行状态声明**：以上复选框均为未勾选状态；本轮只读源码与文档、在隔离临时 SQLite 上执行 dry-run、生成部署包模板与文档，未对生产环境执行任何检查表动作。