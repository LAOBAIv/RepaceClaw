"""产物（artifact）索引服务：元数据登记、holder/在线态序列化、上传落盘路径与 Range 解析。

核心原则：服务端默认不存产物内容，只存元数据索引与 holder；只有用户手动上传才落盘到
data/sessions/<主会话id>/<子会话id>/<filename>，状态变更为 uploaded。设备离线绝不排队/补传。
"""
from __future__ import annotations

import os
import re
import uuid
from pathlib import Path
from typing import Any, Optional

from fastapi import HTTPException

from . import acl, config, db
from .hub import hub

DATA_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")
SHA256_RE = re.compile(r"^[0-9a-fA-F]{64}$")
VERSION_MIN = 1
VERSION_MAX = 100000
FILENAME_MAX = 240


def data_dir() -> Path:
    return Path(config.DB_PATH).resolve().parent


def safe_filename(name: str) -> str:
    base = Path(str(name or "").replace("\\", "/")).name.strip()
    base = re.sub(r"[\x00-\x1f\x7f]", "", base)
    base = base.replace("/", "_").replace("\\", "_")
    if not base or base in (".", ".."):
        base = "artifact.bin"
    if len(base) > FILENAME_MAX:
        stem, ext = os.path.splitext(base)
        base = stem[: max(1, FILENAME_MAX - len(ext))] + ext
    return base


def root_session_id(session: dict) -> str:
    parent_id = session.get("parent_id")
    return str(parent_id) if parent_id else str(session.get("id"))


def session_storage_dir(session: dict) -> Path:
    """data/sessions/<主会话id>/<子会话id>/（主会话时两级均为自身 id）。"""
    root = safe_filename(root_session_id(session))
    sub = safe_filename(str(session.get("id") or ""))
    target = (data_dir() / "sessions" / root / sub).resolve()
    base = (data_dir() / "sessions").resolve()
    if target != base and base not in target.parents:
        raise HTTPException(400, "非法产物存储目录")
    return target


def resolve_uploaded_path(artifact: dict) -> Optional[Path]:
    rel = artifact.get("storage_path")
    if not rel:
        return None
    p = Path(rel)
    base = data_dir().resolve()
    cand = p.resolve() if p.is_absolute() else (base / p).resolve()
    if cand != base and base not in cand.parents:
        return None
    return cand


def validate_identifier(data_id: str) -> str:
    value = str(data_id or "").strip()
    if not DATA_ID_RE.match(value):
        raise HTTPException(400, {
            "code": "invalid_artifact_id",
            "message": "data_id 格式不合法：仅允许字母、数字、点、下划线、冒号、短横线，以字母或数字开头，最长 128 位",
        })
    return value


def validate_metadata(filename: str, sha256: str, size: int, version: int, mime: Optional[str]) -> tuple[str, str, int, int, Optional[str]]:
    fname = str(filename or "").strip()
    if not fname or len(fname) > FILENAME_MAX:
        raise HTTPException(400, {"code": "invalid_filename", "message": "filename 不能为空且不能超过 240 字符"})
    digest = str(sha256 or "").strip().lower()
    if not SHA256_RE.match(digest):
        raise HTTPException(400, {"code": "invalid_sha256", "message": "sha256 必须是 64 位十六进制字符串"})
    try:
        size_int = int(size)
        ver_int = int(version)
    except (TypeError, ValueError):
        raise HTTPException(400, {"code": "invalid_metadata", "message": "size/version 必须是整数"})
    if size_int < 0:
        raise HTTPException(400, {"code": "invalid_size", "message": "size 不能为负数"})
    if ver_int < VERSION_MIN or ver_int > VERSION_MAX:
        raise HTTPException(400, {"code": "invalid_version", "message": f"version 必须在 {VERSION_MIN}-{VERSION_MAX} 之间"})
    mime_val = (mime or "").strip()[:120] or "application/octet-stream"
    return fname, digest, size_int, ver_int, mime_val


def register_artifact(*, session: dict, device: dict, owner_user_id: str,
                      filename: str, sha256: str, size: int, version: int = 1,
                      data_id: Optional[str] = None, mime: Optional[str] = None,
                      tenant_id: Optional[str] = None, owner_dept_id: Optional[str] = None) -> dict:
    """写入产物元数据索引（不写内容）；device 必须属于 owner_user_id 且会话归属一致。"""
    if not device:
        raise HTTPException(400, {"code": "device_required", "message": "缺少来源设备 device_id"})
    if device.get("owner_id") != owner_user_id:
        raise HTTPException(403, {"code": "device_owner_mismatch", "message": "来源设备不属于当前用户"})
    session_owner = session.get("owner_user_id")
    if session_owner and session_owner != owner_user_id:
        raise HTTPException(403, {"code": "session_owner_mismatch", "message": "会话不属于当前用户，不能登记产物"})
    sid = str(session.get("id") or "")
    if not sid:
        raise HTTPException(400, {"code": "session_required", "message": "缺少归属会话 session_id"})
    fname, digest, size_int, ver_int, mime_val = validate_metadata(filename, sha256, size, version, mime)
    did = validate_identifier(data_id) if data_id else ("d_" + uuid.uuid4().hex[:20])
    existing = db.get_artifact(did, version=ver_int)
    if existing:
        raise HTTPException(409, {
            "code": "artifact_exists",
            "message": f"产物已登记：data_id={did} version={ver_int}",
        })
    try:
        row = db.create_artifact(
            data_id=did,
            version=ver_int,
            session_id=sid,
            device_id=device["device_id"],
            filename=fname,
            size_bytes=size_int,
            sha256=digest,
            owner_user_id=owner_user_id,
            tenant_id=tenant_id or session.get("tenant_id") or config.DEFAULT_TENANT,
            owner_dept_id=owner_dept_id or session.get("owner_dept_id") or device.get("owner_id"),
            mime=mime_val,
            state="device_only",
            storage_path=None,
        )
    except Exception as exc:
        if "UNIQUE" in str(exc).upper():
            raise HTTPException(409, {"code": "artifact_exists", "message": f"产物已登记：data_id={did} version={ver_int}"})
        raise
    db.add_artifact_holder(did, ver_int, device["device_id"])
    return row


def _device_name_of(holder: dict) -> str:
    return str(holder.get("device_name") or holder.get("device_id") or "未知设备")


def artifact_payload(row: dict) -> dict:
    """补齐 holder / 在线状态 / 设备名 / 来源文案 / 可下载性与 URL。"""
    if not row:
        return {}
    item = dict(row)
    data_id = item.get("data_id")
    version = int(item.get("version") or 1)
    holders_raw = db.list_artifact_holders(data_id, version)
    if not holders_raw and item.get("device_id"):
        dev = db.get_device(item["device_id"]) or {}
        holders_raw = [{
            "device_id": item["device_id"],
            "device_name": dev.get("display_name") or item["device_id"],
            "device_kind": dev.get("kind"),
            "device_owner_id": dev.get("owner_id"),
        }]
    holders: list[dict] = []
    for h in holders_raw:
        dev_id = h.get("device_id") or ""
        online = bool(dev_id and hub.is_online(dev_id))
        name = _device_name_of(h)
        holders.append({
            "device_id": dev_id,
            "device_name": name,
            "online": online,
            "kind": h.get("device_kind") or h.get("kind"),
            "source": dev_id == item.get("device_id"),
            "source_label": f"来自电脑 {name}",
        })
    # 优先来源设备（在线则选它），其次任一在线 holder；都离线则展示来源设备
    source_holder = next((h for h in holders if h["source"]), holders[0] if holders else None)
    online_holder = None
    if source_holder and source_holder["online"]:
        online_holder = source_holder
    else:
        online_holder = next((h for h in holders if h["online"]), None)
    active = online_holder or source_holder
    device_name = source_holder["device_name"] if source_holder else str(item.get("device_id") or "未知设备")
    holder_online = bool(online_holder)
    state = item.get("state") or "device_only"
    session = db.get_session(item.get("session_id")) if item.get("session_id") else None
    root_id = root_session_id(session) if session else item.get("session_id")
    storage_rel = item.get("storage_path")
    item.update({
        "data_id": data_id,
        "size": int(item.get("size_bytes") or 0),
        "state": state,
        "session_id": item.get("session_id"),
        "session_title": item.get("session_title") or (session or {}).get("title") or "",
        "parent_session_id": (session or {}).get("parent_id"),
        "root_session_id": root_id,
        "device_id": item.get("device_id"),
        "device_name": device_name,
        "source_label": f"来自电脑 {device_name}",
        "holder_device_id": active["device_id"] if active else item.get("device_id"),
        "holder_device_name": active["device_name"] if active else device_name,
        "holder_online": holder_online,
        "device_online": holder_online,
        "downloadable": state == "uploaded" or holder_online,
        "holders": holders,
        "storage_path": None if state != "uploaded" else storage_rel,
        "download_url": f"/api/v1/artifacts/{data_id}/download?version={version}",
        "upload_url": f"/api/v1/artifacts/{data_id}/upload?version={version}",
    })
    return item


def parse_range(range_header: Optional[str], size: int) -> Optional[tuple[int, int]]:
    """解析单段 Range: bytes=start-end / start- / -suffix；返回闭区间 (start,end)；非法抛 ValueError。"""
    if not range_header:
        return None
    raw = range_header.strip()
    if not raw.lower().startswith("bytes="):
        raise ValueError("仅支持 bytes 单位")
    spec = raw[6:].strip()
    if not spec or "," in spec:
        raise ValueError("仅支持单段 Range")
    if "-" not in spec:
        raise ValueError("Range 格式错误")
    start_s, end_s = spec.split("-", 1)
    start_s, end_s = start_s.strip(), end_s.strip()
    if size <= 0:
        raise ValueError("空文件不支持 Range")
    try:
        if start_s == "":
            if not end_s:
                raise ValueError("Range 格式错误")
            suffix = int(end_s)
            if suffix <= 0:
                raise ValueError("suffix 必须大于 0")
            start = max(0, size - suffix)
            end = size - 1
        else:
            start = int(start_s)
            end = int(end_s) if end_s else size - 1
    except ValueError:
        raise ValueError("Range 数值格式错误")
    if start < 0 or start >= size or end < start:
        raise ValueError("Range 超出文件范围")
    end = min(end, size - 1)
    return start, end