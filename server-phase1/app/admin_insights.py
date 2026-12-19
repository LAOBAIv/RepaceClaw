"""管理员工作台、数据资产台账与 AI 助理的受控查询层。

设计约束：
- 所有查询都是固定模板 + 参数绑定，绝不接受自然语言拼 SQL；
- 自然语言只映射到白名单意图，读查询复用既有 admin/db 数据口径；
- 写操作只生成待确认提案，确认后仅调用既有 admin 用户管理语义并写 audit_log。
"""
from __future__ import annotations

import csv
import io
import json
import re
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from . import db
from .hub import hub

TZ = timezone(timedelta(hours=8))
PROPOSAL_TTL_SECONDS = 600


def _now() -> datetime:
    return datetime.now(TZ)


def _iso(dt: datetime) -> str:
    return dt.isoformat(timespec="seconds")


def _parse_dt(value: Any) -> Optional[datetime]:
    if not value:
        return None
    s = str(value).strip()
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=TZ)
    return dt.astimezone(TZ)


def human_bytes(n: Any) -> str:
    size = float(n or 0)
    units = ["B", "KB", "MB", "GB", "TB"]
    i = 0
    while size >= 1024 and i < len(units) - 1:
        size /= 1024.0
        i += 1
    if i == 0:
        return f"{int(size)} B"
    return f"{size:.1f} {units[i]}"


def _public_user_row(u: dict) -> dict:
    return {
        "user_id": u.get("user_id"),
        "display_name": u.get("display_name") or u.get("user_id"),
        "role": u.get("role"),
        "status": u.get("status"),
        "tenant_id": u.get("tenant_id"),
        "tenant_name": u.get("tenant_name"),
        "created_at": u.get("created_at"),
        "last_login_at": u.get("last_login_at"),
        "must_change_pwd": int(u.get("must_change_pwd") or 0),
    }


def _inactive_reason(u: dict) -> str:
    no_login = not u.get("last_login_at")
    must_change = int(u.get("must_change_pwd") or 0) == 1
    if no_login and must_change:
        return "从未登录且待首次改密"
    if no_login:
        return "从未登录"
    if must_change:
        return "待首次改密"
    return "已激活"


def _all_live_users() -> list[dict]:
    rows = db.admin_list_users()
    return [r for r in rows if not r.get("deleted_at")]


def _inactive_users(created_from: Optional[str] = None,
                    created_to: Optional[str] = None) -> list[dict]:
    out = []
    for u in _all_live_users():
        if u.get("status") != "active":
            continue
        reason = _inactive_reason(u)
        if reason == "已激活":
            continue
        created = (u.get("created_at") or "")[:10]
        if created_from and (not created or created < created_from):
            continue
        if created_to and (not created or created > created_to):
            continue
        row = _public_user_row(u)
        row["reason"] = reason
        out.append(row)
    out.sort(key=lambda r: r.get("created_at") or "")
    return out


def _devices_overview() -> list[dict]:
    with db.conn() as c:
        rows = c.execute(
            "SELECT d.*, u.display_name AS owner_name"
            " FROM devices d LEFT JOIN users u ON u.user_id=d.owner_id"
            " ORDER BY d.last_seen_at DESC"
        ).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        status = hub.status_of(d["device_id"])
        out.append({
            "device_id": d["device_id"],
            "display_name": d.get("display_name") or d["device_id"][:8],
            "owner_id": d.get("owner_id"),
            "owner_name": d.get("owner_name") or d.get("owner_id"),
            "kind": d.get("kind"),
            "os": d.get("os"),
            "platform": d.get("platform"),
            "last_seen_at": d.get("last_seen_at"),
            "status": status,
        })
    return out


def _data_summary_and_top() -> dict:
    with db.conn() as c:
        row = c.execute(
            "SELECT COUNT(*) AS total, COALESCE(SUM(size_bytes),0) AS bytes"
            " FROM data_objects WHERE deleted_at IS NULL"
        ).fetchone()
        owners = c.execute(
            "SELECT d.owner_user_id, COALESCE(NULLIF(u.display_name,''), d.owner_user_id) AS owner_name,"
            " COUNT(*) AS file_count, COALESCE(SUM(d.size_bytes),0) AS bytes"
            " FROM data_objects d LEFT JOIN users u ON u.user_id=d.owner_user_id"
            " WHERE d.deleted_at IS NULL"
            " GROUP BY d.owner_user_id, owner_name"
            " ORDER BY bytes DESC, file_count DESC LIMIT 8"
        ).fetchall()
    top = []
    for r in owners:
        d = dict(r)
        top.append({**d, "bytes": int(d.get("bytes") or 0), "bytes_human": human_bytes(d.get("bytes"))})
    return {
        "total": int(row["total"] or 0),
        "bytes": int(row["bytes"] or 0),
        "bytes_human": human_bytes(row["bytes"]),
        "top_owners": top,
    }


def list_data_assets(q: Optional[str] = None, kind: Optional[str] = None,
                     visibility: Optional[str] = None, owner: Optional[str] = None,
                     sort: str = "created_desc", page: int = 1, size: int = 20) -> dict:
    page = max(1, int(page or 1))
    size = max(1, min(100, int(size or 20)))
    where = ["d.deleted_at IS NULL"]
    params: list[Any] = []
    if q and q.strip():
        like = f"%{q.strip()}%"
        where.append("(d.title LIKE ? OR d.filename LIKE ? OR d.tags LIKE ? OR d.owner_user_id LIKE ? OR u.display_name LIKE ?)")
        params.extend([like, like, like, like, like])
    if kind:
        where.append("d.kind=?"); params.append(kind)
    if visibility:
        where.append("d.visibility=?"); params.append(visibility)
    if owner:
        where.append("d.owner_user_id=?"); params.append(owner)
    order_map = {
        "created_desc": "d.created_at DESC",
        "created_asc": "d.created_at ASC",
        "size_desc": "d.size_bytes DESC, d.created_at DESC",
        "size_asc": "d.size_bytes ASC, d.created_at DESC",
        "title_asc": "d.title ASC",
    }
    order = order_map.get(sort or "created_desc", order_map["created_desc"])
    where_sql = " WHERE " + " AND ".join(where)
    base_from = (" FROM data_objects d LEFT JOIN users u ON u.user_id=d.owner_user_id"
                 " LEFT JOIN tenants t ON t.id=d.tenant_id")
    with db.conn() as c:
        agg = c.execute(
            "SELECT COUNT(*) AS total, COALESCE(SUM(d.size_bytes),0) AS bytes" + base_from + where_sql,
            params,
        ).fetchone()
        rows = c.execute(
            "SELECT d.id, d.title, d.filename, d.kind, d.visibility, d.size_bytes, d.mime,"
            " d.tags, d.sha256, d.owner_user_id, COALESCE(NULLIF(u.display_name,''), d.owner_user_id) AS owner_name,"
            " d.tenant_id, COALESCE(t.name, d.tenant_id) AS tenant_name, d.created_at, d.updated_at"
            + base_from + where_sql + f" ORDER BY {order} LIMIT ? OFFSET ?",
            (*params, size, (page - 1) * size),
        ).fetchall()
    items = []
    for r in rows:
        d = dict(r)
        d["size_bytes"] = int(d.get("size_bytes") or 0)
        d["size_human"] = human_bytes(d["size_bytes"])
        items.append(d)
    summary = _data_summary_and_top()
    filtered_bytes = int(agg["bytes"] or 0)
    return {
        "total": int(agg["total"] or 0),
        "page": page,
        "size": size,
        "items": items,
        "summary": {
            "filtered_total": int(agg["total"] or 0),
            "filtered_bytes": filtered_bytes,
            "filtered_bytes_human": human_bytes(filtered_bytes),
            "total": summary["total"],
            "total_bytes": summary["bytes"],
            "total_bytes_human": summary["bytes_human"],
            "top_owners": summary["top_owners"],
        },
        "filters": {"q": q or "", "kind": kind or "", "visibility": visibility or "",
                    "owner": owner or "", "sort": sort or "created_desc"},
    }


def workbench() -> dict:
    now = _now()
    today = now.strftime("%Y-%m-%d")
    since7 = _iso(now - timedelta(days=7))
    since24 = _iso(now - timedelta(hours=24))
    users = _all_live_users()
    inactive = _inactive_users()
    disabled = [u for u in users if u.get("status") == "disabled"]
    devices = _devices_overview()
    offline = [d for d in devices if d.get("status") != "online"]
    data_sum = _data_summary_and_top()
    with db.conn() as c:
        failed_tasks = [dict(r) for r in c.execute(
            "SELECT task_id, instruction, status, owner_user_id, device_id, created_at"
            " FROM tasks WHERE status IN ('failed','timeout','error') AND created_at >= ?"
            " ORDER BY created_at DESC LIMIT 8", (since7,)
        ).fetchall()]
        tasks_today = c.execute(
            "SELECT COUNT(*) n FROM tasks WHERE substr(created_at,1,10)=?", (today,)
        ).fetchone()["n"]
        tasks_week = c.execute(
            "SELECT COUNT(*) n FROM tasks WHERE created_at >= ?", (since7,)
        ).fetchone()["n"]
        sessions_total = c.execute("SELECT COUNT(*) n FROM sessions").fetchone()["n"]
        skills_row = c.execute(
            "SELECT COUNT(*) total, COALESCE(SUM(CASE WHEN enabled=1 THEN 1 ELSE 0 END),0) enabled FROM skills"
        ).fetchone()
        connectors_row = c.execute(
            "SELECT COUNT(*) total, COALESCE(SUM(CASE WHEN is_system=1 THEN 1 ELSE 0 END),0) system_count FROM connectors"
        ).fetchone()
        denied_24h = c.execute(
            "SELECT COUNT(*) n FROM audit_log WHERE result='denied' AND ts >= ?", (since24,)
        ).fetchone()["n"]
        failed_7d = c.execute(
            "SELECT COUNT(*) n FROM tasks WHERE status IN ('failed','timeout','error') AND created_at >= ?",
            (since7,),
        ).fetchone()["n"]
        total_users = len(users)
        active_users = len([u for u in users if u.get("status") == "active"])
        online_devices = len([d for d in devices if d.get("status") == "online"])

    todos: list[dict] = [
        {
            "key": "inactive_users",
            "title": "未激活用户",
            "count": len(inactive),
            "severity": "warn" if inactive else "ok",
            "description": "已创建但从未登录，或仍处于首次改密状态的启用账号",
            "items": [
                {"id": u["user_id"], "label": u["display_name"],
                 "sub": f"{u['reason']} · {u.get('created_at') or '无创建时间'}"}
                for u in inactive[:3]
            ],
            "action": {"label": "查看未激活用户", "to": "/admin/users?inactive=1"},
        },
        {
            "key": "disabled_users",
            "title": "已停用账号",
            "count": len(disabled),
            "severity": "info" if disabled else "ok",
            "description": "已停用账号无法登录，原 token 已吊销",
            "items": [
                {"id": u["user_id"], "label": u["display_name"], "sub": f"角色 {u.get('role') or '-'}"}
                for u in disabled[:3]
            ],
            "action": {"label": "查看已停用账号", "to": "/admin/users?status=disabled"},
        },
        {
            "key": "offline_devices",
            "title": "离线设备",
            "count": len(offline),
            "severity": "warn" if offline else "ok",
            "description": "当前未通过 agent-channel 在线的桌面底座，离线时无法下发任务",
            "items": [
                {"id": d["device_id"], "label": d["display_name"],
                 "sub": f"{d.get('owner_name') or d.get('owner_id') or '-'} · {d.get('last_seen_at') or '从未上线'}"}
                for d in offline[:3]
            ],
            "action": {"label": "查看设备与任务", "to": "/admin/devices"},
        },
        {
            "key": "failed_tasks",
            "title": "近 7 天失败任务",
            "count": int(failed_7d or 0),
            "severity": "danger" if failed_7d else "ok",
            "description": "失败 / 超时的任务，建议点开任务详情查看事件",
            "items": [
                {"id": t["task_id"], "label": (t.get("instruction") or t["task_id"])[:40],
                 "sub": f"{t.get('status')} · {t.get('created_at')}"}
                for t in failed_tasks[:3]
            ],
            "action": {"label": "查看设备与任务", "to": "/admin/devices"},
        },
        {
            "key": "storage_top",
            "title": "数据资产占用",
            "count": data_sum["total"],
            "severity": "info",
            "description": f"共 {data_sum['total']} 个数据资产，合计 {data_sum['bytes_human']}",
            "items": [
                {"id": o["owner_user_id"] or "-", "label": o["owner_name"],
                 "sub": f"{o['bytes_human']} · {o['file_count']} 个文件"}
                for o in data_sum["top_owners"][:3]
            ],
            "action": {"label": "查看数据资产", "to": "/admin/data?sort=size_desc"},
        },
        {
            "key": "audit_denied",
            "title": "近 24 小时被拒访问",
            "count": int(denied_24h or 0),
            "severity": "danger" if denied_24h >= 20 else ("info" if denied_24h else "ok"),
            "description": "权限校验返回 denied 的审计记录，连续高值需排查越权尝试",
            "items": [],
            "action": {"label": "查看拒绝记录", "to": "/admin/system/audit?result=denied"},
        },
    ]
    todos.sort(key=lambda x: (0 if x["count"] > 0 and x["severity"] != "ok" else 1, x["key"]))
    return {
        "generated_at": _iso(now),
        "today": today,
        "kpis": {
            "users_total": total_users,
            "users_active": active_users,
            "users_disabled": len(disabled),
            "inactive_users": len(inactive),
            "tenants_total": len(db.list_tenants()),
            "devices_total": len(devices),
            "devices_online": online_devices,
            "devices_offline": len(offline),
            "tasks_today": int(tasks_today or 0),
            "tasks_week": int(tasks_week or 0),
            "failed_tasks_week": int(failed_7d or 0),
            "data_assets_total": data_sum["total"],
            "data_assets_bytes": data_sum["bytes"],
            "data_assets_bytes_human": data_sum["bytes_human"],
            "sessions_total": int(sessions_total or 0),
            "skills_total": int(skills_row["total"] or 0),
            "skills_enabled": int(skills_row["enabled"] or 0),
            "connectors_total": int(connectors_row["total"] or 0),
            "connectors_system": int(connectors_row["system_count"] or 0),
            "audit_denied_24h": int(denied_24h or 0),
        },
        "todos": todos,
        "top_owners": data_sum["top_owners"][:5],
    }


# ---------------- AI 助理：自然语言 → 受控白名单 ----------------

_SUPPORTED = [
    "有哪些用户上周注册没激活",
    "谁占了最大空间",
    "现在有哪些离线设备",
    "把 <账号> 禁用",
    "导出未激活用户",
    "概览待办",
]


def _prev_week_range(now: datetime) -> tuple[str, str]:
    monday = (now - timedelta(days=now.weekday())).replace(hour=0, minute=0, second=0, microsecond=0)
    start = monday - timedelta(days=7)
    end = start + timedelta(days=6)
    return start.strftime("%Y-%m-%d"), end.strftime("%Y-%m-%d")


def _this_week_range(now: datetime) -> tuple[str, str]:
    monday = (now - timedelta(days=now.weekday())).replace(hour=0, minute=0, second=0, microsecond=0)
    end = monday + timedelta(days=6)
    return monday.strftime("%Y-%m-%d"), end.strftime("%Y-%m-%d")


def _extract_target(message: str, verbs: str) -> Optional[str]:
    text = message.strip().strip("。！!?？")
    pats = [
        rf"(?:把|给|将|对)?\s*(?:用户|账号)?\s*[「『\"']?([A-Za-z0-9_\-\u4e00-\u9fa5]+?)[」』\"']?\s*(?:{verbs})",
        rf"(?:{verbs})\s*(?:用户|账号)?\s*[「『\"']?([A-Za-z0-9_\-\u4e00-\u9fa5]+)[」』\"']?",
    ]
    for pat in pats:
        m = re.search(pat, text)
        if m:
            val = m.group(1).strip()
            val = re.sub(r"^(?:用户|账号)", "", val).strip()
            if val and val not in {"用户", "账号", "这个", "那个"}:
                return val
    return None


def _find_user(term: str) -> tuple[Optional[dict], list[dict]]:
    users = _all_live_users()
    exact = [u for u in users if u["user_id"] == term or (u.get("display_name") or "") == term]
    if exact:
        return exact[0], exact
    partial = [u for u in users if term in (u["user_id"] or "") or term in (u.get("display_name") or "")]
    if len(partial) == 1:
        return partial[0], partial
    return None, partial



def _activity_rows(limit: int = 50) -> list[dict]:
    rows = []
    for u in _all_live_users():
        rows.append({
            "user_id": u["user_id"],
            "display_name": u.get("display_name") or u["user_id"],
            "role": u.get("role"),
            "status": u.get("status"),
            "last_login_at": u.get("last_login_at"),
            "created_at": u.get("created_at"),
            "activity": _inactive_reason(u),
        })
    logged = [r for r in rows if r.get("last_login_at")]
    never = [r for r in rows if not r.get("last_login_at")]
    logged.sort(key=lambda r: r.get("last_login_at") or "", reverse=True)
    return (logged + never)[:limit]


def _lookup_term(msg: str) -> str:
    s = msg.strip().strip("。！!？?")
    s = re.sub(r"^(?:请|帮我|帮忙|查一下|查找|找一下|找|查询|搜索|查看)", "", s)
    s = re.sub(r"^(?:按用户名找|按账号找|按用户名|按账号|用户名|账号)", "", s)
    s = re.sub(r"(?:这个用户|用户|账号|的信息|信息|资料)", "", s)
    s = s.strip(" 的「」『』\"'")
    return s


def _create_bulk_proposal(principal: dict, action: str, users: list[dict],
                          summary: str, warning: str) -> dict:
    pid = "ap_" + secrets.token_hex(12)
    now = _now()
    expires = now + timedelta(seconds=PROPOSAL_TTL_SECONDS)
    ids = [u["user_id"] for u in users]
    names = [u.get("display_name") or u["user_id"] for u in users]
    payload = {"user_ids": ids, "names": names}
    with db.conn() as c:
        c.execute(
            "INSERT INTO admin_assistant_proposals(id, principal_id, action, target_id, target_name,"
            " payload, summary, status, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
            (pid, principal["user_id"], action, ids[0] if ids else "", f"{len(users)} 个用户",
             json.dumps(payload, ensure_ascii=False), summary, "pending", _iso(now), _iso(expires)),
        )
    endpoint = "disable" if action == "bulk_disable_users" else "enable"
    return {
        "id": pid,
        "action": action,
        "target_user_id": ids[0] if ids else "",
        "target_name": f"{len(users)} 个用户",
        "summary": summary,
        "warning": warning,
        "expires_at": _iso(expires),
        "maps_to": f"POST /api/v1/admin/users/{{id}}/{endpoint}（批量 {len(users)} 人，逐个调用既有 admin API）",
    }
def _create_proposal(principal: dict, action: str, target: dict, summary: str,
                     warning: str) -> dict:
    pid = "ap_" + secrets.token_hex(12)
    now = _now()
    expires = now + timedelta(seconds=PROPOSAL_TTL_SECONDS)
    payload = {"target_user_id": target["user_id"], "target_name": target.get("display_name") or target["user_id"]}
    with db.conn() as c:
        c.execute(
            "INSERT INTO admin_assistant_proposals(id, principal_id, action, target_id, target_name,"
            " payload, summary, status, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
            (pid, principal["user_id"], action, target["user_id"],
             target.get("display_name") or target["user_id"],
             json.dumps(payload, ensure_ascii=False), summary, "pending", _iso(now), _iso(expires)),
        )
    return {
        "id": pid,
        "action": action,
        "target_user_id": target["user_id"],
        "target_name": target.get("display_name") or target["user_id"],
        "summary": summary,
        "warning": warning,
        "expires_at": _iso(expires),
        "maps_to": f"POST /api/v1/admin/users/{target['user_id']}/disable" if action == "disable_user"
                   else f"POST /api/v1/admin/users/{target['user_id']}/enable",
    }


def query_assistant(principal: dict, message: str, is_admin_write: bool = True) -> dict:
    msg = (message or "").strip()
    if not msg:
        return {"kind": "unsupported", "intent": "empty", "title": "请输入指令",
                "answer": "请输入要查询或操作的内容，例如：有哪些用户上周注册没激活。",
                "columns": [], "rows": [], "total": 0, "actions": [],
                "examples": _SUPPORTED}
    now = _now()
    if "导出" in msg and any(k in msg for k in ("未激活", "未登录", "没激活", "没登录")):
        rows = _inactive_users()
        return {
            "kind": "result", "intent": "export_inactive_users",
            "title": "未激活用户（可导出 CSV）",
            "answer": f"当前未激活用户 {len(rows)} 人，可点击下方按钮下载 CSV。",
            "columns": [
                {"key": "user_id", "label": "账号"}, {"key": "display_name", "label": "姓名"},
                {"key": "tenant_name", "label": "企业"}, {"key": "role", "label": "角色"},
                {"key": "created_at", "label": "创建时间"}, {"key": "last_login_at", "label": "最近登录"},
                {"key": "reason", "label": "未激活原因"},
            ],
            "rows": rows, "total": len(rows),
            "export": {"report": "inactive_users", "format": "csv",
                       "filename": f"inactive_users_{now.strftime('%Y%m%d')}.csv",
                       "endpoint": "/api/v1/admin/assistant/export?report=inactive_users"},
            "actions": [{"label": "查看未激活用户", "to": "/admin/users?inactive=1"}],
        }
    if any(k in msg for k in ("周报", "简报", "工作汇报")):
        wb = workbench()
        k = wb["kpis"]
        week_inactive = _inactive_users(*_prev_week_range(now))
        activity = _activity_rows(5)
        rows = [
            {"metric": "用户总数", "value": k["users_total"], "detail": f"启用 {k['users_active']} / 禁用 {k['users_disabled']} / 未激活 {k['inactive_users']}"},
            {"metric": "上周注册未激活", "value": len(week_inactive), "detail": "、".join(r["user_id"] for r in week_inactive[:5]) or "无"},
            {"metric": "在线设备", "value": f"{k['devices_online']} / {k['devices_total']}", "detail": f"离线 {k['devices_offline']} 台"},
            {"metric": "今日任务", "value": k["tasks_today"], "detail": f"近 7 天失败 {k['failed_tasks_week']} 条"},
            {"metric": "数据资产", "value": f"{k['data_assets_total']} 个", "detail": f"占用 {k['data_assets_bytes_human']}"},
            {"metric": "近 24h 越权拦截", "value": k["audit_denied_24h"], "detail": "来自审计日志 result=denied"},
        ]
        answer = (f"本周平台周报：用户 {k['users_total']} 人（启用 {k['users_active']}、未激活 {k['inactive_users']}、禁用 {k['users_disabled']}），"
                  f"设备在线 {k['devices_online']}/{k['devices_total']}，今日任务 {k['tasks_today']}，近 7 天失败 {k['failed_tasks_week']}，"
                  f"数据资产 {k['data_assets_total']} 个（{k['data_assets_bytes_human']}），近 24h 越权拦截 {k['audit_denied_24h']} 次。")
        return {
            "kind": "result", "intent": "weekly_report", "title": f"平台周报（{now.strftime('%Y-%m-%d')}）",
            "answer": answer,
            "columns": [{"key": "metric", "label": "指标"}, {"key": "value", "label": "数值"}, {"key": "detail", "label": "说明"}],
            "rows": rows, "total": len(rows),
            "summary": {"recent_active": activity},
            "actions": [{"label": "查看未激活用户", "to": "/admin/users?inactive=1"},
                        {"label": "查看数据资产", "to": "/admin/data?sort=size_desc"}],
        }
    if "活跃度" in msg or "活跃用户" in msg or "最近登录" in msg:
        rows = _activity_rows(50)
        active_recent = [r for r in rows if r.get("last_login_at")]
        answer = (f"共 {len(rows)} 个启用/在册用户，其中 {len(active_recent)} 个有登录记录。"
                  if rows else "当前没有用户记录。")
        return {
            "kind": "result", "intent": "user_activity", "title": "用户活跃度（按最近登录倒序）",
            "answer": answer,
            "columns": [{"key": "user_id", "label": "账号"}, {"key": "display_name", "label": "姓名"},
                        {"key": "role", "label": "角色"}, {"key": "status", "label": "状态"},
                        {"key": "last_login_at", "label": "最近登录"}, {"key": "activity", "label": "活跃判定"}],
            "rows": rows, "total": len(rows),
            "actions": [{"label": "打开用户管理", "to": "/admin/users"}],
        }
    if any(k in msg for k in ("按用户名找", "按账号找", "找用户", "查用户", "查找用户")):
        term = _lookup_term(msg)
        if not term:
            return {"kind": "result", "intent": "lookup_need_term", "title": "请指定用户名",
                    "answer": "例如：按用户名找 dept_b", "columns": [], "rows": [], "total": 0,
                    "actions": [], "examples": ["按用户名找 dept_b", "找用户 admin"]}
        target, matches = _find_user(term)
        if not target:
            return {"kind": "result", "intent": "lookup_user_not_found", "title": "未找到匹配用户",
                    "answer": (f"未找到「{term}」。" if not matches else f"「{term}」匹配到 {len(matches)} 个用户，请写完整账号。"),
                    "columns": [{"key": "user_id", "label": "账号"}, {"key": "display_name", "label": "姓名"}],
                    "rows": matches[:5], "total": len(matches), "actions": []}
        row = _public_user_row(target)
        row["activity"] = _inactive_reason(target)
        return {
            "kind": "result", "intent": "lookup_user", "title": f"用户 {row['user_id']}",
            "answer": f"找到用户 {row['display_name']}（{row['user_id']}），角色 {row['role']}，状态 {row['status']}，最近登录 {row['last_login_at'] or '从未登录'}。",
            "columns": [{"key": "user_id", "label": "账号"}, {"key": "display_name", "label": "姓名"},
                        {"key": "tenant_name", "label": "企业"}, {"key": "role", "label": "角色"},
                        {"key": "status", "label": "状态"}, {"key": "last_login_at", "label": "最近登录"},
                        {"key": "activity", "label": "活跃判定"}],
            "rows": [row], "total": 1,
            "actions": [{"label": "查看用户详情", "to": f"/admin/users/{row['user_id']}"}],
        }
    if "批量" in msg and any(w in msg for w in ("禁用", "停用", "封禁", "启用", "解禁")):
        is_enable = any(w in msg for w in ("启用", "解禁"))
        is_disable = (not is_enable) and any(w in msg for w in ("禁用", "停用", "封禁"))
        if not is_admin_write:
            return {"kind": "unsupported", "intent": "permission_denied",
                    "title": "需要平台管理员权限",
                    "answer": "当前账号只有只读权限，不能发起批量启停操作。",
                    "columns": [], "rows": [], "total": 0, "actions": []}
        if is_disable:
            if "未激活" not in msg:
                return {"kind": "result", "intent": "bulk_need_scope", "title": "请指定批量范围",
                        "answer": "当前仅支持白名单批量范围「批量禁用未激活用户」，避免误伤正常账号。",
                        "columns": [], "rows": [], "total": 0,
                        "examples": ["批量禁用未激活用户"]}
            target_rows = [r for r in _inactive_users() if r["user_id"] != principal["user_id"]]
            action = "bulk_disable_users"
        else:
            target_rows = [r for r in _all_live_users() if r.get("status") == "disabled"]
            action = "bulk_enable_users"
        if not target_rows:
            return {"kind": "result", "intent": "bulk_noop", "title": "没有符合条件的账号",
                    "answer": "当前没有需要批量操作的账号。", "columns": [], "rows": [], "total": 0,
                    "actions": [{"label": "打开用户管理", "to": "/admin/users"}]}
        names = "、".join((u.get("display_name") or u["user_id"]) for u in target_rows[:5])
        verb = "停用" if is_disable else "启用"
        summary = f"批量{verb} {len(target_rows)} 个用户：{names}" + (" 等" if len(target_rows) > 5 else "")
        warning = ("确认后逐个停用并吊销全部登录 token。" if is_disable
                   else "确认后逐个恢复登录能力；若某企业席位已满会整体拒绝，避免部分成功。")
        proposal = _create_bulk_proposal(principal, action, target_rows, summary, warning)
        return {
            "kind": "proposal", "intent": "propose_" + action, "requires_confirmation": True,
            "title": f"批量{verb}待确认", "answer": summary + "。请核对后点击「确认执行」。",
            "columns": [{"key": "user_id", "label": "账号"}, {"key": "display_name", "label": "姓名"},
                        {"key": "role", "label": "角色"}, {"key": "status", "label": "当前状态"}],
            "rows": [_public_user_row(u) for u in target_rows], "total": len(target_rows),
            "proposal": proposal, "actions": [],
        }
    disable_words = "禁用|停用|封禁"
    enable_words = "启用|解禁|恢复"
    if "禁用" in msg or "停用" in msg or "封禁" in msg or "启用" in msg or "解禁" in msg:
        is_disable = any(w in msg for w in ("禁用", "停用", "封禁"))
        action = "disable_user" if is_disable else "enable_user"
        if not is_admin_write:
            return {"kind": "unsupported", "intent": "permission_denied",
                    "title": "需要平台管理员权限",
                    "answer": "当前账号只有只读权限，不能发起用户启停操作。",
                    "columns": [], "rows": [], "total": 0, "actions": []}
        term = _extract_target(msg, disable_words if is_disable else enable_words)
        if not term:
            return {"kind": "result", "intent": "action_need_target",
                    "title": "请指定要操作的账号",
                    "answer": "请写明账号或姓名，例如：把 dept_b 禁用。",
                    "columns": [], "rows": [], "total": 0, "actions": [],
                    "examples": ["把 dept_b 禁用", "把 <账号> 启用"]}
        target, matches = _find_user(term)
        if not target:
            return {"kind": "result", "intent": "action_user_not_found",
                    "title": "未找到唯一匹配的用户",
                    "answer": (f"未找到与「{term}」精确匹配的用户。" if not matches
                               else f"「{term}」匹配到 {len(matches)} 个用户，请用账号精确指定。"),
                    "columns": [{"key": "user_id", "label": "账号"}, {"key": "display_name", "label": "姓名"}],
                    "rows": matches[:5], "total": len(matches), "actions": []}
        if action == "disable_user":
            if target["user_id"] == principal["user_id"]:
                return {"kind": "result", "intent": "action_blocked", "title": "不能停用当前登录账号",
                        "answer": "不能停用当前登录账号，请换一个账号。", "columns": [], "rows": [], "total": 0,
                        "actions": []}
            if (target.get("role") == "platform_admin" and target.get("status") == "active"
                    and db.count_active_platform_admins(exclude_user_id=target["user_id"]) == 0):
                return {"kind": "result", "intent": "action_blocked", "title": "不能停用最后一个平台管理员",
                        "answer": "该账号是最后一个启用中的平台管理员，不能停用。", "columns": [], "rows": [],
                        "total": 0, "actions": []}
            if target.get("status") == "disabled":
                return {"kind": "result", "intent": "action_noop", "title": "用户已是停用状态",
                        "answer": f"{target.get('display_name') or target['user_id']}（{target['user_id']}）已经是停用状态。",
                        "columns": [], "rows": [], "total": 0,
                        "actions": [{"label": "查看用户", "to": f"/admin/users/{target['user_id']}"}]}
            summary = f"停用用户 {target.get('display_name') or target['user_id']}（{target['user_id']}）"
            warning = "确认后立即停用该账号并吊销其全部登录 token，该用户将无法继续使用平台。"
        else:
            if target.get("status") != "disabled":
                return {"kind": "result", "intent": "action_noop", "title": "用户当前不是停用状态",
                        "answer": f"{target.get('display_name') or target['user_id']}（{target['user_id']}）当前为启用状态。",
                        "columns": [], "rows": [], "total": 0,
                        "actions": [{"label": "查看用户", "to": f"/admin/users/{target['user_id']}"}]}
            summary = f"启用用户 {target.get('display_name') or target['user_id']}（{target['user_id']}）"
            warning = "确认后恢复该账号登录能力；若目标企业席位已满可能失败。"
        proposal = _create_proposal(principal, action, target, summary, warning)
        return {
            "kind": "proposal", "intent": "propose_" + action, "requires_confirmation": True,
            "title": "操作待确认", "answer": summary + "。请核对下方信息后点击「确认执行」。",
            "columns": [{"key": "user_id", "label": "账号"}, {"key": "display_name", "label": "姓名"},
                        {"key": "role", "label": "角色"}, {"key": "status", "label": "当前状态"}],
            "rows": [_public_user_row(target)], "total": 1, "proposal": proposal, "actions": [],
        }
    if any(k in msg for k in ("未激活", "没激活", "未登录", "没登录", "待激活")) or ("注册" in msg and "没" in msg):
        created_from = created_to = None
        window_label = "全部"
        if "上周" in msg:
            created_from, created_to = _prev_week_range(now)
            window_label = f"上周（{created_from} ~ {created_to}）"
        elif "本周" in msg:
            created_from, created_to = _this_week_range(now)
            window_label = f"本周（{created_from} ~ {created_to}）"
        elif "最近7天" in msg or "近7天" in msg:
            created_from = (now - timedelta(days=7)).strftime("%Y-%m-%d")
            created_to = now.strftime("%Y-%m-%d")
            window_label = f"最近 7 天（{created_from} ~ {created_to}）"
        rows = _inactive_users(created_from, created_to)
        if created_from and created_to:
            title = f"{window_label}注册且未激活的用户"
            answer = f"{window_label}注册且未激活的用户共 {len(rows)} 人。"
        else:
            title = "未激活用户"
            answer = f"当前未激活用户共 {len(rows)} 人（定义：启用账号中从未登录或仍待首次改密）。"
        return {
            "kind": "result", "intent": "inactive_users", "title": title, "answer": answer,
            "columns": [
                {"key": "user_id", "label": "账号"}, {"key": "display_name", "label": "姓名"},
                {"key": "tenant_name", "label": "企业"}, {"key": "role", "label": "角色"},
                {"key": "created_at", "label": "创建时间"}, {"key": "last_login_at", "label": "最近登录"},
                {"key": "reason", "label": "未激活原因"},
            ],
            "rows": rows, "total": len(rows),
            "filters": {"created_from": created_from, "created_to": created_to},
            "actions": [{"label": "查看未激活用户", "to": "/admin/users?inactive=1"}],
        }
    if ("空间" in msg and any(k in msg for k in ("谁", "最大", "最多", "排行", "占用", "占"))) or "存储占用" in msg:
        data = _data_summary_and_top()
        rows = data["top_owners"]
        if rows:
            first = rows[0]
            answer = (f"空间占用最多的是 {first['owner_name']}（{first['owner_user_id'] or '-'}）："
                      f"{first['bytes_human']}，共 {first['file_count']} 个文件。")
        else:
            answer = "当前没有数据资产记录，无法统计空间占用。"
        return {
            "kind": "result", "intent": "top_storage", "title": "数据资产空间占用 Top 用户",
            "answer": answer,
            "columns": [
                {"key": "owner_user_id", "label": "账号"}, {"key": "owner_name", "label": "姓名"},
                {"key": "file_count", "label": "文件数"}, {"key": "bytes_human", "label": "占用空间"},
            ],
            "rows": rows, "total": len(rows),
            "summary": {"total": data["total"], "bytes": data["bytes"], "bytes_human": data["bytes_human"]},
            "actions": [{"label": "打开数据资产（按大小排序）", "to": "/admin/data?sort=size_desc"}],
        }
    if ("设备" in msg and any(k in msg for k in ("离线", "不在线", "掉线"))) or "离线设备" in msg:
        devices = _devices_overview()
        offline = [d for d in devices if d.get("status") != "online"]
        if offline:
            names = "、".join(d["display_name"] for d in offline[:5])
            answer = f"当前离线设备 {len(offline)} 台：{names}。"
        else:
            answer = f"当前没有离线设备，{len(devices)} 台设备全部在线。"
        return {
            "kind": "result", "intent": "offline_devices", "title": "离线设备",
            "answer": answer,
            "columns": [
                {"key": "device_id", "label": "设备 ID"}, {"key": "display_name", "label": "设备"},
                {"key": "owner_name", "label": "所属用户"}, {"key": "status", "label": "状态"},
                {"key": "last_seen_at", "label": "最近在线"},
            ],
            "rows": offline, "total": len(offline),
            "actions": [{"label": "查看设备与任务", "to": "/admin/devices"}],
        }
    if any(k in msg for k in ("待办", "待处理", "概览", "风险", "异常", "总结一下")):
        wb = workbench()
        k = wb["kpis"]
        answer = (f"当前：未激活用户 {k['inactive_users']} 人，离线设备 {k['devices_offline']} 台，"
                  f"近 7 天失败任务 {k['failed_tasks_week']} 条，数据资产 {k['data_assets_total']} 个"
                  f"（{k['data_assets_bytes_human']}），近 24 小时被拒访问 {k['audit_denied_24h']} 次。")
        return {
            "kind": "result", "intent": "workbench_summary", "title": "平台待处理事项摘要",
            "answer": answer,
            "columns": [{"key": "title", "label": "事项"}, {"key": "count", "label": "数量"},
                        {"key": "severity", "label": "级别"}, {"key": "description", "label": "说明"}],
            "rows": wb["todos"], "total": len(wb["todos"]),
            "actions": [{"label": "返回概览", "to": "/admin"}],
        }
    return {
        "kind": "unsupported", "intent": "unsupported", "title": "暂只支持以下受控指令",
        "answer": "没有匹配到白名单指令。可以试试下面这些例子，或点击示例直接填入。",
        "columns": [], "rows": [], "total": 0, "actions": [], "examples": _SUPPORTED,
    }


def confirm_proposal(principal: dict, proposal_id: str) -> dict:
    now = _now()
    with db.conn() as c:
        row = c.execute("SELECT * FROM admin_assistant_proposals WHERE id=?", (proposal_id,)).fetchone()
    if not row:
        raise LookupError("proposal_not_found")
    p = dict(row)
    if p["principal_id"] != principal["user_id"]:
        raise PermissionError("proposal_owner_mismatch")
    if p["status"] != "pending":
        raise ValueError(f"proposal_status_{p['status']}")
    exp = _parse_dt(p.get("expires_at"))
    if exp and exp < now:
        with db.conn() as c:
            c.execute("UPDATE admin_assistant_proposals SET status='expired' WHERE id=?", (proposal_id,))
        raise ValueError("proposal_expired")
    action = p["action"]
    target_id = p["target_id"]
    if action in ("bulk_disable_users", "bulk_enable_users"):
        payload = json.loads(p.get("payload") or "{}")
        ids = [x for x in payload.get("user_ids", []) if isinstance(x, str)]
        users = [u for u in (db.admin_get_user(i) for i in ids) if u and not u.get("deleted_at")]
        if not users:
            raise LookupError("user_not_found")
        if action == "bulk_disable_users":
            for u in users:
                if u["user_id"] == principal["user_id"]:
                    continue
                if (u.get("role") == "platform_admin" and u.get("status") == "active"
                        and db.count_active_platform_admins(exclude_user_id=u["user_id"]) == 0):
                    raise ValueError("last_platform_admin")
            affected, revoked, processed = [], 0, []
            for u in users:
                if u["user_id"] == principal["user_id"]:
                    continue
                if u.get("status") != "disabled":
                    db.admin_update_user(u["user_id"], {"status": "disabled"})
                    revoked += db.delete_auth_sessions(u["user_id"], None)
                    if u.get("tenant_id"):
                        db.recompute_seats(u["tenant_id"])
                affected.append(u["user_id"])
                processed.append({"user_id": u["user_id"], "status": "disabled"})
            result = {"status": "disabled", "action": action, "total": len(ids),
                      "affected": len(affected), "user_ids": affected,
                      "revoked_sessions": revoked, "users": processed}
        else:
            need: dict[str, int] = {}
            for u in users:
                if u.get("status") != "active" and u.get("tenant_id"):
                    need[u["tenant_id"]] = need.get(u["tenant_id"], 0) + 1
            for tid, n in need.items():
                tenant = db.get_tenant(tid)
                if tenant and db.count_tenant_active_users(tid) + n > tenant["seats"]:
                    raise ValueError("seat_limit")
            affected, processed = [], []
            for u in users:
                if u.get("status") != "active":
                    db.admin_update_user(u["user_id"], {"status": "active"})
                    if u.get("tenant_id"):
                        db.recompute_seats(u["tenant_id"])
                affected.append(u["user_id"])
                processed.append({"user_id": u["user_id"], "status": "active"})
            result = {"status": "active", "action": action, "total": len(ids),
                      "affected": len(affected), "user_ids": affected,
                      "revoked_sessions": 0, "users": processed}
        with db.conn() as c:
            c.execute(
                "UPDATE admin_assistant_proposals SET status='confirmed', confirmed_at=?, result=? WHERE id=?",
                (_iso(now), json.dumps(result, ensure_ascii=False), proposal_id),
            )
        return {**result, "proposal_id": proposal_id, "user_id": ids[0] if ids else None}
    user = db.admin_get_user(target_id)
    if not user or user.get("deleted_at"):
        raise LookupError("user_not_found")
    if action == "disable_user":
        if target_id == principal["user_id"]:
            raise ValueError("cannot_disable_self")
        if (user.get("role") == "platform_admin" and user.get("status") == "active"
                and db.count_active_platform_admins(exclude_user_id=target_id) == 0):
            raise ValueError("last_platform_admin")
        if user.get("status") != "disabled":
            db.admin_update_user(target_id, {"status": "disabled"})
            revoked = db.delete_auth_sessions(target_id, None)
            if user.get("tenant_id"):
                db.recompute_seats(user["tenant_id"])
        else:
            revoked = 0
        result = {"status": "disabled", "user_id": target_id, "revoked_sessions": revoked,
                  "action": action}
    elif action == "enable_user":
        if user.get("status") != "active":
            if user.get("tenant_id"):
                tenant = db.get_tenant(user["tenant_id"])
                if tenant and db.count_tenant_active_users(user["tenant_id"]) >= tenant["seats"]:
                    raise ValueError("seat_limit")
            db.admin_update_user(target_id, {"status": "active"})
            if user.get("tenant_id"):
                db.recompute_seats(user["tenant_id"])
        result = {"status": "active", "user_id": target_id, "revoked_sessions": 0, "action": action}
    else:
        raise ValueError("action_not_whitelisted")
    with db.conn() as c:
        c.execute(
            "UPDATE admin_assistant_proposals SET status='confirmed', confirmed_at=?, result=? WHERE id=?",
            (_iso(now), json.dumps(result, ensure_ascii=False), proposal_id),
        )
    return {**result, "proposal_id": proposal_id}


def cancel_proposal(principal: dict, proposal_id: str) -> dict:
    with db.conn() as c:
        row = c.execute("SELECT * FROM admin_assistant_proposals WHERE id=?", (proposal_id,)).fetchone()
    if not row:
        raise LookupError("proposal_not_found")
    p = dict(row)
    if p["principal_id"] != principal["user_id"]:
        raise PermissionError("proposal_owner_mismatch")
    if p["status"] == "pending":
        with db.conn() as c:
            c.execute("UPDATE admin_assistant_proposals SET status='cancelled' WHERE id=?", (proposal_id,))
    return {"proposal_id": proposal_id, "status": "cancelled"}


def export_inactive_users_csv() -> str:
    rows = _inactive_users()
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["账号", "姓名", "企业", "角色", "创建时间", "最近登录", "未激活原因"])
    for r in rows:
        w.writerow([r.get("user_id") or "", r.get("display_name") or "", r.get("tenant_name") or "",
                    r.get("role") or "", r.get("created_at") or "", r.get("last_login_at") or "",
                    r.get("reason") or ""])
    return "\ufeff" + buf.getvalue()