"""任务接口：创建、查询、SSE 事件流、审批、中止。"""
import asyncio
import json
import uuid
from typing import Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from .. import acl, config, db, executor, session_access, session_files, wecom_plugin
from ..device_context import DeviceSelectionError, resolve_selected_device
from ..reasoning import validate_reasoning_effort
from ..hub import hub
from ..security import current_principal

router = APIRouter(prefix="/api/v1/tasks", tags=["tasks"])

_running: dict[str, asyncio.Task] = {}


class TaskIn(BaseModel):
    instruction: str
    session_id: Optional[str] = None
    # 所属会话的父会话（只读校验用）：子会话任务自动继承；显式传入必须与 session.parent_id 一致
    parent_session_id: Optional[str] = None
    parent_id: Optional[str] = None
    # 可选：发起任务的当前会话。主会话可向自己的子会话下发任务；子会话反向操作父会话 403。
    viewer_session_id: Optional[str] = None
    device_id: Optional[str] = None
    model: Optional[str] = None
    file_ids: Optional[list[str]] = Field(
        default=None,
        description="任务要使用的文件（data 对象）id 列表；有 session_id 时绑定到该会话，无会话时仅本次任务使用",
    )
    reasoning_effort: Optional[str] = Field(
        default=None,
        description="推理强度，可选值：low、medium、high；未传时保持模型默认行为",
        json_schema_extra={"enum": ["low", "medium", "high"]},
    )
    plugin_ids: Optional[list[str]] = Field(
        default=None,
        description="本次任务启用的内置插件列表（当前支持 wecom）；未传时继承会话已选插件",
    )


class ApproveIn(BaseModel):
    decision: str          # allow | deny
    approval_id: Optional[str] = None


@router.post("")
async def create_task(body: TaskIn, principal: dict = Depends(current_principal)):
    if not body.instruction.strip():
        raise HTTPException(400, "指令不能为空")
    try:
        reasoning_effort = validate_reasoning_effort(body.reasoning_effort)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    model = body.model
    if model is not None:
        model = model.strip() or None
    allowed_models = db.enabled_model_ids()
    if model and allowed_models and model not in allowed_models:
        raise HTTPException(400, f"不支持的模型；允许值：{', '.join(allowed_models)}")
    # 缺省落默认模型（优先启用目录中的默认模型）
    if not model:
        model = db.default_model_id() or config.LLM_MODEL or (config.LLM_MODELS[0] if config.LLM_MODELS else None)
    # 会话归属校验：显式传入的 session_id 必须存在且当前主体可读
    sess = None
    if body.session_id:
        sess = db.get_session(body.session_id)
        if not sess:
            raise HTTPException(404, "会话不存在")
        acl.enforce_read(principal, sess, "session")
        if body.viewer_session_id:
            # 主会话 -> 自己的子会话下发任务：允许（只读约束的显式例外）；子会话 -> 父会话：403
            session_access.enforce_visibility(
                principal, sess, body.viewer_session_id, write=False,
                allow_parent_to_child_task=True,
            )
    # 子会话不能向父会话下发任务：session 是主会话，却把某个子会话当作 parent 传入时明确 403
    if sess is not None and not sess.get("parent_id") and body.parent_session_id:
        maybe_child = db.get_session(body.parent_session_id)
        if maybe_child and maybe_child.get("parent_id") == sess.get("id"):
            raise HTTPException(403, {
                "code": "child_cannot_dispatch_to_parent",
                "message": "子会话不能向父会话下发任务，只允许主会话向自己的子会话下发任务",
            })
    # 父子会话关系校验：任务不能脱离会话伪造父会话；显式 parent 必须与所属会话持久化 parent_id 一致
    if (body.parent_id is not None and body.parent_session_id is not None
            and body.parent_id != body.parent_session_id):
        raise HTTPException(400, "parent_id 与 parent_session_id 不一致")
    requested_parent = (body.parent_session_id if body.parent_session_id is not None
                        else body.parent_id)
    if requested_parent is not None:
        if sess is None:
            raise HTTPException(400, "指定 parent_session_id/parent_id 时必须同时提供 session_id")
        if requested_parent != (sess.get("parent_id") or None):
            raise HTTPException(400, "parent_session_id 必须等于所属会话的 parent_id")
    effective_parent_session_id = (sess.get("parent_id") if sess else None) or None
    # 内置插件选择：请求显式传入则归一化并写回会话；否则继承会话已选插件
    try:
        requested_plugins = (wecom_plugin.normalize_plugin_ids(body.plugin_ids)
                             if body.plugin_ids is not None else None)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    if sess is not None and body.plugin_ids is not None:
        db.update_session(sess["id"],
                          plugin_ids=json.dumps(requested_plugins, ensure_ascii=False)
                          if requested_plugins else None)
        effective_plugins = requested_plugins or []
    elif sess is not None:
        effective_plugins = wecom_plugin.parse_plugin_ids(sess.get("plugin_ids"))
    else:
        effective_plugins = requested_plugins or []
    # 设备校验：device_id 必须存在、属于当前用户/同租户或管理员，且在线；
    # 离线/无权限时直接返回中文提示（含可选在线设备与纯对话模式建议），不创建假执行任务。
    if body.device_id:
        try:
            resolve_selected_device(principal, body.device_id, action="create_task")
        except DeviceSelectionError as exc:
            raise HTTPException(exc.status_code, exc.message)
    # 会话文件绑定/校验：任何失败（404/403/409）都在创建任务之前返回，不产生假任务。
    task_file_ids: list[str] = []
    if body.session_id:
        if body.file_ids:
            session_files.bind_files_to_session(principal, body.session_id, body.file_ids)
        task_file_ids = session_files.dedupe_ids(body.file_ids)
    elif body.file_ids:
        task_file_ids = session_files.validate_task_files_without_session(principal, body.file_ids)
    task_id = "t_" + uuid.uuid4().hex[:20]
    session_id = body.session_id or "default"
    db.create_task(
        task_id, session_id, body.device_id, body.instruction.strip(),
        owner_dept_id=principal.get("dept_id") or db.ROOT_DEPT_ID,
        owner_user_id=principal["user_id"], model=model,
        reasoning_effort=reasoning_effort,
        file_ids=task_file_ids or None,
        plugin_ids=effective_plugins or None,
        parent_session_id=effective_parent_session_id,
    )
    t = asyncio.create_task(executor.run_task(task_id))
    _running[task_id] = t
    t.add_done_callback(lambda _: _running.pop(task_id, None))
    return {"task_id": task_id, "session_id": session_id, "status": "submitted",
            "parent_session_id": effective_parent_session_id,
            "parent_id": effective_parent_session_id,
            "reasoning_effort": reasoning_effort, "file_ids": task_file_ids,
            "plugin_ids": effective_plugins}


@router.get("/{task_id}")
async def get_task(task_id: str, principal: dict = Depends(current_principal)):
    task = db.get_task(task_id)
    if not task:
        raise HTTPException(404, "任务不存在")
    acl.enforce_read(principal, task, "task")
    return task


@router.get("/{task_id}/events")
async def task_events(
    task_id: str,
    request: Request,
    last_event_id: Optional[str] = Header(default=None),
    principal: dict = Depends(current_principal),
):
    # 与 GET /api/v1/tasks/{task_id} 同口径：任务不存在 404，无权限 403（进入 SSE 前完成）
    task = db.get_task(task_id)
    if not task:
        raise HTTPException(404, "任务不存在")
    acl.enforce_read(principal, task, "task")

    start_seq = 0
    if last_event_id:
        try:
            start_seq = int(last_event_id)
        except ValueError:
            start_seq = 0

    async def gen():
        q = hub.subscribe(task_id)
        sent = start_seq
        try:
            for ev in db.get_events(task_id, after_seq=start_seq):
                sent = max(sent, ev["seq"])
                yield _fmt(ev)

            while True:
                if await request.is_disconnected():
                    break
                try:
                    ev = await asyncio.wait_for(q.get(), timeout=15)
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                if ev["seq"] <= sent:
                    continue
                sent = ev["seq"]
                yield _fmt(ev)
                if ev["type"] == "done":
                    break
        finally:
            hub.unsubscribe(task_id, q)

    return StreamingResponse(gen(), media_type="text/event-stream", headers={
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
        "Connection": "keep-alive",
    })


def _fmt(ev: dict) -> str:
    return (
        f"id: {ev['seq']}\n"
        f"event: {ev['type']}\n"
        f"data: {json.dumps(ev['payload'], ensure_ascii=False)}\n\n"
    )


@router.post("/{task_id}/approve")
async def approve(task_id: str, body: ApproveIn, principal: dict = Depends(current_principal)):
    if body.decision not in ("allow", "deny"):
        raise HTTPException(400, "decision 只能是 allow 或 deny")
    if not body.approval_id:
        raise HTTPException(400, "缺少 approval_id")
    # 任务读取校验：不存在 404，无权限 403（并写审计）
    task = db.get_task(task_id)
    if not task:
        raise HTTPException(404, "任务不存在")
    acl.enforce_read(principal, task, "task", action="approve")
    approval = db.get_approval(body.approval_id)
    if not approval:
        raise HTTPException(404, "审批记录不存在")
    if approval.get("task_id") != task_id:
        db.log_audit(
            principal.get("user_id"), principal.get("dept_id"), "approve",
            "task", task_id, "denied", f"approval {body.approval_id} 不属于该任务",
        )
        raise HTTPException(404, "审批记录不属于该任务")
    result = db.decide_approval(body.approval_id, body.decision)
    if not result:
        raise HTTPException(404, "审批记录不存在")
    db.log_audit(
        principal.get("user_id"), principal.get("dept_id"), "approve",
        "task", task_id, "allowed", f"approval={body.approval_id} decision={body.decision}",
    )
    hub.emit(task_id, "approval_result", {"approval_id": body.approval_id, "decision": body.decision})
    return result


@router.post("/{task_id}/cancel")
async def cancel(task_id: str, principal: dict = Depends(current_principal)):
    task = db.get_task(task_id)
    if not task:
        raise HTTPException(404, "任务不存在")
    acl.enforce_read(principal, task, "task", action="cancel")
    t = _running.get(task_id)
    if t and not t.done():
        t.cancel()
    db.update_task(task_id, status="canceled", ended_at=db.now_iso())
    db.log_audit(
        principal.get("user_id"), principal.get("dept_id"), "cancel",
        "task", task_id, "allowed", "任务取消",
    )
    task = db.get_task(task_id)
    sid = (task or {}).get("session_id")
    if sid:
        # 条件更新：仅 running→done，绝不覆盖用户已归档/已结束的状态
        db.set_session_status_if(sid, "running", "done")
    hub.emit(task_id, "done", {"status": "canceled", "ended_at": db.now_iso()})
    return {"task_id": task_id, "status": "canceled",
            "session_id": (task or {}).get("session_id"),
            "parent_session_id": (task or {}).get("parent_session_id"),
            "parent_id": (task or {}).get("parent_session_id")}


@router.get("")
async def list_tasks(session_id: Optional[str] = None,
                     device_id: Optional[str] = None,
                     parent_session_id: Optional[str] = None,
                     parent_id: Optional[str] = None,
                     limit: int = 50,
                     principal: dict = Depends(current_principal)):
    if parent_id is not None and parent_session_id is not None and parent_id != parent_session_id:
        raise HTTPException(400, "parent_id 与 parent_session_id 不一致")
    effective_parent = parent_session_id if parent_session_id is not None else parent_id
    tasks, total = db.list_tasks(
        principal=principal, session_id=session_id, device_id=device_id,
        parent_session_id=effective_parent, limit=limit,
    )
    return {"tasks": tasks, "total": total}
