"""内置插件 API：企业微信账号级连接（非登录本应用）。"""
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse

from .. import config, wecom_plugin
from ..security import current_principal

router = APIRouter(prefix="/api/v1/plugins", tags=["plugins"])


def _tenant(principal: dict) -> str:
    return principal.get("tenant_id") or config.DEFAULT_TENANT


@router.get("/wecom/status")
async def wecom_status(principal: dict = Depends(current_principal)):
    return await wecom_plugin.get_status(_tenant(principal), principal["user_id"])


@router.get("/wecom/tools")
async def wecom_tools(principal: dict = Depends(current_principal)):
    status = await wecom_plugin.get_status(_tenant(principal), principal["user_id"])
    return {
        "plugin_id": wecom_plugin.PLUGIN_ID,
        "name": wecom_plugin.PLUGIN_NAME,
        "built_in": True,
        "connected": status["connected"],
        "cli_version": status["cli_version"],
        "total": len(wecom_plugin.list_tools()),
        "modules": status["capabilities"]["modules"],
        "tools": wecom_plugin.list_tool_summaries(),
    }


@router.post("/wecom/connect")
async def wecom_connect(principal: dict = Depends(current_principal)):
    try:
        return await wecom_plugin.start_connect(_tenant(principal), principal["user_id"])
    except RuntimeError as exc:
        raise HTTPException(503, str(exc))
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@router.get("/wecom/connect/{auth_id}")
async def wecom_connect_status(auth_id: str, principal: dict = Depends(current_principal)):
    view = await wecom_plugin.get_auth_session(_tenant(principal), principal["user_id"], auth_id)
    if not view:
        raise HTTPException(404, "企业微信授权会话不存在")
    return view


@router.get("/wecom/connect/{auth_id}/qrcode")
async def wecom_connect_qrcode(auth_id: str, principal: dict = Depends(current_principal)):
    path = wecom_plugin.get_qr_path(_tenant(principal), principal["user_id"], auth_id)
    if not path:
        raise HTTPException(404, "企业微信授权二维码不存在或已过期")
    return FileResponse(str(path), media_type="image/png", headers={
        "Cache-Control": "no-store",
        "Pragma": "no-cache",
    })


@router.post("/wecom/connect/{auth_id}/cancel")
async def wecom_connect_cancel(auth_id: str, principal: dict = Depends(current_principal)):
    view = await wecom_plugin.cancel_auth_session(_tenant(principal), principal["user_id"], auth_id)
    if not view:
        raise HTTPException(404, "企业微信授权会话不存在")
    return view


@router.post("/wecom/test")
async def wecom_test(principal: dict = Depends(current_principal)):
    return await wecom_plugin.test_connection(_tenant(principal), principal["user_id"])


@router.delete("/wecom/connection")
async def wecom_disconnect(principal: dict = Depends(current_principal)):
    return await wecom_plugin.disconnect(_tenant(principal), principal["user_id"])


@router.post("/wecom/disconnect")
async def wecom_disconnect_alias(principal: dict = Depends(current_principal)):
    return await wecom_plugin.disconnect(_tenant(principal), principal["user_id"])