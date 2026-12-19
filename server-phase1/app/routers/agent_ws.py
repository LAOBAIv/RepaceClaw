"""PC 客户端长连接通道。

协议（JSON）：
  下行 server → pc : {"type":"tool_call","msg_id","tool","args","timeout_ms"}
  上行 pc → server : {"type":"heartbeat"}
                     {"type":"tool_result","msg_id","status","data","elapsed_ms"}
"""
import base64
import json

from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect

from .. import artifact_service, db
from ..hub import hub
from ..security import verify_device_token

router = APIRouter(tags=["agent-channel"])


@router.websocket("/agent-channel")
async def agent_channel(ws: WebSocket, token: str = ""):
    """Legacy native PC channel (query token kept for backward compatibility).

    The Phase 1 v2 protocol lives on `/agent-channel-v2` and forbids query tokens.
    """
    try:
        payload = verify_device_token(token)
    except Exception:
        await ws.close(code=4401, reason="invalid token")
        return

    device_id = payload["sub"]
    # 设备令牌 subject 必须与设备登记 owner 一致，且设备已登记
    device = db.get_device(device_id)
    if not device:
        await ws.close(code=4404, reason="device not registered")
        return
    if device.get("owner_id") != payload.get("owner"):
        await ws.close(code=4403, reason="device owner mismatch")
        return
    await ws.accept()
    await hub.connect(device_id, ws)

    try:
        await ws.send_json({
            "type": "registered",
            "device_id": device_id,
            "heartbeat_interval": 15,
            "server_time": db.now_iso(),
        })
        while True:
            raw = await ws.receive_text()
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                continue

            mtype = msg.get("type")
            if mtype == "heartbeat":
                hub.touch(device_id)
                db.touch_device(device_id)
                await hub.send_json(device_id, {"type": "heartbeat_ack", "ts": db.now_iso()})
            elif mtype == "tool_result":
                # 只接受当前连接所属设备对「下发给该设备」的 msg_id 的结果
                hub.resolve_tool_result(msg.get("msg_id", ""), {
                    "status": msg.get("status", "ok"),
                    "data": msg.get("data"),
                    "elapsed_ms": msg.get("elapsed_ms"),
                }, device_id=device_id)
            elif mtype == "artifact_stream_chunk":
                # 产物透传分片（base64）；仅接受当前连接设备对已开启 stream 的分片
                stream_id = str(msg.get("stream_id") or "")
                try:
                    seq = int(msg.get("seq") or 0)
                except (TypeError, ValueError):
                    seq = 0
                try:
                    raw = base64.b64decode(msg.get("data") or "", validate=True)
                except Exception:
                    raw = b""
                    await hub.feed_artifact_error(device_id, stream_id, "invalid_chunk",
                                                  "设备返回了无法解码的 base64 分片")
                    continue
                await hub.feed_artifact_chunk(device_id, stream_id, seq, raw, bool(msg.get("eof")))
            elif mtype == "artifact_stream_error":
                await hub.feed_artifact_error(
                    device_id,
                    str(msg.get("stream_id") or ""),
                    str(msg.get("code") or "device_stream_error"),
                    str(msg.get("message") or "设备读取产物失败"),
                )
            elif mtype == "artifact_register":
                # 设备侧登记产物元数据索引（不传内容）；设备令牌主体必须与登记 owner 一致
                owner = device.get("owner_id")
                session = db.get_session(str(msg.get("session_id") or ""))
                try:
                    if not session:
                        raise HTTPException(404, {"code": "session_not_found", "message": "会话不存在"})
                    if session.get("owner_user_id") != owner and owner != "admin":
                        raise HTTPException(403, {"code": "session_owner_mismatch", "message": "会话不属于该设备用户"})
                    db.touch_device(device_id)
                    row = artifact_service.register_artifact(
                        session=session,
                        device=device,
                        owner_user_id=owner,
                        filename=str(msg.get("filename") or ""),
                        sha256=str(msg.get("sha256") or ""),
                        size=msg.get("size"),
                        version=msg.get("version") or 1,
                        data_id=msg.get("data_id"),
                        mime=msg.get("mime"),
                        tenant_id=session.get("tenant_id"),
                        owner_dept_id=session.get("owner_dept_id"),
                    )
                    await hub.send_json(device_id, {
                        "type": "artifact_register_ack",
                        "ok": True,
                        "data_id": row["data_id"],
                        "version": row["version"],
                        "artifact": artifact_service.artifact_payload(row),
                    })
                except HTTPException as exc:
                    detail = exc.detail if isinstance(exc.detail, dict) else {"code": "http_error", "message": str(exc.detail)}
                    await hub.send_json(device_id, {
                        "type": "artifact_register_ack",
                        "ok": False,
                        "error": {"code": detail.get("code", "http_error"), "message": detail.get("message", "")},
                    })
                except Exception as exc:
                    await hub.send_json(device_id, {
                        "type": "artifact_register_ack",
                        "ok": False,
                        "error": {"code": "register_failed", "message": f"{type(exc).__name__}: {exc}"[:200]},
                    })
            elif mtype == "log":
                # 设备侧主动上报的日志，暂时只落库到控制台
                print(f"[device:{device_id}] {msg.get('message')}")
    except WebSocketDisconnect:
        pass
    finally:
        hub.disconnect(device_id, ws)
