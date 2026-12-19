"""会话接口：创建、列表、详情、更新、归档（父子会话，最多两级）。"""
import json
import uuid
from typing import Optional, Union

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from .. import acl, db, session_access, session_files, session_lineage, wecom_plugin
from ..security import current_principal

router = APIRouter(prefix="/api/v1/sessions", tags=["sessions"])

# 内置系统会话「随手问」：固定 id，不可删除/改名/移动/挂父
CASUAL_ID = db.CASUAL_SESSION_ID


def _system_deny(message: str) -> None:
    raise HTTPException(403, detail={"code": "system_session", "message": message})


class SessionIn(BaseModel):
    title: Optional[str] = None
    parent_id: Optional[str] = None
    workspace_id: Optional[str] = None
    device_id: Optional[str] = None
    status: Optional[str] = None
    plugin_ids: Optional[list[str]] = None


class SessionPatch(BaseModel):
    title: Optional[str] = None
    status: Optional[str] = None
    # 兼容 true/false 与旧调用 1/0：true/1 = 置顶，false/0 = 取消置顶
    pinned: Optional[Union[bool, int]] = None
    # true = 归档（自动清除 pinned），false = 取消归档回到进行中
    archived: Optional[bool] = None
    # 仅显式 true 时才连带归档子会话；默认 false：子会话保持原状态并脱离父级
    cascade_children: Optional[bool] = None
    # 显式传 null 表示提升为主会话（脱离父目录）
    parent_id: Optional[str] = None
    # 当前会话选中的内置插件（如 ["wecom"]）；传 [] 或 null 清空
    plugin_ids: Optional[list[str]] = None


def _validate_status(status: Optional[str]) -> None:
    if status is not None and status not in db.VALID_SESSION_STATUS:
        raise HTTPException(400, "status 只能是 active / running / done / archived")


def _validate_list_status(status: Optional[str]) -> None:
    if status is not None and status not in {"all", "active", "archived", "running", "done"}:
        raise HTTPException(400, "status 只能是 all / active / archived / running / done")


def _attach_agent(session: dict) -> dict:
    """补 agent_id / agent_name（agent_id 已随会话列落库）。"""
    agent_id = session.get("agent_id") or "default"
    agent = db.get_agent(agent_id)
    session["agent_id"] = agent_id
    session["agent_name"] = agent["name"] if agent else ""
    return session


def _session_view(session: dict) -> dict:
    """统一会话输出：pinned/archived 始终为 bool，归档语义沿用 status='archived'。

    父子层级字段来自服务端持久化的 sessions.parent_id 与实时统计，不由前端推断：
    parent_id / parent_session_id、parent_title、children_count、depth（主会话 0，子会话 1）。
    """
    session = dict(session)
    session["title"] = (session.get("title") or "").strip() or "新会话"
    session["title_manual"] = bool(session.get("title_manual") or 0)
    session["title_source"] = (
        "manual" if session["title_manual"] else ("inherited" if session.get("parent_id") else "auto")
    )
    session["pinned"] = bool(session.get("pinned") or 0)
    session["archived"] = session.get("status") == "archived"
    session["plugin_ids"] = wecom_plugin.parse_plugin_ids(session.get("plugin_ids"))
    meta = session_lineage.lineage_meta(session)
    session["parent_id"] = meta["parent_id"]
    session["parent_session_id"] = meta["parent_session_id"]
    session["parent_title"] = meta["parent_title"]
    session["children_count"] = meta["children_count"]
    session["depth"] = meta["depth"]
    return _attach_agent(session)


def _validate_parent(principal: dict, parent_id: Optional[str], *,
                     child: Optional[dict] = None,
                     child_id: Optional[str] = None) -> None:
    try:
        session_lineage.validate_parent(principal, parent_id, child=child, child_id=child_id)
    except session_lineage.SessionLineageError as exc:
        raise HTTPException(exc.status_code, exc.message)


@router.post("", status_code=201)
async def create_session(body: SessionIn, principal: dict = Depends(current_principal)):
    title = (body.title or "").strip() or "新会话"
    status = body.status or "active"
    _validate_status(status)
    if body.parent_id == CASUAL_ID:
        _system_deny("随手问是系统会话，不能作为父会话/主会话")
    _validate_parent(principal, body.parent_id)
    try:
        plugin_ids = wecom_plugin.normalize_plugin_ids(body.plugin_ids) if body.plugin_ids is not None else []
    except ValueError as exc:
        raise HTTPException(400, str(exc))

    session_id = "s_" + uuid.uuid4().hex[:20]
    try:
        session = db.create_session(
            session_id=session_id,
            title=title,
            tenant_id=principal.get("tenant_id") or db.DEFAULT_TENANT,
            parent_id=body.parent_id,
            workspace_id=body.workspace_id,
            device_id=body.device_id,
            status=status,
            owner_dept_id=principal.get("dept_id") or db.ROOT_DEPT_ID,
            owner_user_id=principal["user_id"],
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    if plugin_ids:
        db.update_session(session_id, plugin_ids=json.dumps(plugin_ids, ensure_ascii=False))
        session = db.get_session(session_id)
    return _session_view(session)


@router.get("")
async def list_sessions(status: Optional[str] = None,
                        include_archived: bool = False,
                        parent: Optional[str] = None,
                        parent_id: Optional[str] = None,
                        updated_since: Optional[str] = None,
                        viewer_session_id: Optional[str] = None,
                        request: Request = None,
                        principal: dict = Depends(current_principal)):
    _validate_list_status(status)
    if parent is not None and parent_id is not None and parent != parent_id:
        raise HTTPException(400, "parent 与 parent_id 不一致")
    effective_parent = parent_id if parent_id is not None else parent
    list_status = status
    if status == "all":
        list_status = None
        include_archived = True
    sessions = db.list_sessions(principal=principal, status=list_status, parent_id=effective_parent,
                                updated_since=updated_since, include_archived=include_archived)
    viewer_id = session_access.viewer_id_from_request(request, viewer_session_id)
    if viewer_id:
        # 可见性由 parent_id 推导：子会话只看自己；主会话看自己 + 直属子会话（只读）
        visible = session_access.visible_sessions_from_viewer(principal, viewer_id)
        allowed = {s["id"] for s in visible}
        sessions = [s for s in sessions if s["id"] in allowed]
        out = []
        for s in sessions:
            view = _session_view(s)
            read_only = s["id"] != viewer_id
            view["access"] = "read_only" if read_only else "owner"
            view["read_only"] = read_only
            out.append(view)
        return {"sessions": out}
    return {"sessions": [_session_view(s) for s in sessions]}


@router.get("/{session_id}")
async def get_session(session_id: str, viewer_session_id: Optional[str] = None,
                      request: Request = None,
                      principal: dict = Depends(current_principal)):
    session = db.get_session(session_id)
    if not session:
        raise HTTPException(404, "会话不存在")
    acl.enforce_read(principal, session, "session")
    viewer = session_access.viewer_id_from_request(request, viewer_session_id)
    mode = session_access.enforce_visibility(principal, session, viewer, write=False)
    out = _session_view(session)
    if viewer:
        out["access"] = mode
        out["read_only"] = mode == "read_only"
    return out


@router.get("/{session_id}/state")
async def session_state(session_id: str, viewer_session_id: Optional[str] = None,
                        request: Request = None,
                        principal: dict = Depends(current_principal)):
    """轻量生成状态查询：单条 SQL，供客户端 3 秒轮询判定「另一端在生成」。"""
    row = db.get_session_state(session_id)
    if not row:
        raise HTTPException(404, "会话不存在")
    acl.enforce_read(principal, row, "session")
    viewer = session_access.viewer_id_from_request(request, viewer_session_id)
    mode = session_access.enforce_visibility(principal, row, viewer, write=False)
    meta = session_lineage.lineage_meta(row)
    return {
        "title": (row.get("title") or "").strip() or "新会话",
        "title_manual": bool(row.get("title_manual") or 0),
        "title_source": (
            "manual" if (row.get("title_manual") or 0) else ("inherited" if row.get("parent_id") else "auto")
        ),
        "status": row["status"],
        "pinned": bool(row.get("pinned") or 0),
        "archived": row.get("status") == "archived",
        "generation_owner": row.get("generation_owner"),
        "generation_started_at": row.get("generation_started_at"),
        "last_message_id": row.get("last_message_id"),
        "message_count": row.get("message_count"),
        "parent_id": meta["parent_id"],
        "parent_session_id": meta["parent_session_id"],
        "parent_title": meta["parent_title"],
        "children_count": meta["children_count"],
        "depth": meta["depth"],
        "access": mode if viewer else "owner",
        "read_only": bool(viewer and mode == "read_only"),
    }


@router.patch("/{session_id}")
async def patch_session(session_id: str, body: SessionPatch,
                        viewer_session_id: Optional[str] = None,
                        request: Request = None,
                        principal: dict = Depends(current_principal)):
    session = db.get_session(session_id)
    if not session:
        raise HTTPException(404, "会话不存在")
    acl.enforce_read(principal, session, "session")
    viewer = session_access.viewer_id_from_request(request, viewer_session_id)
    session_access.enforce_visibility(principal, session, viewer, write=True)

    # 系统会话「随手问」：禁止改名/改置顶/改父（移动）/归档删除
    if session.get("is_system"):
        if body.title is not None:
            _system_deny("随手问是系统会话，不能改名")
        if body.pinned is not None:
            _system_deny("随手问是系统会话，不能更改置顶")
        if "parent_id" in body.model_fields_set:
            _system_deny("随手问是系统会话，不能移动或改变父会话")
        if body.status is not None or body.archived is not None:
            _system_deny("随手问是系统会话，不能归档或删除")

    if body.status is not None:
        _validate_status(body.status)
    if body.archived is not None and body.status is not None:
        if (body.status == "archived") != bool(body.archived):
            raise HTTPException(400, "archived 与 status 冲突")

    pinned_value: Optional[int] = None
    if body.pinned is not None:
        if isinstance(body.pinned, bool):
            pinned_value = 1 if body.pinned else 0
        elif body.pinned in (0, 1):
            pinned_value = int(body.pinned)
        else:
            raise HTTPException(400, "pinned 只能是 true / false（或 0 / 1）")

    fields: dict = {}
    title_changed = False
    if body.title is not None:
        title = body.title.strip()
        if not title:
            raise HTTPException(400, "标题不能为空")
        if len(title) > 200:
            raise HTTPException(400, "标题不能超过 200 个字符")
        title_changed = title != (session.get("title") or "")
        fields["title"] = title
        fields["title_manual"] = 1
    if "parent_id" in body.model_fields_set:
        _validate_parent(principal, body.parent_id, child=session, child_id=session_id)
        fields["parent_id"] = body.parent_id  # None 即提升为主会话
    if "plugin_ids" in body.model_fields_set:
        try:
            plugin_ids = wecom_plugin.normalize_plugin_ids(body.plugin_ids)
        except ValueError as exc:
            raise HTTPException(400, str(exc))
        fields["plugin_ids"] = json.dumps(plugin_ids, ensure_ascii=False) if plugin_ids else None

    archiving = body.archived is True or body.status == "archived"
    if archiving:
        # 归档当前会话：默认绝不级联归档子会话（避免子会话“自己变成已归档”），
        # 活跃子会话提升为独立主会话；只有显式 cascade_children=true 才连带归档。
        if pinned_value is not None:
            fields["pinned"] = 0
        if fields:
            db.update_session(session_id, **fields)
        cascade = bool(body.cascade_children)
        result = db.archive_session(session_id, cascade_children=cascade)
        updated = _session_view(db.get_session(session_id))
        updated.update(result)
        db.log_audit(
            principal.get("user_id"), principal.get("dept_id"), "archive",
            "session", session_id, "allowed",
            f"cascade_children={cascade} archived_children={result['archived_children']} "
            f"detached_children={result['detached_children']}",
        )
        return updated

    # 子会话独立恢复：若父会话已归档，允许恢复并自动提升为独立主会话（parent_id=NULL），
    # 不再用 409 把子会话卡在归档状态；也避免产生“父已归档、子仍活跃”的假层级。
    restoring = session.get("status") == "archived" and (
        body.archived is False or (body.status is not None and body.status != "archived")
    )
    restored_detached = False
    if restoring and session.get("parent_id") and "parent_id" not in fields:
        parent = db.get_session(session.get("parent_id"))
        if parent and parent.get("status") == "archived":
            fields["parent_id"] = None
            restored_detached = True

    if pinned_value is not None:
        if session.get("status") == "archived" and pinned_value == 1 and body.archived is not False:
            raise HTTPException(400, "已归档会话不能置顶，请先取消归档")
        fields["pinned"] = pinned_value
    if body.status is not None:
        fields["status"] = body.status
    elif body.archived is False and session.get("status") == "archived":
        fields["status"] = "active"
    db.update_session(session_id, **fields)
    if title_changed:
        # 父会话改名：未手动改名的子会话跟随；手动改过名的子会话保持自己的标题
        propagated = db.propagate_title_to_children(session_id, fields["title"])
        db.log_audit(
            principal.get("user_id"), principal.get("dept_id"), "rename",
            "session", session_id, "allowed",
            f"title={fields['title'][:120]} propagated_children={propagated}",
        )
    if restoring:
        db.log_audit(
            principal.get("user_id"), principal.get("dept_id"), "unarchive",
            "session", session_id, "allowed",
            f"detached_from_archived_parent={restored_detached}",
        )
    return _session_view(db.get_session(session_id))


class SessionTitleIn(BaseModel):
    title: str


async def _rename_session_alias(session_id: str, body: SessionTitleIn,
                                 viewer_session_id: Optional[str] = None,
                                 request: Request = None,
                                 principal: dict = Depends(current_principal)):
    """兼容 PATCH /{id}/title 与 POST/PATCH /{id}/rename，统一复用 PATCH /{id} 的校验与落库。"""
    return await patch_session(session_id, SessionPatch(title=body.title),
                               viewer_session_id=viewer_session_id,
                               request=request, principal=principal)


@router.patch("/{session_id}/title")
async def rename_session_title(session_id: str, body: SessionTitleIn,
                               viewer_session_id: Optional[str] = None,
                               request: Request = None,
                               principal: dict = Depends(current_principal)):
    return await _rename_session_alias(session_id, body, viewer_session_id, request, principal)


@router.post("/{session_id}/rename")
async def rename_session_post(session_id: str, body: SessionTitleIn,
                              viewer_session_id: Optional[str] = None,
                              request: Request = None,
                              principal: dict = Depends(current_principal)):
    return await _rename_session_alias(session_id, body, viewer_session_id, request, principal)


@router.patch("/{session_id}/rename")
async def rename_session_patch(session_id: str, body: SessionTitleIn,
                               viewer_session_id: Optional[str] = None,
                               request: Request = None,
                               principal: dict = Depends(current_principal)):
    return await _rename_session_alias(session_id, body, viewer_session_id, request, principal)


@router.delete("/{session_id}")
async def archive_session(session_id: str, cascade_children: bool = False,
                          viewer_session_id: Optional[str] = None,
                          request: Request = None,
                          principal: dict = Depends(current_principal)):
    session = db.get_session(session_id)
    if not session:
        raise HTTPException(404, "会话不存在")
    acl.enforce_read(principal, session, "session")
    viewer = session_access.viewer_id_from_request(request, viewer_session_id)
    session_access.enforce_visibility(principal, session, viewer, write=True)
    if session.get("is_system"):
        _system_deny("随手问是系统会话，不能删除")
    result = db.archive_session(session_id, cascade_children=bool(cascade_children))
    updated = _session_view(db.get_session(session_id))
    updated.update(result)
    db.log_audit(
        principal.get("user_id"), principal.get("dept_id"), "archive",
        "session", session_id, "allowed",
        f"via=delete cascade_children={bool(cascade_children)} "
        f"archived_children={result['archived_children']} detached_children={result['detached_children']}",
    )
    return updated


# ---------------- 会话文件关联 ----------------

class BindFilesIn(BaseModel):
    data_ids: list[str]


def _require_session_for_files(session_id: str, principal: dict,
                               viewer_session_id: Optional[str] = None,
                               *, write: bool = False) -> dict:
    session = db.get_session(session_id)
    if not session:
        raise HTTPException(404, "会话不存在")
    acl.enforce_read(principal, session, "session")
    session_access.enforce_visibility(principal, session, viewer_session_id, write=write)
    return session


@router.post("/{session_id}/files")
async def bind_session_files(session_id: str, body: BindFilesIn,
                             viewer_session_id: Optional[str] = None, request: Request = None,
                             principal: dict = Depends(current_principal)):
    viewer = session_access.viewer_id_from_request(request, viewer_session_id)
    _require_session_for_files(session_id, principal, viewer, write=True)
    files = session_files.bind_files_to_session(principal, session_id, body.data_ids)
    return {"session_id": session_id, "files": files}


@router.get("/{session_id}/files")
async def get_session_files(
    session_id: str,
    limit: Optional[int] = None,
    sort: str = "recent",
    viewer_session_id: Optional[str] = None,
    request: Request = None,
    principal: dict = Depends(current_principal),
):
    viewer = session_access.viewer_id_from_request(request, viewer_session_id)
    _require_session_for_files(session_id, principal, viewer, write=False)
    if limit is not None and not (1 <= limit <= 200):
        raise HTTPException(400, "limit 必须是 1 到 200 之间的整数")
    try:
        files, total = session_files.list_session_files_page(session_id, limit=limit, sort=sort)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    return {
        "session_id": session_id,
        "files": files,
        "total": total,
        "limit": limit,
        "sort": (sort or "recent").strip().lower(),
    }


@router.delete("/{session_id}/files/{data_id}")
async def unbind_session_file(session_id: str, data_id: str,
                              viewer_session_id: Optional[str] = None, request: Request = None,
                              principal: dict = Depends(current_principal)):
    viewer = session_access.viewer_id_from_request(request, viewer_session_id)
    _require_session_for_files(session_id, principal, viewer, write=True)
    if not session_files.unbind_file_from_session(session_id, data_id):
        raise HTTPException(404, "该会话未绑定此文件")
    return {"ok": True}
