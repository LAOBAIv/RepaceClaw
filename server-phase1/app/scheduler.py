"""定时任务调度：5 段 cron 解析、到期触发、后台 asyncio 调度循环。

- 后台循环仅做轻量 DB 查询与触发；真正的任务执行通过 executor.run_task 异步运行，
  不阻塞主事件循环。
- 触发失败会把错误信息写入 schedules.last_error，并记录日志，不静默吞掉。
"""
import asyncio
import logging
import os
import re
import uuid
from datetime import datetime, timedelta
from typing import Optional

from . import config, db, executor
from .device_context import DeviceSelectionError, device_allowed, resolve_selected_device
from .hub import hub

logger = logging.getLogger("scheduler")

POLL_INTERVAL_SECONDS = float(os.getenv("SCHEDULE_POLL_INTERVAL", "5"))
MAX_LOOKAHEAD_DAYS = 366 * 5
_LAST_ERROR_LIMIT = 1000

_MONTH_NAMES = {
    "jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
    "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
}
_DOW_NAMES = {
    "sun": 0, "mon": 1, "tue": 2, "wed": 3, "thu": 4, "fri": 5, "sat": 6,
}


class CronError(ValueError):
    """5 段 cron 表达式非法。"""


class ScheduleRunError(Exception):
    """立即触发/到期触发定时任务失败（含中文提示与 HTTP 状态码建议）。"""

    def __init__(self, status_code: int, message: str):
        super().__init__(message)
        self.status_code = status_code
        self.message = message


def _parse_value(raw: str, lo: int, hi: int, names: Optional[dict]) -> int:
    tok = (raw or "").strip().lower()
    if names and tok in names:
        return names[tok]
    if not re.fullmatch(r"\d+", tok):
        raise CronError(f"cron_expr 字段取值无效：{raw!r}（仅支持数字、*、范围、列表、步长及英文月/周缩写）")
    value = int(tok)
    if value < lo or value > hi:
        raise CronError(f"cron_expr 字段取值超出范围：{raw!r}（允许 {lo}-{hi}）")
    return value


def _parse_field(field: str, lo: int, hi: int,
                 names: Optional[dict] = None, normalize=None) -> set[int]:
    if not field or not field.strip():
        raise CronError("cron_expr 存在空字段")
    values: set[int] = set()
    for part in field.split(","):
        part = part.strip()
        if not part:
            raise CronError(f"cron_expr 列表存在空项：{field!r}")
        step = 1
        rng = part
        has_step = "/" in part
        if has_step:
            rng, step_raw = part.split("/", 1)
            if not re.fullmatch(r"\d+", step_raw.strip()) or int(step_raw) <= 0:
                raise CronError(f"cron_expr 步长非法：{part!r}（步长必须为正整数）")
            step = int(step_raw)
        if rng == "*":
            a, b = lo, hi
        elif "-" in rng:
            left, right = rng.split("-", 1)
            a = _parse_value(left, lo, hi, names)
            b = _parse_value(right, lo, hi, names)
            if a > b:
                raise CronError(f"cron_expr 范围非法：{part!r}（起始值不能大于结束值）")
        else:
            a = _parse_value(rng, lo, hi, names)
            b = hi if has_step else a
        for v in range(a, b + 1, step):
            values.add(normalize(v) if normalize else v)
    if not values:
        raise CronError(f"cron_expr 字段没有有效取值：{field!r}")
    return values


def parse_cron(expr: str) -> dict:
    """解析 5 段 cron（分 时 日 月 周），返回各字段允许值集合。"""
    if not isinstance(expr, str):
        raise CronError("cron_expr 必须是字符串")
    fields = expr.strip().split()
    if len(fields) != 5:
        raise CronError("cron_expr 必须是 5 段 cron 表达式（分 时 日 月 周），例如：*/5 * * * *")
    minute_s, hour_s, dom_s, month_s, dow_s = fields
    return {
        "minutes": _parse_field(minute_s, 0, 59),
        "hours": _parse_field(hour_s, 0, 23),
        "dom": _parse_field(dom_s, 1, 31),
        "months": _parse_field(month_s, 1, 12, _MONTH_NAMES),
        "dow": _parse_field(dow_s, 0, 7, _DOW_NAMES, normalize=lambda v: 0 if v == 7 else v),
        "dom_any": dom_s == "*",
        "dow_any": dow_s == "*",
    }


def validate_cron_expr(expr: str) -> str:
    """校验 cron_expr 并返回规范化的 5 段字符串；非法抛 CronError（中文说明）。"""
    parse_cron(expr)
    return " ".join(expr.strip().split())


def _local_now() -> datetime:
    return datetime.now().astimezone()


def format_local_iso(dt: datetime) -> str:
    if dt.tzinfo is None:
        dt = dt.astimezone()
    return dt.isoformat(timespec="seconds")


def next_run_after(expr: str, after: Optional[datetime] = None) -> datetime:
    """返回严格晚于 after 的下一个触发时间（按服务器本地时区）。"""
    parsed = parse_cron(expr)
    if after is None:
        after = _local_now()
    elif after.tzinfo is None:
        after = after.astimezone()
    minutes = sorted(parsed["minutes"])
    hours = sorted(parsed["hours"])
    doms = parsed["dom"]
    months = parsed["months"]
    dows = parsed["dow"]
    start = after.replace(second=0, microsecond=0) + timedelta(minutes=1)
    day0 = start.date()
    for offset in range(MAX_LOOKAHEAD_DAYS):
        d = day0 + timedelta(days=offset)
        if d.month not in months:
            continue
        dom_match = d.day in doms
        dow_match = ((d.weekday() + 1) % 7) in dows  # Python Monday=0 -> cron Sunday=0
        if parsed["dom_any"] and parsed["dow_any"]:
            day_ok = True
        elif parsed["dom_any"]:
            day_ok = dow_match
        elif parsed["dow_any"]:
            day_ok = dom_match
        else:
            day_ok = dom_match or dow_match
        if not day_ok:
            continue
        if offset == 0:
            min_hour, min_minute = start.hour, start.minute
        else:
            min_hour, min_minute = 0, 0
        for h in hours:
            if h < min_hour:
                continue
            for m in minutes:
                if h == min_hour and m < min_minute:
                    continue
                cand = datetime(d.year, d.month, d.day, h, m, tzinfo=after.tzinfo)
                if cand > after:
                    return cand
    raise CronError("cron_expr 在未来 5 年内没有可执行时间，请检查表达式")


def compute_next_run(expr: str, after: Optional[datetime] = None) -> str:
    return format_local_iso(next_run_after(expr, after))


# ---------------- 触发执行 ----------------

_running_executor_tasks: set[asyncio.Task] = set()


def _user_principal(schedule: dict) -> dict:
    user_id = schedule.get("user_id") or ""
    user = db.get_user(user_id)
    if not user:
        raise ScheduleRunError(404, f"定时任务所属用户不存在：{user_id}")
    member = db.get_primary_dept(user_id)
    dept_id = (member or {}).get("dept_id") or db.ROOT_DEPT_ID
    return {
        "user_id": user_id,
        "dept_id": dept_id,
        "role": user.get("role") or (member or {}).get("role") or "member",
        "tenant_id": schedule.get("tenant_id") or db.DEFAULT_TENANT,
        "status": user.get("status") or "active",
    }


def _resolve_device_for_run(schedule: dict, principal: dict) -> dict:
    if schedule.get("device_id"):
        try:
            return resolve_selected_device(principal, schedule["device_id"], action="run_schedule")
        except DeviceSelectionError as exc:
            raise ScheduleRunError(exc.status_code, exc.message)
    # 未指定设备：在归属人本人/同租户在线设备中选一台，复用现有调度回退语义
    seen: dict[str, dict] = {}
    user_id = schedule.get("user_id") or ""
    for d in db.list_devices(user_id):
        seen[d["device_id"]] = d
    tenant_id = schedule.get("tenant_id")
    if tenant_id:
        for d in db.tenant_devices(tenant_id):
            seen.setdefault(d["device_id"], d)
    online = [
        d for d in seen.values()
        if device_allowed(principal, d) and hub.is_online(d["device_id"])
    ]
    if not online:
        raise ScheduleRunError(
            409,
            "没有可用在线执行设备，请先在目标电脑上连接设备客户端，或为定时任务指定 device_id；"
            "当前可选择在线设备：暂无",
        )
    online.sort(key=lambda d: (str(d.get("display_name") or ""), d["device_id"]))
    return online[0]


def _ensure_session(schedule: dict, principal: dict, device_id: str) -> tuple[str, dict]:
    session_id = schedule.get("session_id")
    if session_id:
        existing = db.get_session(session_id)
        if existing:
            if existing.get("tenant_id") and existing["tenant_id"] != schedule["tenant_id"]:
                raise ScheduleRunError(403, "定时任务绑定的会话不属于当前租户")
            return session_id, existing
    new_id = "s_" + uuid.uuid4().hex[:20]
    title = f"定时任务：{schedule.get('title') or '未命名任务'}"[:120]
    try:
        session = db.create_session(
            session_id=new_id,
            title=title,
            tenant_id=schedule["tenant_id"],
            device_id=device_id,
            status="active",
            owner_dept_id=principal["dept_id"],
            owner_user_id=schedule["user_id"],
            visibility="dept",
        )
    except Exception as exc:
        raise ScheduleRunError(500, f"创建定时任务会话失败：{type(exc).__name__}: {exc}")
    return new_id, session


async def _execute_and_record(schedule_id: str, task_id: str) -> None:
    try:
        await executor.run_task(task_id)
    except Exception as exc:
        message = f"任务执行异常：{type(exc).__name__}: {exc}"
        logger.exception("schedule %s task %s failed", schedule_id, task_id)
        db.update_schedule(schedule_id, last_error=message[:_LAST_ERROR_LIMIT])
        return
    task = db.get_task(task_id)
    if task and task.get("status") in ("failed", "error"):
        detail = (task.get("result") or "").strip()
        message = f"任务执行失败：{detail[:800]}" if detail else "任务执行失败"
        logger.warning("schedule %s task %s ended failed: %s", schedule_id, task_id, message)
        db.update_schedule(schedule_id, last_error=message[:_LAST_ERROR_LIMIT])


def _spawn_execution(schedule_id: str, task_id: str) -> None:
    task = asyncio.create_task(_execute_and_record(schedule_id, task_id))
    _running_executor_tasks.add(task)

    def _cleanup(done: asyncio.Task) -> None:
        _running_executor_tasks.discard(done)
        try:
            exc = done.exception()
            if exc:
                logger.error("scheduled task runner crashed: %s", exc)
        except asyncio.CancelledError:
            pass

    task.add_done_callback(_cleanup)


async def trigger_schedule(schedule_id: str, *, trigger: str = "manual") -> dict:
    """真实触发一次定时任务：创建/复用会话、创建任务并异步执行。

    成功后更新 last_task_id / last_run_at / next_run_at / last_error；
    失败时把中文错误写入 last_error（调度器触发还会推进 next_run_at 防止 tight loop），并抛出
    ScheduleRunError 让接口/日志明确记录失败，不静默吞掉。
    """
    schedule = db.get_schedule(schedule_id)
    if not schedule:
        raise ScheduleRunError(404, "定时任务不存在")
    triggered_at = db.now_iso()
    now_dt = _local_now()
    try:
        next_iso = compute_next_run(schedule["cron_expr"], now_dt)
    except Exception as exc:
        next_iso = None
        message = f"cron_expr 无法计算下次执行时间：{exc}"
        db.update_schedule(schedule_id, last_error=message[:_LAST_ERROR_LIMIT])
        raise ScheduleRunError(400, message)

    try:
        principal = _user_principal(schedule)
        if principal.get("status") == "disabled":
            raise ScheduleRunError(403, "定时任务所属账号已停用")
        device = _resolve_device_for_run(schedule, principal)
        session_id, session = _ensure_session(schedule, principal, device["device_id"])
        task_id = "t_" + uuid.uuid4().hex[:20]
        model = db.default_model_id() or config.LLM_MODEL or (config.LLM_MODELS[0] if config.LLM_MODELS else None)
        db.create_task(
            task_id,
            session_id,
            device["device_id"],
            schedule["prompt"],
            owner_dept_id=principal["dept_id"],
            owner_user_id=schedule["user_id"],
            visibility=session.get("visibility") or "dept",
            model=model,
            reasoning_effort=None,
        )
        db.update_schedule(
            schedule_id,
            session_id=session_id,
            last_task_id=task_id,
            last_run_at=triggered_at,
            next_run_at=next_iso,
            last_error=None,
        )
        _spawn_execution(schedule_id, task_id)
        db.log_audit(
            schedule.get("user_id"), principal.get("dept_id"), "run_schedule",
            "schedule", schedule_id, "allowed",
            f"trigger={trigger} task_id={task_id} session_id={session_id}",
            tenant_id=schedule.get("tenant_id"),
        )
        return {
            "schedule_id": schedule_id,
            "task_id": task_id,
            "session_id": session_id,
            "device_id": device["device_id"],
            "status": "submitted",
            "trigger": trigger,
            "last_run_at": triggered_at,
            "next_run_at": next_iso,
            "last_error": None,
        }
    except ScheduleRunError as exc:
        logger.warning("schedule %s trigger failed (%s): %s", schedule_id, trigger, exc.message)
        if trigger == "scheduler":
            db.update_schedule(
                schedule_id,
                last_run_at=triggered_at,
                next_run_at=next_iso,
                last_error=exc.message[:_LAST_ERROR_LIMIT],
            )
        else:
            db.update_schedule(schedule_id, last_error=exc.message[:_LAST_ERROR_LIMIT])
        db.log_audit(
            schedule.get("user_id"), None, "run_schedule",
            "schedule", schedule_id, "failed", exc.message[:300],
            tenant_id=schedule.get("tenant_id"),
        )
        raise
    except Exception as exc:
        message = f"触发定时任务失败：{type(exc).__name__}: {exc}"
        logger.exception("schedule %s trigger crashed (%s)", schedule_id, trigger)
        if trigger == "scheduler":
            db.update_schedule(
                schedule_id,
                last_run_at=triggered_at,
                next_run_at=next_iso,
                last_error=message[:_LAST_ERROR_LIMIT],
            )
        else:
            db.update_schedule(schedule_id, last_error=message[:_LAST_ERROR_LIMIT])
        raise ScheduleRunError(500, message)


class ScheduleScheduler:
    def __init__(self) -> None:
        self._task: Optional[asyncio.Task] = None
        self._stop_event: Optional[asyncio.Event] = None
        self._tick_lock: Optional[asyncio.Lock] = None

    def start(self) -> None:
        if self._task and not self._task.done():
            return
        self._stop_event = asyncio.Event()
        self._tick_lock = asyncio.Lock()
        self._task = asyncio.create_task(self._loop(), name="schedule-scheduler")
        logger.info("schedule scheduler started (poll=%ss)", POLL_INTERVAL_SECONDS)

    async def stop(self) -> None:
        """优雅关闭：停止新调度、等待循环退出、取消仍在跑的后台等待任务。"""
        if self._stop_event:
            self._stop_event.set()
        if self._task:
            try:
                await asyncio.wait_for(self._task, timeout=5)
            except asyncio.TimeoutError:
                self._task.cancel()
                try:
                    await self._task
                except asyncio.CancelledError:
                    pass
            self._task = None
        pending = list(_running_executor_tasks)
        for t in pending:
            t.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        logger.info("schedule scheduler stopped")

    async def _loop(self) -> None:
        assert self._stop_event is not None
        while not self._stop_event.is_set():
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("schedule scheduler tick failed")
            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=POLL_INTERVAL_SECONDS)
            except asyncio.TimeoutError:
                continue

    async def tick(self) -> int:
        """扫描到期且启用的定时任务并触发；返回本轮到期条数。"""
        if self._tick_lock is None:
            self._tick_lock = asyncio.Lock()
        if self._tick_lock.locked():
            return 0
        async with self._tick_lock:
            now = _local_now()
            schedules = await asyncio.to_thread(db.list_enabled_schedules)
            due: list[dict] = []
            for s in schedules:
                raw_next = s.get("next_run_at")
                if not raw_next:
                    continue
                try:
                    next_dt = datetime.fromisoformat(raw_next)
                    if next_dt.tzinfo is None:
                        next_dt = next_dt.astimezone()
                except Exception as exc:
                    db.update_schedule(
                        s["id"],
                        last_error=f"next_run_at 无法解析：{raw_next!r} ({exc})"[:_LAST_ERROR_LIMIT],
                    )
                    continue
                if next_dt <= now:
                    due.append(s)
            for s in due:
                try:
                    await trigger_schedule(s["id"], trigger="scheduler")
                except ScheduleRunError:
                    # 错误已记录到 last_error 并写日志，继续处理其他任务
                    pass
                except Exception as exc:
                    logger.exception("unexpected schedule trigger error: %s", s.get("id"))
                    try:
                        db.update_schedule(
                            s["id"],
                            last_error=f"调度器触发异常：{type(exc).__name__}: {exc}"[:_LAST_ERROR_LIMIT],
                        )
                    except Exception:
                        logger.exception("failed to persist schedule error: %s", s.get("id"))
                await asyncio.sleep(0)
            return len(due)


scheduler = ScheduleScheduler()