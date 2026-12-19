"""移动端操控电脑（最小闭环）。

仅复用 PC 已建立到 /agent-channel 的出站 WebSocket（hub.call_tool），
不在 PC 开任何入站端口；设备离线直接 409 device_offline，不排队；
所有指令先 preview 生成二次确认单，confirm 才真正下发；结果不落盘文件内容。
"""
from __future__ import annotations

import json
import re
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from .. import db
from ..hub import hub
from ..rbac import ok
from ..security import current_principal

router = APIRouter(prefix="/api/v1/mobile", tags=["mobile-control"])
TZ = timezone(timedelta(hours=8))
CONFIRM_TTL_SECONDS = 120

# 白名单：手机只能触发以下受控动作；tool 必须是 PC channel.executor 已支持的工具
ACTIONS: dict[str, dict[str, Any]] = {
    "echo": {
        "title": "发送回显消息",
        "tool": "echo",
        "summary": "让电脑返回一条文本，用于连通性测试",
        "args": ["text"],
    },
    "system.info": {
        "title": "查看电脑基本信息",
        "tool": "shell.exec",
        "summary": "在电脑执行固定只读查询（echo/whoami 等白名单命令）",
        "args": ["command"],
    },
    "open_url": {
        "title": "在电脑打开网页",
        "tool": "browser.open",
        "summary": "在电脑端浏览器打开指定 http/https 网页",
        "args": ["url"],
    },
    "browser.screenshot": {
        "title": "截取电脑浏览器页面",
        "tool": "browser.screenshot",
        "summary": "让电脑截取当前浏览器页面并返回本机路径/大小（不向服务器传大文件）",
        "args": [],
    },
    "browser.text": {
        "title": "读取电脑浏览器页面文字",
        "tool": "browser.text",
        "summary": "读取电脑当前浏览器页面的可见文字",
        "args": [],
    },
}

# 命令级白名单：仅允许固定只读命令或明确的 echo，禁止管道/重定向/拼接
COMMAND_RE = re.compile(
    r"^\s*(?:whoami|hostname|ver|date|time|dir(?:\s+[A-Za-z0-9_.\\/-]+)?|"
    r"echo\s+[A-Za-z0-9_\u4e00-\u9fa5 .:-]{1,80}|python\s+--version|node\s+--version)\s*$",
    re.IGNORECASE,
)


def _now() -> datetime:
    return datetime.now(TZ)


def _iso(dt: datetime) -> str:
    return dt.isoformat(timespec="seconds")


def _client_ip(request: Request) -> Optional[str]:
    return request.client.host if request.client else None


def _audit(principal: dict, request: Request, action: str, device_id: Optional[str],
           result: str, detail: str) -> None:
    db.log_audit(principal["user_id"], principal.get("dept_id"), "mobile_" + action,
                 "device", device_id, result, detail,
                 tenant_id=principal.get("tenant_id"), ip=_client_ip(request))


def _owned_devices(principal: dict) -> list[dict]:
    rows = []
    for d in db.list_devices(principal["user_id"]):
        rows.append({
            "device_id": d["device_id"],
            "display_name": d.get("display_name") or d["device_id"][:8],
            "kind": d.get("kind"),
            "os": d.get("os"),
            "platform": d.get("platform"),
            "last_seen_at": d.get("last_seen_at"),
            "status": hub.status_of(d["device_id"]),
        })
    rows.sort(key=lambda x: (x["status"] != "online", x["display_name"]))
    return rows


def _pick_device(principal: dict, device_id: Optional[str]) -> dict:
    if device_id:
        dev = db.get_device(device_id)
        if not dev:
            raise HTTPException(404, "设备不存在")
        if dev.get("owner_id") != principal["user_id"]:
            raise HTTPException(403, "无权操作其他用户的设备")
        if hub.status_of(device_id) != "online":
            raise HTTPException(409, {"code": "device_offline", "message": "电脑不在线"})
        return dev
    devices = _owned_devices(principal)
    online = [d for d in devices if d["status"] == "online"]
    if not online:
        if devices:
            raise HTTPException(409, {"code": "device_offline", "message": "电脑不在线"})
        raise HTTPException(404, "还没有登记过电脑设备")
    dev = db.get_device(online[0]["device_id"])
    assert dev is not None
    return dev


def _validate_action(action: str, args: dict) -> tuple[str, dict, str]:
    spec = ACTIONS.get(action)
    if not spec:
        raise HTTPException(400, f"不支持的指令白名单动作：{action}")
    if not isinstance(args, dict):
        raise HTTPException(400, "args 必须是对象")
    tool = spec["tool"]
    tool_args: dict[str, Any] = {}
    summary = spec["title"]
    if action == "echo":
        text = str(args.get("text") or "").strip()
        if not text or len(text) > 200:
            raise HTTPException(400, "text 必填且不超过 200 字")
        tool_args = {"text": text}
        summary = f"让电脑回显：{text}"
    elif action == "system.info":
        command = str(args.get("command") or "whoami").strip()
        if not COMMAND_RE.match(command):
            raise HTTPException(400, "命令不在白名单内（只允许 whoami/hostname/ver/date/time/dir/echo/python --version/node --version）")
        tool_args = {"command": command}
        summary = f"在电脑执行只读命令：{command}"
    elif action == "open_url":
        url = str(args.get("url") or "").strip()
        if not re.match(r"^https?://[^\s<>\"']+$", url, re.I):
            raise HTTPException(400, "url 必须是 http/https 地址")
        tool_args = {"url": url}
        summary = f"在电脑浏览器打开：{url}"
    else:
        tool_args = {}
    return tool, tool_args, summary


class PreviewIn(BaseModel):
    device_id: Optional[str] = None
    action: str
    args: dict = {}


@router.get("/capabilities")
async def capabilities(principal: dict = Depends(current_principal)):
    return ok({
        "actions": [
            {"action": k, "title": v["title"], "summary": v["summary"],
             "args": v["args"], "tool": v["tool"]}
            for k, v in ACTIONS.items()
        ],
        "devices": _owned_devices(principal),
        "offline_policy": "设备离线直接返回 409 device_offline，不排队、不补发",
        "confirmation": "所有指令先 preview 生成确认单，confirm 后才下发",
    })


@router.post("/commands/preview")
async def preview_command(body: PreviewIn, request: Request,
                          principal: dict = Depends(current_principal)):
    dev = _pick_device(principal, body.device_id)
    tool, tool_args, summary = _validate_action(body.action, body.args or {})
    now = _now()
    cid = "mc_" + uuid.uuid4().hex[:16]
    token = "cf_" + secrets.token_urlsafe(18)
    expires = now + timedelta(seconds=CONFIRM_TTL_SECONDS)
    with db.conn() as c:
        c.execute(
            "INSERT INTO mobile_commands(id, owner_user_id, device_id, action, args, tool, tool_args,"
            " summary, status, confirm_token, created_at, expires_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (cid, principal["user_id"], dev["device_id"], body.action,
             json.dumps(body.args or {}, ensure_ascii=False), tool,
             json.dumps(tool_args, ensure_ascii=False), summary,
             "awaiting_confirm", token, _iso(now), _iso(expires)),
        )
    _audit(principal, request, "preview", dev["device_id"], "allowed",
           f"command={cid}; action={body.action}; status=awaiting_confirm")
    return ok({
        "command_id": cid,
        "confirm_token": token,
        "device": {"device_id": dev["device_id"],
                   "display_name": dev.get("display_name") or dev["device_id"][:8],
                   "status": hub.status_of(dev["device_id"])},
        "action": body.action,
        "tool": tool,
        "summary": summary,
        "requires_confirmation": True,
        "expires_at": _iso(expires),
        "notice": "确认后才会通过电脑现有出站连接下发；设备离线不会排队",
    })


@router.post("/commands/{command_id}/confirm")
async def confirm_command(command_id: str, request: Request,
                          principal: dict = Depends(current_principal)):
    with db.conn() as c:
        row = c.execute("SELECT * FROM mobile_commands WHERE id=?", (command_id,)).fetchone()
    if not row:
        raise HTTPException(404, "指令不存在")
    cmd = dict(row)
    if cmd["owner_user_id"] != principal["user_id"]:
        _audit(principal, request, "confirm", cmd.get("device_id"), "denied", "owner_mismatch")
        raise HTTPException(403, "无权操作其他用户的指令")
    if cmd["status"] != "awaiting_confirm":
        raise HTTPException(400, f"指令状态不可确认：{cmd['status']}")
    exp = datetime.fromisoformat(cmd["expires_at"])
    if exp < _now():
        with db.conn() as c:
            c.execute("UPDATE mobile_commands SET status='expired', completed_at=? WHERE id=?",
                      (_iso(_now()), command_id))
        _audit(principal, request, "confirm", cmd.get("device_id"), "denied", "confirm_expired")
        raise HTTPException(400, "确认已过期，请重新发起")
    dev = db.get_device(cmd["device_id"])
    if not dev or dev.get("owner_id") != principal["user_id"]:
        raise HTTPException(403, "无权操作其他用户的设备")
    if hub.status_of(cmd["device_id"]) != "online":
        with db.conn() as c:
            c.execute("UPDATE mobile_commands SET status='offline', completed_at=?, error=? WHERE id=?",
                      (_iso(_now()), "device_offline", command_id))
        _audit(principal, request, "confirm", cmd["device_id"], "denied", "device_offline")
        raise HTTPException(409, {"code": "device_offline", "message": "电脑不在线"})
    with db.conn() as c:
        c.execute("UPDATE mobile_commands SET status='dispatched', dispatched_at=? WHERE id=?",
                  (_iso(_now()), command_id))
    try:
        result = await hub.call_tool(
            cmd["device_id"], cmd["tool"],
            json.loads(cmd["tool_args"] or "{}"),
            timeout=20,
        )
    except Exception as exc:
        err_text = f"{type(exc).__name__}: {exc}"[:300]
        with db.conn() as c:
            c.execute("UPDATE mobile_commands SET status='failed', completed_at=?, error=? WHERE id=?",
                      (_iso(_now()), err_text, command_id))
        _audit(principal, request, "execute", cmd["device_id"], "denied",
               f"command={command_id}; action={cmd['action']}; error={err_text}")
        raise HTTPException(504, {"code": "device_call_failed", "message": f"电脑执行失败：{err_text}"})
    status = "completed" if result.get("status") == "ok" else "failed"
    result_json = json.dumps(result, ensure_ascii=False)[:8000]
    with db.conn() as c:
        c.execute(
            "UPDATE mobile_commands SET status=?, completed_at=?, result=?, error=? WHERE id=?",
            (status, _iso(_now()), result_json,
             None if status == "completed" else str(result.get("data", {}).get("error") or "tool_failed")[:300],
             command_id),
        )
    _audit(principal, request, "execute", cmd["device_id"], "allowed",
           f"command={command_id}; action={cmd['action']}; status={status}")
    return ok({
        "command_id": command_id,
        "status": status,
        "device_id": cmd["device_id"],
        "action": cmd["action"],
        "result": result,
    })


@router.get("/commands/{command_id}")
async def get_command(command_id: str, principal: dict = Depends(current_principal)):
    with db.conn() as c:
        row = c.execute("SELECT * FROM mobile_commands WHERE id=?", (command_id,)).fetchone()
    if not row:
        raise HTTPException(404, "指令不存在")
    cmd = dict(row)
    if cmd["owner_user_id"] != principal["user_id"]:
        raise HTTPException(403, "无权查看其他用户的指令")
    result = None
    if cmd.get("result"):
        try: result = json.loads(cmd["result"])
        except Exception: result = cmd["result"]
    return ok({**{k: cmd[k] for k in (
        "id", "device_id", "action", "summary", "status", "created_at", "dispatched_at",
        "completed_at", "expires_at", "error") if k in cmd}, "result": result})


@router.get("/commands")
async def list_commands(limit: int = 20, principal: dict = Depends(current_principal)):
    limit = max(1, min(50, limit))
    with db.conn() as c:
        rows = c.execute(
            "SELECT id, device_id, action, summary, status, created_at, completed_at, error"
            " FROM mobile_commands WHERE owner_user_id=? ORDER BY created_at DESC LIMIT ?",
            (principal["user_id"], limit),
        ).fetchall()
    return ok({"items": [dict(r) for r in rows], "total": len(rows)})


@router.post("/commands/{command_id}/cancel")
async def cancel_command(command_id: str, principal: dict = Depends(current_principal)):
    with db.conn() as c:
        row = c.execute("SELECT * FROM mobile_commands WHERE id=?", (command_id,)).fetchone()
    if not row:
        raise HTTPException(404, "指令不存在")
    cmd = dict(row)
    if cmd["owner_user_id"] != principal["user_id"]:
        raise HTTPException(403, "无权操作其他用户的指令")
    if cmd["status"] == "awaiting_confirm":
        with db.conn() as c:
            c.execute("UPDATE mobile_commands SET status='canceled', completed_at=? WHERE id=?",
                      (_iso(_now()), command_id))
    return ok({"command_id": command_id, "status": "canceled"})