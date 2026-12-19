"""设备管理与运行时切换。"""
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from .. import db
from ..hub import hub
from ..security import create_device_token, current_user

router = APIRouter(prefix="/api/v1", tags=["devices"])


class RegisterIn(BaseModel):
    device_id: Optional[str] = None
    display_name: str
    kind: str = "remote"          # local | cloud | remote
    os: str = "windows"
    capabilities: list[str] = []
    agent_version: str = ""
    platform: Optional[str] = None
    os_version: Optional[str] = None
    arch: Optional[str] = None
    shell: Optional[str] = None
    shell_version: Optional[str] = None


class RuntimeIn(BaseModel):
    device_id: Optional[str] = None


def _infer_platform(os_name: Optional[str]) -> Optional[str]:
    norm = (os_name or "").lower()
    if norm == "linux":
        return "linux"
    if norm == "windows":
        return "windows"
    return None


def _normalize_platform(value: Optional[str], os_name: Optional[str]) -> Optional[str]:
    """写入前归一：windows* → windows；linux*/darwin* → linux；缺省时退回 os 名称推断。"""
    norm = (value or "").lower()
    if norm.startswith("windows"):
        return "windows"
    if norm.startswith("linux") or norm.startswith("darwin"):
        return "linux"
    return _infer_platform(os_name)


def _infer_shell(platform: Optional[str]) -> Optional[str]:
    if platform == "linux":
        return "bash"
    if platform == "windows":
        return "powershell"
    return None


@router.post("/devices/register")
async def register(body: RegisterIn, user: str = Depends(current_user)):
    device_id = body.device_id or __import__("uuid").uuid4().hex
    # 归属校验：device_id 已存在且不属于当前用户 → 409，不签发 device_token、不改写设备
    existing = db.get_device(device_id)
    if existing and existing.get("owner_id") != user:
        raise HTTPException(409, "设备 ID 已被其他用户占用")
    platform = _normalize_platform(body.platform, body.os)
    shell = body.shell or _infer_shell(platform)
    try:
        dev = db.upsert_device(
            device_id=device_id,
            owner_id=user,
            display_name=body.display_name,
            kind=body.kind,
            os_name=body.os,
            capabilities=body.capabilities,
            agent_version=body.agent_version,
            platform=platform,
            os_version=body.os_version,
            arch=body.arch,
            shell=shell,
            shell_version=body.shell_version,
        )
    except PermissionError:
        raise HTTPException(409, "设备 ID 已被其他用户占用")
    token = create_device_token(device_id, user)
    return {"device_id": device_id, "device_token": token, "device": dev}


@router.get("/devices")
async def list_devices(user: str = Depends(current_user)):
    items = []
    for d in db.list_devices(user):
        status = hub.status_of(d["device_id"])
        items.append({
            "device_id": d["device_id"],
            "display_name": d["display_name"],
            "kind": d["kind"],
            "os": d["os"],
            "platform": d.get("platform"),
            "os_version": d.get("os_version"),
            "arch": d.get("arch"),
            "shell": d.get("shell"),
            "shell_version": d.get("shell_version"),
            "capabilities": d["capabilities"],
            "last_seen_at": d["last_seen_at"],
            "status": status,
        })
    # 排序：在线优先，离线沉底
    items.sort(key=lambda x: (x["status"] != "online", x["display_name"]))
    return {"devices": items}


@router.get("/sessions/{session_id}/runtime")
async def get_runtime(session_id: str, user: str = Depends(current_user)):
    return {"session_id": session_id, "device_id": db.get_session_runtime(session_id)}


@router.post("/sessions/{session_id}/runtime")
async def set_runtime(session_id: str, body: RuntimeIn, user: str = Depends(current_user)):
    if body.device_id:
        dev = db.get_device(body.device_id)
        if not dev or dev["owner_id"] != user:
            raise HTTPException(404, "设备不存在或不属于当前用户")
        # 离线且非云电脑 → 拒绝切换
        if not hub.is_online(body.device_id) and dev["kind"] != "cloud":
            raise HTTPException(409, "设备离线，无法切换")
    db.set_session_runtime(session_id, body.device_id)
    return {"session_id": session_id, "device_id": body.device_id, "status": "ok"}
