"""任务编排图：plan → dispatch → judge →（重试 | 收尾）。

用 LangGraph 的 StateGraph 表达「规划-执行-判定」循环，
并挂 MemorySaver 支持中断恢复（后续接审批挂起）。

规划器当前为规则版（RulePlanner），LLM 规划器预留同一接口。
"""
import asyncio
import json
import os
from typing import Optional, TypedDict

from langgraph.checkpoint.memory import MemorySaver
from langgraph.graph import END, StateGraph

from . import config, db, session_files, session_lineage, wecom_plugin
from .hub import hub
from .mcp_client import call_mcp_tool

MAX_RETRIES = int(getattr(config, "MAX_RETRIES", 2))

# CDP 浏览器操作（open/screenshot/eval 等）可能耗时较长，按工具放宽单步超时；
# 可设置环境变量 CDP_TOOL_TIMEOUT_SECONDS 覆盖所有 cdp.* 的超时。
_CDP_TIMEOUT_ENV = os.getenv("CDP_TOOL_TIMEOUT_SECONDS", "").strip()
try:
    CDP_TIMEOUT_OVERRIDE = float(_CDP_TIMEOUT_ENV) if _CDP_TIMEOUT_ENV else 0.0
except ValueError:
    CDP_TIMEOUT_OVERRIDE = 0.0
CDP_TOOL_TIMEOUTS = {
    "cdp.open": 60.0,
    "cdp.screenshot": 60.0,
    "cdp.eval": 45.0,
    "cdp.tabs": 45.0,
    "cdp.click": 30.0,
    "cdp.fill": 30.0,
    "cdp.text": 30.0,
    "cdp.status": 30.0,
    "cdp.close": 30.0,
}


def _tool_timeout(tool_name: str) -> Optional[float]:
    if not tool_name.startswith("cdp."):
        return None
    if CDP_TIMEOUT_OVERRIDE > 0:
        return CDP_TIMEOUT_OVERRIDE
    return CDP_TOOL_TIMEOUTS.get(tool_name, 45.0)

# 确定性错误标记：命令语法在目标 Shell 上必然解析失败，或命令根本不存在。
# 这类错误重试多少次结果都一样，直接回传规划器纠正，不重复下发。
DETERMINISTIC_MARKERS = (
    "ParserError",
    "CommandNotFoundException",
    "InvalidEndOfLine",
    "ExpectedValueExpression",
    "Command not found",
    "FullyQualifiedErrorId",
)
DETERMINISTIC_ERRORS = {"CommandNotFound", "ParserError"}


class TaskState(TypedDict, total=False):
    task_id: str
    device_id: str
    instruction: str
    steps: list[dict]
    idx: int
    retries: int
    observations: list[dict]
    status: str
    error: str


# ---------------- 确定性错误判定 ----------------

def _is_deterministic_error(result: dict) -> bool:
    """ParserError / CommandNotFound 等确定性失败，不应重试。"""
    data = result.get("data")
    if not isinstance(data, dict):
        return False
    if str(data.get("error", "")) in {
        "wecom_not_connected", "wecom_auth_expired", "wecom_tool_unknown",
        "wecom_invalid_args", "wecom_cli_unavailable",
    }:
        return True
    text = " ".join(str(data.get(k, "")) for k in ("stderr", "error", "stdout"))
    if any(marker in text for marker in DETERMINISTIC_MARKERS):
        return True
    if str(data.get("error", "")) in DETERMINISTIC_ERRORS:
        return True
    return False


# ---------------- 租户与 MCP 分发 ----------------

def _resolve_task_tenant(task: Optional[dict]) -> str:
    """从任务所属会话/用户反查租户；取不到时回落默认租户。"""
    if task:
        session_id = task.get("session_id")
        if session_id:
            try:
                sess = db.get_session(session_id)
            except Exception:
                sess = None
            if sess and sess.get("tenant_id"):
                return sess["tenant_id"]
        owner_id = task.get("owner_user_id")
        if owner_id:
            try:
                user = db.get_user(owner_id)
            except Exception:
                user = None
            if user and user.get("tenant_id"):
                return user["tenant_id"]
    return getattr(config, "DEFAULT_TENANT", getattr(db, "DEFAULT_TENANT", "repaceclaw"))


def _parse_connector_config(raw) -> dict:
    if isinstance(raw, dict):
        return raw
    if not raw:
        return {}
    try:
        val = json.loads(raw) if isinstance(raw, str) else {}
    except (json.JSONDecodeError, TypeError):
        return {}
    return val if isinstance(val, dict) else {}


def _connector_headers(connector: dict) -> dict:
    cfg = _parse_connector_config(connector.get("config"))
    headers = cfg.get("headers")
    if isinstance(headers, dict):
        return {str(k): str(v) for k, v in headers.items() if v is not None}
    return {}


def _find_mcp_target(tool: str, tenant_id: str) -> tuple[Optional[dict], str]:
    """按 mcp__<connector_id>__<tool_name> 解析启用连接器与真实工具名。"""
    rest = tool[len("mcp__"):]
    try:
        connectors = db.list_enabled_connectors(tenant_id, kind="mcp")
    except Exception:
        connectors = []
    for connector in sorted(connectors, key=lambda c: len(str(c.get("id") or "")), reverse=True):
        cid = str(connector.get("id") or "")
        prefix = cid + "__"
        if cid and rest.startswith(prefix):
            return connector, rest[len(prefix):]
    # 兼容：规划后连接器 id 细节未尽相同的情况，按首个 __ 切分后回查
    cid, sep, tool_name = rest.partition("__")
    if sep and cid and tool_name:
        try:
            connector = db.get_connector(cid, tenant_id)
        except Exception:
            connector = None
        if connector and connector.get("kind") == "mcp" and connector.get("status") == "enabled":
            return connector, tool_name
    return None, ""


async def _dispatch_mcp_tool(tool: str, args: dict, tenant_id: str) -> dict:
    connector, tool_name = _find_mcp_target(tool, tenant_id)
    if not connector:
        return {"status": "error", "data": {
            "error": "mcp_connector_not_found", "tool": tool}}
    url = str(connector.get("url") or "").strip()
    if not url or not tool_name:
        return {"status": "error", "data": {
            "error": "mcp_connector_invalid", "tool": tool,
            "connector_id": connector.get("id")}}
    try:
        result = await call_mcp_tool(
            url, tool_name, args, headers=_connector_headers(connector) or None
        )
    except asyncio.TimeoutError:
        return {"status": "error", "data": {"error": "mcp_tool_timeout"}}
    except Exception as exc:
        return {"status": "error", "data": {
            "error": f"mcp_tool_call_failed: {type(exc).__name__}: {exc}"}}
    if not isinstance(result, dict):
        return {"status": "error", "data": {"error": "invalid_mcp_result"}}
    status = result.get("status") if result.get("status") in ("ok", "error") else "error"
    data = result.get("data")
    if not isinstance(data, dict):
        data = {"result": data}
    return {"status": status, "data": data}


async def _dispatch_wecom_tool(tool: str, args: dict, tenant_id: str,
                               user_id: Optional[str]) -> dict:
    """内置企业微信工具：必须使用当前任务归属人自己的账号级连接。"""
    if not user_id:
        return {"status": "error", "data": {
            "error": "wecom_not_connected", "tool": tool,
            "message": wecom_plugin.NOT_CONNECTED_MSG}}
    try:
        res = await wecom_plugin.call_tool(
            wecom_plugin.effective_tenant(tenant_id), user_id, tool, args
        )
    except Exception as exc:
        return {"status": "error", "data": {
            "error": "wecom_tool_failed", "tool": tool,
            "message": f"企业微信工具调用失败：{type(exc).__name__}"}}
    if res.get("ok"):
        data = res.get("data")
        if not isinstance(data, dict):
            data = {"result": data}
        return {"status": "ok", "data": data}
    data = {
        "error": res.get("error") or "wecom_tool_failed",
        "message": res.get("message") or "企业微信工具调用失败",
        "tool": tool,
    }
    if res.get("errcode") is not None:
        data["errcode"] = res["errcode"]
    return {"status": "error", "data": data}


# ---------------- 节点 ----------------

async def plan_node(state: TaskState) -> dict:
    # 走规划器：配置了模型走 LLM，否则/失败时内部回退规则版
    from .planner import plan as _plan
    _dev = db.get_device(state["device_id"])
    _caps = _dev.get("capabilities") if _dev else None
    if isinstance(_caps, str):
        try:
            _caps = json.loads(_caps)
        except Exception:
            _caps = None
    # 设备记录上的 os 字段与事实字段一并带给规划器，便于按目标 Shell 选方言
    _os = _dev.get("os") if _dev else None
    _facts = None
    if _dev:
        _facts = {k: _dev.get(k) for k in
                  ("device_id", "display_name", "kind", "platform", "os", "os_version",
                   "arch", "shell", "shell_version", "agent_version", "last_seen_at",
                   "working_dir", "cwd", "home_dir", "environment")}
        _facts["online"] = hub.is_online(state["device_id"])
        _facts["capabilities"] = _caps or []
    # 任务选用模型与所属租户（无则规划器内部回落默认模型）
    _task = db.get_task(state["task_id"])
    _model = _task.get("model") if _task else None
    _reasoning_effort = _task.get("reasoning_effort") if _task else None
    _tenant_id = _resolve_task_tenant(_task)
    _user_id = _task.get("owner_user_id") if _task else None
    _plugin_ids = _task.get("plugin_ids") if _task else None
    # 会话文件内容注入：有会话只读该会话绑定文件；无会话只读 task.file_ids 中未绑定的文件
    _file_context = ""
    try:
        _file_context = session_files.build_task_file_context(_task)
    except Exception as _exc:
        print(f"[orchestrator] 读取会话文件上下文失败: {type(_exc).__name__}: {_exc}")
    # 会话层级上下文：从持久化 sessions.parent_id 读取父子关系并注入规划器 system prompt；
    # 子会话任务同时记录 parent_session_id（创作任务时由 db.create_task 派生）。
    _session_context = ""
    _session_id = (_task or {}).get("session_id")
    _session = db.get_session(_session_id) if _session_id else None
    _lineage = session_lineage.lineage_meta(_session) if _session else {
        "parent_id": None, "parent_session_id": None, "parent_title": None,
        "children_count": 0, "depth": 0,
    }
    if _session:
        try:
            _session_context = session_lineage.build_lineage_context(_session)
        except Exception as _exc:
            print(f"[orchestrator] 构建会话层级上下文失败: {type(_exc).__name__}: {_exc}")
    steps = await _plan(state["instruction"], _caps, _os, _facts, _model,
                        reasoning_effort=_reasoning_effort, tenant_id=_tenant_id,
                        file_context=_file_context, user_id=_user_id,
                        plugin_ids=_plugin_ids, session_context=_session_context)
    hub.emit(state["task_id"], "plan", {
        "device_id": state["device_id"],
        "steps": [{"step": s["step"], "tool": s["tool"], "args": _brief(s["args"])} for s in steps],
        "total": len(steps),
        "session_id": _session_id,
        "parent_session_id": _lineage["parent_session_id"],
        "parent_id": _lineage["parent_id"],
        "parent_title": _lineage["parent_title"],
        "children_count": _lineage["children_count"],
        "depth": _lineage["depth"],
    })
    return {"steps": steps, "idx": 0, "retries": 0, "observations": [], "status": "working"}


async def dispatch_node(state: TaskState) -> dict:
    idx = state["idx"]
    step = state["steps"][idx]
    task_id = state["task_id"]

    hub.emit(task_id, "tool_call", {
        "step": step["step"], "tool": step["tool"], "args": _brief(step["args"]),
        "attempt": state.get("retries", 0) + 1,
    })

    tool_name = step["tool"]
    try:
        if tool_name.startswith("wecom_"):
            _task = db.get_task(task_id)
            _tenant_id = _resolve_task_tenant(_task)
            _user_id = (_task or {}).get("owner_user_id")
            result = await _dispatch_wecom_tool(tool_name, step["args"], _tenant_id, _user_id)
        elif tool_name.startswith("mcp__"):
            _task = db.get_task(task_id)
            _tenant_id = _resolve_task_tenant(_task)
            result = await _dispatch_mcp_tool(tool_name, step["args"], _tenant_id)
        else:
            result = await hub.call_tool(
                state["device_id"], tool_name, step["args"],
                timeout=_tool_timeout(tool_name),
            )
    except asyncio.TimeoutError:
        result = {"status": "error", "data": {"error": "tool_timeout"}}
    except ConnectionError as e:
        result = {"status": "error", "data": {"error": str(e)}}

    hub.emit(task_id, "observation", {
        "step": step["step"], "status": result.get("status", "ok"),
        "data": _brief((result.get("data") or {}) if isinstance(result.get("data"), dict) else {}),
        "elapsed_ms": result.get("elapsed_ms"),
    })

    obs = list(state.get("observations", []))
    obs.append({"step": step["step"], "tool": step["tool"], "result": result})
    return {"observations": obs}


async def judge_node(state: TaskState) -> dict:
    last = state["observations"][-1]
    result = last["result"]
    ok = result.get("status", "ok") == "ok"

    if ok:
        return {"idx": state["idx"] + 1, "retries": 0}

    # 取消结果：直接落 canceled 终态，不再进入重试，更不应记成 failed。
    if result.get("status") == "canceled":
        return {
            "status": "canceled",
            "retries": 0,
            "error": json.dumps(result.get("data"), ensure_ascii=False),
        }

    # 确定性失败：语法解析错误 / 命令不存在，重试无意义，直接回传结果，不再重复下发。
    if _is_deterministic_error(result):
        hub.emit(state["task_id"], "no_retry", {
            "step": last["step"],
            "tool": last["tool"],
            "reason": "deterministic parse/command error; not retried",
            "data": _brief((result.get("data") or {}) if isinstance(result.get("data"), dict) else {}),
        })
        return {
            "status": "failed",
            "retries": 0,
            "error": json.dumps(result.get("data"), ensure_ascii=False),
        }

    retries = state.get("retries", 0) + 1
    if retries > MAX_RETRIES:
        return {
            "status": "failed",
            "retries": retries,
            "error": json.dumps(result.get("data"), ensure_ascii=False),
        }
    hub.emit(state["task_id"], "retry", {
        "step": last["step"], "attempt": retries, "max": MAX_RETRIES,
    })
    return {"retries": retries}


async def finalize_node(state: TaskState) -> dict:
    last_result = state["observations"][-1]["result"] if state.get("observations") else {}
    raw_status = last_result.get("status")
    status = state.get("status", "completed")

    # 按收尾 result.status 映射终态：canceled→canceled，ok→completed，error→failed；其余状态保持不变。
    if raw_status == "canceled":
        status = "canceled"
    elif raw_status == "ok":
        status = "completed"
    elif raw_status == "error":
        status = "failed"
    if status not in ("completed", "failed", "canceled"):
        status = "completed"

    task = db.get_task(state["task_id"])
    db.update_task(
        state["task_id"], status=status, ended_at=db.now_iso(),
        result=json.dumps(last_result, ensure_ascii=False),
    )

    # 取消落终态后，会话同步置 done（仅运行中的会话；已归档/已结束的会话不动）。
    if status == "canceled":
        sid = (task or {}).get("session_id")
        if sid:
            # 条件更新：仅 running→done，绝不覆盖用户已归档/已结束的状态
            db.set_session_status_if(sid, "running", "done")

    hub.emit(state["task_id"], "done", {
        "status": status,
        "steps_total": len(state.get("steps", [])),
        "steps_done": state.get("idx", 0),
        "result": last_result,
        "ended_at": db.now_iso(),
    })
    return {"status": status}


def route(state: TaskState) -> str:
    if state.get("status") in ("failed", "canceled"):
        return "finalize"
    if state.get("idx", 0) >= len(state.get("steps", [])):
        return "finalize"
    return "dispatch"


# ---------------- 构图 ----------------

def build_graph():
    g = StateGraph(TaskState)
    g.add_node("plan", plan_node)
    g.add_node("dispatch", dispatch_node)
    g.add_node("judge", judge_node)
    g.add_node("finalize", finalize_node)

    g.set_entry_point("plan")
    g.add_edge("plan", "dispatch")
    g.add_edge("dispatch", "judge")
    g.add_conditional_edges("judge", route, {"dispatch": "dispatch", "finalize": "finalize"})
    g.add_edge("finalize", END)
    return g.compile(checkpointer=MemorySaver())


GRAPH = build_graph()


def _fallback_device_within_tenant(task: dict) -> Optional[str]:
    """未指定设备时的回落：只在任务归属人本人/同租户用户的在线设备里选，不再回落到全局在线列表首位。"""
    owner_id = task.get("owner_user_id")
    if not owner_id:
        return None
    owner = db.get_user(owner_id)
    tenant_id = (owner or {}).get("tenant_id")
    if tenant_id:
        candidates = [d["device_id"] for d in db.tenant_devices(tenant_id)]
    else:
        candidates = [d["device_id"] for d in db.list_devices(owner_id)]
    online = set(hub.online_ids())
    for did in candidates:
        if did in online:
            return did
    return None


def _online_device_labels_for_task(task: dict) -> str:
    """任务归属人可见租户范围内，当前在线设备的中文列表示例。"""
    owner_id = task.get("owner_user_id")
    if not owner_id:
        return "暂无（请先在目标电脑上连接设备客户端）"
    owner = db.get_user(owner_id)
    tenant_id = (owner or {}).get("tenant_id")
    candidates = db.tenant_devices(tenant_id) if tenant_id else db.list_devices(owner_id)
    online = set(hub.online_ids())
    items = [d for d in candidates if d.get("device_id") in online]
    if not items:
        return "暂无（请先在目标电脑上连接设备客户端）"
    return "、".join(
        f"{d.get('display_name') or '未命名设备'}（{d.get('device_id')}）" for d in items[:10]
    )


async def run_graph(task_id: str, device_id: Optional[str] = None) -> None:
    task = db.get_task(task_id)
    if not task:
        return

    dev = device_id or task["device_id"] or db.get_session_runtime(task["session_id"] or "")
    if not dev:
        dev = _fallback_device_within_tenant(task)

    # 内置企业微信插件工具在云端由官方 CLI 执行，不依赖桌面设备；
    # 仅当任务选中 wecom 且没有设备时使用虚拟执行标识。
    wecom_only = False
    if not dev and wecom_plugin.is_selected(task.get("plugin_ids")):
        dev = "plugin:wecom"
        wecom_only = True
        hub.emit(task_id, "plugin", {
            "plugin_id": wecom_plugin.PLUGIN_ID, "device_required": False,
        })

    if not dev:
        hub.emit(task_id, "error", {
            "message": "本租户内没有在线执行设备，请先在目标电脑上连接设备客户端或指定设备；如果只是咨询或需要方案建议，请改用纯对话模式（/api/v1/chat，不传 device_id）",
            "reason": "no_device_in_tenant",
        })
        db.update_task(task_id, status="failed", ended_at=db.now_iso(),
                       result=json.dumps({"error": "no_device_in_tenant"}))
        hub.emit(task_id, "done", {"status": "failed", "ended_at": db.now_iso()})
        return

    if not wecom_only and not hub.is_online(dev):
        _offline_dev = db.get_device(dev)
        _offline_name = (_offline_dev or {}).get("display_name") or dev
        hub.emit(task_id, "error", {
            "message": (
                f"设备 {dev} 不在线：所选设备「{_offline_name}」当前离线，无法执行电脑操作。"
                f"当前可选在线设备：{_online_device_labels_for_task(task)}。"
                "请改选在线设备，或改用纯对话模式（/api/v1/chat，不传 device_id）。"
            )
        })
        db.update_task(task_id, status="failed", ended_at=db.now_iso(),
                       result=json.dumps({"error": "device_offline"}))
        hub.emit(task_id, "done", {"status": "failed", "ended_at": db.now_iso()})
        return

    db.update_task(task_id, device_id=dev, status="working", started_at=db.now_iso())
    hub.emit(task_id, "status", {"status": "working"})

    try:
        await GRAPH.ainvoke(
            {"task_id": task_id, "device_id": dev, "instruction": task["instruction"]},
            config={"configurable": {"thread_id": task_id}, "recursion_limit": 50},
        )
    except Exception as e:
        hub.emit(task_id, "error", {"message": f"编排异常: {type(e).__name__}: {e}"})
        db.update_task(task_id, status="failed", ended_at=db.now_iso(),
                       result=json.dumps({"error": str(e)}))
        hub.emit(task_id, "done", {"status": "failed", "ended_at": db.now_iso()})


def _brief(d: dict, limit: int = 300) -> dict:
    """事件里的参数/结果做短化，避免 SSE 里塞大段正文。"""
    out = {}
    for k, v in (d or {}).items():
        if isinstance(v, str) and len(v) > limit:
            out[k] = v[:limit] + f"…(共{len(v)}字)"
        else:
            out[k] = v
    return out
