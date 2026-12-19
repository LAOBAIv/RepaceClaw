"""认证接口：演示账号回落 + 自助账号（/me、改密、登录设备）。"""
import hashlib
import hmac
import re
import uuid
from typing import Optional

from fastapi import APIRouter, Depends, File, HTTPException, Request, Response, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from .. import config, db
from ..avatar_store import (
    AvatarError,
    avatar_url_for,
    delete_avatar_by_url,
    detect_avatar,
    resolve_avatar_file,
    save_avatar,
)
from ..security import create_user_token, current_principal

router = APIRouter(prefix="/api/v1/auth", tags=["auth"])


class LoginIn(BaseModel):
    username: str
    password: str


class PatchMeIn(BaseModel):
    display_name: str


class PasswordIn(BaseModel):
    old_password: str
    new_password: str


def _load_user_record(username: str) -> Optional[dict]:
    """校验顺序：users 表命中用其哈希；否则回落 DEMO_USERS / .env 旧单演示账号。"""
    row = db.get_user(username)
    if row and row.get("password_hash"):
        member = db.get_primary_dept(username)
        return {
            "user_id": username,
            "password_hash": row["password_hash"],
            "dept_id": member["dept_id"] if member else None,
            "role": member.get("role") if member else None,
            "tenant_id": config.DEFAULT_TENANT,
            "source": "users",
        }
    for u in config.DEMO_USERS:
        if u.get("user_id") == username:
            return {**u, "source": "demo"}
    # 回退：旧的单演示账号（平台管理员，根部门）
    if username == config.DEMO_USER:
        return {
            "user_id": config.DEMO_USER,
            "password_hash": config.DEMO_PASSWORD_HASH,
            "dept_id": db.ROOT_DEPT_ID,
            "role": "platform_admin",
            "tenant_id": config.DEFAULT_TENANT,
            "source": "env",
        }
    return None


def _password_matches(submitted: str, record: dict) -> bool:
    # 优先校验 SHA-256 哈希；未配置哈希时才回退环境变量明文比对，代码本身不内置口令
    h = record.get("password_hash") or ""
    if h:
        digest = hashlib.sha256(submitted.encode("utf-8")).hexdigest()
        return hmac.compare_digest(digest, h)
    return bool(record.get("password")) and hmac.compare_digest(submitted, record["password"])


@router.post("/login")
async def login(body: LoginIn, request: Request):
    u = _load_user_record(body.username)
    if not u or not _password_matches(body.password, u):
        raise HTTPException(401, "用户名或密码错误")
    # 首次登录自动建档：users 表无该用户则补一行，display_name 默认 user_id，哈希沿用来源记录
    if not db.get_user(u["user_id"]):
        db.upsert_user(u["user_id"], display_name=u["user_id"], password_hash=u.get("password_hash"))
    # 停用企业拦截：所属 enterprise 租户 suspended 时拒绝登录（个人租户/平台账号不受影响）
    user_row = db.get_user(u["user_id"])
    if user_row and user_row.get("deleted_at"):
        raise HTTPException(403, detail={"code": "user_deleted", "message": "账号已被删除"})
    if user_row and user_row.get("status") == "disabled":
        raise HTTPException(403, detail={"code": "user_disabled", "message": "账号已被停用"})
    tenant_id = (user_row and user_row.get("tenant_id")) or u.get("tenant_id")
    tenant = db.get_tenant(tenant_id) if tenant_id else None
    if tenant and tenant["status"] == "suspended":
        raise HTTPException(403, detail={"code": "tenant_suspended", "message": "所属企业已被停用"})
    # 记录最近登录时间
    with db.conn() as c:
        c.execute("UPDATE users SET last_login_at=? WHERE user_id=?", (db.now_iso(), u["user_id"]))
    # 落一条登录设备会话（sid 写入令牌，供安全中心列举与退出所有设备）
    sid = uuid.uuid4().hex[:24]
    device = request.headers.get("user-agent") or ""
    ip = request.client.host if request.client else None
    db.create_auth_session(
        sid, u["user_id"], u.get("tenant_id") or config.DEFAULT_TENANT, device, ip,
    )
    token = create_user_token(
        u["user_id"],
        dept_id=u.get("dept_id"),
        role=u.get("role"),
        tenant_id=u.get("tenant_id"),
        sid=sid,
    )
    return {"token": token, "user_id": u["user_id"]}


@router.get("/me")
async def get_me(response: Response, principal: dict = Depends(current_principal)):
    # 头像同步规范：/me 是用户资料唯一事实源，禁止浏览器/WebView/代理缓存旧 avatar_url。
    response.headers["Cache-Control"] = "no-store"
    user = db.get_user(principal["user_id"])
    display_name = (user and user.get("display_name")) or principal["user_id"]
    member = db.get_primary_dept(principal["user_id"])
    dept_id = principal.get("dept_id")
    dept_name = ""
    if dept_id:
        dept = db.get_dept(dept_id)
        if dept:
            dept_name = dept["name"]
    role = principal.get("role")
    is_primary = bool(member and member.get("is_primary"))
    return {
        "user_id": principal["user_id"],
        "display_name": display_name,
        "avatar_url": (user and user.get("avatar_url")) or "",
        "dept_id": dept_id,
        "dept_name": dept_name,
        "role": role,
        "is_primary": is_primary,
    }


@router.post("/me/avatar")
async def upload_my_avatar(
    file: Optional[UploadFile] = File(default=None),
    principal: dict = Depends(current_principal),
):
    """上传当前登录用户头像（multipart 字段 file，仅 JPEG/PNG/WebP，<=2MB）。"""
    if file is None:
        raise HTTPException(400, detail={
            "code": "avatar_file_required",
            "message": "请选择要上传的头像文件（multipart 字段 file）",
        })
    try:
        content = await file.read(config.AVATAR_MAX_BYTES + 1)
    finally:
        try:
            await file.close()
        except Exception:
            pass
    if not content:
        raise HTTPException(400, detail={"code": "avatar_empty", "message": "头像文件为空"})
    if len(content) > config.AVATAR_MAX_BYTES:
        raise HTTPException(413, detail={"code": "avatar_too_large", "message": "头像大小不能超过 2MB"})
    try:
        image = detect_avatar(content)
        filename = save_avatar(content, image)
    except AvatarError as exc:
        raise HTTPException(exc.status_code, detail={"code": exc.code, "message": exc.message})
    new_url = avatar_url_for(filename)
    user_id = principal["user_id"]
    old_user = db.get_user(user_id) or {}
    old_url = old_user.get("avatar_url") or ""
    try:
        db.update_user_avatar_url(user_id, new_url)
    except Exception as exc:
        delete_avatar_by_url(new_url)
        print(f"[auth] 更新头像失败: {type(exc).__name__}: {exc}")
        raise HTTPException(500, detail={
            "code": "avatar_storage_error", "message": "头像保存失败，请稍后重试",
        })
    if old_url and old_url != new_url:
        delete_avatar_by_url(old_url)
    db.log_audit(
        user_id, principal.get("dept_id"), "upload_avatar", "user", user_id, "allowed",
        f"format={image.mime} size={len(content)} dims={image.width}x{image.height}",
    )
    return {"avatar_url": new_url}


@router.delete("/me/avatar")
async def delete_my_avatar(principal: dict = Depends(current_principal)):
    """删除当前登录用户头像并回退空值。"""
    user_id = principal["user_id"]
    user = db.get_user(user_id) or {}
    old_url = user.get("avatar_url") or ""
    db.update_user_avatar_url(user_id, None)
    if old_url:
        delete_avatar_by_url(old_url)
    db.log_audit(
        user_id, principal.get("dept_id"), "delete_avatar", "user", user_id, "allowed",
        f"had_avatar={bool(old_url)}",
    )
    return {"avatar_url": ""}


@router.get("/avatars/{filename}")
async def get_avatar_file(filename: str):
    """公开、稳定、同源的头像静态访问地址（随机文件名不可枚举；无需携带鉴权头）。"""
    path = resolve_avatar_file(filename)
    if path is None or not path.is_file():
        raise HTTPException(404, detail={"code": "avatar_not_found", "message": "头像不存在"})
    media_type = {
        ".jpg": "image/jpeg",
        ".png": "image/png",
        ".webp": "image/webp",
    }.get(path.suffix.lower(), "application/octet-stream")
    return FileResponse(
        path,
        media_type=media_type,
        headers={
            "Cache-Control": "public, max-age=86400",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.patch("/me")
async def patch_me(body: PatchMeIn, principal: dict = Depends(current_principal)):
    name = (body.display_name or "").strip()
    if not name:
        raise HTTPException(400, "显示名称不能为空")
    if not (1 <= len(name) <= 24):
        raise HTTPException(400, "显示名称长度需为 1-24 个字符")
    if not db.get_user(principal["user_id"]):
        db.upsert_user(principal["user_id"], display_name=name)
    else:
        db.update_user_display_name(principal["user_id"], name)
    return {"user_id": principal["user_id"], "display_name": name}


@router.post("/password")
async def change_password(body: PasswordIn, principal: dict = Depends(current_principal)):
    record = _load_user_record(principal["user_id"])
    if not record or not _password_matches(body.old_password or "", record):
        raise HTTPException(401, "原密码不正确")
    new = body.new_password or ""
    if not (8 <= len(new) <= 64):
        raise HTTPException(400, "新密码长度需为 8-64 位")
    if not re.search(r"[A-Za-z]", new) or not re.search(r"[0-9]", new):
        raise HTTPException(400, "新密码需同时包含字母和数字")
    if hmac.compare_digest(body.old_password or "", new):
        raise HTTPException(400, "新密码不能与原密码相同")
    new_hash = hashlib.sha256(new.encode("utf-8")).hexdigest()
    if not db.get_user(principal["user_id"]):
        db.upsert_user(principal["user_id"], display_name=principal["user_id"], password_hash=new_hash)
    else:
        db.set_user_password_hash(principal["user_id"], new_hash)
    db.log_audit(
        principal["user_id"], principal.get("dept_id"), "change_password",
        "user", principal["user_id"], "allowed", "自助修改密码",
    )
    return {"ok": True}


@router.get("/sessions")
async def list_auth_sessions(principal: dict = Depends(current_principal)):
    current_sid = principal.get("sid")
    rows = db.list_auth_sessions(principal["user_id"])
    sessions = [
        {
            "id": r["sid"],
            "device": r.get("device") or "",
            "ip": r.get("ip") or "",
            "last_seen": r.get("last_seen"),
            "current": r["sid"] == current_sid,
        }
        for r in rows
    ]
    return {"sessions": sessions}


@router.delete("/sessions")
async def revoke_auth_sessions(principal: dict = Depends(current_principal)):
    current_sid = principal.get("sid")
    deleted = db.delete_auth_sessions(principal["user_id"], current_sid)
    db.log_audit(
        principal["user_id"], principal.get("dept_id"), "revoke_devices",
        "user", principal["user_id"], "allowed", f"退出其他设备 {deleted} 条",
    )
    return {"deleted": deleted, "kept": current_sid}
