# Phase 1 通道与 WP3 本机 E2E 说明（G1 本地受控副本）

> 仅用于 `D:\agent-workspace\server-phase1` 开发与测试，不部署、不启用生产开关、不触碰 `/opt/server` 或生产 DB。

## 通道分工（WP3 旧 native 共存）

| 通道 | 认证 | 协议 | 说明 |
|---|---|---|---|
| `ws://<host>/agent-channel` | URL query `?token=<device_token>`（旧 PC 兼容） | 旧 native（`registered` / `heartbeat` / `tool_call` / `tool_result`） | 恢复旧客户端连接，不断现有 PC；代码在 `app/routers/agent_ws.py` |
| `ws://<host>/agent-channel-v2` | 仅 `Authorization: Bearer <device_token>` 或一次性 ticket header（`X-RC-Ticket` / `Authorization: Ticket`）；URL query token/ticket 返回 HTTP 401 `token_in_query_forbidden` | Phase 1 v2 状态机 | 代码在 `app/phase1/ws.py`，`WS_PATH=/agent-channel-v2` |

旧 native 的 REST（`/api/v1/devices/register` 等）保持不变；Phase 1 v1/v2 动态路由仍在 `/api/v1/runtime/*`。

## WP3 新增协议要点

- `runtime_result` 上行：服务端同事务更新终态并追加两个独立 `task_seq` 的 SSE 投影 `runtime_result`、`done`；返回 `runtime_ack{accepted, code, duplicate, terminal_status, terminal_task_seq, runtime_result_task_seq, task_seqs}`。终态重放幂等：`accepted=false, code="task_terminal", terminal_status=<原终态>, terminal_task_seq=<done 的 task_seq>`，不新增事件。
- SSE `/api/v1/runtime/tasks/{task_id}/events`：`id:` 恒为 `task_seq`；`Last-Event-ID` 与 `?since_seq=` 冲突返回 400 `since_seq_conflict`；非法/负数归一为 0；终态重复读取幂等并立即结束；keepalive 15s。
- Device token refresh：设备 WS 已认证且当前 token 剩余 ≤48h，或管理员调用 `POST /api/v1/runtime/devices/{id}/tokens/refresh`（owner/platform_admin）时，服务端经 WS 下发 `device_token_refresh{refresh_id, token, jti, expires_at, token_version}`；heartbeat 重发同一 `refresh_id`；设备上行 `device_token_refresh_ack{refresh_id, jti|new_jti}` 后切换 `devices.current_jti` 并将旧 jti 标 `rotated/revoked`；ack 丢失时新 jti 首次 WS 握手成功同样切换。旧 jti 握手 4401 `token_rotated`。`revoke`/禁用/重登记递增 `token_version` 并吊销旧+待生效新 token。
- Broker key bundle/status：`POST /api/v1/runtime/devices/{id}/broker-keys/sync`（owner/platform_admin）或设备上行 `broker_key_sync` 触发根签名 `key_bundle`/`key_status` 下行；`POST .../broker-keys/rotate`（可 `{"revoke_previous": true}`）轮换活动审批密钥、递增 `bundle_seq`/`status_seq`，撤销旧密钥时额外下发 `key_revocation`；WS 循环每 `BROKER_KEY_STATUS_INTERVAL_S`（默认 30s）周期下发新 `key_status`。表 `broker_key_bundles`/`broker_key_statuses`/`key_revocations` 持久化，`device_signing_keys` 含 `previous`/`revoked` 生命周期。
- 审批签名密钥保护：`app/phase1/key_protection.py` 提供可替换接口 `ApprovalKeyProtector`；G1/测试默认 `local_file`（`APPROVAL_KEY_DIR` 下按设备/kid 存 32 字节 seed 文件，DB 仅存 `localfile:v1:<相对引用>`）；`APPROVAL_KEY_PROTECTOR=dpapi`（Windows）或通过 `register_key_protector` 接入 KMS 适配器。旧 `g1hex:` 行首次使用时自动迁移重包裹。

## 本机 E2E 夹具（`scripts/e2e_phase1_local.py`）

夹具只用临时目录里的 SQLite、dev root signing key、隔离 approval key 目录，全局 runtime 开关仅在该临时 DB 内开启；监听 `127.0.0.1`，绝不使用生产 DB/配置。

固定值（本地开发专用 secret）：

- `device_id = dev_e2e_local`
- `device_jti = dt_e2e_local_fixed`（固定 deterministic local device token，有效期至 2100）
- `boot_id = boot_e2e_001`，`worker_id = browser_use-1`
- `user_id = u_e2e_local`（owner/member，仅本地夹具）
- 默认端口 `18090`
- WS：`ws://127.0.0.1:18090/agent-channel-v2`
- HTTP：`http://127.0.0.1:18090`

### 一键跑通（真实本地网络 WS，不依赖 TestClient）

```powershell
cd D:\agent-workspace\server-phase1
.\.venv\Scripts\python scripts\e2e_phase1_local.py --mode demo --port 18090
```

预期最后一行形如：

```text
E2E_OK {"e2e": "ok", "device_id": "dev_e2e_local", ... "terminal_task_seq": ..., "sse_replay_idempotent": true, ...}
```

`--mode demo` 内部会以临时目录启动 `--mode serve` 子进程，再用真实 `ws://127.0.0.1:18090/agent-channel-v2` 跑：
`device_hello -> hello_ack -> lease_acquire -> broker_lease_grant -> runtime_event(observe) -> ack -> approval_request -> 用户 HTTP allow -> broker_grant/approval_resume -> runtime_result -> runtime_ack -> SSE 幂等校验`。

### 供 PC Supervisor 连接（常驻夹具服务）

```powershell
cd D:\agent-workspace\server-phase1
.\.venv\Scripts\python scripts\e2e_phase1_local.py --mode serve --port 18090 --workdir D:\agent-workspace\server-phase1\.e2e-local
```

启动后终端打印 `RC_E2E_FIXTURE {json}`，同时写入 `<workdir>\fixture.json`，包含 `ws_url`、`http_base`、固定的 `device_id`/`device_token`/`device_jti`/`boot_id`/`worker_id`、`user_token`、预创建 `task_id`、临时 DB/root/approval-key 路径。PC Supervisor 用 `Authorization: Bearer <device_token>` 连接 `ws_url`，按 v2 协议跑 `device_hello -> lease_acquire -> runtime_event -> approval_request`（审批由夹具用户 `user_token` 调 `POST /api/v1/runtime/approvals/{id}/decision` 或由测试驱动）`-> runtime_result`。注意固定 token 的 `exp` 为本地开发固定值，仅允许在 `127.0.0.1` 临时 DB 使用。