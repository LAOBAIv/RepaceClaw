"""v2.3 R4-P1-01/02 clock tests: local receive time vs issued_at, signed server_time attestation."""
import json

import pytest

from app.phase1 import canonical as c
from app.phase1 import clock

ROOT1 = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
ROOT1_PUB = "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg"
PUB_MAP = {"root_2026_01": ROOT1_PUB}
DEV = "dev_demo_001"


def _att(seq, ms):
    p = {"v": 1, "type": "server_time", "root_kid": "root_2026_01", "device_id": DEV,
         "server_time_ms": ms, "server_time_seq": seq, "issued_at": ms // 1000}
    return c.make_envelope("server_time", p, ROOT1)


def test_status_freshness_boundaries_and_skew():
    t0 = 1_797_650_000_000
    st = clock.record_status_received(clock.TrustClockState(), 1_797_650_000, t0, 5000)
    # 299s / 300s pass
    assert clock.check_status_freshness(st, t0 + 299_000, 1_797_650_000_000 + 299_000, 5000 + 299_000) == "ok"
    assert clock.check_status_freshness(st, t0 + 300_000, 1_797_650_000_000 + 300_000, 5000 + 300_000) == "ok"
    # local 301s while server 299s -> stale
    with pytest.raises(clock.ClockError) as ei:
        clock.check_status_freshness(st, t0 + 301_000, 1_797_650_000_000 + 299_000, 5000 + 301_000)
    assert ei.value.code == "key_status_stale"
    # local 299s while server issued 301s -> stale
    with pytest.raises(clock.ClockError) as ei:
        clock.check_status_freshness(st, t0 + 299_000, 1_797_650_000_000 + 301_000, 5000 + 299_000)
    assert ei.value.code == "key_status_stale"
    # local wall clock rollback -1s -> clock_unsynced
    with pytest.raises(clock.ClockError) as ei:
        clock.check_status_freshness(st, t0 - 1_000, 1_797_650_000_000 + 299_000, 4999)
    assert ei.value.code == "clock_unsynced"
    # issued ahead 6s -> stale
    with pytest.raises(clock.ClockError) as ei:
        clock.check_status_freshness(st, t0, 1_797_650_000_000 - 6_000, 5000)
    assert ei.value.code == "key_status_stale"
    # issued ahead 5s is allowed (future tolerance)
    assert clock.check_status_freshness(st, t0, 1_797_650_000_000 - 5_000, 5000) == "ok"
    # Local age is measured on local receive time; server skew does not get added to local_age.
    # Row "299s" in v2.3 table: both local_age and issued_age are 299s -> allowed regardless of skew sign.
    server_est_299 = 1_797_650_000_000 + 299_000
    for skew in (30_000, -30_000):
        # skew is a property of local clock vs server_time_attestation; now_srv_est already reflects it
        assert clock.check_status_freshness(st, t0 + 299_000, server_est_299, 5000 + 299_000) == "ok"
        # if skew pushes server-issued age to 329s (>300s -> stale; -30s gives 269s -> ok)
        if skew > 0:
            with pytest.raises(clock.ClockError):
                clock.check_status_freshness(st, t0 + 299_000, server_est_299 + skew, 5000 + 299_000)
        else:
            assert clock.check_status_freshness(st, t0 + 299_000, server_est_299 + skew, 5000 + 299_000) == "ok"


def test_signed_server_time_attestation_tamper_replay_and_60s_expiry():
    t0 = 1_797_650_000_000
    st = clock.TrustClockState()
    env = _att(1, t0)
    clock.apply_server_time_attestation(st, env, PUB_MAP, DEV, t0)
    assert st.last_server_time_seq == 1 and st.clock_skew_ms == 0
    assert clock.now_srv_est(st, t0) == t0
    assert clock.now_srv_est(st, t0 + 10_000) == t0 + 10_000
    # 60s boundary healthy; 60s+1 -> clock_unsynced
    assert clock.server_time_healthy(st, t0 + 60_000) is True
    assert clock.server_time_healthy(st, t0 + 60_001) is False
    with pytest.raises(clock.ClockError) as ei:
        clock.now_srv_est(st, t0 + 60_001)
    assert ei.value.code == "clock_unsynced"
    # malformed/tampered envelope: modify payload b64 (supervisor adds 30s) -> invalid, state unchanged
    bad = dict(env)
    bad_payload = json.loads(c.b64url_decode(env["payload"]).decode("utf-8"))
    bad_payload["server_time_ms"] = t0 + 30_000
    bad_payload["issued_at"] = (t0 + 30_000) // 1000
    bad["payload"] = c.b64url_encode(c.canonical_bytes(bad_payload))
    before = (st.last_server_time_seq, st.last_server_time_ms, st.last_server_time_at)
    with pytest.raises(clock.ClockError) as ei:
        clock.apply_server_time_attestation(st, bad, PUB_MAP, DEV, t0 + 1000)
    assert ei.value.code == "server_time_invalid"
    assert (st.last_server_time_seq, st.last_server_time_ms, st.last_server_time_at) == before
    # replay old seq/ms -> server_time_replayed, no update
    with pytest.raises(clock.ClockError) as ei:
        clock.apply_server_time_attestation(st, env, PUB_MAP, DEV, t0 + 2000)
    assert ei.value.code == "server_time_replayed"
    # 40s reconnect: new seq (+40s) recovers
    env2 = _att(2, t0 + 40_000)
    clock.apply_server_time_attestation(st, env2, PUB_MAP, DEV, t0 + 40_000)
    assert st.last_server_time_seq == 2 and clock.now_srv_est(st, t0 + 40_000) == t0 + 40_000
    # regressed ms even with higher seq -> replayed
    env3 = _att(3, t0 + 39_000)
    with pytest.raises(clock.ClockError) as ei:
        clock.apply_server_time_attestation(st, env3, PUB_MAP, DEV, t0 + 40_000)
    assert ei.value.code == "server_time_replayed"
    # unknown root / wrong device -> invalid
    other_pub = {"root_x": c.public_key_from_seed_hex("20" * 32)}
    with pytest.raises(clock.ClockError) as ei:
        clock.apply_server_time_attestation(st, _att(4, t0 + 50_000), other_pub, DEV, t0 + 50_000)
    assert ei.value.code == "server_time_invalid"
    with pytest.raises(clock.ClockError) as ei:
        clock.apply_server_time_attestation(st, _att(4, t0 + 50_000), PUB_MAP, "dev_other", t0 + 50_000)
    assert ei.value.code == "server_time_invalid"
    # skew >30s -> clock_unsynced even with fresh attestation
    st2 = clock.TrustClockState()
    clock.apply_server_time_attestation(st2, _att(1, t0), PUB_MAP, DEV, t0 - 30_001)
    assert clock.server_time_healthy(st2, t0 - 30_001) is False
    with pytest.raises(clock.ClockError) as ei:
        clock.now_srv_est(st2, t0 - 30_001)
    assert ei.value.code == "clock_unsynced"