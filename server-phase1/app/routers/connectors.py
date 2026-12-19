"""连接器接口：列表、新增、修改、删除、测试连接与 MCP 工具清单。

普通连接器仍是「启用/禁用」开关；kind=mcp 的连接器对应一个远程 MCP server
（Streamable HTTP / SSE），支持连接测试与工具枚举，供 Agent 编排调用。

接口：
GET    /api/v1/connectors              本租户连接器列表
POST   /api/v1/connectors              新增连接器（含 MCP server）
PATCH  /api/v1/connectors/{id}         修改 status 或配置
DELETE /api/v1/connectors/{id}         删除连接器
GET    /api/v1/connectors/{id}/tools   连接 MCP 并列出工具
POST   /api/v1/connectors/{id}/test    测试 MCP 连接
"""
import json
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException

from .. import acl, config, db, wecom_plugin
from ..mcp_client import MCPError, fetch_mcp_tools
from ..security import current_principal

router = APIRouter(prefix="/api/v1/connectors", tags=["connectors"])

VALID_STATUS = {"enabled", "disabled"}
VALID_KIND = {"connector", "plugin", "mcp"}
VALID_TRANSPORT = {"stdio", "sse", "streamable_http"}


def _headers_from_config(config: Optional[dict]) -> dict:
    if not isinstance(config, dict):
        return {}
    headers = config.get("headers")
    if isinstance(headers, dict):
        return {str(k): str(v) for k, v in headers.items() if v is not None}
    return {}


@router.get("")
async def list_connectors(principal: dict = Depends(current_principal)):
    tenant_id = principal.get("tenant_id") or "repaceclaw"
    is_admin = acl.is_admin(principal)
    # 系统级连接器（New API / Casdoor / 数据授权单）仅管理员可见，非管理员一律不返回
    connectors = db.list_connectors(tenant_id, include_system=is_admin)
    # 内置「企业微信」插件入口：虚拟条目，不写共享 connectors 表，不存个人凭证；
    # connected/connection_status 按当前登录用户自己的连接实时返回。
    builtin = await wecom_plugin.builtin_connector_entry(tenant_id, principal["user_id"])
    return {"connectors": [builtin] + connectors}


@router.post("")
async def create_connector(body: dict, principal: dict = Depends(current_principal)):
    if not acl.is_admin(principal):
        raise HTTPException(403, "仅管理员可新增连接器")
    tenant_id = principal.get("tenant_id") or "repaceclaw"
    name = (body.get("name") or "").strip()
    if not name:
        raise HTTPException(400, "缺少 name")
    kind = (body.get("kind") or "connector").strip()
    if kind not in VALID_KIND:
        raise HTTPException(400, f"kind 只能是 {', '.join(sorted(VALID_KIND))}")
    transport = (body.get("transport") or "stdio").strip()
    if kind == "mcp" and transport not in VALID_TRANSPORT:
        raise HTTPException(400, f"transport 只能是 {', '.join(sorted(VALID_TRANSPORT))}")
    url = (body.get("url") or "").strip()
    if kind == "mcp" and not url:
        raise HTTPException(400, "MCP 连接器必须填写 url")
    config = body.get("config") or {}
    if not isinstance(config, dict):
        raise HTTPException(400, "config 必须是对象")

    connector_id = body.get("id") or f"c_{db.ulid().lower()}"
    if connector_id == wecom_plugin.BUILTIN_ID:
        raise HTTPException(400, "该 id 为内置企业微信插件保留，请更换连接器 id")
    connector = db.create_connector(
        connector_id=connector_id, tenant_id=tenant_id, name=name, kind=kind,
        status="enabled", version=(body.get("version") or "").strip(),
        desc=(body.get("desc") or "").strip(), transport=transport, url=url,
        config=json.dumps(config, ensure_ascii=False),
    )
    return {"connector": connector}


@router.patch("/{connector_id}")
async def patch_connector(connector_id: str, body: dict,
                          principal: dict = Depends(current_principal)):
    tenant_id = principal.get("tenant_id") or "repaceclaw"
    existing_any = db.get_connector_any_tenant(connector_id)
    if existing_any and int(existing_any.get("is_system") or 0) == 1 and not acl.is_admin(principal):
        raise HTTPException(403, "系统级连接器不可修改")
    if not acl.is_admin(principal):
        raise HTTPException(403, "仅管理员可修改连接器")
    if connector_id == wecom_plugin.BUILTIN_ID:
        raise HTTPException(400, "企业微信为内置插件，不支持在连接器中修改")
    existing = db.get_connector(connector_id, tenant_id)
    if not existing:
        raise HTTPException(404, "连接器不存在")

    fields: dict = {}
    if "status" in body:
        status = (body.get("status") or "").strip()
        if status not in VALID_STATUS:
            raise HTTPException(400, "status 只能是 enabled 或 disabled")
        fields["status"] = status
    if "name" in body and body["name"]:
        fields["name"] = str(body["name"]).strip()
    if "desc" in body:
        fields["desc"] = str(body.get("desc") or "").strip()
    if "version" in body:
        fields["version"] = str(body.get("version") or "").strip()
    if "transport" in body:
        fields["transport"] = str(body.get("transport") or "stdio").strip()
    if "url" in body:
        fields["url"] = str(body.get("url") or "").strip()
    if "config" in body:
        cfg = body.get("config") or {}
        if not isinstance(cfg, dict):
            raise HTTPException(400, "config 必须是对象")
        fields["config"] = json.dumps(cfg, ensure_ascii=False)

    if not fields:
        raise HTTPException(400, "没有需要更新的字段")
    db.update_connector(connector_id, tenant_id, **fields)
    return db.get_connector(connector_id, tenant_id)


@router.delete("/{connector_id}")
async def delete_connector(connector_id: str, principal: dict = Depends(current_principal)):
    tenant_id = principal.get("tenant_id") or "repaceclaw"
    existing_any = db.get_connector_any_tenant(connector_id)
    if existing_any and int(existing_any.get("is_system") or 0) == 1:
        if not acl.is_admin(principal):
            raise HTTPException(403, "系统级连接器不可修改")
        raise HTTPException(400, "系统级连接器不可删除，仅允许管理员修改配置")
    if not acl.is_admin(principal):
        raise HTTPException(403, "仅管理员可删除连接器")
    if connector_id == wecom_plugin.BUILTIN_ID:
        raise HTTPException(400, "企业微信为内置插件，不支持删除；请使用断开连接接口")
    existing = db.get_connector(connector_id, tenant_id)
    if not existing:
        raise HTTPException(404, "连接器不存在")
    db.delete_connector(connector_id, tenant_id)
    return {"ok": True, "message": f"连接器「{existing['name']}」已删除"}


def _require_mcp(connector: dict) -> None:
    if connector.get("kind") != "mcp":
        raise HTTPException(400, "该连接器不是 MCP 类型")
    if not (connector.get("url") or "").strip():
        raise HTTPException(400, "该 MCP 连接器缺少 url")


@router.get("/{connector_id}/tools")
async def connector_tools(connector_id: str, principal: dict = Depends(current_principal),
                          include_schema: bool = False):
    tenant_id = principal.get("tenant_id") or "repaceclaw"
    if connector_id == wecom_plugin.BUILTIN_ID:
        status = await wecom_plugin.get_status(tenant_id, principal["user_id"])
        tools = wecom_plugin.list_tools()
        if include_schema:
            out = [{
                "name": t["name"], "method": t["method"], "service": t["service"],
                "module_label": t["module_label"], "description": t["description"],
                "inputSchema": t["inputSchema"],
            } for t in tools]
        else:
            out = wecom_plugin.list_tool_summaries()
        return {
            "connector_id": connector_id,
            "built_in": True,
            "plugin_id": wecom_plugin.PLUGIN_ID,
            "connected": status["connected"],
            "cli_version": status["cli_version"],
            "server_info": {
                "name": "内置企业微信插件",
                "version": status["cli_version"],
                "transport": "builtin_official_cli",
            },
            "tools": out,
            "total": len(out),
        }
    connector = db.get_connector(connector_id, tenant_id)
    if not connector:
        raise HTTPException(404, "连接器不存在")
    _require_mcp(connector)
    try:
        config = json.loads(connector.get("config") or "{}")
    except json.JSONDecodeError:
        config = {}
    headers = _headers_from_config(config)
    try:
        info, tools = await fetch_mcp_tools(connector["url"], headers)
    except MCPError as exc:
        raise HTTPException(502, f"MCP 连接或枚举工具失败：{exc}") from exc
    return {"connector_id": connector_id, "server_info": info, "tools": tools,
            "total": len(tools)}


@router.post("/{connector_id}/test")
async def test_connector(connector_id: str, principal: dict = Depends(current_principal)):
    tenant_id = principal.get("tenant_id") or "repaceclaw"
    if connector_id == wecom_plugin.BUILTIN_ID:
        res = await wecom_plugin.test_connection(tenant_id, principal["user_id"])
        return {
            "ok": bool(res.get("ok")),
            "connector_id": connector_id,
            "built_in": True,
            "plugin_id": wecom_plugin.PLUGIN_ID,
            "connected": bool(res.get("connected")),
            "message": res.get("message") or "",
            **({"tested_tool": res["tested_tool"]} if res.get("tested_tool") else {}),
        }
    connector = db.get_connector(connector_id, tenant_id)
    if not connector:
        raise HTTPException(404, "连接器不存在")
    _require_mcp(connector)
    try:
        config = json.loads(connector.get("config") or "{}")
    except json.JSONDecodeError:
        config = {}
    headers = _headers_from_config(config)
    try:
        info, tools = await fetch_mcp_tools(connector["url"], headers)
    except MCPError as exc:
        return {"ok": False, "error": str(exc), "connector_id": connector_id}
    return {"ok": True, "connector_id": connector_id, "server_info": info,
            "tool_count": len(tools)}
