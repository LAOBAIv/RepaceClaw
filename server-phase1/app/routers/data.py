"""数据与知识对象接口：上传、列表、详情、下载、更新、软删。

鉴权与数据范围沿用现有 auth 与 app/acl.py 过滤层；列表范围在 SQL 取数层收敛。
"""
import hashlib
import re
import uuid
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from .. import acl, config, db, session_files
from ..security import current_principal

router = APIRouter(prefix="/api/v1/data", tags=["data"])

FILES_DIR = Path(config.DB_PATH).parent / "files"
_SAFE_EXT = re.compile(r"[^a-zA-Z0-9.]")


def _ext(filename: Optional[str]) -> str:
    if not filename:
        return ""
    suffix = Path(filename).suffix.lower()
    return _SAFE_EXT.sub("", suffix)


def _normalize_tags(tags: Optional[str]) -> str:
    if not tags:
        return ""
    parts = [t.strip() for t in tags.split(",") if t.strip()]
    return ",".join(parts)


def _validate_visibility(visibility: Optional[str]) -> None:
    if visibility is not None and visibility not in db.VALID_VISIBILITY:
        raise HTTPException(400, "visibility 只能是 private / dept / dept_tree / custom / tenant")


def _validate_kind(kind: Optional[str]) -> None:
    if kind is not None and kind not in db.VALID_DATA_KIND:
        raise HTTPException(400, "kind 只能是 file / knowledge / tool_output")


def _tenant_scope(principal: dict) -> Optional[str]:
    """平台管理员不按租户过滤；其余主体限本租户。"""
    if acl.is_admin(principal):
        return None
    return principal.get("tenant_id")


def _with_session_alias(obj: dict) -> dict:
    """兼容返回字段：补 size/type/ext 与 sessions 单元素数组，不改动既有字段。"""
    if not obj:
        return obj
    obj = dict(obj)
    if obj.get("size") is None:
        obj["size"] = obj.get("size_bytes") or 0
    if not obj.get("type"):
        obj["type"] = obj.get("mime") or "application/octet-stream"
    if "ext" not in obj:
        filename = obj.get("filename") or obj.get("title") or ""
        obj["ext"] = Path(str(filename)).suffix.lower().lstrip(".")
    if obj.get("session_id"):
        obj["sessions"] = [{
            "id": obj.get("session_id"),
            "title": obj.get("session_title") or "",
        }]
    else:
        obj["sessions"] = []
    return obj


def _get_live_data(object_id: str, principal: dict) -> dict:
    obj = db.get_data_object(object_id, tenant_id=_tenant_scope(principal))
    if not obj or obj.get("deleted_at"):
        raise HTTPException(404, "数据对象不存在")
    acl.enforce_read(principal, obj, "data")
    return obj


def _require_write(principal: dict, obj: dict) -> None:
    """文件写权限：平台管理员 / 上传者本人 / 显式 write 授权。"""
    if acl.is_admin(principal):
        return
    if obj.get("owner_user_id") and obj.get("owner_user_id") == principal.get("user_id"):
        return
    if db.grant_active_for("data", obj["id"], principal, level="write"):
        return
    raise HTTPException(403, "无权限修改或删除该文件")


class DataPatch(BaseModel):
    title: Optional[str] = None
    tags: Optional[str] = None
    visibility: Optional[str] = None


@router.post("", status_code=201)
async def upload_data(
    request: Request,
    file: UploadFile = File(...),
    title: Optional[str] = Form(None),
    kind: Optional[str] = Form(None),
    visibility: Optional[str] = Form(None),
    tags: Optional[str] = Form(None),
    session_id: Optional[str] = Form(None),
    principal: dict = Depends(current_principal),
):
    _validate_kind(kind)
    _validate_visibility(visibility)

    sid = (session_id or request.query_params.get("session_id") or "").strip() or None
    if sid:
        session = db.get_session(sid)
        if not session:
            raise HTTPException(404, "会话不存在")
        acl.enforce_read(principal, session, "session")

    original_name = (file.filename or "").strip()
    if not original_name:
        raise HTTPException(400, "缺少文件名")

    # 分片读取并守住 64MB 上限，避免超大文件直接撑爆内存
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await file.read(1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > db.MAX_UPLOAD_BYTES:
            raise HTTPException(413, "文件大小超过 64MB 上限")
        chunks.append(chunk)
    data = b"".join(chunks)

    sha256 = hashlib.sha256(data).hexdigest()
    object_id = "d_" + uuid.uuid4().hex[:20]
    ext = _ext(original_name)
    FILES_DIR.mkdir(parents=True, exist_ok=True)
    storage_path = FILES_DIR / f"{object_id}{ext}"
    storage_path.write_bytes(data)
    storage_path.chmod(0o644)

    final_title = (title or "").strip() or original_name
    obj = db.create_data_object(
        object_id=object_id,
        title=final_title,
        kind=kind or "file",
        size_bytes=len(data),
        sha256=sha256,
        storage_path=str(storage_path),
        tenant_id=principal["tenant_id"],
        owner_dept_id=principal.get("dept_id") or db.ROOT_DEPT_ID,
        owner_user_id=principal["user_id"],
        visibility=visibility or "dept",
        mime=file.content_type or "application/octet-stream",
        tags=_normalize_tags(tags),
        filename=original_name,
    )
    if sid:
        # 上传带 session_id：自动绑定到当前会话，无需手工二次绑定
        db.bind_session_files(sid, [object_id])
        obj = db.get_data_object(object_id)
    db.log_audit(
        principal["user_id"], principal["dept_id"], "create",
        "data", object_id, "allowed", final_title,
    )
    return _with_session_alias(obj)


@router.get("")
async def list_data(
    kind: Optional[str] = None,
    q: Optional[str] = None,
    limit: int = 50,
    session_id: Optional[str] = None,
    principal: dict = Depends(current_principal),
):
    sid = (session_id or "").strip() or None
    if sid:
        session = db.get_session(sid)
        if not session:
            raise HTTPException(404, "会话不存在")
        acl.enforce_read(principal, session, "session")
    items, total = db.list_data_objects(
        principal=principal, kind=kind, q=q, limit=limit, session_id=sid
    )
    return {"items": [_with_session_alias(it) for it in items], "total": total}


@router.get("/{object_id}")
async def get_data(object_id: str, principal: dict = Depends(current_principal)):
    obj = _get_live_data(object_id, principal)
    return _with_session_alias(obj)


@router.get("/{object_id}/content")
async def read_data_content(object_id: str, principal: dict = Depends(current_principal)):
    """文本内容读取（供前端复制/预览）；大文件与二进制文件返回中文错误提示。"""
    obj = _get_live_data(object_id, principal)
    text, byte_len = session_files.read_text_content(obj)
    payload = {
        "id": obj["id"],
        "title": obj.get("title") or "",
        "filename": obj.get("filename") or obj.get("title") or "",
        "kind": obj.get("kind") or "file",
        "mime": obj.get("mime") or "text/plain",
        "size": byte_len,
        "size_bytes": byte_len,
        "encoding": "utf-8",
        "errors": "replace",
        "copyable": True,
        "truncated": False,
        "content": text,
        "updated_at": obj.get("updated_at"),
        "session_id": obj.get("session_id"),
        "session_title": obj.get("session_title") or "",
        "max_bytes": session_files.MAX_TEXT_COPY_BYTES,
    }
    return _with_session_alias(payload)


@router.get("/{object_id}/download")
async def download_data(object_id: str, principal: dict = Depends(current_principal)):
    obj = _get_live_data(object_id, principal)
    path = session_files.resolve_storage_path(obj.get("storage_path"))
    if not path or not path.exists():
        raise HTTPException(404, "文件存储不存在")
    return FileResponse(
        path=str(path),
        media_type=obj.get("mime") or "application/octet-stream",
        filename=obj.get("filename") or obj.get("title") or path.name,
    )


@router.patch("/{object_id}")
async def patch_data(object_id: str, body: DataPatch, principal: dict = Depends(current_principal)):
    obj = _get_live_data(object_id, principal)
    _require_write(principal, obj)

    _validate_visibility(body.visibility)
    fields: dict = {}
    if body.title is not None:
        title = body.title.strip()
        if not title:
            raise HTTPException(400, "标题不能为空")
        fields["title"] = title
    if body.tags is not None:
        fields["tags"] = _normalize_tags(body.tags)
    if body.visibility is not None:
        fields["visibility"] = body.visibility
    db.update_data_object(object_id, **fields)
    db.log_audit(
        principal["user_id"], principal["dept_id"], "update",
        "data", object_id, "allowed", body.title or obj.get("title"),
    )
    return _with_session_alias(db.get_data_object(object_id))


@router.delete("/{object_id}")
async def delete_data(object_id: str, principal: dict = Depends(current_principal)):
    obj = _get_live_data(object_id, principal)
    _require_write(principal, obj)
    db.soft_delete_data_object(object_id)
    db.log_audit(
        principal["user_id"], principal["dept_id"], "delete",
        "data", object_id, "allowed", obj.get("title"),
    )
    return {"id": object_id, "status": "deleted"}
