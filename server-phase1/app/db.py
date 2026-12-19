"""SQLite 数据访问层。

开发期用 SQLite，接口按 Repository 组织，后续换 Postgres 只需替换实现。
"""
import json
import logging
import re
import secrets
import sqlite3
import time
import uuid
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

from . import config

logger = logging.getLogger("db")


def now_iso() -> str:
    """本机（北京时间）ISO-8601，时区偏移带冒号（如 +08:00），SQLite date()/datetime() 可直接解析。"""
    base = time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime())
    if len(base) >= 5:
        return base[:-2] + ":" + base[-2:]
    return base


def local_date(offset_days: int = 0) -> str:
    """北京自然日 YYYY-MM-DD；仅用于与 substr(created_at,1,10) 比较，兼容新旧时间格式。"""
    return time.strftime("%Y-%m-%d", time.localtime(time.time() + offset_days * 86400))


def local_dt_cutoff(before_seconds: int) -> str:
    """北京时间截止点 YYYY-MM-DDTHH:MM:SS；与 substr(ts,1,19) 比较，兼容新旧时间格式。"""
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(time.time() - before_seconds))


DEFAULT_AGENT_PROMPT = "你是 RepaceClaw 智能助手，回答简洁、准确。"
LEGACY_AGENT_PROMPT_MARK = "桌面助手"


_ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def _base32(n: int, width: int) -> str:
    out = []
    for _ in range(width):
        out.append(_ULID_ALPHABET[n & 31])
        n >>= 5
    return "".join(reversed(out))


def ulid() -> str:
    """128 位 ULID：48 位毫秒时间戳 + 80 位随机数，Crockford base32，26 字符。

    时间戳在前，保证同机按时间单调；不使用自增整数作为对外消息 ID。
    """
    ms = int(time.time() * 1000) & ((1 << 48) - 1)
    rand = secrets.randbits(80)
    return _base32(ms, 10) + _base32(rand, 16)


@contextmanager
def conn():
    Path(config.DB_PATH).parent.mkdir(parents=True, exist_ok=True)
    c = sqlite3.connect(config.DB_PATH, timeout=15)
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA journal_mode=WAL")
    c.execute("PRAGMA busy_timeout=5000")
    try:
        yield c
        c.commit()
    finally:
        c.close()


SCHEMA = """
CREATE TABLE IF NOT EXISTS devices (
    device_id     TEXT PRIMARY KEY,
    owner_id      TEXT NOT NULL,
    display_name  TEXT NOT NULL,
    kind          TEXT NOT NULL DEFAULT 'remote',
    os            TEXT,
    capabilities  TEXT NOT NULL DEFAULT '[]',
    agent_version TEXT,
    platform      TEXT,
    os_version    TEXT,
    arch          TEXT,
    shell         TEXT,
    shell_version TEXT,
    last_seen_at  TEXT,
    created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session_runtime (
    session_id  TEXT PRIMARY KEY,
    device_id   TEXT,
    updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
    task_id     TEXT PRIMARY KEY,
    session_id  TEXT,
    parent_session_id TEXT,
    device_id   TEXT,
    instruction TEXT NOT NULL,
    status      TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    started_at  TEXT,
    ended_at    TEXT,
    result      TEXT,
    reasoning_effort TEXT
);

CREATE TABLE IF NOT EXISTS task_events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id     TEXT NOT NULL,
    seq         INTEGER NOT NULL,
    type        TEXT NOT NULL,
    payload     TEXT NOT NULL,
    created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_task ON task_events(task_id, seq);

CREATE TABLE IF NOT EXISTS approvals (
    id           TEXT PRIMARY KEY,
    task_id      TEXT NOT NULL,
    action       TEXT NOT NULL,
    params       TEXT,
    status       TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    decided_at   TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
    id           TEXT PRIMARY KEY,
    tenant_id    TEXT NOT NULL DEFAULT 'repaceclaw',
    parent_id    TEXT,
    title        TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'running',
    workspace_id TEXT,
    device_id    TEXT,
    pinned       INTEGER NOT NULL DEFAULT 0,
    title_manual INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
);

-- 部门与数据权限（2.2）
CREATE TABLE IF NOT EXISTS departments (
    id         TEXT PRIMARY KEY,
    tenant_id  TEXT NOT NULL,
    parent_id  TEXT,
    name       TEXT NOT NULL,
    path       TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dept_members (
    user_id    TEXT NOT NULL,
    dept_id    TEXT NOT NULL,
    is_primary INTEGER NOT NULL DEFAULT 1,
    role       TEXT NOT NULL DEFAULT 'member',
    PRIMARY KEY(user_id, dept_id)
);

CREATE TABLE IF NOT EXISTS data_acl (
    object_type    TEXT NOT NULL,
    object_id      TEXT NOT NULL,
    tenant_id      TEXT NOT NULL,
    owner_dept_id  TEXT,
    owner_user_id  TEXT,
    visibility     TEXT NOT NULL DEFAULT 'dept',
    PRIMARY KEY(object_type, object_id)
);

CREATE TABLE IF NOT EXISTS data_grants (
    id           TEXT PRIMARY KEY,
    object_type  TEXT NOT NULL,
    object_id    TEXT NOT NULL,
    grantee_type TEXT NOT NULL,
    grantee_id   TEXT NOT NULL,
    level        TEXT NOT NULL DEFAULT 'read',
    expires_at   TEXT,
    granted_by   TEXT,
    created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_grants_object ON data_grants(object_type, object_id);

CREATE TABLE IF NOT EXISTS data_objects (
    id            TEXT PRIMARY KEY,
    tenant_id     TEXT NOT NULL DEFAULT 'repaceclaw',
    owner_dept_id TEXT,
    owner_user_id TEXT,
    visibility    TEXT NOT NULL DEFAULT 'dept',
    kind          TEXT NOT NULL DEFAULT 'file',
    title         TEXT NOT NULL,
    mime          TEXT,
    size_bytes    INTEGER NOT NULL DEFAULT 0,
    sha256        TEXT,
    storage_path  TEXT,
    tags          TEXT,
    deleted_at    TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_data_owner_dept ON data_objects(owner_dept_id);
CREATE INDEX IF NOT EXISTS idx_data_kind ON data_objects(kind);
CREATE INDEX IF NOT EXISTS idx_data_created ON data_objects(created_at);

-- 产物元数据索引：服务端默认不存产物内容，只存索引与来源设备/holder；仅手动上传后 state=uploaded 并落盘
CREATE TABLE IF NOT EXISTS artifacts (
    data_id        TEXT NOT NULL,
    version        INTEGER NOT NULL DEFAULT 1,
    tenant_id      TEXT NOT NULL DEFAULT 'repaceclaw',
    owner_dept_id  TEXT,
    owner_user_id  TEXT,
    session_id     TEXT NOT NULL,
    device_id      TEXT NOT NULL,
    sha256         TEXT NOT NULL,
    size_bytes     INTEGER NOT NULL DEFAULT 0,
    filename       TEXT NOT NULL,
    mime           TEXT,
    state          TEXT NOT NULL DEFAULT 'device_only',
    storage_path   TEXT,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    deleted_at     TEXT,
    PRIMARY KEY (data_id, version)
);
CREATE INDEX IF NOT EXISTS idx_artifacts_session ON artifacts(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_artifacts_device ON artifacts(device_id);

-- 产物 holder：同一产物可由多台设备提供；在线状态由 hub 实时计算，不落库
CREATE TABLE IF NOT EXISTS artifact_holders (
    data_id      TEXT NOT NULL,
    version      INTEGER NOT NULL,
    device_id    TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    last_seen_at TEXT,
    PRIMARY KEY (data_id, version, device_id)
);
CREATE INDEX IF NOT EXISTS idx_artifact_holders_device ON artifact_holders(device_id);

-- 会话文件关联：严格单会话归属，一个 data 对象同一时间只能绑定一个会话
CREATE TABLE IF NOT EXISTS session_files (
    session_id TEXT NOT NULL,
    data_id    TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(session_id, data_id),
    UNIQUE(data_id)
);
CREATE INDEX IF NOT EXISTS idx_session_files_session ON session_files(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_session_files_data ON session_files(data_id);

CREATE TABLE IF NOT EXISTS users (
    user_id       TEXT PRIMARY KEY,
    display_name  TEXT,
    password_hash TEXT,
    avatar_url    TEXT,
    updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tenants (
    id                  TEXT PRIMARY KEY,
    name                TEXT NOT NULL,
    type                TEXT NOT NULL DEFAULT 'personal',
    owner_user_id       TEXT,
    plan_id             TEXT,
    seats               INTEGER NOT NULL DEFAULT 1,
    used_seats          INTEGER NOT NULL DEFAULT 0,
    status              TEXT NOT NULL DEFAULT 'active',
    expire_at           TEXT,
    data_retention_days INTEGER NOT NULL DEFAULT 30,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tenants_type_status ON tenants(type, status);

CREATE TABLE IF NOT EXISTS audit_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    ts          TEXT NOT NULL,
    user_id     TEXT,
    dept_id     TEXT,
    action      TEXT,
    object_type TEXT,
    object_id   TEXT,
    result      TEXT,
    detail      TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_object ON audit_log(object_type, object_id);

-- 套餐 / 订阅 / 连接器 / 偏好设置 / 登录会话 / 模型目录（设置弹窗与模型页）
CREATE TABLE IF NOT EXISTS plans (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    price       REAL NOT NULL DEFAULT 0,
    cycle       TEXT NOT NULL DEFAULT 'monthly',
    features    TEXT NOT NULL DEFAULT '[]',
    quota_limit INTEGER NOT NULL DEFAULT 0,
    sort        INTEGER NOT NULL DEFAULT 0,
    enabled     INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS subscriptions (
    user_id     TEXT PRIMARY KEY,
    tenant_id   TEXT NOT NULL DEFAULT 'repaceclaw',
    plan_id     TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'active',
    renew_at    TEXT,
    seats       INTEGER NOT NULL DEFAULT 1,
    used_seats  INTEGER NOT NULL DEFAULT 1,
    updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS connectors (
    id          TEXT PRIMARY KEY,
    tenant_id   TEXT NOT NULL DEFAULT 'repaceclaw',
    name        TEXT NOT NULL,
    kind        TEXT NOT NULL DEFAULT 'connector',
    status      TEXT NOT NULL DEFAULT 'enabled',
    is_system   INTEGER NOT NULL DEFAULT 0,
    version     TEXT,
    desc        TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schedules (
    id          TEXT PRIMARY KEY,
    tenant_id   TEXT NOT NULL DEFAULT 'repaceclaw',
    user_id     TEXT NOT NULL,
    title       TEXT NOT NULL,
    cron_expr   TEXT NOT NULL,
    prompt      TEXT NOT NULL,
    device_id   TEXT,
    session_id  TEXT,
    enabled     INTEGER NOT NULL DEFAULT 1,
    last_run_at TEXT,
    last_task_id TEXT,
    next_run_at TEXT,
    last_error  TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_schedules_tenant_user ON schedules(tenant_id, user_id, enabled);
CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(enabled, next_run_at);

CREATE TABLE IF NOT EXISTS pref_settings (
    user_id     TEXT PRIMARY KEY,
    tenant_id   TEXT NOT NULL DEFAULT 'repaceclaw',
    prefs       TEXT NOT NULL DEFAULT '{}',
    updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_sessions (
    sid         TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL,
    tenant_id   TEXT NOT NULL DEFAULT 'repaceclaw',
    device      TEXT,
    ip          TEXT,
    last_seen   TEXT NOT NULL,
    current     INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);

CREATE TABLE IF NOT EXISTS model_catalog (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    context     TEXT,
    price_in    REAL NOT NULL DEFAULT 0,
    price_out   REAL NOT NULL DEFAULT 0,
    enabled     INTEGER NOT NULL DEFAULT 1,
    updated_at  TEXT NOT NULL
);

-- 会话消息（聊天上下文）与 Agent 定义
CREATE TABLE IF NOT EXISTS chat_messages (
    id            TEXT PRIMARY KEY,
    session_id    TEXT NOT NULL,
    tenant_id     TEXT NOT NULL DEFAULT 'repaceclaw',
    owner_dept_id TEXT,
    role          TEXT NOT NULL,
    content       TEXT NOT NULL DEFAULT '',
    model         TEXT,
    agent_id      TEXT,
    reasoning_effort TEXT,
    tokens_in     INTEGER NOT NULL DEFAULT 0,
    tokens_out    INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_session_created ON chat_messages(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_chat_tenant ON chat_messages(tenant_id);

CREATE TABLE IF NOT EXISTS agents (
    id            TEXT PRIMARY KEY,
    tenant_id     TEXT NOT NULL DEFAULT 'repaceclaw',
    name          TEXT NOT NULL,
    model         TEXT,
    system_prompt TEXT,
    skills        TEXT NOT NULL DEFAULT '[]',
    enabled       INTEGER NOT NULL DEFAULT 1,
    is_default    INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS skills (
    id            TEXT PRIMARY KEY,
    tenant_id     TEXT NOT NULL DEFAULT 'repaceclaw',
    name          TEXT NOT NULL,
    description   TEXT,
    version       TEXT,
    author        TEXT,
    tags          TEXT NOT NULL DEFAULT '[]',
    source        TEXT NOT NULL DEFAULT 'upload',
    source_ref    TEXT,
    install_path  TEXT NOT NULL,
    manifest      TEXT,
    enabled       INTEGER NOT NULL DEFAULT 1,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
);
"""

WECOM_PLUGIN_SCHEMA = """
CREATE TABLE IF NOT EXISTS wecom_plugin_connections (
    tenant_id       TEXT NOT NULL,
    user_id         TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'connected',
    account_label   TEXT,
    config_dir_rel  TEXT,
    connected_at    TEXT,
    last_test_at    TEXT,
    last_test_ok    INTEGER,
    last_error      TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    PRIMARY KEY (tenant_id, user_id)
);
CREATE TABLE IF NOT EXISTS wecom_plugin_auth_sessions (
    auth_id         TEXT PRIMARY KEY,
    tenant_id       TEXT NOT NULL,
    user_id         TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'pending',
    authorize_url   TEXT,
    qr_path         TEXT,
    error_message   TEXT,
    pid             INTEGER,
    created_at      TEXT NOT NULL,
    expires_at      TEXT NOT NULL,
    finished_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_wecom_auth_user ON wecom_plugin_auth_sessions(tenant_id, user_id, status);
"""


def _parse_plugin_id_list(raw: Any) -> list[str]:
    if isinstance(raw, list):
        return [str(x) for x in raw if x]
    if not raw:
        return []
    try:
        val = json.loads(raw) if isinstance(raw, str) else raw
    except (TypeError, ValueError):
        return []
    if isinstance(val, list):
        return [str(x) for x in val if x]
    return []

VALID_SESSION_STATUS = {"running", "active", "done", "archived"}
# 生成归属僵尸回收阈值：running 超过该秒数视为卡死，读取时自动回落
GENERATION_TTL_SECONDS = 300
DEFAULT_TENANT = config.DEFAULT_TENANT
ROOT_DEPT_ID = "dept_root"
# 内置系统会话「随手问」：固定 id，置顶独立会话，不可删除/改名/移动/挂父
CASUAL_SESSION_ID = "casual"
CASUAL_TITLE = "随手问"
VALID_VISIBILITY = {"private", "dept", "dept_tree", "custom", "tenant"}
VALID_GRANTEE_TYPE = {"dept", "user"}
VALID_GRANT_LEVEL = {"read", "write"}
VALID_MEMBER_ROLE = {"manager", "member"}
VALID_DATA_KIND = {"file", "knowledge", "tool_output"}
MAX_UPLOAD_BYTES = 64 * 1024 * 1024


def _ensure_column(c: sqlite3.Connection, table: str, column: str, ddl: str) -> None:
    cols = [r[1] for r in c.execute(f"PRAGMA table_info({table})")]
    if column not in cols:
        c.execute(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}")


def init_db() -> None:
    with conn() as c:
        c.executescript(SCHEMA)
        # 幂等补列：tasks.session_id 可空、不写默认值，历史行不受影响
        _ensure_column(c, "tasks", "session_id", "TEXT")
        # 父子会话持久化列（老库无此列时补列；新建库已在 SCHEMA 中）
        _ensure_column(c, "sessions", "parent_id", "TEXT")
        _ensure_column(c, "tasks", "parent_session_id", "TEXT")
        c.execute("CREATE INDEX IF NOT EXISTS idx_sessions_parent_status ON sessions(parent_id, status)")
        c.execute("CREATE INDEX IF NOT EXISTS idx_tasks_parent_session ON tasks(parent_session_id)")
        # 数据对象权限元数据列
        _ensure_column(c, "sessions", "owner_dept_id", "TEXT")
        _ensure_column(c, "sessions", "owner_user_id", "TEXT")
        _ensure_column(c, "sessions", "visibility", "TEXT")
        _ensure_column(c, "sessions", "pinned", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(c, "tasks", "owner_dept_id", "TEXT")
        _ensure_column(c, "tasks", "owner_user_id", "TEXT")
        # 任务选用模型（可空，历史行保持 NULL）
        _ensure_column(c, "tasks", "model", "TEXT")
        _ensure_column(c, "tasks", "visibility", "TEXT")
        # 任务推理强度（low / medium / high，可空，历史行保持 NULL）
        _ensure_column(c, "tasks", "reasoning_effort", "TEXT")
        # 成员角色列（manager / member）
        _ensure_column(c, "dept_members", "role", "TEXT NOT NULL DEFAULT 'member'")
        # 数据对象软删列
        _ensure_column(c, "data_objects", "deleted_at", "TEXT")
        # 数据对象原始文件名（标题可重命名，文件名保留上传时原名；历史行回填 title）
        _ensure_column(c, "data_objects", "filename", "TEXT")
        c.execute("UPDATE data_objects SET filename=title WHERE filename IS NULL OR filename=''")
        # 任务携带的文件 id 列表（JSON 数组，可空；无会话任务用于本次规划注入）
        _ensure_column(c, "tasks", "file_ids", "TEXT")
        # 用户体系扩列（只加不删）
        _ensure_column(c, "users", "tenant_id", "TEXT")
        _ensure_column(c, "users", "role", "TEXT")
        _ensure_column(c, "users", "status", "TEXT NOT NULL DEFAULT 'active'")
        _ensure_column(c, "users", "phone", "TEXT")
        _ensure_column(c, "users", "email", "TEXT")
        _ensure_column(c, "users", "created_at", "TEXT")
        _ensure_column(c, "users", "last_login_at", "TEXT")
        _ensure_column(c, "users", "must_change_pwd", "INTEGER NOT NULL DEFAULT 0")
        # 账号头像 URL（历史行为 NULL，GET /auth/me 统一回落空字符串）
        _ensure_column(c, "users", "avatar_url", "TEXT")
        # 用户软删（历史行 NULL；软删后保留行与审计，不再出现在列表/席位统计中）
        _ensure_column(c, "users", "deleted_at", "TEXT")
        _ensure_column(c, "users", "deleted_by", "TEXT")
        # 审计表补租户/IP 列（老行为不影响，旧行置 NULL）
        _ensure_column(c, "audit_log", "tenant_id", "TEXT")
        _ensure_column(c, "audit_log", "ip", "TEXT")
        # 会话绑定 Agent（默认 default；历史行回填 default）
        _ensure_column(c, "sessions", "agent_id", "TEXT NOT NULL DEFAULT 'default'")
        c.execute("UPDATE sessions SET agent_id='default' WHERE agent_id IS NULL OR agent_id=''")
        # 生成归属：当前流所属设备与起止时间（可空，空闲态清空）
        _ensure_column(c, "sessions", "generation_owner", "TEXT")
        _ensure_column(c, "sessions", "generation_started_at", "TEXT")
        # 系统会话标记（1 = 内置不可删改的会话，如「随手问」）
        _ensure_column(c, "sessions", "is_system", "INTEGER NOT NULL DEFAULT 0")
        # 标题是否由用户手动重命名（1 = 手动，父会话改名时不再覆盖；默认 0 = 跟随/自动）
        _ensure_column(c, "sessions", "title_manual", "INTEGER NOT NULL DEFAULT 0")
        # 消息是否被中途停止生成（1 = 停止时保留的 partial 回答）
        _ensure_column(c, "chat_messages", "stopped", "INTEGER NOT NULL DEFAULT 0")
        # 消息推理强度（low / medium / high，可空，历史行保持 NULL）
        _ensure_column(c, "chat_messages", "reasoning_effort", "TEXT")
        # 连接器 MCP 扩展列（transport / url / config）
        _ensure_column(c, "connectors", "transport", "TEXT NOT NULL DEFAULT 'stdio'")
        _ensure_column(c, "connectors", "url", "TEXT")
        _ensure_column(c, "connectors", "config", "TEXT NOT NULL DEFAULT '{}'")
        # 系统级连接器标记（1 = 底座运行时内置，非管理员不可见/不可改）
        _ensure_column(c, "connectors", "is_system", "INTEGER NOT NULL DEFAULT 0")
        # 会话/任务选中的内置插件（JSON 数组，如 ["wecom"]；历史行为 NULL）
        _ensure_column(c, "sessions", "plugin_ids", "TEXT")
        _ensure_column(c, "tasks", "plugin_ids", "TEXT")
        # 内置企业微信账号级连接与临时授权会话（按 tenant_id + user_id 隔离）
        c.executescript(WECOM_PLUGIN_SCHEMA)
        # 移动端操控电脑：只存指令元数据（不存文件内容），离线不排队
        c.executescript("""
CREATE TABLE IF NOT EXISTS mobile_commands (
    id             TEXT PRIMARY KEY,
    owner_user_id  TEXT NOT NULL,
    device_id      TEXT NOT NULL,
    action         TEXT NOT NULL,
    args           TEXT NOT NULL DEFAULT '{}',
    tool           TEXT NOT NULL,
    tool_args      TEXT NOT NULL DEFAULT '{}',
    summary        TEXT,
    status         TEXT NOT NULL DEFAULT 'awaiting_confirm',
    confirm_token  TEXT,
    created_at     TEXT NOT NULL,
    dispatched_at  TEXT,
    completed_at   TEXT,
    expires_at     TEXT NOT NULL,
    result         TEXT,
    error          TEXT
);
CREATE INDEX IF NOT EXISTS idx_mobile_commands_owner ON mobile_commands(owner_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mobile_commands_status ON mobile_commands(status);
""")
        # 管理员 AI 助理待确认操作（一次性、带过期时间；确认后写 audit_log）
        c.executescript("""
CREATE TABLE IF NOT EXISTS admin_assistant_proposals (
    id           TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL,
    action       TEXT NOT NULL,
    target_id    TEXT,
    target_name  TEXT,
    payload      TEXT NOT NULL DEFAULT '{}',
    summary      TEXT,
    status       TEXT NOT NULL DEFAULT 'pending',
    created_at   TEXT NOT NULL,
    expires_at   TEXT NOT NULL,
    confirmed_at TEXT,
    result       TEXT
);
CREATE INDEX IF NOT EXISTS idx_admin_assistant_proposals_principal
    ON admin_assistant_proposals(principal_id, status, created_at);
""")
        # 索引
        c.execute("CREATE INDEX IF NOT EXISTS idx_users_tenant ON users(tenant_id)")
        c.execute("CREATE INDEX IF NOT EXISTS idx_users_role ON users(role)")
        c.execute("CREATE INDEX IF NOT EXISTS idx_users_status ON users(status)")
        c.execute("CREATE INDEX IF NOT EXISTS idx_sessions_tenant ON sessions(tenant_id)")
        c.execute("CREATE INDEX IF NOT EXISTS idx_agents_tenant ON agents(tenant_id)")

        # 内置默认 Agent（幂等，已存在不覆盖）
        c.execute(
            "INSERT OR IGNORE INTO agents(id, tenant_id, name, model, system_prompt, skills,"
            " enabled, is_default, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            ("default", DEFAULT_TENANT, "默认助手", config.LLM_MODEL,
             DEFAULT_AGENT_PROMPT, "[]", 1, 1, now_iso()),
        )
        # 幂等迁移：仅替换仍含旧文案「桌面助手」的 Agent 提示词，其它数据不动
        c.execute(
            "UPDATE agents SET system_prompt=? WHERE system_prompt LIKE ?",
            (DEFAULT_AGENT_PROMPT, "%" + LEGACY_AGENT_PROMPT_MARK + "%"),
        )

        # 内置系统会话「随手问」（幂等）：固定 id，置顶独立会话，全租户可见
        c.execute(
            "INSERT OR IGNORE INTO sessions(id, tenant_id, parent_id, title, status, owner_dept_id,"
            " owner_user_id, visibility, pinned, agent_id, created_at, updated_at) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (CASUAL_SESSION_ID, DEFAULT_TENANT, None, CASUAL_TITLE, "active", ROOT_DEPT_ID,
             config.DEMO_USER, "tenant", 1, "default", now_iso(), now_iso()),
        )
        # 强制修正：标题/置顶/无父/系统标记固定；归档态恢复 active
        c.execute(
            "UPDATE sessions SET title=?, pinned=1, parent_id=NULL, is_system=1,"
            " agent_id=COALESCE(agent_id, 'default'),"
            " status=CASE WHEN status='archived' THEN 'active' ELSE status END WHERE id=?",
            (CASUAL_TITLE, CASUAL_SESSION_ID),
        )
        logger.info("system session '%s' ensured: title=%s pinned=1 parent_id=NULL",
                    CASUAL_SESSION_ID, CASUAL_TITLE)

        # 根部门幂等保证
        c.execute(
            "INSERT OR IGNORE INTO departments(id, tenant_id, parent_id, name, path, created_at)"
            " VALUES(?,?,?,?,?,?)",
            (ROOT_DEPT_ID, DEFAULT_TENANT, None, "根部门", f"/{ROOT_DEPT_ID}/", now_iso()),
        )
        # 存量对象收编：回填根部门、visibility 置 dept（只补空值，幂等）
        c.execute("UPDATE sessions SET owner_dept_id=? WHERE owner_dept_id IS NULL OR owner_dept_id=''", (ROOT_DEPT_ID,))
        c.execute("UPDATE sessions SET visibility='dept' WHERE visibility IS NULL OR visibility=''")
        c.execute("UPDATE tasks SET owner_dept_id=? WHERE owner_dept_id IS NULL OR owner_dept_id=''", (ROOT_DEPT_ID,))
        c.execute("UPDATE tasks SET visibility='dept' WHERE visibility IS NULL OR visibility=''")

        # 内置套餐（幂等，已存在不覆盖）
        ts = now_iso()
        plan_seeds = [
            ("free", "免费版", 0, "free",
             json.dumps(["基础对话", "标准模型", "10 次/月"], ensure_ascii=False), 10, 1),
            ("standard", "标准版", 99, "monthly",
             json.dumps(["全部模型", "优先响应", "500 次/月"], ensure_ascii=False), 500, 2),
            ("enterprise", "企业版", 299, "monthly",
             json.dumps(["团队协作", "专属额度", "100000 次/月"], ensure_ascii=False), 100000, 3),
        ]
        for pid, name, price, cycle, features, quota_limit, sort in plan_seeds:
            c.execute(
                "INSERT OR IGNORE INTO plans(id, name, price, cycle, features, quota_limit,"
                " sort, enabled, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                (pid, name, price, cycle, features, quota_limit, sort, 1, ts, ts),
            )
        # 内置连接器（幂等）
        connector_seeds = [
            ("c_newapi", "New API 模型网关", "connector", "enabled", "v1", "模型渠道与额度管理"),
            ("c_casdoor", "Casdoor 身份中心", "connector", "enabled", "v1", "OIDC 统一身份认证"),
            ("c_grant", "数据授权单", "plugin", "enabled", "v1", "跨部门数据授权"),
        ]
        for cid, name, kind, status, version, desc in connector_seeds:
            c.execute(
                "INSERT OR IGNORE INTO connectors(id, tenant_id, name, kind, status, version,"
                " desc, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
                (cid, DEFAULT_TENANT, name, kind, status, version, desc, ts, ts),
            )
        # 模型目录内置条目：仅目录为空时播种，避免管理员删除模型后重启又被种子加回
        cat_count = c.execute("SELECT COUNT(*) AS n FROM model_catalog").fetchone()["n"]
        if cat_count == 0:
            catalog_seeds = [
                ("deepseek-flash", "DeepSeek Flash", "1M", 0.001, 0.002, 1),
                ("deepseek-v4-pro", "DeepSeek V4 Pro", "1M", 0.0, 0.0, 1),
            ]
            seeded_ids = {row[0] for row in catalog_seeds}
            # 环境变量白名单中的额外模型（例如隔离测试的 mock-model）一并进入首次目录
            for mid in config.LLM_MODELS:
                if mid not in seeded_ids:
                    catalog_seeds.append((mid, mid, "", 0.0, 0.0, 1))
            for mid, name, context, pin, pout, enabled in catalog_seeds:
                c.execute(
                    "INSERT OR IGNORE INTO model_catalog(id, name, context, price_in, price_out,"
                    " enabled, updated_at) VALUES(?,?,?,?,?,?,?)",
                    (mid, name, context, pin, pout, enabled, ts),
                )

        # ---- 租户 / 账号回填（幂等，重复执行不覆盖既有显式值） ----
        ENTERPRISE_TENANT_ID = "ent_demo"
        demo_tenant = {u["user_id"]: u for u in config.DEMO_USERS}

        # 1) 演示企业租户（dept_a / dept_b 挂同一企业）
        c.execute(
            "INSERT OR IGNORE INTO tenants(id, name, type, owner_user_id, plan_id, seats,"
            " used_seats, status, expire_at, data_retention_days, created_at, updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (ENTERPRISE_TENANT_ID, "演示企业", "enterprise", "dept_a", "standard",
             10, 0, "active", None, 30, ts, ts),
        )

        # 2) 平台账号：admin 不占席位、tenant_id 置空
        admin_row = c.execute("SELECT * FROM users WHERE user_id=?", (config.DEMO_USER,)).fetchone()
        if admin_row:
            c.execute(
                "UPDATE users SET role='platform_admin', tenant_id=NULL, status='active',"
                " updated_at=? WHERE user_id=?", (ts, config.DEMO_USER),
            )

        # 3) 企业成员回填（dept_a 租户管理员 / dept_b 成员）；dept_b 不在 users 表则补建档
        enterprise_members = [("dept_a", "tenant_admin"), ("dept_b", "member")]
        for uid, role in enterprise_members:
            demo = demo_tenant.get(uid)
            existing = c.execute("SELECT * FROM users WHERE user_id=?", (uid,)).fetchone()
            if not existing:
                c.execute(
                    "INSERT INTO users(user_id, display_name, password_hash, status, role,"
                    " tenant_id, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)",
                    (uid, uid, (demo or {}).get("password_hash"), "active", role,
                     ENTERPRISE_TENANT_ID, ts, ts),
                )
            else:
                c.execute(
                    "UPDATE users SET tenant_id=?, role=COALESCE(NULLIF(role,''), ?),"
                    " status=COALESCE(NULLIF(status,''), 'active'), updated_at=?"
                    " WHERE user_id=?",
                    (ENTERPRISE_TENANT_ID, role, ts, uid),
                )
            # 主部门归到企业租户
            member = c.execute(
                "SELECT dept_id FROM dept_members WHERE user_id=? AND is_primary=1", (uid,)
            ).fetchone()
            if member:
                c.execute(
                    "UPDATE departments SET tenant_id=? WHERE id=?",
                    (ENTERPRISE_TENANT_ID, member["dept_id"]),
                )

        # 4) 其余非平台账号：各自建个人租户，回填 users.tenant_id（幂等）
        rows = c.execute("SELECT user_id, role, tenant_id FROM users").fetchall()
        for r in rows:
            uid = r["user_id"]
            if uid == config.DEMO_USER:
                continue
            if r["tenant_id"]:
                continue
            if r["role"] == "platform_admin":
                continue
            personal_id = f"pers_{uid}"
            c.execute(
                "INSERT OR IGNORE INTO tenants(id, name, type, owner_user_id, plan_id, seats,"
                " used_seats, status, expire_at, data_retention_days, created_at, updated_at)"
                " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                (personal_id, f"{uid} 个人空间", "personal", uid, "free", 1, 0,
                 "active", None, 30, ts, ts),
            )
            c.execute(
                "UPDATE users SET tenant_id=?, role=COALESCE(NULLIF(role,''), 'member'),"
                " status=COALESCE(NULLIF(status,''), 'active'), updated_at=? WHERE user_id=?",
                (personal_id, ts, uid),
            )

        # 5) used_seats 由在册成员计数派生（不手填）
        for t in c.execute("SELECT id FROM tenants").fetchall():
            n = c.execute(
                "SELECT COUNT(*) FROM users WHERE tenant_id=? AND status='active'",
                (t["id"],),
            ).fetchone()[0]
            c.execute("UPDATE tenants SET used_seats=?, updated_at=? WHERE id=?", (n, ts, t["id"]))

        # 6) Phase 1 控制面表迁移（幂等；只补表/列，runtime 开关默认关）
        from .phase1.schema import migrate_phase1
        migrate_phase1(c)


# ---------------- devices ----------------

def upsert_device(device_id: str, owner_id: str, display_name: str,
                  kind: str, os_name: str, capabilities: list[str],
                  agent_version: str = "", platform: Optional[str] = None,
                  os_version: Optional[str] = None, arch: Optional[str] = None,
                  shell: Optional[str] = None, shell_version: Optional[str] = None) -> dict:
    ts = now_iso()
    facts = {"platform": platform, "os_version": os_version, "arch": arch,
             "shell": shell, "shell_version": shell_version}
    with conn() as c:
        row = c.execute("SELECT device_id, owner_id FROM devices WHERE device_id=?", (device_id,)).fetchone()
        if row:
            # 设备归属不可被覆盖：只有原 owner 才能刷新该设备
            if row["owner_id"] != owner_id:
                raise PermissionError("device_id owned by another user")
            sets = ["display_name=?", "kind=?", "os=?", "capabilities=?",
                    "agent_version=?", "last_seen_at=?"]
            vals = [display_name, kind, os_name,
                    json.dumps(capabilities, ensure_ascii=False), agent_version, ts]
            # 事实字段仅在本次显式提供时覆盖，避免缺字段时把已有事实清空
            for k, v in facts.items():
                if v is not None:
                    sets.append(f"{k}=?")
                    vals.append(v)
            vals.extend([device_id, owner_id])
            cur = c.execute(
                "UPDATE devices SET " + ", ".join(sets) + " WHERE device_id=? AND owner_id=?",
                vals,
            )
            if cur.rowcount != 1:
                raise PermissionError("device_id owned by another user")
        else:
            cols = ["device_id", "owner_id", "display_name", "kind", "os",
                    "capabilities", "agent_version", "last_seen_at", "created_at"]
            vals = [device_id, owner_id, display_name, kind, os_name,
                    json.dumps(capabilities, ensure_ascii=False), agent_version, ts, ts]
            for k, v in facts.items():
                cols.append(k)
                vals.append(v)
            c.execute(
                "INSERT INTO devices(" + ",".join(cols) + ") "
                "VALUES(" + ",".join("?" for _ in cols) + ")", vals,
            )
    return get_device(device_id)


def get_device(device_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute("SELECT * FROM devices WHERE device_id=?", (device_id,)).fetchone()
    return _device_row(row) if row else None


def list_devices(owner_id: str) -> list[dict]:
    with conn() as c:
        rows = c.execute(
            "SELECT * FROM devices WHERE owner_id=? ORDER BY created_at", (owner_id,)
        ).fetchall()
    return [_device_row(r) for r in rows]


def delete_device(device_id: str) -> None:
    with conn() as c:
        c.execute("DELETE FROM devices WHERE device_id=?", (device_id,))


def touch_device(device_id: str) -> None:
    with conn() as c:
        c.execute("UPDATE devices SET last_seen_at=? WHERE device_id=?", (now_iso(), device_id))


def _device_row(row: sqlite3.Row) -> dict:
    d = dict(row)
    d["capabilities"] = json.loads(d.get("capabilities") or "[]")
    return d


# ---------------- session runtime ----------------

def get_session_runtime(session_id: str) -> Optional[str]:
    with conn() as c:
        row = c.execute("SELECT device_id FROM session_runtime WHERE session_id=?", (session_id,)).fetchone()
    return row["device_id"] if row else None


def set_session_runtime(session_id: str, device_id: Optional[str]) -> None:
    with conn() as c:
        c.execute(
            "INSERT INTO session_runtime(session_id, device_id, updated_at) VALUES(?,?,?)"
            " ON CONFLICT(session_id) DO UPDATE SET device_id=excluded.device_id, updated_at=excluded.updated_at",
            (session_id, device_id, now_iso()),
        )


# ---------------- departments / members ----------------

def create_dept(dept_id: str, name: str, parent_id: Optional[str] = None,
                tenant_id: str = DEFAULT_TENANT) -> dict:
    ts = now_iso()
    parent_path = ""
    if parent_id:
        parent = get_dept(parent_id)
        if parent:
            parent_path = parent["path"] or f"/{parent_id}/"
    path = f"{parent_path}{dept_id}/"
    with conn() as c:
        c.execute(
            "INSERT OR REPLACE INTO departments(id, tenant_id, parent_id, name, path, created_at)"
            " VALUES(?,?,?,?,?,?)",
            (dept_id, tenant_id, parent_id, name, path, ts),
        )
    return get_dept(dept_id)


def get_dept(dept_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute("SELECT * FROM departments WHERE id=?", (dept_id,)).fetchone()
    return dict(row) if row else None


def list_departments(tenant_id: str = DEFAULT_TENANT) -> list[dict]:
    with conn() as c:
        rows = c.execute(
            "SELECT * FROM departments WHERE tenant_id=? ORDER BY path", (tenant_id,)
        ).fetchall()
    return [dict(r) for r in rows]


def subtree_dept_ids(dept_id: Optional[str]) -> list[str]:
    """本部门及下级部门 id 集合（按 path 前缀匹配）。"""
    if not dept_id:
        return []
    dept = get_dept(dept_id)
    if not dept:
        return [dept_id]
    path = dept["path"] or f"/{dept_id}/"
    rows = list_departments(dept["tenant_id"])
    return [d["id"] for d in rows if d["path"] and (d["path"] == path or d["path"].startswith(path))]


def add_member(user_id: str, dept_id: str, is_primary: bool = True,
               role: str = "member") -> None:
    if role not in VALID_MEMBER_ROLE:
        role = "member"
    with conn() as c:
        if is_primary:
            c.execute("UPDATE dept_members SET is_primary=0 WHERE user_id=?", (user_id,))
        c.execute(
            "INSERT INTO dept_members(user_id, dept_id, is_primary, role) VALUES(?,?,?,?)"
            " ON CONFLICT(user_id, dept_id) DO UPDATE SET"
            " is_primary=excluded.is_primary, role=excluded.role",
            (user_id, dept_id, 1 if is_primary else 0, role),
        )


def remove_member(user_id: str, dept_id: str) -> None:
    with conn() as c:
        c.execute("DELETE FROM dept_members WHERE user_id=? AND dept_id=?", (user_id, dept_id))


def list_members(dept_id: str) -> list[dict]:
    with conn() as c:
        rows = c.execute("SELECT * FROM dept_members WHERE dept_id=?", (dept_id,)).fetchall()
    return [dict(r) for r in rows]


def get_member(user_id: str, dept_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute(
            "SELECT * FROM dept_members WHERE user_id=? AND dept_id=?", (user_id, dept_id)
        ).fetchone()
    return dict(row) if row else None


def list_memberships(user_id: str) -> list[dict]:
    with conn() as c:
        rows = c.execute("SELECT * FROM dept_members WHERE user_id=?", (user_id,)).fetchall()
    return [dict(r) for r in rows]


def get_primary_dept(user_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute(
            "SELECT * FROM dept_members WHERE user_id=? AND is_primary=1", (user_id,)
        ).fetchone()
    return dict(row) if row else None


# ---------------- users（自助账号） ----------------

def get_user(user_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute("SELECT * FROM users WHERE user_id=?", (user_id,)).fetchone()
    return dict(row) if row else None


def upsert_user(user_id: str, display_name: Optional[str] = None,
                password_hash: Optional[str] = None) -> None:
    """建档：已存在则只刷新 updated_at，保留既有 display_name / hash。"""
    ts = now_iso()
    with conn() as c:
        c.execute(
            "INSERT INTO users(user_id, display_name, password_hash, updated_at)"
            " VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET"
            " updated_at=excluded.updated_at",
            (user_id, display_name or user_id, password_hash, ts),
        )


def update_user_display_name(user_id: str, display_name: str) -> None:
    with conn() as c:
        c.execute(
            "UPDATE users SET display_name=?, updated_at=? WHERE user_id=?",
            (display_name, now_iso(), user_id),
        )


def set_user_password_hash(user_id: str, password_hash: str) -> None:
    with conn() as c:
        c.execute(
            "UPDATE users SET password_hash=?, updated_at=? WHERE user_id=?",
            (password_hash, now_iso(), user_id),
        )


def update_user_avatar_url(user_id: str, avatar_url: Optional[str]) -> None:
    """保存/清空头像 URL；用户行不存在时补建，兼容旧演示账号首次使用头像。"""
    ts = now_iso()
    value = (avatar_url or "").strip() or None
    with conn() as c:
        cur = c.execute(
            "UPDATE users SET avatar_url=?, updated_at=? WHERE user_id=?",
            (value, ts, user_id),
        )
        if cur.rowcount == 0:
            c.execute(
                "INSERT INTO users(user_id, display_name, password_hash, avatar_url, updated_at)"
                " VALUES(?,?,?,?,?)",
                (user_id, user_id, None, value, ts),
            )


# ---------------- sessions ----------------

DEFAULT_SESSION_TITLE_RE = re.compile(r"^(?:新会话|新子会话|Web/H5 新建子会话|子会话\s*\d+)$")
DEFAULT_ROOT_SESSION_TITLE_RE = re.compile(r"^(?:新会话|新子会话)$")


def is_default_session_title(title: Optional[str]) -> bool:
    return bool(DEFAULT_SESSION_TITLE_RE.match((title or "").strip()))


def propagate_title_to_children(parent_id: str, title: str) -> int:
    """父会话改名后同步未手动改名的子会话标题；手动重命名（title_manual=1）优先，永不覆盖。"""
    with conn() as c:
        cur = c.execute(
            "UPDATE sessions SET title=? WHERE parent_id=? AND COALESCE(title_manual, 0)=0",
            (title, parent_id),
        )
        return int(cur.rowcount or 0)


def set_session_auto_title(session_id: str, title: str) -> bool:
    """自动标题入口：仅更新未手动重命名的会话，手动标题优先不被覆盖。"""
    ts = now_iso()
    with conn() as c:
        cur = c.execute(
            "UPDATE sessions SET title=?, updated_at=? WHERE id=? AND COALESCE(title_manual, 0)=0",
            (title, ts, session_id),
        )
        return bool(cur.rowcount)


def create_session(session_id: str, title: str,
                   tenant_id: str = DEFAULT_TENANT,
                   parent_id: Optional[str] = None,
                   workspace_id: Optional[str] = None,
                   device_id: Optional[str] = None,
                   status: str = "active",
                   owner_dept_id: Optional[str] = None,
                   owner_user_id: Optional[str] = None,
                   visibility: str = "dept",
                   title_manual: Optional[int] = None) -> dict:
    ts = now_iso()
    # 子会话继承父会话的部门、租户与可见范围（DAL 层兜底校验，路由层已先做归属/层级校验）
    if parent_id:
        parent = get_session(parent_id)
        if not parent:
            raise ValueError("父会话不存在")
        if parent.get("parent_id"):
            raise ValueError("仅支持两级会话嵌套，不能挂到子会话下")
        if parent.get("status") == "archived":
            raise ValueError("父会话已归档，不能挂载子会话")
        parent_owner = parent.get("owner_user_id")
        if owner_user_id and parent_owner and parent_owner != owner_user_id:
            raise ValueError("父会话不属于当前用户")
        if tenant_id and parent.get("tenant_id") and parent["tenant_id"] != tenant_id:
            raise ValueError("父会话不属于当前租户")
        tenant_id = parent.get("tenant_id") or tenant_id
        owner_dept_id = parent.get("owner_dept_id") or owner_dept_id
        owner_user_id = parent_owner or owner_user_id
        visibility = parent.get("visibility") or visibility
        # 子会话默认跟随主会话标题；仅当调用方显式传入非默认标题时视为单独命名
        if is_default_session_title(title) or not (title or "").strip():
            title = parent.get("title") or title or "新会话"
            manual = 0 if title_manual is None else int(title_manual)
        else:
            manual = 1 if title_manual is None else int(title_manual)
    else:
        manual = (0 if is_default_session_title(title) else 1) if title_manual is None else int(title_manual)
    if not owner_dept_id:
        owner_dept_id = ROOT_DEPT_ID
    if visibility not in VALID_VISIBILITY:
        visibility = "dept"
    with conn() as c:
        c.execute(
            "INSERT INTO sessions(id, tenant_id, parent_id, title, status, workspace_id, device_id,"
            " owner_dept_id, owner_user_id, visibility, title_manual, created_at, updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (session_id, tenant_id, parent_id, title, status, workspace_id, device_id,
             owner_dept_id, owner_user_id, visibility, manual, ts, ts),
        )
    return get_session(session_id)


def count_children(session_id: str) -> int:
    """直接子会话数量（含归档子会话，表达真实持久化层级）。"""
    with conn() as c:
        row = c.execute(
            "SELECT COUNT(*) AS n FROM sessions WHERE parent_id=?", (session_id,)
        ).fetchone()
    return int(row["n"] or 0) if row else 0


def list_child_sessions(session_id: str, limit: int = 50,
                        active_only: bool = False) -> list[dict]:
    """按父会话查询直接子会话（稳定排序，供上下文/树接口使用）。"""
    limit = max(1, min(int(limit), 200))
    sql = "SELECT * FROM sessions WHERE parent_id=?"
    if active_only:
        sql += " AND status != 'archived'"
    sql += " ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT ?"
    with conn() as c:
        rows = c.execute(sql, (session_id, limit)).fetchall()
    return [dict(r) for r in rows]


def _reclaim_zombie(session: Optional[dict]) -> Optional[dict]:
    """running 归属超阈值视为僵尸，读取时自动回落空闲态并清空归属。"""
    if not session:
        return None
    if session.get("status") != "running" or not session.get("generation_started_at"):
        return session
    try:
        started = datetime.fromisoformat(session["generation_started_at"])
        age = (datetime.now(started.tzinfo) - started).total_seconds()
    except ValueError:
        age = 0
    if age > GENERATION_TTL_SECONDS:
        update_session(session["id"], status="active",
                       generation_owner=None, generation_started_at=None)
        session = _reload_session(session["id"])
    return session


def _reload_session(session_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute("SELECT * FROM sessions WHERE id=?", (session_id,)).fetchone()
    return dict(row) if row else None


def get_session(session_id: str) -> Optional[dict]:
    session = _reload_session(session_id)
    return _reclaim_zombie(session)


def get_session_state(session_id: str) -> Optional[dict]:
    """单条 SQL 取会话生成状态 + 最近消息 id 与消息总数（避免 N+1）。"""
    with conn() as c:
        row = c.execute(
            "SELECT s.*, "
            "(SELECT m.id FROM chat_messages m WHERE m.session_id=s.id "
            "ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_message_id, "
            "(SELECT COUNT(*) FROM chat_messages m WHERE m.session_id=s.id) AS message_count "
            "FROM sessions s WHERE s.id=?",
            (session_id,),
        ).fetchone()
    return dict(row) if row else None


def _scope_where(object_type: str, principal: Optional[dict], table_alias: str, pk_col: str) -> tuple[str, list[Any]]:
    """按主体构造数据范围 WHERE 片段；平台管理员返回空片段（不加范围条件）。

    账号隔离：普通用户只看自己拥有的对象（owner_user_id=当前用户）或持有
    未过期显式授权单的对象；同租户/同部门的 visibility 不再隐式放行。
    """
    if not principal or principal.get("role") == "platform_admin":
        return "", []
    user_id = principal.get("user_id")
    dept_id = principal.get("dept_id")
    now = now_iso()
    grant_subquery = (
        "SELECT 1 FROM data_grants g WHERE g.object_type=?"
        " AND g.object_id=" + table_alias + "." + pk_col +
        " AND ((g.grantee_type='dept' AND g.grantee_id=?)"
        " OR (g.grantee_type='user' AND g.grantee_id=?))"
        " AND (g.expires_at IS NULL OR g.expires_at > ?)"
    )
    owner_sql = table_alias + ".owner_user_id"
    where = "(" + owner_sql + "=? OR EXISTS(" + grant_subquery + "))"
    params: list[Any] = [user_id, object_type, dept_id, user_id, now]
    return where, params


def list_sessions(principal: Optional[dict] = None,
                  status: Optional[str] = None,
                  parent_id: Optional[str] = None,
                  updated_since: Optional[str] = None,
                  include_archived: bool = False) -> list[dict]:
    sql = ("SELECT s.*, "
           "(SELECT m.id FROM chat_messages m WHERE m.session_id=s.id "
           "ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_message_id, "
           "(SELECT COUNT(*) FROM sessions ch WHERE ch.parent_id=s.id) AS children_count, "
           "(SELECT p.title FROM sessions p WHERE p.id=s.parent_id) AS parent_title "
           "FROM sessions s WHERE s.tenant_id=?")
    params: list[Any] = [principal["tenant_id"] if principal else DEFAULT_TENANT]
    if status == "archived":
        sql += " AND status='archived'"
    elif status == "active":
        # 分类口径的 active = 所有未归档会话（含原有 running/done 状态）
        sql += " AND status != 'archived'"
    elif status is not None:
        sql += " AND status=?"
        params.append(status)
    elif not include_archived:
        # 默认列表不返回归档会话；include_archived=True 或 status=all 才返回全部
        sql += " AND status != 'archived'"
    if parent_id is not None:
        sql += " AND parent_id=?"
        params.append(parent_id)
    if updated_since:
        sql += " AND updated_at >= ?"
        params.append(updated_since)
    scope, scope_params = _scope_where("session", principal, "s", "id")
    if scope:
        sql += " AND " + scope
        params.extend(scope_params)
    sql += " ORDER BY updated_at DESC, is_system DESC, pinned DESC, id DESC"
    with conn() as c:
        rows = c.execute(sql, params).fetchall()
    return [_reclaim_zombie(dict(r)) for r in rows]


def update_session(session_id: str, **fields: Any) -> None:
    if not fields:
        return
    fields["updated_at"] = now_iso()
    cols = ", ".join(f"{k}=?" for k in fields)
    with conn() as c:
        c.execute(f"UPDATE sessions SET {cols} WHERE id=?", (*fields.values(), session_id))
        if "parent_id" in fields:
            # 任务上的 parent_session_id 跟随所属会话的父会话，保持任务/会话关系一致
            c.execute(
                "UPDATE tasks SET parent_session_id=? WHERE session_id=?",
                (fields["parent_id"], session_id),
            )


def finish_session_generation(session_id: str) -> None:
    """生成收尾：仅当会话仍为 running 时回落 active，并清空生成归属。

    绝不再无条件写 status='active'，避免用户在生成过程中归档会话后被收尾逻辑重新激活。
    """
    ts = now_iso()
    with conn() as c:
        c.execute(
            "UPDATE sessions SET "
            "status=CASE WHEN status='running' THEN 'active' ELSE status END, "
            "generation_owner=NULL, generation_started_at=NULL, updated_at=? "
            "WHERE id=?",
            (ts, session_id),
        )


def set_session_status_if(session_id: str, expected_status: str, new_status: str) -> bool:
    """仅当当前状态等于 expected_status 时更新，避免任务取消/收尾覆盖用户归档状态。"""
    ts = now_iso()
    with conn() as c:
        cur = c.execute(
            "UPDATE sessions SET status=?, updated_at=? WHERE id=? AND status=?",
            (new_status, ts, session_id, expected_status),
        )
    return cur.rowcount > 0


def archive_session(session_id: str, cascade_children: bool = False) -> dict:
    """归档会话本身（仅改 status 并清除 pinned，不物理删除）。

    默认行为（cascade_children=False）：
    - 不自动归档任何子会话，避免父会话归档时子会话“突然自己变成已归档”；
    - 活跃子会话提升为独立主会话（parent_id=NULL，并同步清空其任务的 parent_session_id），
      既保留子会话的 active/done/running 状态，也不产生“父已归档、子仍活跃”的假层级；
    - 已归档子会话保持原状，不产生额外状态变化。
    仅当调用方显式传 cascade_children=True 时，才归档同租户/同 owner 的直接子会话。
    返回 {"archived_children": int, "detached_children": int}。
    """
    ts = now_iso()
    parent = _reload_session(session_id)
    tenant_id = (parent or {}).get("tenant_id") or DEFAULT_TENANT
    owner_user = (parent or {}).get("owner_user_id")
    with conn() as c:
        if cascade_children:
            cur = c.execute(
                "UPDATE sessions SET status='archived', pinned=0, updated_at=? "
                "WHERE parent_id=? AND tenant_id=? AND COALESCE(owner_user_id,'')=COALESCE(?, '')",
                (ts, session_id, tenant_id, owner_user),
            )
            archived_children = cur.rowcount
            detached_children = 0
        else:
            rows = c.execute(
                "SELECT id FROM sessions WHERE parent_id=? AND tenant_id=? "
                "AND COALESCE(owner_user_id,'')=COALESCE(?, '') AND status!='archived'",
                (session_id, tenant_id, owner_user),
            ).fetchall()
            child_ids = [r["id"] for r in rows]
            if child_ids:
                placeholders = ",".join("?" for _ in child_ids)
                c.execute(
                    f"UPDATE sessions SET parent_id=NULL, updated_at=? WHERE id IN ({placeholders})",
                    (ts, *child_ids),
                )
                c.execute(
                    f"UPDATE tasks SET parent_session_id=NULL WHERE session_id IN ({placeholders})",
                    tuple(child_ids),
                )
            archived_children = 0
            detached_children = len(child_ids)
        c.execute(
            "UPDATE sessions SET status='archived', pinned=0, updated_at=? WHERE id=?",
            (ts, session_id),
        )
    return {"archived_children": archived_children, "detached_children": detached_children}


# ---------------- data objects ----------------

def create_data_object(object_id: str, title: str, kind: str,
                       size_bytes: int, sha256: str, storage_path: str,
                       tenant_id: str = DEFAULT_TENANT,
                       owner_dept_id: Optional[str] = None,
                       owner_user_id: Optional[str] = None,
                       visibility: str = "dept",
                       mime: Optional[str] = None,
                       tags: Optional[str] = None,
                       filename: Optional[str] = None) -> dict:
    ts = now_iso()
    if kind not in VALID_DATA_KIND:
        kind = "file"
    if visibility not in VALID_VISIBILITY:
        visibility = "dept"
    with conn() as c:
        c.execute(
            "INSERT INTO data_objects(id, tenant_id, owner_dept_id, owner_user_id, visibility,"
            " kind, title, filename, mime, size_bytes, sha256, storage_path, tags, created_at, updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (object_id, tenant_id, owner_dept_id, owner_user_id, visibility,
             kind, title, filename or title, mime, size_bytes, sha256, storage_path, tags, ts, ts),
        )
    return get_data_object(object_id)


def get_data_object(object_id: str, tenant_id: Optional[str] = None) -> Optional[dict]:
    sql = (
        "SELECT d.*, "
        "(SELECT sf.session_id FROM session_files sf WHERE sf.data_id=d.id LIMIT 1) AS session_id, "
        "(SELECT s.title FROM session_files sf JOIN sessions s ON s.id=sf.session_id "
        " WHERE sf.data_id=d.id LIMIT 1) AS session_title, "
        "(SELECT sf.created_at FROM session_files sf WHERE sf.data_id=d.id LIMIT 1) AS bound_at "
        "FROM data_objects d WHERE d.id=?"
    )
    params: list[Any] = [object_id]
    if tenant_id:
        sql += " AND d.tenant_id=?"
        params.append(tenant_id)
    with conn() as c:
        row = c.execute(sql, params).fetchone()
    return dict(row) if row else None


def list_data_objects(principal: Optional[dict] = None,
                      kind: Optional[str] = None,
                      q: Optional[str] = None,
                      limit: int = 50,
                      session_id: Optional[str] = None) -> tuple[list[dict], int]:
    where = ["deleted_at IS NULL"]
    params: list[Any] = []
    if kind:
        where.append("kind=?")
        params.append(kind)
    if q and q.strip():
        where.append("(title LIKE ? OR tags LIKE ?)")
        like = f"%{q.strip()}%"
        params.extend([like, like])
    if session_id is not None:
        where.append(
            "EXISTS (SELECT 1 FROM session_files sf WHERE sf.data_id=data_objects.id AND sf.session_id=?)"
        )
        params.append(session_id)
    # 租户隔离：非平台管理员只能看到本租户对象（与 ACL 的跨租户拒绝口径一致）
    if principal and principal.get("role") != "platform_admin" and principal.get("tenant_id"):
        where.append("tenant_id=?")
        params.append(principal["tenant_id"])
    scope, scope_params = _scope_where("data", principal, "data_objects", "id")
    if scope:
        where.append(scope)
        params.extend(scope_params)
    where_sql = "WHERE " + " AND ".join(where)
    limit = max(1, min(int(limit), 200))
    select_sql = (
        "SELECT data_objects.*, "
        "(SELECT sf.session_id FROM session_files sf WHERE sf.data_id=data_objects.id LIMIT 1) AS session_id, "
        "(SELECT s.title FROM session_files sf JOIN sessions s ON s.id=sf.session_id "
        " WHERE sf.data_id=data_objects.id LIMIT 1) AS session_title, "
        "(SELECT sf.created_at FROM session_files sf WHERE sf.data_id=data_objects.id LIMIT 1) AS bound_at "
        f"FROM data_objects {where_sql} ORDER BY created_at DESC LIMIT ?"
    )
    with conn() as c:
        total = c.execute(
            f"SELECT COUNT(*) AS n FROM data_objects {where_sql}", params
        ).fetchone()["n"]
        rows = c.execute(select_sql, (*params, limit)).fetchall()
    return [dict(r) for r in rows], total


def update_data_object(object_id: str, **fields: Any) -> None:
    if not fields:
        return
    fields["updated_at"] = now_iso()
    cols = ", ".join(f"{k}=?" for k in fields)
    with conn() as c:
        c.execute(
            f"UPDATE data_objects SET {cols} WHERE id=?",
            (*fields.values(), object_id),
        )


def soft_delete_data_object(object_id: str) -> None:
    ts = now_iso()
    with conn() as c:
        c.execute(
            "UPDATE data_objects SET deleted_at=?, updated_at=? WHERE id=?",
            (ts, ts, object_id),
        )
        # 删除数据对象时同步清理会话文件关联
        c.execute("DELETE FROM session_files WHERE data_id=?", (object_id,))


def count_data_objects() -> int:
    with conn() as c:
        return c.execute(
            "SELECT COUNT(*) AS n FROM data_objects WHERE deleted_at IS NULL"
        ).fetchone()["n"]


# ---------------- artifacts（产物元数据索引，不存内容） ----------------

VALID_ARTIFACT_STATE = {"device_only", "uploaded"}


def create_artifact(data_id: str, version: int, session_id: str, device_id: str,
                    filename: str, size_bytes: int, sha256: str,
                    owner_user_id: str, tenant_id: str = DEFAULT_TENANT,
                    owner_dept_id: Optional[str] = None, mime: Optional[str] = None,
                    state: str = "device_only", storage_path: Optional[str] = None) -> dict:
    ts = now_iso()
    if state not in VALID_ARTIFACT_STATE:
        raise ValueError("invalid artifact state")
    with conn() as c:
        c.execute(
            "INSERT INTO artifacts(data_id, version, tenant_id, owner_dept_id, owner_user_id,"
            " session_id, device_id, sha256, size_bytes, filename, mime, state, storage_path,"
            " created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (data_id, int(version), tenant_id, owner_dept_id, owner_user_id,
             session_id, device_id, sha256, int(size_bytes), filename, mime, state,
             storage_path, ts, ts),
        )
        c.execute(
            "INSERT OR IGNORE INTO artifact_holders(data_id, version, device_id, created_at, last_seen_at)"
            " VALUES(?,?,?,?,?)",
            (data_id, int(version), device_id, ts, ts),
        )
    return get_artifact(data_id, version=version) or {}


def add_artifact_holder(data_id: str, version: int, device_id: str) -> None:
    ts = now_iso()
    with conn() as c:
        c.execute(
            "INSERT INTO artifact_holders(data_id, version, device_id, created_at, last_seen_at)"
            " VALUES(?,?,?,?,?) ON CONFLICT(data_id, version, device_id) DO UPDATE SET last_seen_at=excluded.last_seen_at",
            (data_id, int(version), device_id, ts, ts),
        )


def list_artifact_holders(data_id: str, version: int) -> list[dict]:
    with conn() as c:
        rows = c.execute(
            "SELECT h.data_id, h.version, h.device_id, h.created_at, h.last_seen_at,"
            " d.display_name AS device_name, d.kind AS device_kind, d.owner_id AS device_owner_id"
            " FROM artifact_holders h LEFT JOIN devices d ON d.device_id=h.device_id"
            " WHERE h.data_id=? AND h.version=? ORDER BY h.device_id ASC",
            (data_id, int(version)),
        ).fetchall()
    return [dict(r) for r in rows]


def get_artifact(data_id: str, version: Optional[int] = None,
                 tenant_id: Optional[str] = None) -> Optional[dict]:
    sql = (
        "SELECT a.*, s.title AS session_title, s.parent_id AS session_parent_id"
        " FROM artifacts a LEFT JOIN sessions s ON s.id=a.session_id"
        " WHERE a.data_id=? AND a.deleted_at IS NULL"
    )
    params: list[Any] = [data_id]
    if version is not None:
        sql += " AND a.version=?"
        params.append(int(version))
    if tenant_id:
        sql += " AND a.tenant_id=?"
        params.append(tenant_id)
    sql += " ORDER BY a.version DESC LIMIT 1"
    with conn() as c:
        row = c.execute(sql, params).fetchone()
    return dict(row) if row else None


def list_artifacts_by_sessions(session_ids: list[str], limit: int = 100,
                               state: Optional[str] = None) -> list[dict]:
    """每个 data_id 只取最新版本；session_ids 为空返回空列表。"""
    if not session_ids:
        return []
    ids = [str(x) for x in session_ids if str(x)]
    if not ids:
        return []
    placeholders = ",".join("?" for _ in ids)
    where = [
        "a.deleted_at IS NULL",
        f"a.session_id IN ({placeholders})",
        "a.version = (SELECT MAX(a2.version) FROM artifacts a2 WHERE a2.data_id=a.data_id AND a2.deleted_at IS NULL)",
    ]
    params: list[Any] = list(ids)
    if state:
        where.append("a.state=?")
        params.append(state)
    limit = max(1, min(int(limit), 500))
    sql = (
        "SELECT a.*, s.title AS session_title, s.parent_id AS session_parent_id"
        " FROM artifacts a LEFT JOIN sessions s ON s.id=a.session_id"
        " WHERE " + " AND ".join(where) +
        " ORDER BY a.created_at DESC LIMIT ?"
    )
    params.append(limit)
    with conn() as c:
        rows = c.execute(sql, params).fetchall()
    return [dict(r) for r in rows]


def update_artifact(data_id: str, version: int, **fields: Any) -> None:
    if not fields:
        return
    fields["updated_at"] = now_iso()
    cols = ", ".join(f"{k}=?" for k in fields)
    with conn() as c:
        c.execute(
            f"UPDATE artifacts SET {cols} WHERE data_id=? AND version=?",
            (*fields.values(), data_id, int(version)),
        )


# ---------------- session_files（严格单会话文件归属） ----------------

class SessionFileConflict(Exception):
    """data_id 已绑定到其他会话时抛出。"""

    def __init__(self, data_id: str, session_id: str):
        self.data_id = data_id
        self.session_id = session_id
        super().__init__(f"data {data_id} already bound to session {session_id}")


def get_file_binding(data_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute(
            "SELECT session_id, data_id, created_at FROM session_files WHERE data_id=?",
            (data_id,),
        ).fetchone()
    return dict(row) if row else None


def list_session_file_rows(session_id: str) -> list[dict]:
    """返回会话绑定的文件元数据，按绑定时间倒序（同秒按插入顺序倒序）。"""
    with conn() as c:
        rows = c.execute(
            "SELECT sf.data_id AS id, d.title, d.filename, d.kind, d.size_bytes, d.mime, "
            "d.storage_path, d.created_at, d.updated_at, sf.created_at AS bound_at, "
            "sf.session_id, s.title AS session_title "
            "FROM session_files sf "
            "JOIN data_objects d ON d.id=sf.data_id AND d.deleted_at IS NULL "
            "JOIN sessions s ON s.id=sf.session_id "
            "WHERE sf.session_id=? "
            "ORDER BY sf.created_at DESC, sf.rowid DESC",
            (session_id,),
        ).fetchall()
    return [dict(r) for r in rows]


def bind_session_files(session_id: str, data_ids: list[str]) -> None:
    """原子绑定一组文件；任一项已属于其他会话则整体回滚并抛 SessionFileConflict。"""
    if not data_ids:
        return
    ts = now_iso()
    with conn() as c:
        for data_id in data_ids:
            row = c.execute(
                "SELECT session_id FROM session_files WHERE data_id=?", (data_id,)
            ).fetchone()
            if row:
                if row["session_id"] == session_id:
                    continue
                raise SessionFileConflict(data_id, row["session_id"])
            try:
                c.execute(
                    "INSERT INTO session_files(session_id, data_id, created_at) VALUES(?,?,?)",
                    (session_id, data_id, ts),
                )
            except sqlite3.IntegrityError:
                row = c.execute(
                    "SELECT session_id FROM session_files WHERE data_id=?", (data_id,)
                ).fetchone()
                if row and row["session_id"] == session_id:
                    continue
                raise SessionFileConflict(data_id, row["session_id"] if row else "")


def delete_session_file(session_id: str, data_id: str) -> bool:
    with conn() as c:
        cur = c.execute(
            "DELETE FROM session_files WHERE session_id=? AND data_id=?",
            (session_id, data_id),
        )
        return cur.rowcount > 0


# ---------------- tasks ----------------

def _task_view(task: dict) -> dict:
    """任务输出补齐父子会话关联（持久化列为 parent_session_id，同时暴露 parent_id 别名）。"""
    task = dict(task)
    if "parent_session_id" not in task:
        task["parent_session_id"] = None
    task["parent_id"] = task.get("parent_session_id")
    task["plugin_ids"] = _parse_plugin_id_list(task.get("plugin_ids"))
    return task


def create_task(task_id: str, session_id: str, device_id: Optional[str], instruction: str,
                owner_dept_id: Optional[str] = None,
                owner_user_id: Optional[str] = None,
                visibility: Optional[str] = None,
                model: Optional[str] = None,
                reasoning_effort: Optional[str] = None,
                file_ids: Optional[list[str]] = None,
                plugin_ids: Optional[list[str]] = None,
                parent_session_id: Optional[str] = None) -> dict:
    ts = now_iso()
    # 任务继承所属会话的部门与数据范围；但显式传入的任务归属人优先（使用发消息人身份）
    session = get_session(session_id) if session_id else None
    if session:
        owner_dept_id = owner_dept_id or session.get("owner_dept_id")
        owner_user_id = owner_user_id or session.get("owner_user_id")
        visibility = session.get("visibility") or visibility
        if plugin_ids is None:
            plugin_ids = _parse_plugin_id_list(session.get("plugin_ids"))
        # 子会话任务自动记录父会话；父会话任务 parent_session_id 为 None
        if parent_session_id is None:
            parent_session_id = session.get("parent_id")
    if not owner_dept_id:
        owner_dept_id = ROOT_DEPT_ID
    if visibility not in VALID_VISIBILITY:
        visibility = "dept"
    with conn() as c:
        c.execute(
            "INSERT INTO tasks(task_id, session_id, parent_session_id, device_id, instruction, status,"
            " created_at, owner_dept_id, owner_user_id, visibility, model, reasoning_effort,"
            " file_ids, plugin_ids)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (task_id, session_id, parent_session_id, device_id, instruction, "submitted", ts,
             owner_dept_id, owner_user_id, visibility, model, reasoning_effort,
             json.dumps(file_ids, ensure_ascii=False) if file_ids else None,
             json.dumps(plugin_ids, ensure_ascii=False) if plugin_ids else None),
        )
    return get_task(task_id)


def get_task(task_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute("SELECT * FROM tasks WHERE task_id=?", (task_id,)).fetchone()
    if not row:
        return None
    return _task_view(dict(row))


def list_tasks(principal: Optional[dict] = None,
               session_id: Optional[str] = None,
               device_id: Optional[str] = None,
               parent_session_id: Optional[str] = None,
               limit: int = 50) -> tuple[list[dict], int]:
    where = []
    params: list[Any] = []
    if session_id is not None:
        where.append("session_id=?")
        params.append(session_id)
    if parent_session_id is not None:
        where.append("parent_session_id=?")
        params.append(parent_session_id)
    if device_id is not None:
        where.append("device_id=?")
        params.append(device_id)
    # 账号隔离：由 _scope_where 统一约束（仅本人 owner_user_id 或未过期显式授权单）
    scope, scope_params = _scope_where("task", principal, "tasks", "task_id")
    if scope:
        where.append(scope)
        params.extend(scope_params)
    where_sql = ("WHERE " + " AND ".join(where)) if where else ""
    limit = max(1, min(int(limit), 200))
    with conn() as c:
        total = c.execute(f"SELECT COUNT(*) AS n FROM tasks {where_sql}", params).fetchone()["n"]
        rows = c.execute(
            f"SELECT * FROM tasks {where_sql} ORDER BY created_at DESC LIMIT ?",
            (*params, limit),
        ).fetchall()
    return [_task_view(dict(r)) for r in rows], total


def update_task(task_id: str, **fields: Any) -> None:
    if not fields:
        return
    cols = ", ".join(f"{k}=?" for k in fields)
    with conn() as c:
        c.execute(f"UPDATE tasks SET {cols} WHERE task_id=?", (*fields.values(), task_id))


def add_event(task_id: str, type_: str, payload: dict) -> dict:
    with conn() as c:
        row = c.execute("SELECT COALESCE(MAX(seq),0) AS s FROM task_events WHERE task_id=?", (task_id,)).fetchone()
        seq = int(row["s"]) + 1
        ts = now_iso()
        c.execute(
            "INSERT INTO task_events(task_id, seq, type, payload, created_at) VALUES(?,?,?,?,?)",
            (task_id, seq, type_, json.dumps(payload, ensure_ascii=False), ts),
        )
    return {"task_id": task_id, "seq": seq, "type": type_, "payload": payload, "created_at": ts}


def get_events(task_id: str, after_seq: int = 0) -> list[dict]:
    with conn() as c:
        rows = c.execute(
            "SELECT * FROM task_events WHERE task_id=? AND seq>? ORDER BY seq", (task_id, after_seq)
        ).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["payload"] = json.loads(d["payload"])
            out.append(d)
    return out


# ---------------- approvals ----------------

def create_approval(task_id: str, action: str, params: dict) -> dict:
    aid = uuid.uuid4().hex[:16]
    with conn() as c:
        c.execute(
            "INSERT INTO approvals(id, task_id, action, params, status, created_at) VALUES(?,?,?,?,?,?)",
            (aid, task_id, action, json.dumps(params, ensure_ascii=False), "pending", now_iso()),
        )
    return {"approval_id": aid, "task_id": task_id, "action": action, "params": params, "status": "pending"}


def get_approval(approval_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute("SELECT * FROM approvals WHERE id=?", (approval_id,)).fetchone()
    if not row:
        return None
    d = dict(row)
    d["params"] = json.loads(d.get("params") or "{}")
    return d


def decide_approval(approval_id: str, decision: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute("SELECT * FROM approvals WHERE id=?", (approval_id,)).fetchone()
        if not row:
            return None
        c.execute("UPDATE approvals SET status=?, decided_at=? WHERE id=?", (decision, now_iso(), approval_id))
    d = dict(row)
    d["status"] = decision
    d["params"] = json.loads(d.get("params") or "{}")
    return d


# ---------------- grants ----------------

def create_grant(object_type: str, object_id: str, grantee_type: str, grantee_id: str,
                 level: str = "read", expires_at: Optional[str] = None,
                 granted_by: Optional[str] = None) -> dict:
    gid = "g_" + uuid.uuid4().hex[:20]
    with conn() as c:
        c.execute(
            "INSERT INTO data_grants(id, object_type, object_id, grantee_type, grantee_id, level,"
            " expires_at, granted_by, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (gid, object_type, object_id, grantee_type, grantee_id, level,
             expires_at, granted_by, now_iso()),
        )
    return get_grant(gid)


def get_grant(grant_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute("SELECT * FROM data_grants WHERE id=?", (grant_id,)).fetchone()
    return dict(row) if row else None


def list_grants(object_type: Optional[str] = None, object_id: Optional[str] = None,
                grantee_type: Optional[str] = None, grantee_id: Optional[str] = None) -> list[dict]:
    sql = "SELECT * FROM data_grants WHERE 1=1"
    params: list[Any] = []
    if object_type:
        sql += " AND object_type=?"; params.append(object_type)
    if object_id:
        sql += " AND object_id=?"; params.append(object_id)
    if grantee_type:
        sql += " AND grantee_type=?"; params.append(grantee_type)
    if grantee_id:
        sql += " AND grantee_id=?"; params.append(grantee_id)
    sql += " ORDER BY created_at"
    with conn() as c:
        rows = c.execute(sql, params).fetchall()
    return [dict(r) for r in rows]


def delete_grant(grant_id: str) -> bool:
    with conn() as c:
        cur = c.execute("DELETE FROM data_grants WHERE id=?", (grant_id,))
        return cur.rowcount > 0


def get_grant_object(object_type: str, object_id: str) -> Optional[dict]:
    """按授权对象类型取所属部门与可读标题；对象不存在返回 None，不抛错。"""
    if object_type == "data":
        o = get_data_object(object_id)
        if o:
            return {"owner_dept_id": o.get("owner_dept_id"), "title": o.get("title") or ""}
    elif object_type == "session":
        o = get_session(object_id)
        if o:
            return {"owner_dept_id": o.get("owner_dept_id"), "title": o.get("title") or ""}
    elif object_type == "task":
        o = get_task(object_id)
        if o:
            return {"owner_dept_id": o.get("owner_dept_id"),
                    "title": (o.get("instruction") or "")[:40]}
    return None


def grant_active_for(object_type: str, object_id: str, principal: dict,
                     level: Optional[str] = None) -> bool:
    """主体对对象是否存在未过期授权（部门或用户；level 指定时只匹配该授权级别）。"""
    now = now_iso()
    sql = (
        "SELECT 1 FROM data_grants WHERE object_type=? AND object_id=?"
        " AND ((grantee_type='dept' AND grantee_id=?) OR (grantee_type='user' AND grantee_id=?))"
        " AND (expires_at IS NULL OR expires_at > ?)"
    )
    params: list[Any] = [
        object_type, object_id, principal.get("dept_id"), principal.get("user_id"), now,
    ]
    if level:
        sql += " AND level=?"
        params.append(level)
    sql += " LIMIT 1"
    with conn() as c:
        row = c.execute(sql, params).fetchone()
    return row is not None


# ---------------- audit ----------------

def log_audit(user_id: Optional[str], dept_id: Optional[str], action: str,
              object_type: Optional[str], object_id: Optional[str], result: str,
              detail: Optional[str] = None, tenant_id: Optional[str] = None,
              ip: Optional[str] = None) -> None:
    with conn() as c:
        c.execute(
            "INSERT INTO audit_log(ts, user_id, dept_id, action, object_type, object_id,"
            " result, detail, tenant_id, ip) VALUES(?,?,?,?,?,?,?,?,?,?)",
            (now_iso(), user_id, dept_id, action, object_type, object_id, result, detail,
             tenant_id, ip),
        )


def list_audit(object_type: Optional[str] = None, object_id: Optional[str] = None,
               user_id: Optional[str] = None) -> list[dict]:
    sql = "SELECT * FROM audit_log WHERE 1=1"
    params: list[Any] = []
    if object_type:
        sql += " AND object_type=?"; params.append(object_type)
    if object_id:
        sql += " AND object_id=?"; params.append(object_id)
    if user_id:
        sql += " AND user_id=?"; params.append(user_id)
    sql += " ORDER BY id DESC"
    with conn() as c:
        rows = c.execute(sql, params).fetchall()
    return [dict(r) for r in rows]


# ---------------- plans / subscription ----------------

def list_plans() -> list[dict]:
    with conn() as c:
        rows = c.execute(
            "SELECT * FROM plans WHERE enabled=1 ORDER BY sort, price"
        ).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        try:
            d["features"] = json.loads(d.get("features") or "[]")
        except Exception:
            d["features"] = []
        out.append(d)
    return out


def get_plan(plan_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute("SELECT * FROM plans WHERE id=?", (plan_id,)).fetchone()
    if not row:
        return None
    d = dict(row)
    try:
        d["features"] = json.loads(d.get("features") or "[]")
    except Exception:
        d["features"] = []
    return d


def get_subscription(user_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute("SELECT * FROM subscriptions WHERE user_id=?", (user_id,)).fetchone()
    return dict(row) if row else None


def upsert_subscription(user_id: str, tenant_id: str, plan_id: str,
                        status: str = "active", renew_at: Optional[str] = None,
                        seats: int = 1, used_seats: int = 1) -> None:
    ts = now_iso()
    with conn() as c:
        c.execute(
            "INSERT INTO subscriptions(user_id, tenant_id, plan_id, status, renew_at,"
            " seats, used_seats, updated_at) VALUES(?,?,?,?,?,?,?,?)"
            " ON CONFLICT(user_id) DO UPDATE SET plan_id=excluded.plan_id,"
            " status=excluded.status, renew_at=excluded.renew_at, seats=excluded.seats,"
            " used_seats=excluded.used_seats, updated_at=excluded.updated_at",
            (user_id, tenant_id, plan_id, status, renew_at, seats, used_seats, ts),
        )


# ---------------- connectors ----------------

def list_connectors(tenant_id: str, include_system: bool = True) -> list[dict]:
    sql = "SELECT * FROM connectors WHERE tenant_id=?"
    params: list[Any] = [tenant_id]
    if not include_system:
        sql += " AND COALESCE(is_system, 0)=0"
    sql += " ORDER BY created_at"
    with conn() as c:
        rows = c.execute(sql, params).fetchall()
    return [dict(r) for r in rows]


def get_connector_any_tenant(connector_id: str) -> Optional[dict]:
    """按主键查询连接器（跨租户，仅用于系统级连接器的越权判定）。"""
    with conn() as c:
        row = c.execute("SELECT * FROM connectors WHERE id=?", (connector_id,)).fetchone()
    return dict(row) if row else None


def get_connector(connector_id: str, tenant_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute(
            "SELECT * FROM connectors WHERE id=? AND tenant_id=?", (connector_id, tenant_id)
        ).fetchone()
    return dict(row) if row else None


def update_connector_status(connector_id: str, tenant_id: str, status: str) -> bool:
    ts = now_iso()
    with conn() as c:
        cur = c.execute(
            "UPDATE connectors SET status=?, updated_at=? WHERE id=? AND tenant_id=?",
            (status, ts, connector_id, tenant_id),
        )
    return cur.rowcount > 0


# ---------------- schedules ----------------

def create_schedule(schedule_id: str, tenant_id: str, user_id: str, title: str,
                    cron_expr: str, prompt: str, device_id: Optional[str] = None,
                    session_id: Optional[str] = None, enabled: int = 1,
                    next_run_at: Optional[str] = None) -> dict:
    ts = now_iso()
    with conn() as c:
        c.execute(
            "INSERT INTO schedules(id, tenant_id, user_id, title, cron_expr, prompt,"
            " device_id, session_id, enabled, next_run_at, last_error, created_at, updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (schedule_id, tenant_id, user_id, title, cron_expr, prompt,
             device_id, session_id, 1 if enabled else 0, next_run_at, None, ts, ts),
        )
    return get_schedule(schedule_id)


def get_schedule(schedule_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute("SELECT * FROM schedules WHERE id=?", (schedule_id,)).fetchone()
    return dict(row) if row else None


def list_schedules(principal: dict) -> list[dict]:
    role = (principal or {}).get("role")
    with conn() as c:
        if role == "platform_admin":
            rows = c.execute(
                "SELECT * FROM schedules ORDER BY created_at DESC"
            ).fetchall()
        else:
            rows = c.execute(
                "SELECT * FROM schedules WHERE tenant_id=? AND user_id=?"
                " ORDER BY created_at DESC",
                ((principal or {}).get("tenant_id") or DEFAULT_TENANT, (principal or {}).get("user_id")),
            ).fetchall()
    return [dict(r) for r in rows]


def list_enabled_schedules() -> list[dict]:
    with conn() as c:
        rows = c.execute(
            "SELECT * FROM schedules WHERE enabled=1"
            " ORDER BY (next_run_at IS NULL), next_run_at ASC, created_at ASC"
        ).fetchall()
    return [dict(r) for r in rows]


def update_schedule(schedule_id: str, **fields: Any) -> Optional[dict]:
    allowed = {
        "title", "cron_expr", "prompt", "device_id", "session_id", "enabled",
        "last_run_at", "last_task_id", "next_run_at", "last_error",
    }
    sets = []
    values = []
    for key, value in fields.items():
        if key not in allowed:
            raise ValueError(f"unsupported schedule field: {key}")
        if key == "enabled" and value is not None:
            value = 1 if value else 0
        sets.append(f"{key}=?")
        values.append(value)
    sets.append("updated_at=?")
    values.append(now_iso())
    values.append(schedule_id)
    with conn() as c:
        c.execute(f"UPDATE schedules SET {', '.join(sets)} WHERE id=?", values)
    return get_schedule(schedule_id)


def delete_schedule(schedule_id: str) -> bool:
    with conn() as c:
        cur = c.execute("DELETE FROM schedules WHERE id=?", (schedule_id,))
        deleted = cur.rowcount > 0
    return deleted


# ---------------- prefs ----------------

def get_prefs(user_id: str) -> dict:
    with conn() as c:
        row = c.execute("SELECT prefs FROM pref_settings WHERE user_id=?", (user_id,)).fetchone()
    if not row:
        return {}
    try:
        return json.loads(row["prefs"] or "{}")
    except Exception:
        return {}


def put_prefs(user_id: str, tenant_id: str, prefs: dict) -> None:
    ts = now_iso()
    with conn() as c:
        c.execute(
            "INSERT INTO pref_settings(user_id, tenant_id, prefs, updated_at) VALUES(?,?,?,?)"
            " ON CONFLICT(user_id) DO UPDATE SET prefs=excluded.prefs,"
            " tenant_id=excluded.tenant_id, updated_at=excluded.updated_at",
            (user_id, tenant_id, json.dumps(prefs, ensure_ascii=False), ts),
        )


# ---------------- auth sessions（登录设备） ----------------

def create_auth_session(sid: str, user_id: str, tenant_id: str,
                        device: Optional[str], ip: Optional[str]) -> None:
    ts = now_iso()
    with conn() as c:
        c.execute(
            "INSERT INTO auth_sessions(sid, user_id, tenant_id, device, ip, last_seen,"
            " current, created_at) VALUES(?,?,?,?,?,?,?,?)"
            " ON CONFLICT(sid) DO UPDATE SET last_seen=excluded.last_seen,"
            " device=excluded.device, ip=excluded.ip",
            (sid, user_id, tenant_id, device, ip, ts, 1, ts),
        )


def list_auth_sessions(user_id: str) -> list[dict]:
    with conn() as c:
        rows = c.execute(
            "SELECT * FROM auth_sessions WHERE user_id=? ORDER BY last_seen DESC", (user_id,)
        ).fetchall()
    return [dict(r) for r in rows]


def delete_auth_sessions(user_id: str, keep_sid: Optional[str]) -> int:
    with conn() as c:
        if keep_sid:
            cur = c.execute(
                "DELETE FROM auth_sessions WHERE user_id=? AND sid<>?", (user_id, keep_sid)
            )
        else:
            cur = c.execute("DELETE FROM auth_sessions WHERE user_id=?", (user_id,))
    return cur.rowcount


def get_auth_session(sid: str) -> Optional[dict]:
    if not sid:
        return None
    with conn() as c:
        row = c.execute("SELECT * FROM auth_sessions WHERE sid=?", (sid,)).fetchone()
    return dict(row) if row else None


def delete_auth_sessions_by_tenant(tenant_id: str) -> int:
    """企业被停用时清空该租户下所有用户的登录会话（令牌随即失效）。"""
    with conn() as c:
        cur = c.execute(
            "DELETE FROM auth_sessions WHERE user_id IN"
            " (SELECT user_id FROM users WHERE tenant_id=?)",
            (tenant_id,),
        )
    return cur.rowcount


# ---------------- model catalog ----------------

def list_model_catalog() -> dict[str, dict]:
    with conn() as c:
        rows = c.execute("SELECT * FROM model_catalog").fetchall()
    return {dict(r)["id"]: dict(r) for r in rows}


def list_model_catalog_rows() -> list[dict]:
    """全部模型目录行（含停用），按 id 稳定排序，供后台/模型清单展示。"""
    with conn() as c:
        rows = c.execute("SELECT * FROM model_catalog ORDER BY id").fetchall()
    return [dict(r) for r in rows]


def get_model_catalog(model_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute("SELECT * FROM model_catalog WHERE id=?", (model_id,)).fetchone()
    return dict(row) if row else None


def create_model_catalog(model_id: str, name: str, context: str,
                         price_in: float, price_out: float, enabled: bool) -> dict:
    ts = now_iso()
    with conn() as c:
        c.execute(
            "INSERT INTO model_catalog(id, name, context, price_in, price_out, enabled,"
            " updated_at) VALUES(?,?,?,?,?,?,?)",
            (model_id, name, context, float(price_in), float(price_out),
             1 if enabled else 0, ts),
        )
    return get_model_catalog(model_id) or {"id": model_id}


def delete_model_catalog(model_id: str) -> int:
    with conn() as c:
        cur = c.execute("DELETE FROM model_catalog WHERE id=?", (model_id,))
    return cur.rowcount


def count_model_task_refs(model_id: str) -> int:
    """引用该模型的任务数量（用于删除前引用保护）。"""
    with conn() as c:
        row = c.execute("SELECT COUNT(*) AS n FROM tasks WHERE model=?", (model_id,)).fetchone()
    return int(row["n"]) if row else 0


def enabled_model_ids() -> list[str]:
    """当前可用模型 id：以 model_catalog.enabled=1 为准；表为空时回落配置白名单。"""
    with conn() as c:
        rows = c.execute(
            "SELECT id FROM model_catalog WHERE enabled=1 ORDER BY id"
        ).fetchall()
    ids = [r["id"] for r in rows]
    return ids if ids else list(config.LLM_MODELS)


def enabled_model_count() -> int:
    with conn() as c:
        row = c.execute("SELECT COUNT(*) AS n FROM model_catalog WHERE enabled=1").fetchone()
    return int(row["n"]) if row else 0


def default_model_id() -> Optional[str]:
    ids = enabled_model_ids()
    if config.LLM_MODEL and config.LLM_MODEL in ids:
        return config.LLM_MODEL
    return ids[0] if ids else None


# ---------------- quota（按任务模型聚合） ----------------

def quota_usage(principal: dict) -> dict:
    """当前用户在本租户下按模型聚合任务用量。"""
    user_id = principal["user_id"]
    by_model: dict[str, int] = {}
    used = 0
    with conn() as c:
        rows = c.execute(
            "SELECT model, COUNT(*) AS n FROM tasks WHERE owner_user_id=? GROUP BY model",
            (user_id,),
        ).fetchall()
    for r in rows:
        mid = r["model"] or "unknown"
        by_model[mid] = by_model.get(mid, 0) + r["n"]
        used += r["n"]
    return {"used": used, "by_model": [{"id": k, "used": v} for k, v in sorted(by_model.items())]}


# ---------------- 租户 / 企业管理（admin & tenant 侧） ----------------

VALID_TENANT_TYPE = {"enterprise", "personal"}
VALID_TENANT_STATUS = {"active", "suspended"}
VALID_USER_STATUS = {"active", "disabled"}
VALID_ADMIN_ROLE = {"platform_admin", "tenant_admin", "member"}


def list_tenants(type: Optional[str] = None, q: Optional[str] = None,
                 status: Optional[str] = None) -> list[dict]:
    sql = "SELECT * FROM tenants WHERE 1=1"
    params: list[Any] = []
    if type:
        sql += " AND type=?"; params.append(type)
    if status:
        sql += " AND status=?"; params.append(status)
    if q:
        sql += " AND (name LIKE ? OR id LIKE ?)"; params += [f"%{q}%", f"%{q}%"]
    sql += " ORDER BY created_at"
    with conn() as c:
        return [dict(r) for r in c.execute(sql, params).fetchall()]


def get_tenant(tenant_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute("SELECT * FROM tenants WHERE id=?", (tenant_id,)).fetchone()
    return dict(row) if row else None


def create_tenant(name: str, type: str, plan_id: Optional[str] = None,
                  seats: int = 1, owner_user_id: Optional[str] = None) -> dict:
    tid = f"ten_{uuid.uuid4().hex[:12]}"
    ts = now_iso()
    with conn() as c:
        c.execute(
            "INSERT INTO tenants(id, name, type, owner_user_id, plan_id, seats, used_seats,"
            " status, expire_at, data_retention_days, created_at, updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (tid, name, type, owner_user_id, plan_id, seats, 0, "active", None, 30, ts, ts),
        )
    return get_tenant(tid)  # type: ignore[return-value]


def update_tenant(tenant_id: str, fields: dict[str, Any]) -> bool:
    allowed = {"name", "plan_id", "seats", "status", "expire_at", "data_retention_days"}
    sets = [f"{k}=?" for k in fields if k in allowed]
    params = [v for k, v in fields.items() if k in allowed]
    if not sets:
        return False
    sets.append("updated_at=?")
    params.append(now_iso())
    params.append(tenant_id)
    with conn() as c:
        cur = c.execute(f"UPDATE tenants SET {', '.join(sets)} WHERE id=?", params)
    return cur.rowcount > 0


def tenant_active_user_ids(tenant_id: str) -> list[str]:
    with conn() as c:
        rows = c.execute(
            "SELECT user_id FROM users WHERE tenant_id=? AND status='active'"
            " AND deleted_at IS NULL",
            (tenant_id,),
        ).fetchall()
    return [r["user_id"] for r in rows]


def count_tenant_active_users(tenant_id: str) -> int:
    return len(tenant_active_user_ids(tenant_id))


def recompute_seats(tenant_id: str) -> int:
    n = count_tenant_active_users(tenant_id)
    with conn() as c:
        c.execute("UPDATE tenants SET used_seats=?, updated_at=? WHERE id=?",
                  (n, now_iso(), tenant_id))
    return n


def list_tenant_users(tenant_id: str) -> list[dict]:
    with conn() as c:
        rows = c.execute(
            "SELECT u.*, t.name AS tenant_name FROM users u"
            " LEFT JOIN tenants t ON t.id=u.tenant_id"
            " WHERE u.tenant_id=? AND u.deleted_at IS NULL ORDER BY u.created_at",
            (tenant_id,),
        ).fetchall()
    return [dict(r) for r in rows]


def tenant_devices(tenant_id: str) -> list[dict]:
    uids = tenant_active_user_ids(tenant_id)
    if not uids:
        return []
    with conn() as c:
        ph = ",".join("?" for _ in uids)
        rows = c.execute(
            f"SELECT * FROM devices WHERE owner_id IN ({ph})", uids,
        ).fetchall()
    return [dict(r) for r in rows]


def tenant_task_stats(tenant_id: str, days: Optional[int] = None) -> dict:
    uids = tenant_active_user_ids(tenant_id)
    if not uids:
        return {"tasks": 0, "failed": 0, "tokens": 0}
    ph = ",".join("?" for _ in uids)
    params: list[Any] = list(uids)
    where = f"owner_user_id IN ({ph})"
    if days:
        # 兼容新旧时间格式（+0800 / +08:00）：直接比较前 10 位北京日期
        where += " AND substr(created_at, 1, 10) >= ?"
        params.append(local_date(-int(days)))
    with conn() as c:
        tasks = c.execute(f"SELECT COUNT(*) n FROM tasks WHERE {where}", params).fetchone()["n"]
        failed = c.execute(
            f"SELECT COUNT(*) n FROM tasks WHERE {where} AND status IN ('failed','error')",
            params,
        ).fetchone()["n"]
    return {"tasks": tasks, "failed": failed, "tokens": 0}


def admin_list_users(type: Optional[str] = None, tenant_id: Optional[str] = None,
                     role: Optional[str] = None, status: Optional[str] = None,
                     q: Optional[str] = None,
                     inactive: Optional[bool] = None) -> list[dict]:
    sql = ("SELECT u.*, t.name AS tenant_name, t.type AS tenant_type FROM users u"
           " LEFT JOIN tenants t ON t.id=u.tenant_id"
           " WHERE u.deleted_at IS NULL")
    params: list[Any] = []
    if type == "platform":
        sql += " AND u.tenant_id IS NULL"
    elif type == "enterprise":
        sql += " AND t.type='enterprise'"
    elif type == "personal":
        sql += " AND t.type='personal'"
    if tenant_id:
        sql += " AND u.tenant_id=?"; params.append(tenant_id)
    if role:
        sql += " AND u.role=?"; params.append(role)
    if status:
        sql += " AND u.status=?"; params.append(status)
    if q:
        sql += " AND (u.user_id LIKE ? OR u.display_name LIKE ?)"
        params += [f"%{q}%", f"%{q}%"]
    if inactive:
        sql += " AND (COALESCE(u.must_change_pwd,0)=1 OR u.last_login_at IS NULL)"
    sql += " ORDER BY u.created_at"
    with conn() as c:
        return [dict(r) for r in c.execute(sql, params).fetchall()]


def admin_get_user(user_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute(
            "SELECT u.*, t.name AS tenant_name, t.type AS tenant_type FROM users u"
            " LEFT JOIN tenants t ON t.id=u.tenant_id WHERE u.user_id=?",
            (user_id,),
        ).fetchone()
    return dict(row) if row else None


def admin_create_user(account: str, display_name: str, password_hash: str,
                      role: str, tenant_id: Optional[str]) -> dict:
    ts = now_iso()
    with conn() as c:
        c.execute(
            "INSERT INTO users(user_id, display_name, password_hash, tenant_id, role, status,"
            " created_at, updated_at, must_change_pwd) VALUES(?,?,?,?,?,?,?,?,1)",
            (account, display_name, password_hash, tenant_id, role, "active", ts, ts),
        )
    if tenant_id:
        recompute_seats(tenant_id)
    return admin_get_user(account)  # type: ignore[return-value]


def admin_update_user(user_id: str, fields: dict[str, Any]) -> bool:
    allowed = {"display_name", "role", "status", "tenant_id"}
    sets = [f"{k}=?" for k in fields if k in allowed]
    params = [v for k, v in fields.items() if k in allowed]
    if not sets:
        return False
    sets.append("updated_at=?")
    params.append(now_iso())
    params.append(user_id)
    with conn() as c:
        cur = c.execute(f"UPDATE users SET {', '.join(sets)} WHERE user_id=?", params)
    return cur.rowcount > 0


def admin_set_password_hash(user_id: str, password_hash: str) -> None:
    with conn() as c:
        c.execute(
            "UPDATE users SET password_hash=?, must_change_pwd=1, updated_at=? WHERE user_id=?",
            (password_hash, now_iso(), user_id),
        )


def count_active_platform_admins(exclude_user_id: Optional[str] = None) -> int:
    """未软删且状态正常的平台管理员数量，用于“最后一个管理员”保护。"""
    sql = ("SELECT COUNT(*) AS n FROM users WHERE role='platform_admin'"
           " AND status='active' AND deleted_at IS NULL")
    params: list[Any] = []
    if exclude_user_id:
        sql += " AND user_id<>?"
        params.append(exclude_user_id)
    with conn() as c:
        return int(c.execute(sql, params).fetchone()["n"])


def admin_soft_delete_user(user_id: str, deleted_by: str) -> bool:
    """软删：保留用户行与历史数据，仅置 deleted_at/deleted_by 并停用。"""
    ts = now_iso()
    with conn() as c:
        cur = c.execute(
            "UPDATE users SET status='disabled', deleted_at=?, deleted_by=?, updated_at=?"
            " WHERE user_id=? AND deleted_at IS NULL",
            (ts, deleted_by, ts, user_id),
        )
    return cur.rowcount > 0


def transfer_user(user_id: str, target_tenant_id: str) -> None:
    old = admin_get_user(user_id)
    with conn() as c:
        c.execute(
            "UPDATE users SET tenant_id=?, updated_at=? WHERE user_id=?",
            (target_tenant_id, now_iso(), user_id),
        )
    if old and old.get("tenant_id"):
        recompute_seats(old["tenant_id"])
    recompute_seats(target_tenant_id)


def admin_list_departments(tenant_id: Optional[str] = None) -> list[dict]:
    sql = "SELECT * FROM departments WHERE 1=1"
    params: list[Any] = []
    if tenant_id:
        sql += " AND tenant_id=?"; params.append(tenant_id)
    sql += " ORDER BY path"
    with conn() as c:
        return [dict(r) for r in c.execute(sql, params).fetchall()]


def admin_create_department(name: str, parent_id: Optional[str], tenant_id: str) -> dict:
    dept_id = f"dept_{uuid.uuid4().hex[:12]}"
    parent_path = ""
    if parent_id:
        parent = get_dept(parent_id)
        if parent:
            parent_path = parent["path"] or f"/{parent_id}/"
    path = f"{parent_path}{dept_id}/"
    with conn() as c:
        c.execute(
            "INSERT INTO departments(id, tenant_id, parent_id, name, path, created_at)"
            " VALUES(?,?,?,?,?,?)",
            (dept_id, tenant_id, parent_id, name, path, now_iso()),
        )
    return get_dept(dept_id)  # type: ignore[return-value]


def admin_delete_department(dept_id: str) -> None:
    with conn() as c:
        c.execute("DELETE FROM dept_members WHERE dept_id=?", (dept_id,))
        c.execute("DELETE FROM departments WHERE id=?", (dept_id,))


def all_device_ids() -> list[str]:
    """全部已登记设备 ID（平台统计在线设备用）。"""
    with conn() as c:
        rows = c.execute("SELECT device_id FROM devices").fetchall()
    return [r["device_id"] for r in rows]


def admin_stats() -> dict:
    """平台概览统计（与 admin_overview 同库同口径，不编造 token）。"""
    month_prefix = local_date(0)[:7]
    with conn() as c:
        enterprises = c.execute(
            "SELECT COUNT(*) n FROM tenants WHERE type='enterprise'"
        ).fetchone()["n"]
        personal_users = c.execute(
            "SELECT COUNT(*) n FROM users u LEFT JOIN tenants t ON t.id=u.tenant_id"
            " WHERE COALESCE(u.role,'') NOT LIKE 'platform_%'"
            " AND (u.tenant_id IS NULL OR t.type='personal')"
        ).fetchone()["n"]
        month_tokens = c.execute(
            "SELECT COALESCE(SUM(COALESCE(tokens_in,0)+COALESCE(tokens_out,0)),0) n"
            " FROM chat_messages WHERE substr(created_at,1,7)=?",
            (month_prefix,),
        ).fetchone()["n"]
    return {
        "enterprises": int(enterprises),
        "personal_users": int(personal_users),
        "month_tokens": int(month_tokens or 0),
    }


def admin_overview() -> dict:
    today_day = local_date(0)
    month_start = local_date(-30)
    online_cutoff = local_dt_cutoff(30 * 60)
    with conn() as c:
        type_rows = c.execute("SELECT type, COUNT(*) n FROM tenants GROUP BY type").fetchall()
        by_type = {r["type"]: r["n"] for r in type_rows}
        # 时间列统一为北京时间 ISO（旧值 +0800 / 新值 +08:00 的前 19 位同格式），用前缀比较兼容存量
        online = c.execute(
            "SELECT COUNT(*) n FROM devices WHERE last_seen_at IS NOT NULL"
            " AND substr(last_seen_at, 1, 19) >= ?", (online_cutoff,)
        ).fetchone()["n"]
        today = c.execute(
            "SELECT COUNT(*) n FROM tasks WHERE substr(created_at, 1, 10)=?", (today_day,)
        ).fetchone()["n"]
        month = c.execute(
            "SELECT COUNT(*) n FROM tasks WHERE substr(created_at, 1, 10) >= ?", (month_start,)
        ).fetchone()["n"]
        failed = c.execute(
            "SELECT COUNT(*) n FROM tasks WHERE status IN ('failed','error')"
            " AND substr(created_at, 1, 10) >= ?", (month_start,)
        ).fetchone()["n"]
    failure_rate = round(failed / month, 4) if month else 0.0
    return {
        "tenants": {"enterprise": by_type.get("enterprise", 0),
                    "personal": by_type.get("personal", 0),
                    "total": sum(by_type.values())},
        "online_devices": online,
        "today_tasks": today,
        "month_tasks": month,
        "month_failed": failed,
        "failure_rate": failure_rate,
    }


def admin_list_audit(tenant_id: Optional[str] = None, actor: Optional[str] = None,
                     action: Optional[str] = None, from_: Optional[str] = None,
                     to: Optional[str] = None, page: int = 1, size: int = 20,
                     result: Optional[str] = None) -> list[dict]:
    sql = "SELECT * FROM audit_log WHERE 1=1"
    params: list[Any] = []
    if tenant_id:
        sql += " AND tenant_id=?"; params.append(tenant_id)
    if actor:
        sql += " AND user_id LIKE ?"; params.append(f"%{actor}%")
    if action:
        sql += " AND action=?"; params.append(action)
    if result:
        sql += " AND result=?"; params.append(result)
    if from_:
        sql += " AND ts>=?"; params.append(from_)
    if to:
        sql += " AND ts<=?"; params.append(to)
    sql += " ORDER BY id DESC LIMIT ? OFFSET ?"
    params += [size, max(0, (page - 1) * size)]
    with conn() as c:
        return [dict(r) for r in c.execute(sql, params).fetchall()]


def admin_count_audit(tenant_id: Optional[str] = None, actor: Optional[str] = None,
                      action: Optional[str] = None, from_: Optional[str] = None,
                      to: Optional[str] = None, result: Optional[str] = None) -> int:
    sql = "SELECT COUNT(*) AS n FROM audit_log WHERE 1=1"
    params: list[Any] = []
    if tenant_id:
        sql += " AND tenant_id=?"; params.append(tenant_id)
    if actor:
        sql += " AND user_id LIKE ?"; params.append(f"%{actor}%")
    if action:
        sql += " AND action=?"; params.append(action)
    if result:
        sql += " AND result=?"; params.append(result)
    if from_:
        sql += " AND ts>=?"; params.append(from_)
    if to:
        sql += " AND ts<=?"; params.append(to)
    with conn() as c:
        return int(c.execute(sql, params).fetchone()["n"] or 0)


# ---------------- 会话消息 / Agent ----------------

def create_chat_message(session_id: str, tenant_id: str, owner_dept_id: Optional[str],
                       role: str, content: str, model: Optional[str] = None,
                       agent_id: Optional[str] = None,
                       tokens_in: int = 0, tokens_out: int = 0,
                       stopped: int = 0,
                       reasoning_effort: Optional[str] = None) -> dict:
    msg_id = "m_" + ulid()
    ts = now_iso()
    with conn() as c:
        c.execute(
            "INSERT INTO chat_messages(id, session_id, tenant_id, owner_dept_id, role, content,"
            " model, agent_id, tokens_in, tokens_out, stopped, reasoning_effort, created_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (msg_id, session_id, tenant_id, owner_dept_id, role, content,
             model, agent_id, tokens_in, tokens_out, stopped, reasoning_effort, ts),
        )
    return get_chat_message(msg_id)


def get_chat_message(msg_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute("SELECT * FROM chat_messages WHERE id=?", (msg_id,)).fetchone()
    return dict(row) if row else None


def list_chat_messages(session_id: str, limit: int = 200,
                       since: Optional[str] = None) -> list[dict]:
    limit = max(1, min(500, int(limit)))
    sql = "SELECT * FROM chat_messages WHERE session_id=?"
    params: list[Any] = [session_id]
    if since:
        anchor = get_chat_message(since)
        if anchor:
            # 严格晚于锚点：(created_at, id) 字典序更大
            sql += " AND (created_at > ? OR (created_at=? AND id > ?))"
            params += [anchor["created_at"], anchor["created_at"], anchor["id"]]
    sql += " ORDER BY created_at ASC, id ASC LIMIT ?"
    params.append(limit)
    with conn() as c:
        rows = c.execute(sql, params).fetchall()
    return [dict(r) for r in rows]


def list_agents(tenant_id: Optional[str] = None) -> list[dict]:
    # 本租户 Agent + 全局默认 Agent（tenant_id=DEFAULT_TENANT）
    sql = "SELECT * FROM agents WHERE enabled=1 AND (tenant_id=? OR tenant_id=?)"
    params: list[Any] = [tenant_id or DEFAULT_TENANT, DEFAULT_TENANT]
    sql += " ORDER BY is_default DESC, created_at ASC"
    with conn() as c:
        rows = c.execute(sql, params).fetchall()
    return [dict(r) for r in rows]


def get_agent(agent_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute("SELECT * FROM agents WHERE id=?", (agent_id,)).fetchone()
    return dict(row) if row else None


def get_default_agent() -> Optional[dict]:
    with conn() as c:
        row = c.execute(
            "SELECT * FROM agents WHERE is_default=1 AND enabled=1 ORDER BY created_at ASC LIMIT 1"
        ).fetchone()
    return dict(row) if row else None


# ---------------- skills ----------------

def list_skills(tenant_id: str) -> list[dict]:
    with conn() as c:
        rows = c.execute(
            "SELECT * FROM skills WHERE tenant_id=? ORDER BY name", (tenant_id,)
        ).fetchall()
    return [dict(r) for r in rows]


def get_skill(skill_id: str, tenant_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute(
            "SELECT * FROM skills WHERE id=? AND tenant_id=?", (skill_id, tenant_id)
        ).fetchone()
    return dict(row) if row else None


def upsert_skill(skill_id: str, tenant_id: str, name: str, description: str = "",
                 version: str = "", author: str = "", tags: str = "[]",
                 source: str = "upload", source_ref: str = "", install_path: str = "",
                 manifest: str = "", enabled: int = 1) -> dict:
    ts = now_iso()
    with conn() as c:
        c.execute(
            "INSERT INTO skills(id, tenant_id, name, description, version, author, tags,"
            " source, source_ref, install_path, manifest, enabled, created_at, updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (skill_id, tenant_id, name, description, version, author, tags,
             source, source_ref, install_path, manifest, enabled, ts, ts),
        )
    return get_skill(skill_id, tenant_id)


def update_skill_status(skill_id: str, tenant_id: str, enabled: int) -> bool:
    ts = now_iso()
    with conn() as c:
        cur = c.execute(
            "UPDATE skills SET enabled=?, updated_at=? WHERE id=? AND tenant_id=?",
            (enabled, ts, skill_id, tenant_id),
        )
    return cur.rowcount > 0


def delete_skill(skill_id: str, tenant_id: str) -> bool:
    with conn() as c:
        cur = c.execute(
            "DELETE FROM skills WHERE id=? AND tenant_id=?", (skill_id, tenant_id)
        )
    return cur.rowcount > 0


def list_enabled_skills(tenant_id: str) -> list[dict]:
    with conn() as c:
        rows = c.execute(
            "SELECT * FROM skills WHERE tenant_id=? AND enabled=1 ORDER BY name", (tenant_id,)
        ).fetchall()
    return [dict(r) for r in rows]


def create_connector(connector_id: str, tenant_id: str, name: str, kind: str,
                     status: str = "enabled", version: str = "", desc: str = "",
                     transport: str = "stdio", url: str = "", config: str = "{}") -> dict:
    ts = now_iso()
    with conn() as c:
        c.execute(
            "INSERT INTO connectors(id, tenant_id, name, kind, status, version, desc,"
            " transport, url, config, created_at, updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (connector_id, tenant_id, name, kind, status, version, desc,
             transport, url, config, ts, ts),
        )
    return get_connector(connector_id, tenant_id)


def update_connector(connector_id: str, tenant_id: str, **fields: Any) -> None:
    allowed = {"name", "desc", "status", "version", "transport", "url", "config"}
    updates = {k: v for k, v in fields.items() if k in allowed}
    if not updates:
        return
    sets = ", ".join(f"{k}=?" for k in updates)
    vals = list(updates.values()) + [now_iso(), connector_id, tenant_id]
    with conn() as c:
        c.execute(
            f"UPDATE connectors SET {sets}, updated_at=? WHERE id=? AND tenant_id=?", vals
        )


def delete_connector(connector_id: str, tenant_id: str) -> bool:
    with conn() as c:
        cur = c.execute(
            "DELETE FROM connectors WHERE id=? AND tenant_id=?", (connector_id, tenant_id)
        )
    return cur.rowcount > 0


def list_enabled_connectors(tenant_id: str, kind: Optional[str] = None) -> list[dict]:
    sql = "SELECT * FROM connectors WHERE tenant_id=? AND status='enabled'"
    params: list[Any] = [tenant_id]
    if kind:
        sql += " AND kind=?"
        params.append(kind)
    sql += " ORDER BY created_at"
    with conn() as c:
        rows = c.execute(sql, params).fetchall()
    return [dict(r) for r in rows]


# ---------------- 内置企业微信插件（账号级连接） ----------------

def get_wecom_connection(tenant_id: str, user_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute(
            "SELECT * FROM wecom_plugin_connections WHERE tenant_id=? AND user_id=?",
            (tenant_id, user_id),
        ).fetchone()
    return dict(row) if row else None


def upsert_wecom_connection(tenant_id: str, user_id: str, status: str = "connected",
                            account_label: Optional[str] = None,
                            config_dir_rel: Optional[str] = None,
                            last_error: Optional[str] = None,
                            connected_at: Optional[str] = None,
                            reset_test: bool = False) -> dict:
    ts = now_iso()
    existing = get_wecom_connection(tenant_id, user_id)
    if existing:
        sets = ["status=?", "updated_at=?"]
        vals: list[Any] = [status, ts]
        if account_label is not None:
            sets.append("account_label=?")
            vals.append(account_label)
        if config_dir_rel is not None:
            sets.append("config_dir_rel=?")
            vals.append(config_dir_rel)
        if last_error is not None:
            sets.append("last_error=?")
            vals.append(last_error)
        if connected_at is not None:
            sets.append("connected_at=?")
            vals.append(connected_at)
        if reset_test:
            sets.append("last_test_ok=?")
            vals.append(None)
            sets.append("last_test_at=?")
            vals.append(None)
        vals.extend([tenant_id, user_id])
        with conn() as c:
            c.execute(
                f"UPDATE wecom_plugin_connections SET {', '.join(sets)} "
                "WHERE tenant_id=? AND user_id=?",
                vals,
            )
    else:
        with conn() as c:
            c.execute(
                "INSERT INTO wecom_plugin_connections(tenant_id, user_id, status, account_label,"
                " config_dir_rel, connected_at, last_error, created_at, updated_at)"
                " VALUES(?,?,?,?,?,?,?,?,?)",
                (tenant_id, user_id, status, account_label, config_dir_rel,
                 connected_at or ts, last_error, ts, ts),
            )
    return get_wecom_connection(tenant_id, user_id)


def set_wecom_connection_status(tenant_id: str, user_id: str, status: str,
                                last_error: Optional[str] = None) -> None:
    with conn() as c:
        c.execute(
            "UPDATE wecom_plugin_connections SET status=?, last_error=?, updated_at=? "
            "WHERE tenant_id=? AND user_id=?",
            (status, last_error, now_iso(), tenant_id, user_id),
        )


def update_wecom_connection_test(tenant_id: str, user_id: str, ok: bool,
                                 last_error: Optional[str] = None) -> None:
    with conn() as c:
        c.execute(
            "UPDATE wecom_plugin_connections SET last_test_at=?, last_test_ok=?,"
            " last_error=?, updated_at=? WHERE tenant_id=? AND user_id=?",
            (now_iso(), 1 if ok else 0, last_error, now_iso(), tenant_id, user_id),
        )


def delete_wecom_connection(tenant_id: str, user_id: str) -> bool:
    with conn() as c:
        cur = c.execute(
            "DELETE FROM wecom_plugin_connections WHERE tenant_id=? AND user_id=?",
            (tenant_id, user_id),
        )
    return cur.rowcount > 0


def create_wecom_auth_session(auth_id: str, tenant_id: str, user_id: str,
                              expires_at: str, pid: Optional[int] = None) -> dict:
    ts = now_iso()
    with conn() as c:
        c.execute(
            "INSERT INTO wecom_plugin_auth_sessions(auth_id, tenant_id, user_id, status,"
            " pid, created_at, expires_at) VALUES(?,?,?,?,?,?,?)",
            (auth_id, tenant_id, user_id, "pending", pid, ts, expires_at),
        )
    return get_wecom_auth_session(auth_id)


def get_wecom_auth_session(auth_id: str) -> Optional[dict]:
    with conn() as c:
        row = c.execute(
            "SELECT * FROM wecom_plugin_auth_sessions WHERE auth_id=?", (auth_id,)
        ).fetchone()
    return dict(row) if row else None


def list_wecom_auth_sessions(tenant_id: str, user_id: str,
                             status: Optional[str] = None) -> list[dict]:
    sql = "SELECT * FROM wecom_plugin_auth_sessions WHERE tenant_id=? AND user_id=?"
    params: list[Any] = [tenant_id, user_id]
    if status:
        sql += " AND status=?"
        params.append(status)
    sql += " ORDER BY created_at DESC"
    with conn() as c:
        rows = c.execute(sql, params).fetchall()
    return [dict(r) for r in rows]


def list_pending_wecom_auth_sessions_all() -> list[dict]:
    with conn() as c:
        rows = c.execute(
            "SELECT * FROM wecom_plugin_auth_sessions WHERE status='pending'"
        ).fetchall()
    return [dict(r) for r in rows]


def update_wecom_auth_session(auth_id: str, **fields: Any) -> None:
    allowed = {"status", "authorize_url", "qr_path", "error_message", "pid",
               "finished_at", "expires_at"}
    updates = {k: v for k, v in fields.items() if k in allowed}
    if not updates:
        return
    sets = ", ".join(f"{k}=?" for k in updates)
    vals = list(updates.values()) + [auth_id]
    with conn() as c:
        c.execute(
            f"UPDATE wecom_plugin_auth_sessions SET {sets} WHERE auth_id=?", vals
        )

