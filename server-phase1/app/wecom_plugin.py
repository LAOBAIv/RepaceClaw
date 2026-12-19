"""内置企业微信插件（账号级授权，封装官方 @wecom/cli 1.3.6）。

- 不做企业微信登录本应用，不创建/登录应用账号；按 tenant_id + user_id 隔离连接。
- 授权沿用企业微信官方 CLI `auth init --noninteractive --no-browser --output-qrcode` 扫码流程；
  凭证由官方 CLI 以加密文件保存在每个用户独立的 WECOM_CLI_CONFIG_DIR 中，本服务不读取/不回显。
- 工具清单来自官方 CLI `--schema` 实采快照（app/wecom_official_tools.json）；调用通过官方 CLI 子命令执行。
"""
import asyncio
import hashlib
import json
import os
import re
import shutil
import signal
import uuid
from datetime import datetime, timedelta
from functools import lru_cache
from pathlib import Path
from typing import Any, Optional

from . import config, db

PLUGIN_ID = "wecom"
BUILTIN_ID = "builtin_wecom"
PLUGIN_NAME = "企业微信"
NOT_CONNECTED_MSG = "请先在插件入口连接企业微信"
SNAPSHOT_FILE = Path(__file__).with_name("wecom_official_tools.json")
_AUTH_PROCS: dict[str, asyncio.subprocess.Process] = {}
_AUTH_TASKS: dict[str, asyncio.Task] = {}
_VALID_PLUGINS = {"wecom"}
_PLUGIN_ALIASES = {"builtin_wecom": "wecom", "wecom_plugin": "wecom", "企业微信": "wecom"}


def effective_tenant(tenant_id: Optional[str]) -> str:
    return (tenant_id or config.DEFAULT_TENANT).strip() or config.DEFAULT_TENANT


def normalize_plugin_ids(value: Any) -> list[str]:
    """校验并归一化 plugin_ids；只接受当前内置插件 wecom（兼容历史别名）。"""
    if value is None:
        return []
    if isinstance(value, str):
        items = [value]
    elif isinstance(value, (list, tuple, set)):
        items = list(value)
    else:
        raise ValueError("plugin_ids 必须是字符串数组")
    out: list[str] = []
    for raw in items:
        if not isinstance(raw, str):
            raise ValueError("plugin_ids 必须是字符串数组")
        key = raw.strip()
        if not key:
            continue
        key = _PLUGIN_ALIASES.get(key, key.lower())
        if key not in _VALID_PLUGINS:
            raise ValueError(f"不支持的插件：{raw}；当前支持：wecom")
        if key not in out:
            out.append(key)
    return out


def parse_plugin_ids(raw: Any) -> list[str]:
    if isinstance(raw, list):
        return [str(x) for x in raw if x]
    if not raw:
        return []
    try:
        val = json.loads(raw) if isinstance(raw, str) else raw
    except (TypeError, ValueError):
        return []
    if not isinstance(val, list):
        return []
    out: list[str] = []
    for x in val:
        if isinstance(x, str) and x and x not in out:
            out.append(x)
    return out


def is_selected(plugin_ids: Any) -> bool:
    return PLUGIN_ID in parse_plugin_ids(plugin_ids)


def sanitize_text(text: Any, limit: int = 500) -> str:
    """脱敏工具错误/日志片段：去掉 secret/token 字段值，控制长度。"""
    s = str(text or "")
    s = re.sub(r"(?i)(secret|access[_-]?token|refresh[_-]?token|token|api[_-]?key|password|authorization)"
               r"(\s*[:=]\s*)([^\s,;\"'}]+)", r"\1\2***", s)
    s = re.sub(r"(?i)(bearer\s+)[A-Za-z0-9._\-]+", r"\1***", s)
    s = s.replace("\r", " ").replace("\n", " ").strip()
    return s[:limit]


def _cli_bin() -> str:
    return str(getattr(config, "WECOM_CLI_BIN", "") or "").strip()


def cli_available() -> bool:
    path = _cli_bin()
    return bool(path) and os.path.isfile(path) and os.access(path, os.X_OK)


@lru_cache(maxsize=1)
def load_snapshot() -> dict:
    try:
        with open(SNAPSHOT_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {"services": []}
    except Exception as exc:
        print(f"[wecom_plugin] 读取官方工具快照失败: {type(exc).__name__}: {exc}")
        return {"services": []}


@lru_cache(maxsize=1)
def tool_index() -> dict[str, dict]:
    idx: dict[str, dict] = {}
    for svc in load_snapshot().get("services") or []:
        for m in svc.get("methods") or []:
            name = m.get("tool_name")
            if not name:
                continue
            idx[name] = {
                "name": name,
                "method": m.get("method"),
                "service": svc.get("name"),
                "module_label": svc.get("label") or svc.get("name"),
                "description": m.get("description") or "",
                "inputSchema": m.get("inputSchema") or {
                    "type": "object",
                    "properties": {"request": {"type": "object"}},
                },
            }
    return idx


def list_tools() -> list[dict]:
    idx = tool_index()
    # 保持官方服务/方法顺序
    ordered: list[dict] = []
    seen: set[str] = set()
    for svc in load_snapshot().get("services") or []:
        for m in svc.get("methods") or []:
            name = m.get("tool_name")
            if name and name not in seen and name in idx:
                ordered.append(idx[name])
                seen.add(name)
    return ordered


def list_tool_summaries() -> list[dict]:
    return [{
        "name": t["name"],
        "method": t["method"],
        "service": t["service"],
        "module_label": t["module_label"],
        "description": t["description"],
    } for t in list_tools()]


def list_modules() -> list[dict]:
    out = []
    for svc in load_snapshot().get("services") or []:
        out.append({
            "service": svc.get("name"),
            "label": svc.get("label") or svc.get("name"),
            "description": svc.get("description") or "",
            "tool_count": len(svc.get("methods") or []),
            "skills": svc.get("skills") or [],
        })
    return out


def _config_root() -> Path:
    return Path(getattr(config, "WECOM_PLUGIN_CONFIG_ROOT", "")).resolve()


def _dir_name(tenant_id: str, user_id: str) -> str:
    tenant = effective_tenant(tenant_id)
    digest = hashlib.sha256(f"{tenant}\0{user_id}".encode("utf-8")).hexdigest()[:24]
    safe_tenant = re.sub(r"[^A-Za-z0-9_-]", "_", tenant)[:20] or "tenant"
    return f"{safe_tenant}_{digest}"


def _user_dir(tenant_id: str, user_id: str, create: bool = True) -> Path:
    root = _config_root()
    path = (root / _dir_name(tenant_id, user_id)).resolve()
    if root not in path.parents and path != root:
        raise ValueError("非法的插件配置目录")
    if create:
        path.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(path, 0o700)
        except OSError:
            pass
    return path


def _base_env(config_dir: Path) -> dict:
    """最小化子进程环境：不把应用自身 .env / JWT / LLM 密钥传给第三方 CLI。"""
    return {
        "PATH": os.environ.get("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"),
        "HOME": str(config_dir),
        "USER": "wecom-plugin",
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "NO_COLOR": "1",
        "TERM": "dumb",
        "WECOM_CLI_CONFIG_DIR": str(config_dir),
        "WECOM_CLI_LOG_LEVEL": "error",
    }


async def _run_cli(tenant_id: str, user_id: str, args: list[str],
                   timeout: Optional[float] = None) -> tuple[int, str, str]:
    if not cli_available():
        return 127, "", "wecom-cli unavailable"
    config_dir = _user_dir(tenant_id, user_id, create=True)
    env = _base_env(config_dir)
    try:
        proc = await asyncio.create_subprocess_exec(
            _cli_bin(), *args,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=str(config_dir),
            env=env,
        )
        out, err = await asyncio.wait_for(
            proc.communicate(),
            timeout=timeout or float(getattr(config, "WECOM_PLUGIN_CLI_TIMEOUT", 60)),
        )
        return proc.returncode or 0, out.decode("utf-8", "ignore"), err.decode("utf-8", "ignore")
    except asyncio.TimeoutError:
        try:
            proc.kill()
        except Exception:
            pass
        return 124, "", "timeout"
    except OSError:
        return 127, "", "spawn failed"


async def auth_status(tenant_id: str, user_id: str) -> str:
    """返回 authorized / unauthorized / unavailable / unknown（不输出任何凭证）。"""
    if not cli_available():
        return "unavailable"
    rc, out, err = await _run_cli(tenant_id, user_id, ["auth", "show", "--status"], timeout=20)
    text = (out + "\n" + err).strip().lower()
    if "unauthorized" in text:
        return "unauthorized"
    if "authorized" in text:
        return "authorized"
    return "unknown" if rc == 0 else "unknown"


def _parse_iso(value: Optional[str]) -> Optional[datetime]:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value)
        if dt.tzinfo is None:
            dt = dt.astimezone()
        return dt
    except ValueError:
        return None


def _is_expired(expires_at: Optional[str]) -> bool:
    dt = _parse_iso(expires_at)
    return bool(dt and datetime.now().astimezone() >= dt)


def _terminate_pid(pid: Optional[int]) -> None:
    """只清理确认仍为本插件 auth 进程的孤儿，避免误杀其他进程。"""
    if not pid:
        return
    try:
        cmdline_path = Path(f"/proc/{pid}/cmdline")
        if not cmdline_path.exists():
            return
        cmdline = cmdline_path.read_bytes()
        if b"wecom-cli" not in cmdline and b"auth" not in cmdline:
            return
        try:
            os.killpg(os.getpgid(pid), signal.SIGTERM)
        except OSError:
            os.kill(pid, signal.SIGTERM)
    except OSError:
        pass


async def _stop_proc(proc: Optional[asyncio.subprocess.Process], auth_id: str) -> None:
    if not proc:
        return
    if proc.returncode is None:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        except OSError:
            try:
                proc.terminate()
            except OSError:
                pass
        try:
            await asyncio.wait_for(proc.wait(), timeout=2)
        except asyncio.TimeoutError:
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
            except OSError:
                try:
                    proc.kill()
                except OSError:
                    pass
    _AUTH_PROCS.pop(auth_id, None)


async def _cancel_auth_session_row(row: dict, status: str = "cancelled",
                                   message: Optional[str] = None) -> None:
    auth_id = row["auth_id"]
    task = _AUTH_TASKS.pop(auth_id, None)
    proc = _AUTH_PROCS.pop(auth_id, None)
    if task and not task.done():
        task.cancel()
    if proc:
        await _stop_proc(proc, auth_id)
    else:
        _terminate_pid(row.get("pid"))
    if row.get("status") == "pending":
        db.update_wecom_auth_session(
            auth_id, status=status, error_message=message,
            finished_at=db.now_iso(),
        )
    qr = _qr_file(row)
    try:
        if qr.exists():
            qr.unlink()
    except OSError:
        pass


def _qr_root() -> Path:
    """官方 CLI 沙盒禁止把 --output-qrcode 写进 WECOM_CLI_CONFIG_DIR；
    二维码改存独立目录（默认 /tmp/wecom_plugin_auth_qr，0700），仅当前用户授权会话可读。"""
    root = Path(getattr(config, "WECOM_PLUGIN_QR_ROOT", "/tmp/wecom_plugin_auth_qr")).resolve()
    root.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(root, 0o700)
    except OSError:
        pass
    return root


def _qr_file(row: dict) -> Path:
    """授权二维码按 auth_id 命名存放在独立二维码目录，避免被官方 CLI 沙盒拒绝。"""
    root = Path(getattr(config, "WECOM_PLUGIN_QR_ROOT", "/tmp/wecom_plugin_auth_qr")).resolve()
    auth_id = str(row.get("auth_id") or "")
    if not auth_id or "/" in auth_id or "\\" in auth_id or auth_id in (".", ".."):
        raise ValueError("非法的二维码路径")
    candidate = (root / f"{auth_id}.png").resolve()
    if root not in candidate.parents:
        raise ValueError("非法的二维码路径")
    return candidate


def auth_session_view(row: Optional[dict], tenant_id: Optional[str] = None,
                      user_id: Optional[str] = None) -> Optional[dict]:
    if not row:
        return None
    if row.get("status") == "pending" and _is_expired(row.get("expires_at")):
        db.update_wecom_auth_session(
            row["auth_id"], status="expired", finished_at=db.now_iso(),
            error_message="授权二维码已过期，请重新发起连接",
        )
        row = db.get_wecom_auth_session(row["auth_id"]) or row
    qr_url = None
    try:
        if row.get("status") == "pending" and _qr_file(row).is_file():
            qr_url = f"/api/v1/plugins/wecom/connect/{row['auth_id']}/qrcode"
    except Exception:
        qr_url = None
    view = {
        "auth_id": row["auth_id"],
        "status": row.get("status"),
        "authorize_url": row.get("authorize_url"),
        "qr_url": qr_url,
        "message": row.get("error_message") or _auth_status_message(row.get("status")),
        "created_at": row.get("created_at"),
        "expires_at": row.get("expires_at"),
        "finished_at": row.get("finished_at"),
        "poll_interval_ms": 1500,
    }
    if row.get("status") == "authorized":
        conn = db.get_wecom_connection(row["tenant_id"], row["user_id"])
        view["connected"] = bool(conn and conn.get("status") == "connected")
        view["account"] = {"display_name": conn.get("account_label")} if conn else None
    return view


def _auth_status_message(status: Optional[str]) -> str:
    return {
        "pending": "请使用企业微信扫描二维码完成授权",
        "authorized": "企业微信连接成功",
        "failed": "企业微信授权失败，请重新发起连接",
        "expired": "授权二维码已过期，请重新发起连接",
        "cancelled": "已取消企业微信连接",
    }.get(status or "", "")


async def start_connect(tenant_id: str, user_id: str) -> dict:
    tenant = effective_tenant(tenant_id)
    if not cli_available():
        raise RuntimeError("企业微信官方 CLI 不可用，请联系管理员检查安装")
    # 取消该用户仍在 pending 的旧会话（不影响其他用户）
    for row in db.list_wecom_auth_sessions(tenant, user_id, status="pending"):
        await _cancel_auth_session_row(row, status="cancelled", message="已发起新的连接，旧二维码失效")
    auth_id = "wa_" + uuid.uuid4().hex[:20]
    config_dir = _user_dir(tenant, user_id, create=True)
    # 官方 CLI 1.3.6 沙盒把 WECOM_CLI_CONFIG_DIR 当作受保护路径，--output-qrcode 不能落在配置目录内；
    # 统一写到独立 0700 二维码目录，授权会话仍按 tenant_id+user_id+auth_id 鉴权读取。
    qr_root = _qr_root()
    qr_path = (qr_root / f"{auth_id}.png").resolve()
    if qr_root not in qr_path.parents:
        raise RuntimeError("企业微信授权二维码路径无效")
    if qr_path.exists():
        qr_path.unlink()
    expires_at = (datetime.now().astimezone() + timedelta(
        seconds=int(getattr(config, "WECOM_PLUGIN_AUTH_TTL", 300)))).isoformat(timespec="seconds")
    db.create_wecom_auth_session(auth_id, tenant, user_id, expires_at)
    task = asyncio.create_task(_run_auth_init(auth_id, tenant, user_id, config_dir, qr_path))
    _AUTH_TASKS[auth_id] = task
    task.add_done_callback(lambda _t, aid=auth_id: _AUTH_TASKS.pop(aid, None))
    # 等待官方 CLI 输出授权链接/二维码文件（最多 2.5s），让前端首次响应即可展示
    deadline = asyncio.get_event_loop().time() + 2.5
    row = db.get_wecom_auth_session(auth_id)
    while asyncio.get_event_loop().time() < deadline:
        row = db.get_wecom_auth_session(auth_id) or row
        if not row or row.get("status") != "pending":
            break
        if row.get("authorize_url") and qr_path.is_file():
            break
        await asyncio.sleep(0.08)
    return auth_session_view(row or db.get_wecom_auth_session(auth_id)) or {
        "auth_id": auth_id, "status": "pending"}


async def _run_auth_init(auth_id: str, tenant: str, user_id: str,
                         config_dir: Path, qr_path: Path) -> None:
    try:
        env = _base_env(config_dir)
        try:
            proc = await asyncio.create_subprocess_exec(
                _cli_bin(), "auth", "init", "--noninteractive", "--no-browser",
                "--output-qrcode", str(qr_path),
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                cwd=str(config_dir),
                env=env,
                start_new_session=True,
            )
        except OSError:
            db.update_wecom_auth_session(
                auth_id, status="failed", finished_at=db.now_iso(),
                error_message="企业微信官方 CLI 启动失败，请联系管理员",
            )
            return
        _AUTH_PROCS[auth_id] = proc
        db.update_wecom_auth_session(auth_id, pid=proc.pid)

        async def read_stdout() -> None:
            try:
                while True:
                    line = await proc.stdout.readline()
                    if not line:
                        break
                    text = line.decode("utf-8", "ignore")
                    row = db.get_wecom_auth_session(auth_id)
                    if not row or row.get("status") != "pending" or row.get("authorize_url"):
                        continue
                    m = re.search(r"https://[^\s\"'<>]+", text)
                    if m:
                        # 授权链接只在当前用户的授权会话中保存，不写日志
                        db.update_wecom_auth_session(auth_id, authorize_url=m.group(0))
            except Exception:
                pass

        async def drain(stream) -> None:
            try:
                while await stream.read(4096):
                    pass
            except Exception:
                pass

        so_task = asyncio.create_task(read_stdout())
        se_task = asyncio.create_task(drain(proc.stderr))
        try:
            rc = await asyncio.wait_for(
                proc.wait(),
                timeout=float(getattr(config, "WECOM_PLUGIN_AUTH_TIMEOUT", 300)),
            )
        except asyncio.TimeoutError:
            await _stop_proc(proc, auth_id)
            db.update_wecom_auth_session(
                auth_id, status="expired", finished_at=db.now_iso(),
                error_message="授权二维码已过期，请重新发起连接",
            )
            for t in (so_task, se_task):
                t.cancel()
            return
        finally:
            _AUTH_PROCS.pop(auth_id, None)
        await asyncio.gather(so_task, se_task, return_exceptions=True)

        row = db.get_wecom_auth_session(auth_id)
        if not row or row.get("status") != "pending":
            _safe_unlink(qr_path)
            return
        if rc == 0:
            st = await auth_status(tenant, user_id)
            if st == "authorized":
                label = "企业微信账号（已授权）"
                db.upsert_wecom_connection(
                    tenant, user_id, status="connected", account_label=label,
                    config_dir_rel=_dir_name(tenant, user_id), last_error=None,
                    connected_at=db.now_iso(), reset_test=True,
                )
                db.update_wecom_auth_session(
                    auth_id, status="authorized", error_message=None,
                    finished_at=db.now_iso(),
                )
                _safe_unlink(qr_path)
                return
            db.update_wecom_auth_session(
                auth_id, status="failed", finished_at=db.now_iso(),
                error_message="企业微信授权未生效，请重新发起连接",
            )
        else:
            db.update_wecom_auth_session(
                auth_id, status="failed", finished_at=db.now_iso(),
                error_message="企业微信授权失败，请重新扫码或检查企业微信配置",
            )
        _safe_unlink(qr_path)
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        print(f"[wecom_plugin] auth init 异常: {type(exc).__name__}")
        try:
            db.update_wecom_auth_session(
                auth_id, status="failed", finished_at=db.now_iso(),
                error_message="企业微信授权过程异常，请重新连接",
            )
        except Exception:
            pass
        _safe_unlink(qr_path)
    finally:
        _AUTH_PROCS.pop(auth_id, None)


def _safe_unlink(path: Path) -> None:
    try:
        if path.exists():
            path.unlink()
    except OSError:
        pass


async def get_auth_session(tenant_id: str, user_id: str, auth_id: str) -> Optional[dict]:
    tenant = effective_tenant(tenant_id)
    row = db.get_wecom_auth_session(auth_id)
    if not row or row.get("tenant_id") != tenant or row.get("user_id") != user_id:
        return None
    if row.get("status") == "pending" and _is_expired(row.get("expires_at")):
        await _cancel_auth_session_row(row, status="expired", message="授权二维码已过期，请重新发起连接")
        row = db.get_wecom_auth_session(auth_id)
    return auth_session_view(row)


async def cancel_auth_session(tenant_id: str, user_id: str, auth_id: str) -> Optional[dict]:
    tenant = effective_tenant(tenant_id)
    row = db.get_wecom_auth_session(auth_id)
    if not row or row.get("tenant_id") != tenant or row.get("user_id") != user_id:
        return None
    await _cancel_auth_session_row(row, status="cancelled", message="已取消企业微信连接")
    return auth_session_view(db.get_wecom_auth_session(auth_id))


def get_qr_path(tenant_id: str, user_id: str, auth_id: str) -> Optional[Path]:
    tenant = effective_tenant(tenant_id)
    row = db.get_wecom_auth_session(auth_id)
    if not row or row.get("tenant_id") != tenant or row.get("user_id") != user_id:
        return None
    if row.get("status") != "pending" or _is_expired(row.get("expires_at")):
        return None
    try:
        path = _qr_file(row)
    except Exception:
        return None
    return path if path.is_file() else None


def _fast_connection(tenant_id: str, user_id: str) -> Optional[dict]:
    return db.get_wecom_connection(effective_tenant(tenant_id), user_id)


async def get_status(tenant_id: str, user_id: str) -> dict:
    tenant = effective_tenant(tenant_id)
    conn = db.get_wecom_connection(tenant, user_id)
    cli_ok = cli_available()
    connected = False
    conn_status = "disconnected"
    message = "未连接企业微信"
    needs_reconnect = False
    if conn:
        if conn.get("status") == "connected":
            if not cli_ok:
                conn_status = "cli_unavailable"
                message = "企业微信官方 CLI 不可用，请联系管理员"
            else:
                st = await auth_status(tenant, user_id)
                if st == "authorized":
                    connected = True
                    conn_status = "connected"
                    message = "企业微信已连接"
                elif st == "unauthorized":
                    db.set_wecom_connection_status(tenant, user_id, "disconnected", "授权已失效")
                    conn_status = "auth_expired"
                    needs_reconnect = True
                    message = "企业微信授权已失效，请重新连接"
                else:
                    conn_status = "disconnected"
                    message = "无法确认企业微信授权状态，请重新连接"
        else:
            conn_status = "disconnected"
            message = "企业微信连接已失效，请重新连接"
    return {
        "plugin_id": PLUGIN_ID,
        "name": PLUGIN_NAME,
        "built_in": True,
        "configured": cli_ok and bool(list_tools()),
        "cli_available": cli_ok,
        "cli_version": load_snapshot().get("cli_version") or "",
        "connected": connected,
        "connection_status": conn_status,
        "needs_reconnect": needs_reconnect,
        "message": message,
        "account": ({"display_name": conn.get("account_label") or "企业微信账号（已授权）"}
                    if connected and conn else None),
        "connected_at": conn.get("connected_at") if connected and conn else None,
        "last_test_at": conn.get("last_test_at") if conn else None,
        "last_test_ok": (bool(conn.get("last_test_ok")) if conn and conn.get("last_test_ok") is not None else None),
        "capabilities": {
            "total": len(list_tools()),
            "modules": list_modules(),
        },
        "auth_flow": {
            "mode": "official_cli_qrcode",
            "connect_url": "/api/v1/plugins/wecom/connect",
            "poll_url_template": "/api/v1/plugins/wecom/connect/{auth_id}",
            "qrcode_url_template": "/api/v1/plugins/wecom/connect/{auth_id}/qrcode",
            "test_url": "/api/v1/plugins/wecom/test",
            "disconnect_method": "DELETE",
            "disconnect_url": "/api/v1/plugins/wecom/connection",
        },
    }


def _extract_error_message(stdout: str, stderr: str) -> tuple[Optional[int], str]:
    """从官方 CLI 错误输出中提取脱敏后的错误码/说明，不回传凭证。"""
    raw = (stdout or stderr or "").strip()
    code: Optional[int] = None
    msg = ""
    try:
        obj = json.loads(raw)
        if isinstance(obj, dict):
            err = obj.get("error") if isinstance(obj.get("error"), dict) else obj
            if isinstance(err, dict):
                c = err.get("errcode", err.get("code"))
                if isinstance(c, int):
                    code = c
                msg = str(err.get("errmsg") or err.get("message") or "")
    except (ValueError, TypeError):
        msg = raw.splitlines()[0] if raw else ""
    return code, sanitize_text(msg, 300)


async def call_tool(tenant_id: str, user_id: str, tool_name: str, args: Any) -> dict:
    """执行官方 CLI 工具；返回 {ok, data} 或 {ok:false, error, message}。"""
    tenant = effective_tenant(tenant_id)
    info = tool_index().get(tool_name)
    if not info:
        return {"ok": False, "error": "wecom_tool_unknown",
                "message": f"未知的企业微信工具：{sanitize_text(tool_name, 80)}"}
    conn = db.get_wecom_connection(tenant, user_id)
    if not conn or conn.get("status") != "connected":
        return {"ok": False, "error": "wecom_not_connected", "message": NOT_CONNECTED_MSG}
    if not cli_available():
        return {"ok": False, "error": "wecom_cli_unavailable",
                "message": "企业微信官方 CLI 不可用，请联系管理员"}
    st = await auth_status(tenant, user_id)
    if st != "authorized":
        db.set_wecom_connection_status(tenant, user_id, "disconnected", "授权已失效")
        return {"ok": False, "error": "wecom_not_connected",
                "message": "请先在插件入口连接企业微信（授权已失效，请重新连接）"}
    if args is None:
        args = {}
    if not isinstance(args, dict):
        return {"ok": False, "error": "wecom_invalid_args", "message": "工具参数 args 必须是 JSON 对象"}
    if "request" in args:
        request = args.get("request")
        if request is None:
            request = {}
        if not isinstance(request, dict):
            return {"ok": False, "error": "wecom_invalid_args",
                    "message": "工具参数 request 必须是 JSON 对象"}
    else:
        request = {k: v for k, v in args.items() if k not in ("output_dir", "page_count")}
    config_dir = _user_dir(tenant, user_id, create=True)
    cli_args = [*str(info["method"]).split("."), "--json",
                json.dumps(request, ensure_ascii=False)]
    output_dir = args.get("output_dir")
    if output_dir:
        if not isinstance(output_dir, str) or not output_dir.strip():
            return {"ok": False, "error": "wecom_invalid_args", "message": "output_dir 必须是字符串"}
        out_path = Path(output_dir)
        if not out_path.is_absolute():
            out_path = (config_dir / "outputs" / out_path).resolve()
        else:
            out_path = out_path.resolve()
        if config_dir not in out_path.parents and out_path != config_dir:
            return {"ok": False, "error": "wecom_invalid_args",
                    "message": "output_dir 必须位于当前用户的企业微信插件目录内"}
        out_path.mkdir(parents=True, exist_ok=True)
        cli_args.extend(["--output-dir", str(out_path)])
    page_count = args.get("page_count")
    if page_count is not None:
        if isinstance(page_count, bool) or not isinstance(page_count, int) or page_count < 1:
            return {"ok": False, "error": "wecom_invalid_args", "message": "page_count 必须是正整数"}
        cli_args.extend(["--page-count", str(min(page_count, 20))])
    rc, out, err = await _run_cli(tenant, user_id, cli_args)
    if rc == 0:
        text = out.strip()
        if not text:
            data: Any = {"ok": True}
        else:
            try:
                data = json.loads(text)
            except ValueError:
                data = {"output": text[:20000]}
        if not isinstance(data, dict):
            data = {"result": data}
        return {"ok": True, "data": data}
    if rc == 124:
        return {"ok": False, "error": "wecom_tool_timeout",
                "message": "企业微信工具调用超时，请稍后重试"}
    if rc == 127:
        return {"ok": False, "error": "wecom_cli_unavailable",
                "message": "企业微信官方 CLI 不可用，请联系管理员"}
    code, msg = _extract_error_message(out, err)
    detail = f"：{msg}" if msg else ""
    result = {"ok": False, "error": "wecom_api_error",
              "message": f"企业微信接口返回错误{detail}"}
    if code is not None:
        result["errcode"] = code
    return result


async def test_connection(tenant_id: str, user_id: str) -> dict:
    tenant = effective_tenant(tenant_id)
    conn = db.get_wecom_connection(tenant, user_id)
    if not conn or conn.get("status") != "connected":
        return {"ok": False, "connected": False, "message": NOT_CONNECTED_MSG}
    if not cli_available():
        return {"ok": False, "connected": False, "message": "企业微信官方 CLI 不可用，请联系管理员"}
    st = await auth_status(tenant, user_id)
    if st != "authorized":
        db.set_wecom_connection_status(tenant, user_id, "disconnected", "授权已失效")
        db.update_wecom_connection_test(tenant, user_id, False, "授权已失效")
        return {"ok": False, "connected": False,
                "message": "企业微信授权已失效，请重新连接"}
    # 真实连通性校验：通过官方 CLI 读取当前账号日程列表（只读、无必填参数）
    res = await call_tool(tenant, user_id, "wecom_calendar_schedules_list", {"request": {}})
    if res.get("ok"):
        db.update_wecom_connection_test(tenant, user_id, True, None)
        return {"ok": True, "connected": True, "message": "企业微信连接正常",
                "tested_tool": "wecom_calendar_schedules_list",
                "account": {"display_name": conn.get("account_label") or "企业微信账号（已授权）"}}
    err_msg = sanitize_text(res.get("message") or "企业微信连接测试失败", 300)
    db.update_wecom_connection_test(tenant, user_id, False, err_msg)
    return {"ok": False, "connected": True, "message": err_msg}


async def disconnect(tenant_id: str, user_id: str) -> dict:
    tenant = effective_tenant(tenant_id)
    for row in db.list_wecom_auth_sessions(tenant, user_id):
        if row.get("status") == "pending":
            await _cancel_auth_session_row(row, status="cancelled", message="已断开企业微信连接")
        else:
            try:
                _safe_unlink(_qr_file(row))
            except Exception:
                pass
    deleted = db.delete_wecom_connection(tenant, user_id)
    try:
        root = _config_root()
        target = _user_dir(tenant, user_id, create=False)
        if target != root and root in target.parents and target.exists():
            shutil.rmtree(target, ignore_errors=True)
    except Exception as exc:
        print(f"[wecom_plugin] 清理连接目录失败: {type(exc).__name__}")
    return {"ok": True, "connected": False, "deleted": deleted,
            "message": "已断开企业微信连接"}


async def builtin_connector_entry(tenant_id: str, user_id: str) -> dict:
    tenant = effective_tenant(tenant_id)
    conn = db.get_wecom_connection(tenant, user_id)
    connected = bool(conn and conn.get("status") == "connected" and cli_available())
    snapshot = load_snapshot()
    return {
        "id": BUILTIN_ID,
        "tenant_id": tenant,
        "name": PLUGIN_NAME,
        "kind": "plugin",
        "status": "enabled",
        "version": snapshot.get("cli_version") or "@wecom/cli@1.3.6",
        "desc": "连接并授权个人企业微信账号，使用官方 wecom-cli 操作消息、文档、智能表格、日程、会议、待办、微盘、通讯录等",
        "transport": "stdio",
        "url": "",
        "config": {},
        "created_at": None,
        "updated_at": conn.get("updated_at") if conn else None,
        "built_in": True,
        "plugin_id": PLUGIN_ID,
        "connected": connected,
        "connection_status": "connected" if connected else "disconnected",
        "status_url": "/api/v1/plugins/wecom/status",
        "connect_url": "/api/v1/plugins/wecom/connect",
        "test_url": "/api/v1/plugins/wecom/test",
        "disconnect_url": "/api/v1/plugins/wecom/connection",
        "tool_count": len(list_tools()),
    }


def connection_quick_state(tenant_id: Optional[str], user_id: Optional[str]) -> bool:
    """规划器用：只查连接表，不启动 CLI 子进程。"""
    if not user_id:
        return False
    conn = _fast_connection(effective_tenant(tenant_id), user_id)
    return bool(conn and conn.get("status") == "connected" and cli_available())


async def startup() -> None:
    """服务启动时过期残留的 pending 授权会话，清理对应子进程与二维码。"""
    now = datetime.now().astimezone()
    for row in db.list_pending_wecom_auth_sessions_all():
        dt = _parse_iso(row.get("expires_at"))
        if dt and now >= dt:
            await _cancel_auth_session_row(row, status="expired", message="授权二维码已过期，请重新发起连接")
        else:
            # 进程重启后原授权进程已不在内存态，标记失效避免前端一直 pending
            await _cancel_auth_session_row(row, status="expired", message="服务已重启，请重新发起连接")