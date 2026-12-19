"""产物元数据 / holder 在线状态 / 在线设备流式透传 / 手动上传云端接口。

- 服务端默认只存索引，不存内容；device_only 产物由来源设备经 outbound WebSocket 分片透传，
  边拉边写响应、不落盘、不留临时文件、支持 Range；设备离线直接 409 device_offline，不排队不重试。
- 只有 POST /api/v1/artifacts/{data_id}/upload 手动上传才落盘到
  data/sessions/<主会话id>/<子会话id>/<filename> 并置 state=uploaded，之后任意端可取。
"""
from __future__ import annotations

import asyncio
import hashlib
import os
import uuid
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel

from .. import acl, artifact_service, config, db, session_access
from ..hub import ArtifactStreamError, hub
from ..security import current_principal

router = APIRouter(prefix="/api/v1", tags=["artifacts"])

STREAM_READ_CHUNK = 256 * 1024
DEVICE_FAILED_STATUS = {
    "device_offline": 409,
    "artifact_missing": 404,
    "file_not_found": 404,
    "not_found": 404,
    "permission_denied": 403,
    "range_not_satisfiable": 416,
    "stream_size_mismatch": 502,
}


class ArtifactRegisterIn(BaseModel):
    data_id: Optional[str] = None
    session_id: str
    device_id: Optional[str] = None
    version: int = 1
    sha256: str
    size: int
    filename: str
    mime: Optional[str] = None


def _artifact_or_404(principal: dict, data_id: str, version: Optional[int] = None) -> dict:
    tenant_id = None if acl.is_admin(principal) else principal.get("tenant_id")
    row = db.get_artifact(data_id, version=version, tenant_id=tenant_id)
    if not row or row.get("deleted_at"):
        raise HTTPException(404, {"code": "artifact_not_found", "message": "产物不存在"})
    return row


def _require_session_owner(principal: dict, session: dict) -> None:
    """产物严格按用户隔离：非管理员只能访问自己拥有的会话下的产物。"""
    if acl.is_admin(principal):
        return
    owner = session.get("owner_user_id")
    if owner and owner != principal.get("user_id"):
        raise HTTPException(403, {"code": "artifact_forbidden", "message": "无权访问其他用户的产物"})


def _artifact_session(principal: dict, row: dict, viewer_session_id: Optional[str] = None,
                      *, write: bool = False) -> tuple[dict, str]:
    session = db.get_session(row.get("session_id"))
    if not session:
        raise HTTPException(404, {"code": "session_not_found", "message": "产物归属会话不存在"})
    acl.enforce_read(principal, session, "session")
    _require_session_owner(principal, session)
    mode = session_access.enforce_visibility(principal, session, viewer_session_id, write=write)
    return session, mode


def _require_artifact_write(principal: dict, row: dict, session: dict) -> None:
    if acl.is_admin(principal):
        return
    if row.get("owner_user_id") == principal.get("user_id"):
        return
    if session.get("owner_user_id") == principal.get("user_id"):
        return
    raise HTTPException(403, {"code": "artifact_write_forbidden", "message": "无权限修改该产物"})


def _artifact_view(row: dict, mode: str = "owner") -> dict:
    payload = artifact_service.artifact_payload(row)
    payload["access"] = mode
    payload["read_only"] = mode == "read_only"
    return payload


@router.post("/artifacts/register", status_code=201)
async def register_artifact(body: ArtifactRegisterIn, request: Request,
                            principal: dict = Depends(current_principal)):
    session = session_access.get_session_checked(principal, body.session_id)
    _require_session_owner(principal, session)
    viewer = session_access.viewer_id_from_request(request)
    session_access.enforce_visibility(principal, session, viewer, write=True)
    device_id = (body.device_id or "").strip() or (session.get("device_id") or "")
    device = db.get_device(device_id) if device_id else None
    if not device:
        raise HTTPException(404, {"code": "device_not_found", "message": "来源设备不存在或未登记 device_id"})
    row = artifact_service.register_artifact(
        session=session,
        device=device,
        owner_user_id=principal["user_id"],
        filename=body.filename,
        sha256=body.sha256,
        size=body.size,
        version=body.version,
        data_id=body.data_id,
        mime=body.mime,
        tenant_id=principal.get("tenant_id"),
        owner_dept_id=principal.get("dept_id"),
    )
    db.log_audit(principal.get("user_id"), principal.get("dept_id"), "create",
                 "artifact", row["data_id"], "allowed", row.get("filename"))
    return _artifact_view(row)


@router.get("/artifacts")
async def list_artifacts(
    session_id: Optional[str] = None,
    viewer_session_id: Optional[str] = None,
    state: Optional[str] = None,
    limit: int = 100,
    request: Request = None,
    principal: dict = Depends(current_principal),
):
    if state is not None and state not in db.VALID_ARTIFACT_STATE:
        raise HTTPException(400, {"code": "invalid_state", "message": "state 只能是 device_only / uploaded"})
    if limit < 1 or limit > 500:
        raise HTTPException(400, {"code": "invalid_limit", "message": "limit 必须在 1-500 之间"})
    viewer = session_access.viewer_id_from_request(request, viewer_session_id)
    mode = "owner"
    if session_id:
        session = session_access.get_session_checked(principal, session_id)
        _require_session_owner(principal, session)
        mode = session_access.enforce_visibility(principal, session, viewer, write=False)
        scope_ids = session_access.visible_session_ids(session)
    elif viewer:
        sessions = session_access.visible_sessions_from_viewer(principal, viewer)
        if not acl.is_admin(principal):
            sessions = [s for s in sessions
                        if not s.get("owner_user_id") or s.get("owner_user_id") == principal.get("user_id")]
        scope_ids = [s["id"] for s in sessions]
        if scope_ids and scope_ids[0] != viewer:
            scope_ids = []
    else:
        sessions = db.list_sessions(principal=principal, include_archived=True)
        if not acl.is_admin(principal):
            sessions = [s for s in sessions
                        if not s.get("owner_user_id") or s.get("owner_user_id") == principal.get("user_id")]
        scope_ids = [s["id"] for s in sessions]
    rows = db.list_artifacts_by_sessions(scope_ids, limit=limit, state=state)
    viewer_session = db.get_session(viewer) if viewer else None
    items = []
    for r in rows:
        if session_id and r.get("session_id") == session_id:
            row_mode = mode
        elif viewer_session is not None and r.get("session_id") == viewer_session["id"]:
            row_mode = "owner"
        elif viewer_session is not None and not viewer_session.get("parent_id"):
            row_mode = "read_only"
        else:
            row_mode = "owner"
        items.append(_artifact_view(r, row_mode))
    return {"items": items, "total": len(items)}


@router.get("/sessions/{session_id}/artifacts")
async def list_session_artifacts(
    session_id: str,
    viewer_session_id: Optional[str] = None,
    state: Optional[str] = None,
    limit: int = 100,
    request: Request = None,
    principal: dict = Depends(current_principal),
):
    return await list_artifacts(session_id=session_id, viewer_session_id=viewer_session_id,
                                state=state, limit=limit, request=request, principal=principal)


@router.get("/artifacts/{data_id}")
async def get_artifact(
    data_id: str,
    version: Optional[int] = None,
    viewer_session_id: Optional[str] = None,
    request: Request = None,
    principal: dict = Depends(current_principal),
):
    row = _artifact_or_404(principal, data_id, version=version)
    viewer = session_access.viewer_id_from_request(request, viewer_session_id)
    _session, mode = _artifact_session(principal, row, viewer, write=False)
    return _artifact_view(row, mode)


@router.post("/artifacts/{data_id}/upload")
async def upload_artifact(
    data_id: str,
    request: Request,
    file: UploadFile = File(...),
    version: Optional[int] = None,
    viewer_session_id: Optional[str] = None,
    principal: dict = Depends(current_principal),
):
    """手动上传一次：唯一允许服务端落盘的路径；校验 sha256/size 后写入
    data/sessions/<主会话id>/<子会话id>/ 并置 state=uploaded。"""
    row = _artifact_or_404(principal, data_id, version=version)
    viewer = session_access.viewer_id_from_request(request, viewer_session_id or request.query_params.get("viewer_session_id"))
    session, _mode = _artifact_session(principal, row, viewer, write=True)
    _require_artifact_write(principal, row, session)

    existing_path = artifact_service.resolve_uploaded_path(row)
    if row.get("state") == "uploaded" and existing_path and existing_path.is_file():
        out = _artifact_view(row)
        out["already_uploaded"] = True
        return out

    ver = int(row["version"])
    target_dir = artifact_service.session_storage_dir(session)
    target_dir.mkdir(parents=True, exist_ok=True)
    safe = artifact_service.safe_filename(row.get("filename") or f"{data_id}.bin")
    dest = target_dir / f"{artifact_service.safe_filename(data_id)}-v{ver}-{safe}"
    tmp = target_dir / f".upload-{uuid.uuid4().hex}.part"

    hasher = hashlib.sha256()
    total = 0
    try:
        with open(tmp, "wb") as out:
            while True:
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > config.ARTIFACT_MAX_UPLOAD_BYTES:
                    raise HTTPException(413, {
                        "code": "upload_too_large",
                        "message": f"手动上传单文件上限为 {config.ARTIFACT_MAX_UPLOAD_BYTES} 字节",
                    })
                hasher.update(chunk)
                out.write(chunk)
            out.flush()
            os.fsync(out.fileno())
        expected_size = int(row.get("size_bytes") or 0)
        if total != expected_size:
            raise HTTPException(409, {
                "code": "artifact_size_mismatch",
                "message": f"上传文件大小 {total} 与产物元数据 size={expected_size} 不一致，已拒绝落盘",
            })
        if hasher.hexdigest().lower() != str(row.get("sha256") or "").lower():
            raise HTTPException(409, {
                "code": "artifact_sha256_mismatch",
                "message": "上传文件 sha256 与产物元数据不一致，已拒绝落盘",
            })
        os.replace(tmp, dest)
    except Exception:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass
        raise

    rel = dest.resolve().relative_to(artifact_service.data_dir()).as_posix()
    db.update_artifact(data_id, ver, state="uploaded", storage_path=rel)
    updated = db.get_artifact(data_id, version=ver)
    db.log_audit(principal.get("user_id"), principal.get("dept_id"), "upload",
                 "artifact", data_id, "allowed", rel)
    return _artifact_view(updated)


def _range_headers(media_type: str, filename: str, size: int, start: int, end: int,
                   partial: bool) -> dict:
    headers = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(end - start + 1),
        "Content-Type": media_type or "application/octet-stream",
        "Content-Disposition": f"inline; filename*=UTF-8''{_quote_filename(filename)}",
        "Cache-Control": "no-store",
    }
    if partial:
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    return headers


def _quote_filename(name: str) -> str:
    from urllib.parse import quote
    return quote(str(name or "artifact.bin"), safe="")


def _parse_range_or_416(range_header: Optional[str], size: int) -> Optional[tuple[int, int]]:
    try:
        return artifact_service.parse_range(range_header, size)
    except ValueError as exc:
        raise HTTPException(416, {
            "code": "range_not_satisfiable",
            "message": f"Range 不可满足：{exc}",
            "size": size,
        })


def _uploaded_file_chunks(path: Path, start: int, length: int):
    remaining = length
    offset = start

    def _read(pos: int, n: int) -> bytes:
        with open(path, "rb") as fh:
            fh.seek(pos)
            return fh.read(n)

    async def gen():
        nonlocal remaining, offset
        try:
            while remaining > 0:
                want = min(STREAM_READ_CHUNK, remaining)
                data = await asyncio.to_thread(_read, offset, want)
                if not data:
                    break
                offset += len(data)
                remaining -= len(data)
                yield data
        finally:
            pass
    return gen()


def _device_file_chunks(stream, first_item: tuple, length: int):
    async def gen():
        sent = 0
        item = first_item
        try:
            while True:
                if not item:
                    break
                if item[0] == "error":
                    raise RuntimeError(f"{item[1]}: {item[2]}")
                if item[0] != "chunk":
                    break
                _kind, seq, data, eof = item
                if data:
                    if sent + len(data) > length:
                        raise RuntimeError("device returned more bytes than requested range")
                    yield data
                    sent += len(data)
                await hub.ack_artifact_chunk(stream, seq)
                if eof:
                    if sent != length:
                        raise RuntimeError("device closed stream before requested length was sent")
                    break
                if sent >= length:
                    break
                try:
                    item = await hub.next_artifact_event(stream, timeout=config.ARTIFACT_IDLE_TIMEOUT)
                except asyncio.TimeoutError:
                    raise RuntimeError("device stream idle timeout (60s)")
        finally:
            await hub.close_artifact_stream(stream.stream_id, notify=True)
    return gen()


@router.api_route("/artifacts/{data_id}/download", methods=["GET", "HEAD"])
async def download_artifact(
    data_id: str,
    request: Request,
    version: Optional[int] = None,
    viewer_session_id: Optional[str] = None,
    principal: dict = Depends(current_principal),
):
    row = _artifact_or_404(principal, data_id, version=version)
    viewer = session_access.viewer_id_from_request(request, viewer_session_id)
    _session, _mode = _artifact_session(principal, row, viewer, write=False)
    size = int(row.get("size_bytes") or 0)
    media_type = row.get("mime") or "application/octet-stream"
    filename = row.get("filename") or f"{data_id}.bin"
    is_head = request.method.upper() == "HEAD"

    if row.get("state") == "uploaded":
        path = artifact_service.resolve_uploaded_path(row)
        if not path or not path.is_file():
            raise HTTPException(404, {"code": "artifact_storage_missing", "message": "产物已上传但存储文件不存在"})
        try:
            size = path.stat().st_size
        except OSError:
            raise HTTPException(404, {"code": "artifact_storage_missing", "message": "产物存储文件不可读"})
        rng = _parse_range_or_416(request.headers.get("range"), size)
        if rng:
            start, end = rng
            partial = True
        else:
            start, end = (0, size - 1) if size > 0 else (0, -1)
            partial = False
        length = max(0, end - start + 1)
        headers = _range_headers(media_type, filename, size, start, end, partial) if size > 0 else {
            "Accept-Ranges": "bytes", "Content-Length": "0", "Content-Type": media_type,
            "Content-Disposition": f"inline; filename*=UTF-8''{_quote_filename(filename)}",
            "Cache-Control": "no-store",
        }
        if is_head:
            return Response(status_code=206 if partial else 200, headers=headers)
        return StreamingResponse(
            _uploaded_file_chunks(path, start, length),
            status_code=206 if partial else 200,
            headers=headers,
        )

    # device_only：选择在线 holder；离线直接 409，不建排队表、不自动重试
    holders = db.list_artifact_holders(data_id, int(row.get("version") or 1))
    source = next((h for h in holders if h.get("device_id") == row.get("device_id")), holders[0] if holders else None)
    if source is None and row.get("device_id"):
        dev = db.get_device(row["device_id"]) or {}
        source = {"device_id": row["device_id"], "device_name": dev.get("display_name") or row["device_id"]}
    source_name = (source or {}).get("device_name") or (source or {}).get("device_id") or row.get("device_id") or "未知设备"
    online_holder = None
    if source and hub.is_online(source.get("device_id") or ""):
        online_holder = source
    else:
        online_holder = next((h for h in holders if hub.is_online(h.get("device_id") or "")), None)
    if not online_holder:
        raise HTTPException(409, {
            "code": "device_offline",
            "message": f"来源电脑 {source_name} 当前离线，无法下载该产物；本服务不为离线设备排队或自动补传，请设备上线后重试",
            "device_id": row.get("device_id"),
            "device_name": source_name,
        })

    if size <= 0:
        return Response(status_code=200, headers={
            "Accept-Ranges": "bytes", "Content-Length": "0", "Content-Type": media_type,
        })
    rng = _parse_range_or_416(request.headers.get("range"), size)
    if rng:
        start, end = rng
        partial = True
    else:
        start, end = 0, size - 1
        partial = False
    length = end - start + 1
    holder_device_id = str(online_holder["device_id"])
    try:
        stream = await hub.open_artifact_stream(
            holder_device_id, data_id, int(row["version"]), start, length)
    except ArtifactStreamError as exc:
        raise HTTPException(exc.status_code, {"code": exc.code, "message": exc.message})
    try:
        first = await hub.next_artifact_event(stream, timeout=config.ARTIFACT_FIRST_CHUNK_TIMEOUT)
    except asyncio.TimeoutError:
        await hub.close_artifact_stream(stream.stream_id, notify=True)
        raise HTTPException(504, {
            "code": "device_stream_timeout",
            "message": "在线设备未在限定时间内开始返回产物数据",
        })
    if first and first[0] == "error":
        code, message = first[1], first[2]
        await hub.close_artifact_stream(stream.stream_id, notify=True)
        raise HTTPException(DEVICE_FAILED_STATUS.get(code, 502), {"code": code, "message": message})
    if isinstance(first, tuple) and first and first[0] == "chunk" and len(first[2]) > length:
        await hub.close_artifact_stream(stream.stream_id, notify=True)
        raise HTTPException(502, {"code": "stream_size_mismatch", "message": "设备返回分片超过请求范围"})

    headers = _range_headers(media_type, filename, size, start, end, partial)
    if is_head:
        await hub.close_artifact_stream(stream.stream_id, notify=True)
        return Response(status_code=206 if partial else 200, headers=headers)
    return StreamingResponse(
        _device_file_chunks(stream, first, length),
        status_code=206 if partial else 200,
        headers=headers,
    )