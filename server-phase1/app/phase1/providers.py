"""ExecutorProvider registry (Phase 1: ResidentDeviceExecutor enabled interface; server placeholder hard-disabled)."""
from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Optional

from .. import config, db
from . import store


class ExecutorProvider(ABC):
    provider_id: str
    display_name: str
    execution_side: str
    implemented: bool

    @abstractmethod
    def describe(self, principal: dict) -> dict:
        raise NotImplementedError

    def is_selectable(self, principal: dict) -> bool:
        return bool(self.describe(principal).get("selectable"))


class ResidentDeviceExecutor(ExecutorProvider):
    """Phase 1 real provider boundary for resident Windows device execution.

    WP1 implements the provider registry/interface and control-plane state machine only;
    no device WebSocket worker/sidecar/Chrome execution is started by this class.
    """
    provider_id = "device_local"
    display_name = "常驻设备执行器（本地 Windows）"
    execution_side = "resident_device"
    implemented = True
    supported_runtimes = ["windows_browser"]

    def describe(self, principal: dict) -> dict:
        tenant_id = principal.get("tenant_id") or config.DEFAULT_TENANT
        if not store.runtime_enabled(tenant_id):
            return {
                "provider": self.provider_id,
                "display_name": self.display_name,
                "execution_side": self.execution_side,
                "supported_runtimes": list(self.supported_runtimes),
                "implemented": True,
                "enabled": False,
                "available": False,
                "selectable": False,
                "reason": "runtime_disabled",
            }
        online = 0
        devices = store.list_runtime_devices(principal)
        now = store.now_ms()
        for d in devices:
            if not d.get("approved") or not d.get("runtime_enabled") or d.get("disabled_at"):
                continue
            if d.get("tenant_id") and d.get("tenant_id") != tenant_id:
                continue
            last = d.get("last_seen")
            if last and now - int(last) <= store.DEVICE_TIMEOUT_S * 1000:
                online += 1
        available = online > 0
        return {
            "provider": self.provider_id,
            "display_name": self.display_name,
            "execution_side": self.execution_side,
            "supported_runtimes": list(self.supported_runtimes),
            "implemented": True,
            "enabled": True,
            "available": available,
            "selectable": available,
            "reason": None if available else "no_online_device",
            "online_approved_devices": online,
        }


class ServerExecutorProvider(ExecutorProvider):
    """Reserved placeholder. ALWAYS disabled, regardless of SERVER_EXECUTOR_ENABLED env."""
    provider_id = "server_reserved"
    display_name = "服务器执行器（保留占位，未实现）"
    execution_side = "control_plane_reserved"
    implemented = False
    supported_runtimes: list[str] = []

    def describe(self, principal: Optional[dict] = None) -> dict:
        return {
            "provider": self.provider_id,
            "display_name": self.display_name,
            "execution_side": self.execution_side,
            "supported_runtimes": list(self.supported_runtimes),
            "implemented": False,
            "enabled": False,
            "available": False,
            "selectable": False,
            "reason": "reserved_not_implemented",
            "hard_disabled": True,
            "server_executor_enabled_env": bool(config.SERVER_EXECUTOR_ENABLED),
        }


_PROVIDERS: list[ExecutorProvider] = [ResidentDeviceExecutor(), ServerExecutorProvider()]


def list_providers(principal: dict) -> list[dict]:
    return [p.describe(principal) for p in _PROVIDERS]


def get_provider(provider_id: str) -> Optional[ExecutorProvider]:
    for p in _PROVIDERS:
        if p.provider_id == provider_id:
            return p
    return None


def is_provider_enabled(provider_id: str) -> bool:
    """Hard gate: server executor is never enabled in Phase 1."""
    if provider_id == ServerExecutorProvider.provider_id:
        return False
    p = get_provider(provider_id)
    return isinstance(p, ResidentDeviceExecutor)