"""JWT 鉴权：用户令牌与设备令牌分离。"""
import time
from typing import Optional

import jwt
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from . import config, db

_bearer = HTTPBearer(auto_error=False)


def create_user_token(user_id: str,
                      dept_id: Optional[str] = None,
                      role: Optional[str] = None,
                      tenant_id: Optional[str] = None,
                      sid: Optional[str] = None) -> str:
    now = int(time.time())
    payload = {
        "sub": user_id,
        "typ": "user",
        "dept": dept_id,
        "role": role,
        "tenant_id": tenant_id or config.DEFAULT_TENANT,
        "iat": now,
        "exp": now + config.JWT_TTL_SECONDS,
    }
    if sid:
        payload["sid"] = sid
    return jwt.encode(payload, config.JWT_SECRET, algorithm="HS256")


def create_device_token(device_id: str, owner_id: str, jti: Optional[str] = None,
                        token_version: Optional[int] = None,
                        issued_at: Optional[int] = None,
                        expires_at: Optional[int] = None) -> str:
    now = int(time.time())
    iat = int(issued_at) if issued_at is not None else now
    exp = int(expires_at) if expires_at is not None else iat + config.DEVICE_TOKEN_TTL_SECONDS
    payload = {
        "sub": device_id,
        "owner": owner_id,
        "typ": "device",
        "iat": iat,
        "exp": exp,
    }
    if jti:
        payload["jti"] = jti
    if token_version is not None:
        payload["token_version"] = int(token_version)
    return jwt.encode(payload, config.JWT_SECRET, algorithm="HS256")


def decode_token(token: str) -> dict:
    try:
        return jwt.decode(token, config.JWT_SECRET, algorithms=["HS256"])
    except jwt.ExpiredSignatureError:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "令牌已过期")
    except jwt.PyJWTError:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "令牌无效")


def _principal_from_payload(payload: dict) -> dict:
    return {
        "user_id": payload["sub"],
        "dept_id": payload.get("dept"),
        "role": payload.get("role"),
        "tenant_id": payload.get("tenant_id", config.DEFAULT_TENANT),
        "sid": payload.get("sid"),
    }


def _validate_user_session(payload: dict) -> None:
    """校验令牌 sid 对应的登录会话仍存在（退出其他设备/停用企业后立即失效），并拦截被停用账号。"""
    sid = payload.get("sid")
    if not sid or not db.get_auth_session(sid):
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            detail={"code": "session_revoked", "message": "登录会话已失效，请重新登录"},
        )
    user = db.get_user(payload["sub"])
    if user and user.get("deleted_at"):
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            detail={"code": "user_deleted", "message": "账号已删除，请重新登录"},
        )
    if user and user.get("status") == "disabled":
        # 停用即吊销会话；此分支为令牌校验层兜底，统一按 401 要求重新登录
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            detail={"code": "user_disabled", "message": "账号已被停用"},
        )


async def current_user(
    cred: Optional[HTTPAuthorizationCredentials] = Depends(_bearer),
) -> str:
    if cred is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "缺少令牌")
    payload = decode_token(cred.credentials)
    if payload.get("typ") != "user":
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "需要用户令牌")
    _validate_user_session(payload)
    return payload["sub"]


async def current_principal(
    cred: Optional[HTTPAuthorizationCredentials] = Depends(_bearer),
) -> dict:
    """返回带部门、角色、租户的用户主体，供数据权限校验使用。

    部门与角色以 dept_members 主部门记录为准：查不到再回落令牌/.env 声明，
    仍然没有则落根部门。
    """
    if cred is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "缺少令牌")
    payload = decode_token(cred.credentials)
    if payload.get("typ") != "user":
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "需要用户令牌")
    _validate_user_session(payload)
    principal = _principal_from_payload(payload)
    member = db.get_primary_dept(principal["user_id"])
    if member:
        principal["dept_id"] = member["dept_id"]
        if principal["role"] != "platform_admin":
            principal["role"] = member.get("role") or "member"
    elif not principal["dept_id"]:
        principal["dept_id"] = db.ROOT_DEPT_ID
    # 以 users 体系为准覆盖角色 / 租户 / 状态（平台账号除外不覆盖）
    u = db.get_user(principal["user_id"])
    if u:
        if u.get("tenant_id"):
            principal["tenant_id"] = u["tenant_id"]
        if u.get("role"):
            principal["role"] = u["role"]
        principal["status"] = u.get("status") or "active"
    else:
        principal["status"] = "active"
    if principal.get("status") == "disabled":
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            detail={"code": "user_disabled", "message": "账号已被停用"},
        )
    ensure_active_tenant(principal)
    return principal


def ensure_active_tenant(principal: dict) -> None:
    """所属企业被停用时拒绝调用并清理该租户全部登录会话；个人租户与平台账号不受影响。"""
    tenant_id = principal.get("tenant_id")
    if not tenant_id:
        return
    tenant = db.get_tenant(tenant_id)
    if tenant and tenant["status"] == "suspended":
        # 停用即清会话：该租户所有旧令牌（含当前请求）立即失效
        try:
            db.delete_auth_sessions_by_tenant(tenant_id)
        except Exception:
            pass
        raise HTTPException(
            status.HTTP_403_FORBIDDEN,
            detail={"code": "tenant_suspended", "message": "所属企业已被停用"},
        )


def verify_device_token(token: str) -> dict:
    payload = decode_token(token)
    if payload.get("typ") != "device":
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "需要设备令牌")
    return payload
