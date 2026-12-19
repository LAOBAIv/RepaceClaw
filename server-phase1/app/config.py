"""全局配置，全部可通过环境变量覆盖。

加载顺序：.env 文件 → 已有环境变量优先（systemd EnvironmentFile 不会被覆盖）。
"""
import json
import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent

DEFAULT_TENANT = "repaceclaw"


def _load_env_file() -> None:
    env_path = BASE_DIR / ".env"
    if not env_path.exists():
        return
    for raw in env_path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key, value = key.strip(), value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


def _load_demo_users() -> list[dict]:
    """DEMO_USERS 为 JSON 数组：user_id / password_hash / dept_id / role / tenant_id。"""
    raw = os.getenv("DEMO_USERS", "")
    if not raw:
        return []
    try:
        users = json.loads(raw)
    except Exception:
        return []
    return users if isinstance(users, list) else []


_load_env_file()

DB_PATH = os.getenv("DB_PATH", str(BASE_DIR / "data" / "agent.db"))
JWT_SECRET = os.getenv("JWT_SECRET", "dev-secret-change-me-in-production")
JWT_TTL_SECONDS = int(os.getenv("JWT_TTL_SECONDS", "86400"))
DEVICE_TOKEN_TTL_SECONDS = int(os.getenv("DEVICE_TOKEN_TTL_SECONDS", "31536000"))
# WP3 refresh: contract 7d TTL; trigger when current token remaining <= 48h (or admin explicit)
DEVICE_TOKEN_REFRESH_TTL_SECONDS = int(os.getenv("DEVICE_TOKEN_REFRESH_TTL_SECONDS", "604800"))
DEVICE_TOKEN_REFRESH_TRIGGER_S = int(os.getenv("DEVICE_TOKEN_REFRESH_TRIGGER_S", "172800"))

# Phase 1 硬闸：服务器端执行器永远禁用（占位为 reserved_not_implemented）。
# 默认 false；即使误设为 true，ServerExecutorProvider 仍硬编码禁用，需另立契约评审后才有代码路径。
SERVER_EXECUTOR_ENABLED = os.getenv("SERVER_EXECUTOR_ENABLED", "false").strip().lower() in ("1", "true", "yes", "on")

# Phase 1 控制面根签名密钥目录（只存文件，不入 DB；key_ref 相对此目录）
ROOT_SIGNING_DIR = os.getenv("ROOT_SIGNING_DIR", str(BASE_DIR / "secrets" / "root_signing"))
# WP3: approval device signing keys are wrapped through a replaceable protector.
# G1 default is isolated local_file directory; production may set dpapi (Windows) or register a KMS adapter.
APPROVAL_KEY_PROTECTOR = os.getenv("APPROVAL_KEY_PROTECTOR", "local_file").strip().lower()
APPROVAL_KEY_DIR = os.getenv("APPROVAL_KEY_DIR", str(BASE_DIR / "secrets" / "approval_keys"))
# Broker key bundle/status periodic downlink interval (seconds; contract default 30s, status max age 300s).
BROKER_KEY_STATUS_INTERVAL_S = float(os.getenv("BROKER_KEY_STATUS_INTERVAL_S", "30"))
BROKER_KEY_REFRESH_AGE_S = int(os.getenv("BROKER_KEY_REFRESH_AGE_S", "86400"))
KEY_STATUS_MAX_AGE_S = 300
# v2 /agent-channel-v2 hello 等待窗口（秒）；Phase1 冻结 5s
WS_HELLO_TIMEOUT_S = float(os.getenv("WS_HELLO_TIMEOUT_S", "5"))

# 心跳判死阈值：3 个心跳周期
HEARTBEAT_INTERVAL = int(os.getenv("HEARTBEAT_INTERVAL", "15"))
DEVICE_TIMEOUT = int(os.getenv("DEVICE_TIMEOUT", str(HEARTBEAT_INTERVAL * 3)))

TOOL_TIMEOUT_SECONDS = int(os.getenv("TOOL_TIMEOUT_SECONDS", "30"))
APPROVAL_TIMEOUT_SECONDS = int(os.getenv("APPROVAL_TIMEOUT_SECONDS", "300"))
MAX_RETRIES = int(os.getenv("MAX_RETRIES", "2"))

# MVP 阶段的演示账号，接入正式用户体系前使用
# 口令不在代码内置明文默认值：优先读 .env 中的 DEMO_PASSWORD_HASH（SHA-256 十六进制），其次 DEMO_PASSWORD 明文兜底
DEMO_USER = os.getenv("DEMO_USER", "admin")
DEMO_PASSWORD = os.getenv("DEMO_PASSWORD", "")
DEMO_PASSWORD_HASH = os.getenv("DEMO_PASSWORD_HASH", "")
# 多用户演示清单（JSON 数组）；未配置时回退到上面的单演示账号
DEMO_USERS = _load_demo_users()

# 模型网关（OpenAI 兼容接口）。留空则规划器自动回退规则版
LLM_BASE_URL = os.getenv("LLM_BASE_URL", "")
LLM_API_KEY = os.getenv("LLM_API_KEY", "")
LLM_MODEL = os.getenv("LLM_MODEL", "")
# 可选模型白名单（逗号分隔）；LLM_MODEL 仍为任务缺省模型
LLM_MODELS_RAW = os.getenv(
    "LLM_MODELS", "deepseek-flash,deepseek-v4-pro")
LLM_MODELS = [m.strip() for m in LLM_MODELS_RAW.split(",") if m.strip()]
LLM_TIMEOUT = int(os.getenv("LLM_TIMEOUT", "60"))
# 推理型模型会先输出 reasoning_content，预算给小了 content 会是空
LLM_MAX_TOKENS = int(os.getenv("LLM_MAX_TOKENS", "8192"))

# 内置企业微信插件（账号级授权，复用官方 @wecom/cli；不存明文 secret）
WECOM_CLI_BIN = os.getenv(
    "WECOM_CLI_BIN",
    str(BASE_DIR / "tools" / "wecom-cli" / "node_modules" / ".bin" / "wecom-cli"),
)
WECOM_PLUGIN_CONFIG_ROOT = os.getenv(
    "WECOM_PLUGIN_CONFIG_ROOT", str(BASE_DIR / "data" / "wecom_plugin")
)
WECOM_PLUGIN_QR_ROOT = os.getenv(
    "WECOM_PLUGIN_QR_ROOT", "/tmp/wecom_plugin_auth_qr"
)
WECOM_PLUGIN_AUTH_TTL = int(os.getenv("WECOM_PLUGIN_AUTH_TTL", "300"))
WECOM_PLUGIN_AUTH_TIMEOUT = int(os.getenv("WECOM_PLUGIN_AUTH_TIMEOUT", "300"))
WECOM_PLUGIN_CLI_TIMEOUT = int(os.getenv("WECOM_PLUGIN_CLI_TIMEOUT", "60"))

# 产物元数据 / 设备透传（内容不落服务器，仅手动上传持久化）
ARTIFACT_CHUNK_SIZE = int(os.getenv("ARTIFACT_CHUNK_SIZE", str(256 * 1024)))
ARTIFACT_MAX_BUFFER_BYTES = int(os.getenv("ARTIFACT_MAX_BUFFER_BYTES", str(4 * 1024 * 1024)))
ARTIFACT_MAX_CONCURRENCY = int(os.getenv("ARTIFACT_MAX_CONCURRENCY", "4"))
ARTIFACT_IDLE_TIMEOUT = float(os.getenv("ARTIFACT_IDLE_TIMEOUT", "60"))
ARTIFACT_FIRST_CHUNK_TIMEOUT = float(os.getenv("ARTIFACT_FIRST_CHUNK_TIMEOUT", "15"))
ARTIFACT_MAX_UPLOAD_BYTES = int(os.getenv("ARTIFACT_MAX_UPLOAD_BYTES", str(512 * 1024 * 1024)))

# 账号头像：仅文档/图片类小文件，服务端按文件头校验后落盘；URL 走同源 /api 静态路由
AVATAR_DIR = os.getenv("AVATAR_DIR", str(BASE_DIR / "data" / "avatars"))
AVATAR_MAX_BYTES = int(os.getenv("AVATAR_MAX_BYTES", str(2 * 1024 * 1024)))
AVATAR_MAX_DIMENSION = int(os.getenv("AVATAR_MAX_DIMENSION", "4096"))
AVATAR_MAX_PIXELS = int(os.getenv("AVATAR_MAX_PIXELS", str(4096 * 4096)))
