"""任务执行入口：委托给 LangGraph 编排图。

保留此模块作为 tasks 路由与编排层之间的稳定接口，
后续替换编排实现（如多 Agent 协同）时，路由层无需改动。
"""
from .orchestrator import run_graph


async def run_task(task_id: str) -> None:
    await run_graph(task_id)
