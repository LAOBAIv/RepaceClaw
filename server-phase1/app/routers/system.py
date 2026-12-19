"""系统信息接口：版本、运行时长、磁盘、库表计数、TLS 证书到期时间、端口探测。

任何子项读取失败都降级为默认值，绝不向上抛 500。
"""
import asyncio
import shutil
import socket
import subprocess
import time
from typing import Optional

from fastapi import APIRouter, Depends

from .. import db
from ..security import current_principal

router = APIRouter(prefix="/api/v1/system", tags=["system"])

VERSION = "0.1.0"
STARTED_AT = time.time()
CERT_PATH = "/etc/letsencrypt/live/ai.repaceclaw.com/cert.pem"
CERT_DOMAIN = "ai.repaceclaw.com"

# 部署中心探测目标：本机 API、模型网关、设备回调
PORT_TARGETS = [
    {"service": "api", "port": 8090, "host": "127.0.0.1", "http_health": True},
    {"service": "model_gateway", "port": 3000, "host": "127.0.0.1", "http_health": False},
    {"service": "device_callback", "port": 8000, "host": "127.0.0.1", "http_health": False},
]
PORT_PROBE_TIMEOUT = 0.8


def _probe_port(host: str, port: int, http_health: bool) -> dict:
    """TCP 探测（800ms 超时）；8090 额外做一次 HTTP 健康检查。"""
    lat_ms: Optional[int] = None
    status = "unknown"
    t0 = time.time()
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(PORT_PROBE_TIMEOUT)
    try:
        sock.connect((host, port))
        lat_ms = int((time.time() - t0) * 1000)
        status = "up"
        if http_health:
            # 本机 API：TCP 通后再确认应用层 /health 可用
            import urllib.request
            try:
                with urllib.request.urlopen(
                    f"http://{host}:{port}/health", timeout=PORT_PROBE_TIMEOUT
                ) as resp:
                    if resp.status != 200:
                        status = "down"
            except Exception:
                status = "down"
    except (socket.timeout, ConnectionRefusedError, OSError):
        status = "down"
    finally:
        sock.close()
    return {"status": status, "latency_ms": lat_ms if lat_ms is not None else -1}


def _tls_not_after() -> Optional[str]:
    try:
        proc = subprocess.run(
            ["openssl", "x509", "-in", CERT_PATH, "-noout", "-enddate"],
            capture_output=True, text=True, timeout=5,
        )
        if proc.returncode != 0:
            return None
        line = proc.stdout.strip()
        if line.startswith("notAfter="):
            return line[len("notAfter="):].strip()
        return None
    except Exception:
        return None


def _db_counts() -> dict:
    counts = {"tasks": 0, "sessions": 0, "devices": 0, "data_objects": 0}
    try:
        with db.conn() as c:
            counts["tasks"] = c.execute("SELECT COUNT(*) AS n FROM tasks").fetchone()["n"]
            counts["sessions"] = c.execute("SELECT COUNT(*) AS n FROM sessions").fetchone()["n"]
            counts["devices"] = c.execute("SELECT COUNT(*) AS n FROM devices").fetchone()["n"]
            counts["data_objects"] = db.count_data_objects()
    except Exception:
        pass
    return counts


@router.get("/info")
async def system_info(principal: dict = Depends(current_principal)):
    try:
        disk = shutil.disk_usage("/")
        disk_info = {"total": disk.total, "used": disk.used, "free": disk.free}
    except Exception:
        disk_info = {"total": 0, "used": 0, "free": 0}

    return {
        "version": VERSION,
        "started_at": time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(STARTED_AT)),
        "uptime_seconds": max(0, int(time.time() - STARTED_AT)),
        "disk": disk_info,
        "db": _db_counts(),
        "tls": {"domain": CERT_DOMAIN, "not_after": _tls_not_after()},
    }


@router.get("/ports")
async def system_ports(principal: dict = Depends(current_principal)):
    """真实探测各服务端口，不写死状态；checked_at 为本次探测时间。"""
    checked_at = time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime())
    ports = []
    for target in PORT_TARGETS:
        # 阻塞式探测放到线程池，避免占用事件循环导致本机 /health 自检自死锁
        probe = await asyncio.to_thread(
            _probe_port, target["host"], target["port"], target["http_health"]
        )
        ports.append({
            "service": target["service"],
            "port": target["port"],
            "status": probe["status"],
            "latency_ms": probe["latency_ms"],
            "checked_at": checked_at,
        })
    return {"ports": ports}
