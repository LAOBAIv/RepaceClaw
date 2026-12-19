"""v2.3 R4-P1-01/02: Broker trust clock helpers (pure functions; no persistence/wallclock reads).

The transport (Supervisor) is untrusted: plaintext `server_time` must never be passed to
`apply_server_time_attestation`; only signed `server_time_attestation` envelopes are accepted.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Optional

from .canonical import ContractError, verify_envelope

KEY_STATUS_MAX_AGE_MS = 300_000
KEY_STATUS_FUTURE_SKEW_MS = 5_000
SERVER_TIME_MAX_SKEW_MS = 30_000
SERVER_TIME_MAX_AGE_MS = 60_000


class ClockError(Exception):
    def __init__(self, code: str, message: str = ""):
        super().__init__(code)
        self.code = code
        self.message = message or code


@dataclass
class TrustClockState:
    last_status_received_utc: Optional[int] = None   # epoch ms, local receive wall clock
    last_status_received_mono_ms: Optional[int] = None
    last_status_issued_at: Optional[int] = None      # seconds, payload issued_at
    last_server_time_seq: int = 0
    last_server_time_ms: Optional[int] = None
    last_server_time_at: Optional[int] = None        # local_rx_utc_ms
    clock_skew_ms: Optional[int] = None


def record_status_received(state: TrustClockState, payload_issued_at: int,
                           now_utc_ms: int, now_mono_ms: Optional[int] = None) -> TrustClockState:
    """Store local receive time separately from server-issued timestamp."""
    state.last_status_received_utc = int(now_utc_ms)
    state.last_status_received_mono_ms = int(now_mono_ms) if now_mono_ms is not None else None
    state.last_status_issued_at = int(payload_issued_at)
    return state


def apply_server_time_attestation(state: TrustClockState, envelope: dict,
                                  root_pubs: dict[str, str], device_id: str,
                                  local_rx_utc_ms: int) -> TrustClockState:
    """Verify + anti-replay update; raises ClockError without mutating `state` on failure."""
    try:
        payload = verify_envelope("server_time", envelope, root_pubs)
    except ContractError as exc:
        raise ClockError("server_time_invalid", exc.code)
    if payload.get("device_id") != device_id:
        raise ClockError("server_time_invalid", "device_id mismatch")
    seq = int(payload["server_time_seq"])
    st_ms = int(payload["server_time_ms"])
    if seq <= state.last_server_time_seq:
        raise ClockError("server_time_replayed", "seq not increasing")
    if state.last_server_time_ms is not None and st_ms < state.last_server_time_ms:
        raise ClockError("server_time_replayed", "server_time_ms regressed")
    # Only mutate after all checks pass.
    state.last_server_time_seq = seq
    state.last_server_time_ms = st_ms
    state.last_server_time_at = int(local_rx_utc_ms)
    state.clock_skew_ms = st_ms - int(local_rx_utc_ms)
    return state


def server_time_healthy(state: TrustClockState, local_now_utc_ms: int) -> bool:
    if state.last_server_time_at is None or state.clock_skew_ms is None:
        return False
    if abs(state.clock_skew_ms) > SERVER_TIME_MAX_SKEW_MS:
        return False
    age = int(local_now_utc_ms) - state.last_server_time_at
    return 0 <= age <= SERVER_TIME_MAX_AGE_MS


def now_srv_est(state: TrustClockState, local_now_utc_ms: int) -> int:
    """Derived monotonic estimate; never accept unsigned/plaintext server_time input."""
    if state.last_server_time_ms is None or state.last_server_time_at is None:
        raise ClockError("clock_unsynced", "no valid server_time_attestation")
    if not server_time_healthy(state, local_now_utc_ms):
        raise ClockError("clock_unsynced", "stale or skewed server_time_attestation")
    elapsed = max(0, int(local_now_utc_ms) - state.last_server_time_at)
    return int(state.last_server_time_ms) + elapsed


def check_status_freshness(state: TrustClockState, now_utc_ms: int,
                           now_srv_est_ms: Optional[int] = None,
                           now_mono_ms: Optional[int] = None) -> str:
    """Returns 'ok' or raises ClockError with v2.3 §1.1 code."""
    if state.last_status_received_utc is None or state.last_status_issued_at is None:
        raise ClockError("key_status_stale", "no status received")
    local_age = int(now_utc_ms) - int(state.last_status_received_utc)
    if local_age < 0:
        raise ClockError("clock_unsynced", "local wall clock rolled back")
    if local_age > KEY_STATUS_MAX_AGE_MS:
        raise ClockError("key_status_stale", "local status age > 300s")
    if state.last_status_received_mono_ms is not None and now_mono_ms is not None:
        mono_age = int(now_mono_ms) - int(state.last_status_received_mono_ms)
        if mono_age < 0:
            raise ClockError("clock_unsynced", "monotonic clock rolled back")
        if mono_age > KEY_STATUS_MAX_AGE_MS:
            raise ClockError("key_status_stale", "local monotonic status age > 300s")
    if now_srv_est_ms is not None:
        issued_age = int(now_srv_est_ms) - int(state.last_status_issued_at) * 1000
        if issued_age < -KEY_STATUS_FUTURE_SKEW_MS or issued_age > KEY_STATUS_MAX_AGE_MS:
            raise ClockError("key_status_stale", "server-issued status age outside -5s..300s")
    return "ok"