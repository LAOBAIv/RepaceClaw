-- Phase 1 只读监控/告警查询（WP4 模板，未接入生产监控、未执行于生产库）
-- 用法（G2 部署后，运维在只读副本或 maintenance 窗口用 sqlite3 -readonly / 只读 URI 执行）：
--   sqlite3 -readonly /opt/server/data/agent.db < phase1-alert-queries.sql
-- 预期：除 devices/approvals 信息态外，所有告警查询返回 0 行。

-- A1 [P0] 任何 runtime 开关被打开（默认必须为 0；global/tenant/device/task 都不允许非 0）
SELECT 'A1_switch_enabled' AS alert, scope, scope_id, enabled, reason, updated_by, updated_at
FROM runtime_switches WHERE enabled != 0;

-- A2 [P0] 出现非 device_local 的 resident 任务（server_reserved 绝不应落库执行）
SELECT 'A2_non_device_provider_task' AS alert, task_id, runtime, provider, status, error_code
FROM tasks WHERE runtime = 'resident' AND COALESCE(provider, '') != 'device_local';

-- A3 [P0] 审计中出现 server_reserved / server_executor 相关记录（任何命中都要人工复核）
SELECT 'A3_server_executor_audit' AS alert, id, ts, device_id, task_id, action, result, detail_json
FROM runtime_audit
WHERE detail_json LIKE '%server_reserved%' OR action LIKE '%server_executor%' OR detail_json LIKE '%provider_unavailable%';

-- A4 [P1] runtime_switches 缺少 global 默认关种子（迁移未完成或被误删）
SELECT 'A4_missing_global_seed' AS alert
WHERE NOT EXISTS (
  SELECT 1 FROM runtime_switches WHERE scope = 'global' AND scope_id = '' AND enabled = 0
);

-- A5 [P1] 设备在线率（已批准且启用的设备中，45s 内有 last_seen 的比例；<80% 触发回滚评估）
SELECT 'A5_device_online_ratio' AS metric,
       COUNT(*) AS approved_enabled_devices,
       COALESCE(SUM(CASE WHEN last_seen IS NOT NULL
                          AND last_seen >= (CAST(strftime('%s','now') AS INTEGER) * 1000 - 45000)
                         THEN 1 ELSE 0 END), 0) AS online_devices
FROM devices
WHERE approved = 1 AND runtime_enabled = 1 AND disabled_at IS NULL;

-- A6 [P1] 处于 grace 或已超过 grace_deadline 仍未收尾的 lease（可能卡死/计时异常）
SELECT 'A6_stale_lease' AS alert, lease_id, task_id, device_id, worker_id, state,
       expires_at, grace_deadline, offline_at
FROM task_leases
WHERE state IN ('active', 'grace')
  AND COALESCE(grace_deadline, expires_at) < (CAST(strftime('%s','now') AS INTEGER) * 1000);

-- A7 [P1] 待审批已过期但仍为 pending（审批清理未生效 / 计时异常）
SELECT 'A7_expired_pending_approval' AS alert, approval_id, task_id, step_id, status, expires_at
FROM runtime_approvals
WHERE status = 'pending' AND expires_at < CAST(strftime('%s','now') AS INTEGER);

-- A8 [P1] 近 15 分钟内被拒绝的 WS 鉴权/解析错误（突增提示 token 泄露尝试、旧客户端风暴或代理错误）
SELECT 'A8_recent_ws_rejections' AS alert, action, result, COUNT(*) AS n
FROM runtime_audit
WHERE ts >= strftime('%Y-%m-%dT%H:%M:%S', 'now', '-15 minutes')
  AND (action LIKE 'ws_%' OR action LIKE 'device_claim%' OR result LIKE 'reject%' OR result LIKE 'error%')
GROUP BY action, result ORDER BY n DESC;

-- A9 [P1] 处于 canceling 且已过 cancel_deadline 的任务（10s 强制取消未收尾）
SELECT 'A9_cancel_overdue' AS alert, task_id, status, cancel_reason, cancel_deadline
FROM tasks
WHERE status = 'canceling' AND cancel_deadline IS NOT NULL
  AND cancel_deadline < (CAST(strftime('%s','now') AS INTEGER) * 1000);

-- A10 [信息] 近 24h 关键安全动作计数（审批拒绝/取消/吊销/设备停用）
SELECT 'A10_security_actions_24h' AS metric, action, result, COUNT(*) AS n
FROM runtime_audit
WHERE ts >= strftime('%Y-%m-%dT%H:%M:%S', 'now', '-24 hours')
  AND action IN ('approval_decided', 'runtime_task_cancel_requested', 'device_tokens_revoked',
                 'device_disabled', 'runtime_switch_set')
GROUP BY action, result ORDER BY n DESC;