"""桌面 Agent 底座 - 中控服务入口。"""
from contextlib import asynccontextmanager

from fastapi import FastAPI, Response
from fastapi.middleware.cors import CORSMiddleware

from . import db, wecom_plugin
from .routers import agent_ws, admin, admin_assistant, auth, chat, connectors, devices, mobile, models, plans, prefs, schedules, sessions, skills, tasks, tenant
from .routers import acl as acl_router
from .routers import data, system, plugins
from .routers import artifacts
from .phase1 import router as phase1_router
from .phase1 import ws as phase1_ws
from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse


@asynccontextmanager
async def lifespan(app: FastAPI):
    db.init_db()
    try:
        await wecom_plugin.startup()
    except Exception as exc:
        print(f"[wecom] startup cleanup failed: {type(exc).__name__}")
    from .scheduler import scheduler as schedule_scheduler
    schedule_scheduler.start()
    try:
        yield
    finally:
        await schedule_scheduler.stop()


app = FastAPI(
    title="Desktop Agent Control Plane",
    version="0.1.0",
    description="多设备桌面智能体中控服务（MVP 骨架）",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth.router)
app.include_router(devices.router)
app.include_router(tasks.router)
app.include_router(sessions.router)
app.include_router(acl_router.router)
app.include_router(data.router)
app.include_router(artifacts.router)
app.include_router(system.router)
app.include_router(models.router)
app.include_router(plans.router)
app.include_router(connectors.router)
app.include_router(plugins.router)
app.include_router(schedules.router)
app.include_router(skills.router)
app.include_router(prefs.router)
app.include_router(admin.router)
app.include_router(admin_assistant.router)
app.include_router(mobile.router)
app.include_router(tenant.router)
app.include_router(chat.router)
app.include_router(agent_ws.router)
app.include_router(phase1_router.router)
app.include_router(phase1_ws.router)


@app.exception_handler(HTTPException)
async def _http_exception_handler(request: Request, exc: HTTPException):
    detail = exc.detail
    if isinstance(detail, dict) and "code" in detail:
        error = detail
    else:
        error = {"code": "http_error", "message": str(detail)}
    return JSONResponse(status_code=exc.status_code,
                        content={"ok": False, "data": None, "error": error})


@app.get("/health")
async def health():
    return {"status": "ok", "version": app.version}


@app.head("/health")
async def health_head():
    return Response(status_code=200)


@app.get("/")
async def root():
    return {"service": "desktop-agent-control-plane", "docs": "/docs"}
