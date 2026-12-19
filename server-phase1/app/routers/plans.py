"""套餐与订阅接口。

GET /api/v1/plans          套餐目录（免费版 / 标准版 / 企业版）
GET /api/v1/subscription   当前用户订阅信息（含用量额度）
"""
import time
from typing import Optional

from fastapi import APIRouter, Depends

from .. import db
from ..security import current_principal

router = APIRouter(prefix="/api/v1", tags=["plans"])

FREE_PLAN_ID = "free"


def _iso_after(days: int) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(time.time() + days * 86400))


@router.get("/plans")
async def list_plans(principal: dict = Depends(current_principal)):
    plans = db.list_plans()
    current = db.get_subscription(principal["user_id"])
    current_plan_id = current["plan_id"] if current else FREE_PLAN_ID
    return {"plans": plans, "current_plan_id": current_plan_id}


@router.get("/subscription")
async def get_subscription(principal: dict = Depends(current_principal)):
    sub = db.get_subscription(principal["user_id"])
    plan = db.get_plan(sub["plan_id"]) if sub else db.get_plan(FREE_PLAN_ID)
    quota = db.quota_usage(principal)
    limit = plan["quota_limit"] if plan else 0
    if sub:
        return {
            "plan_id": sub["plan_id"],
            "status": sub["status"],
            "renew_at": sub["renew_at"],
            "seats": sub["seats"],
            "used_seats": sub["used_seats"],
            "quota": {"used": quota["used"], "limit": limit},
        }
    # 无订阅记录时回落内置免费套餐
    return {
        "plan_id": FREE_PLAN_ID,
        "status": "active",
        "renew_at": _iso_after(30),
        "seats": 1,
        "used_seats": 1,
        "quota": {"used": quota["used"], "limit": limit},
    }
