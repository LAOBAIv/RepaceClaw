"""偏好设置接口：按 user_id 存储任意 JSON 键值。

GET /api/v1/prefs   读取当前用户偏好
PUT /api/v1/prefs   整体写入当前用户偏好（前端传什么存什么）
"""
from typing import Any, Dict

from fastapi import APIRouter, Depends, HTTPException, Request

from .. import db
from ..security import current_principal

router = APIRouter(prefix="/api/v1/prefs", tags=["prefs"])


@router.get("")
async def get_prefs(principal: dict = Depends(current_principal)):
    return {"prefs": db.get_prefs(principal["user_id"])}


@router.put("")
async def put_prefs(request: Request, principal: dict = Depends(current_principal)):
    try:
        body: Any = await request.json()
    except Exception:
        raise HTTPException(400, "请求体必须是 JSON 对象")
    if body is None:
        body = {}
    if not isinstance(body, dict):
        raise HTTPException(400, "prefs 必须是 JSON 对象")
    prefs: Dict[str, Any] = body
    db.put_prefs(principal["user_id"], principal["tenant_id"], prefs)
    return {"prefs": prefs}
