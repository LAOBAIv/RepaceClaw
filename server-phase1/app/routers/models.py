"""模型清单与用量配额接口。

GET    /api/v1/models          模型目录（含上下文、价格、启用态、默认模型）
POST   /api/v1/models          新增模型（仅平台管理员）
DELETE /api/v1/models/{id}     删除模型（仅平台管理员，校验引用）
GET    /api/v1/models/quota    当前用户按模型聚合的用量与套餐额度
"""
import math
import re
import sqlite3
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from .. import config, db
from ..rbac import audit, require_platform_admin
from ..security import current_principal

router = APIRouter(prefix="/api/v1/models", tags=["models"])

# 库表目录读不到时的内置兜底条目
_FALLBACK_CATALOG = {
    "deepseek-flash": {"name": "DeepSeek Flash", "context": "1M",
                       "price_in": 0.001, "price_out": 0.002},
    "deepseek-v4-pro": {"name": "DeepSeek V4 Pro", "context": "1M",
                        "price_in": 0, "price_out": 0},
}

# Catalog mirrors upstream available model IDs only (deepseek-chat / deepseek-reasoner / doubao-pro are not available upstream and were removed)
_REQUIRED_IDS = ["deepseek-flash", "deepseek-v4-pro"]

_MODEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")
_PRICE_MAX = 1_000_000.0


class ModelCreateIn(BaseModel):
    id: str
    name: str
    context: Optional[str] = ""
    price_in: float = 0
    price_out: float = 0
    enabled: bool = True


def _catalog_meta(model_id: str) -> dict:
    row = db.list_model_catalog().get(model_id)
    if row:
        return row
    return _FALLBACK_CATALOG.get(model_id, {"name": model_id, "context": "",
                                           "price_in": 0, "price_out": 0})


def _model_item(row: dict, default_id: Optional[str]) -> dict:
    mid = row["id"]
    return {
        "id": mid,
        "name": row.get("name") or mid,
        "context": row.get("context") or "",
        "price_in": row.get("price_in", 0),
        "price_out": row.get("price_out", 0),
        "enabled": bool(row.get("enabled")),
        "default": mid == default_id,
        "updated_at": row.get("updated_at"),
    }


@router.get("")
async def list_models(principal: dict = Depends(current_principal)):
    catalog = db.list_model_catalog_rows()
    if catalog:
        default = db.default_model_id()
        return {
            "models": [_model_item(row, default) for row in catalog],
            "default_id": default,
            "default": default,
        }

    # 目录表为空时保持旧契约：按配置白名单列出可用模型
    whitelist = config.LLM_MODELS
    default = config.LLM_MODEL or (whitelist[0] if whitelist else "")
    ordered: list[str] = []
    for mid in whitelist + _REQUIRED_IDS:
        if mid and mid not in ordered:
            ordered.append(mid)
    items = []
    for mid in ordered:
        meta = _catalog_meta(mid)
        items.append({
            "id": mid,
            "name": meta.get("name", mid),
            "context": meta.get("context", ""),
            "price_in": meta.get("price_in", 0),
            "price_out": meta.get("price_out", 0),
            "enabled": mid in whitelist,
            "default": mid == default,
        })
    return {"models": items, "default_id": default, "default": default}


@router.post("", status_code=201)
async def create_model(
    body: ModelCreateIn,
    request: Request,
    principal: dict = Depends(require_platform_admin),
):
    mid = (body.id or "").strip()
    if not _MODEL_ID_RE.fullmatch(mid):
        raise HTTPException(
            400,
            "模型标识格式不合法：仅允许字母、数字、点、下划线、冒号、短横线，以字母或数字开头，最长 64 位",
        )
    name = (body.name or "").strip()
    if not (1 <= len(name) <= 80):
        raise HTTPException(400, "模型名称长度需为 1-80 个字符")
    context = (body.context or "").strip()
    if len(context) > 32:
        raise HTTPException(400, "上下文长度描述不能超过 32 个字符")
    for field_name, value in (("输入单价", body.price_in), ("输出单价", body.price_out)):
        if value is None:
            raise HTTPException(400, f"{field_name}不能为空")
        if not math.isfinite(value) or value < 0 or value > _PRICE_MAX:
            raise HTTPException(400, f"{field_name}必须是 0-{_PRICE_MAX:g} 之间的数字")
    if db.get_model_catalog(mid):
        raise HTTPException(409, f"模型标识已存在：{mid}")
    try:
        row = db.create_model_catalog(
            mid, name, context, float(body.price_in), float(body.price_out), bool(body.enabled)
        )
    except sqlite3.IntegrityError:
        raise HTTPException(409, f"模型标识已存在：{mid}")
    audit(
        principal, "create", "model", mid, "allowed",
        f"name={name} enabled={bool(body.enabled)}",
        ip=request.client.host if request.client else None,
    )
    default = db.default_model_id()
    return _model_item(row, default)


@router.delete("/{model_id}")
async def delete_model(
    model_id: str,
    request: Request,
    principal: dict = Depends(require_platform_admin),
):
    mid = model_id.strip()
    row = db.get_model_catalog(mid)
    if not row:
        raise HTTPException(404, f"模型不存在：{mid}")
    refs = db.count_model_task_refs(mid)
    if refs > 0:
        raise HTTPException(
            409,
            f"模型 {mid} 仍被 {refs} 个任务引用，无法删除；可保留该模型，或先停用后再从模型清单移除",
        )
    if bool(row.get("enabled")) and db.enabled_model_count() <= 1:
        raise HTTPException(409, "至少保留一个启用模型，无法删除最后一个可用模型")
    db.delete_model_catalog(mid)
    audit(
        principal, "delete", "model", mid, "allowed",
        f"name={row.get('name') or mid}",
        ip=request.client.host if request.client else None,
    )
    return {"ok": True, "deleted": mid}


@router.get("/quota")
async def model_quota(principal: dict = Depends(current_principal)):
    usage = db.quota_usage(principal)
    sub = db.get_subscription(principal["user_id"])
    plan = db.get_plan(sub["plan_id"]) if sub else db.get_plan("free")
    limit = plan["quota_limit"] if plan else 0
    return {
        "used": usage["used"],
        "limit": limit,
        "unit": "次/月",
        "by_model": usage["by_model"],
    }