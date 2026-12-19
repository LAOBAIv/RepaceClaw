"""WP1: RC-CANON-1 / RC-SIG-CANON-1 Golden Vectors GV-1..6, SIG-1..3 + negatives."""
import hashlib

import pytest

from app.phase1 import canonical as c

ROOT1_SEED = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
ROOT2_SEED = "202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f"
ROOT1_PUB = "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg"
ROOT2_PUB = "Kay64UG8yvCyLhqU000LxzYeUm0L_hLIl5S8kyKWbdc"
K12_PUB = "JUO5L_EJVRFHatyDadtt3JM2ZaEZeN2hQE7hBmypVZ0"
K11_PUB = "F0VTtFbd38aQjsqxwQH-arIeK6oGF3lbfUOmNIKZP9U"
PWD_HASH = "8658fef6810dbd166040d2199253cdd44af6bc87b5e81f3fb07974efde499c31"


def _digest(envelope):
    return c.action_digest(envelope)


def test_public_keys_derived_from_test_seeds():
    assert c.public_key_from_seed_hex(ROOT1_SEED) == ROOT1_PUB
    assert c.public_key_from_seed_hex(ROOT2_SEED) == ROOT2_PUB


def test_gv1_submit_form_basic_key_sorting():
    env = {
        "v": 1, "action": "browser.submit_form", "task_id": "t_demo_001",
        "step_id": "step-0001", "target": "https://erp.example.com/order/submit?b=2&a=1",
        "params": {"selector": "#submit-order"},
    }
    assert c.canonical_dumps(env) == (
        '{"action":"browser.submit_form","params":{"selector":"#submit-order"},'
        '"step_id":"step-0001","target":"https://erp.example.com/order/submit?b=2&a=1",'
        '"task_id":"t_demo_001","v":1}'
    )
    assert _digest(env) == "sha256:d024715a56bb9c93a19d62272b65930c79115709899bfa71058caa101bb2f79d"


def test_gv2_always_sensitive_set_cookie():
    assert c.sensitive_sha256("P@ssw0rd!") == PWD_HASH
    env = {
        "v": 1, "action": "browser.set_cookie", "task_id": "t_demo_001",
        "step_id": "step-0002", "target": "https://erp.example.com/login",
        "params": {"name": "session", "value": {"$redacted": True, "$sensitive_sha256": PWD_HASH}},
    }
    assert _digest(env) == "sha256:13e49416cf055de8c7f52dcb3e800036e5511b9c0bd6cdc5d02d7be3465c1b27"


def test_gv3_upload_file_hash_fixed():
    content = b"a" * 48213
    sha = hashlib.sha256(content).hexdigest()
    assert sha == "5088ecd4b1b2b598547dfc0344b2b3c2ca9b590d1c9c2904963a9583b5f62ba2"
    env = {
        "v": 1, "action": "browser.upload_file", "task_id": "t_demo_001",
        "step_id": "step-0003", "target": "https://erp.example.com/upload",
        "params": {"selector": "input[type=file]", "files": [{
            "name": "报价单-2026年12月.xlsx", "size_bytes": 48213, "sha256": sha,
        }]},
    }
    assert c.canonical_dumps(env) == (
        '{"action":"browser.upload_file","params":{"files":[{"name":"报价单-2026年12月.xlsx",'
        '"sha256":"5088ecd4b1b2b598547dfc0344b2b3c2ca9b590d1c9c2904963a9583b5f62ba2",'
        '"size_bytes":48213}],"selector":"input[type=file]"},"step_id":"step-0003",'
        '"target":"https://erp.example.com/upload","task_id":"t_demo_001","v":1}'
    )
    assert _digest(env) == "sha256:d10e55401e614e67bfc1b9fbe0be8868a7cad1fed62c86b969d300096d3f8c45"


def test_gv4_password_dom_forced_redaction():
    env = {
        "v": 1, "action": "browser.type", "task_id": "t_demo_001",
        "step_id": "step-0004", "target": "https://erp.example.com/login",
        "params": {"selector": "#password", "value": {"$redacted": True, "$sensitive_sha256": PWD_HASH}},
    }
    assert _digest(env) == "sha256:8fee6125a575839fb5e190d78c45544b4af2c3cc7ae6e315215aa25f6346ede6"


def test_gv5_navigate_url_normalization():
    raw = ("HTTPS://ERP.Example.COM:443/a/./b/../订单目录/%7euser/报价单%20final.xlsx"
           "?name=%e6%8a%a5%e4%bb%b7%20单&x=a+b#frag")
    target = ("https://erp.example.com/a/%E8%AE%A2%E5%8D%95%E7%9B%AE%E5%BD%95/~user/"
              "%E6%8A%A5%E4%BB%B7%E5%8D%95%20final.xlsx?name=%E6%8A%A5%E4%BB%B7%20%E5%8D%95&x=a+b")
    assert c.normalize_url(raw) == target
    env = {"v": 1, "action": "browser.navigate", "task_id": "t_demo_001",
           "step_id": "step-0005", "target": c.normalize_url(raw), "params": {}}
    assert c.canonical_dumps(env) == (
        '{"action":"browser.navigate","params":{},"step_id":"step-0005","target":"' + target +
        '","task_id":"t_demo_001","v":1}'
    )
    assert _digest(env) == "sha256:e836f9e19ebe3d341e484a600803b69d6fd4f4a9516e1d164f62f8e918c66fd8"


def test_gv6_key_press():
    env = {"v": 1, "action": "browser.key_press", "task_id": "t_demo_001",
           "step_id": "step-0006", "target": "https://erp.example.com/form",
           "params": {"key": "a", "modifiers": ["control"]}}
    assert c.canonical_dumps(env) == (
        '{"action":"browser.key_press","params":{"key":"a","modifiers":["control"]},'
        '"step_id":"step-0006","target":"https://erp.example.com/form","task_id":"t_demo_001","v":1}'
    )
    assert _digest(env) == "sha256:4cdb87e9e762e82431db7e762af2e41868a8f2b210f9ce2aadb897b6b3d3d2c0"


def test_canonical_edge_cases_and_negative_vectors():
    # no ASCII escaping of Chinese; control char escaped; NFC normalized
    assert c.canonical_dumps({"é": "中\u0001"}) == '{"é":"中\\u0001"}'
    assert c.canonical_dumps({"e\u0301": 1}) == c.canonical_dumps({"é": 1})
    # __proto__ is a normal data key in canonical form (no JS prototype semantics)
    assert c.canonical_dumps({"__proto__": {"x": 1}}) == '{"__proto__":{"x":1}}'
    # duplicate keys after NFC rejected
    with pytest.raises(c.ContractError) as ei:
        c.canonical_from_json('{"é":1,"e\\u0301":2}')
    assert ei.value.code == "canonical_duplicate_key"
    # float forbidden (including 1.0 / -0.0 / exponent)
    for val in (1.0, -0.0, 1e3):
        with pytest.raises(c.ContractError) as ei:
            c.canonical_dumps({"x": val})
        assert ei.value.code == "canonical_float_forbidden"
    # int beyond 2^53-1 rejected
    with pytest.raises(c.ContractError):
        c.canonical_dumps({"x": 2 ** 53})
    assert c.canonical_dumps({"x": 2 ** 53 - 1}).endswith("9007199254740991}")
    # URL rejections
    for bad in ("https://user:pass@erp.example.com/a", "ftp://erp.example.com/a",
                "http://127.0.0.1/a", "http://[::1]/a", "javascript:alert(1)"):
        with pytest.raises(c.ContractError):
            c.normalize_url(bad)
    # url_redacted v2.3 R4-P2-01 / P2-03: RC-URL-1 normalized (scheme/host/path/query keys) + values redacted
    assert c.url_redacted("https://erp.example.com/x?a=1&b=two&flag") == \
        "https://erp.example.com/x?a=%3Credacted%3E&b=%3Credacted%3E&flag=%3Credacted%3E"
    assert c.url_redacted("HTTPS://ERP.Example.COM:443/a/../x/%7euser?b=2&a=1&flag&empty=") == \
        ("https://erp.example.com/x/~user?b=%3Credacted%3E&a=%3Credacted%3E"
         "&flag=%3Credacted%3E&empty=%3Credacted%3E")
    assert c.url_redacted("http://ERP.example.com:80/a") == "http://erp.example.com/a"
    assert c.url_redacted("https://erp.example.com/x?") == "https://erp.example.com/x"
    assert c.url_redacted("https://例子.测试/x?q=1") == \
        "https://xn--fsqu00a.xn--0zwm56d/x?q=%3Credacted%3E"
    assert c.url_redacted("https://erp.example.com/a%20b?k=v") == \
        "https://erp.example.com/a%20b?k=%3Credacted%3E"


# ---------------- RC-SIG-CANON-1 SIG-1..3 ----------------

SIG1_ENV = {
    "v": 1, "type": "broker_key_bundle", "root_kid": "root_2026_01",
    "device_id": "dev_demo_001", "tenant_id": "repaceclaw",
    "device_fingerprint_sha256": "d148a3bf8027fe2dedf8872f780c0ede77bf6410aef34cfc7a59b88b81b5f78f",
    "bundle_seq": 12, "issued_at": 1797650000,
    "keys": [
        {"kid": "dev_demo_001_k12", "approval_pub": K12_PUB, "not_before": 1797650000,
         "not_after": 1797736400, "status": "active"},
        {"kid": "dev_demo_001_k11", "approval_pub": K11_PUB, "not_before": 1797563600,
         "not_after": 1797650300, "status": "previous"},
    ],
}
SIG2_ENV = {
    "v": 1, "type": "broker_key_status", "root_kid": "root_2026_01",
    "device_id": "dev_demo_001", "status_seq": 341, "issued_at": 1797650030,
    "bundle_seq": 12, "max_age_s": 300, "active_kids": ["dev_demo_001_k12"],
    "revoked": [{"kid": "dev_demo_001_k10", "revoke_at": 1797649000}],
}
SIG3_ENV = {
    "v": 1, "type": "root_rotation", "old_root_kid": "root_2026_01",
    "new_root_kid": "root_2026_02", "new_root_pub": ROOT2_PUB,
    "issued_at": 1797650100, "activate_at": 1797650400,
    "old_not_after": 1797823200, "rotation_seq": 1,
}

SIG1_B64 = (
    "eyJidW5kbGVfc2VxIjoxMiwiZGV2aWNlX2ZpbmdlcnByaW50X3NoYTI1NiI6ImQxNDhhM2JmODAyN2ZlMmRl"
    "ZGY4ODcyZjc4MGMwZWRlNzdiZjY0MTBhZWYzNGNmYzdhNTliODhiODFiNWY3OGYiLCJkZXZpY2VfaWQiOiJk"
    "ZXZfZGVtb18wMDEiLCJpc3N1ZWRfYXQiOjE3OTc2NTAwMDAsImtleXMiOlt7ImFwcHJvdmFsX3B1YiI6IkpV"
    "TzVMX0VKVlJGSGF0eURhZHR0M0pNMlphRVplTjJoUUU3aEJteXBWWjAiLCJraWQiOiJkZXZfZGVtb18wMDFf"
    "azEyIiwibm90X2FmdGVyIjoxNzk3NzM2NDAwLCJub3RfYmVmb3JlIjoxNzk3NjUwMDAwLCJzdGF0dXMiOiJh"
    "Y3RpdmUifSx7ImFwcHJvdmFsX3B1YiI6IkYwVlR0RmJkMzhhUWpzcXh3UUgtYXJJZUs2b0dGM2xiZlVPbU5J"
    "S1pQOVUiLCJraWQiOiJkZXZfZGVtb18wMDFfazExIiwibm90X2FmdGVyIjoxNzk3NjUwMzAwLCJub3RfYmVm"
    "b3JlIjoxNzk3NTYzNjAwLCJzdGF0dXMiOiJwcmV2aW91cyJ9XSwicm9vdF9raWQiOiJyb290XzIwMjZfMDEi"
    "LCJ0ZW5hbnRfaWQiOiJyZXBhY2VjbGF3IiwidHlwZSI6ImJyb2tlcl9rZXlfYnVuZGxlIiwidiI6MX0"
)
SIG2_B64 = (
    "eyJhY3RpdmVfa2lkcyI6WyJkZXZfZGVtb18wMDFfazEyIl0sImJ1bmRsZV9zZXEiOjEyLCJkZXZpY2VfaWQi"
    "OiJkZXZfZGVtb18wMDEiLCJpc3N1ZWRfYXQiOjE3OTc2NTAwMzAsIm1heF9hZ2VfcyI6MzAwLCJyZXZva2Vk"
    "IjpbeyJraWQiOiJkZXZfZGVtb18wMDFfazEwIiwicmV2b2tlX2F0IjoxNzk3NjQ5MDAwfV0sInJvb3Rfa2lk"
    "Ijoicm9vdF8yMDI2XzAxIiwic3RhdHVzX3NlcSI6MzQxLCJ0eXBlIjoiYnJva2VyX2tleV9zdGF0dXMiLCJ2"
    "IjoxfQ"
)
SIG3_B64 = (
    "eyJhY3RpdmF0ZV9hdCI6MTc5NzY1MDQwMCwiaXNzdWVkX2F0IjoxNzk3NjUwMTAwLCJuZXdfcm9vdF9raWQi"
    "OiJyb290XzIwMjZfMDIiLCJuZXdfcm9vdF9wdWIiOiJLYXk2NFVHOHl2Q3lMaHFVMDAwTHh6WWVVbTBMX2hM"
    "SWw1UzhreUtXYmRjIiwib2xkX25vdF9hZnRlciI6MTc5NzgyMzIwMCwib2xkX3Jvb3Rfa2lkIjoicm9vdF8y"
    "MDI2XzAxIiwicm90YXRpb25fc2VxIjoxLCJ0eXBlIjoicm9vdF9yb3RhdGlvbiIsInYiOjF9"
)
SIG1_SIG = "_jwZ6lNdiQqLyXzb7LgwSrvDN5neofFd9KIdsD1YrLYtk7y6bNcR8Xa8ww_tgc9loZOIM7nAJZW_0JLfTUvbDg"
SIG2_SIG = "sbKJd2thDSuYpjtNOgyyyiCqDEf-QV0OIfPElSoc2yGiVfgjEuI7RC9tYUIH6Huqs68oU1IP-Oq0UBlP8b-fAw"
SIG3_SIG = "mYUvOelDrso1RCfCwkxdfshC7ab7WHq3Qf2Ey6wbpBkV-w29M1UWkyi6imI2lYLZHJ-kOnS2FhEwbaJxNbTMCg"


@pytest.mark.parametrize("kind,payload,b64,sha,sig", [
    ("bundle", SIG1_ENV, SIG1_B64, "fa824f310128800187469e1ad4db2d142dd51aaa54a03479f973d85a9dc661c1", SIG1_SIG),
    ("status", SIG2_ENV, SIG2_B64, "70aad4f8b704fae4662a7a9ca64e46452df96fb0cecfde6314c840f06c91831c", SIG2_SIG),
    ("root_rotation", SIG3_ENV, SIG3_B64, "da39e3225773f8960f231c5a1ce993ba400c2621c64512154944d94d235f82df", SIG3_SIG),
])
def test_sig_golden_vectors(kind, payload, b64, sha, sig):
    c.validate_payload(kind, payload)
    canon = c.canonical_bytes(payload)
    assert hashlib.sha256(canon).hexdigest() == sha
    assert c.b64url_encode(canon) == b64
    assert c.sign_payload(c.SIG_DOMAINS[kind], payload, ROOT1_SEED) == sig
    assert c.verify_payload(c.SIG_DOMAINS[kind], payload, sig, ROOT1_PUB) is True
    # verify by raw base64 payload bytes (never re-serialize)
    assert c.verify_payload_bytes(c.SIG_DOMAINS[kind], c.b64url_decode(b64), sig, ROOT1_PUB) is True
    # wrong domain/pub fails
    assert c.verify_payload(c.SIG_DOMAINS[kind], payload, sig, ROOT2_PUB) is False
    # tampered signature fails
    bad = ("A" if sig[0] != "A" else "B") + sig[1:]
    assert c.verify_payload(c.SIG_DOMAINS[kind], payload, bad, ROOT1_PUB) is False


def test_sig_envelopes_and_server_time():
    pub_map = {"root_2026_01": ROOT1_PUB, "root_2026_02": ROOT2_PUB}
    for kind, payload in [("bundle", SIG1_ENV), ("status", SIG2_ENV)]:
        env = c.make_envelope(kind, payload, ROOT1_SEED)
        assert c.verify_envelope(kind, env, pub_map) == payload
        tampered = dict(env)
        tampered["payload"] = c.b64url_encode(c.canonical_bytes({**payload, "issued_at": payload["issued_at"] + 1}))
        with pytest.raises(c.ContractError):
            c.verify_envelope(kind, tampered, pub_map)
    rot = c.make_envelope("root_rotation", SIG3_ENV, ROOT1_SEED)
    assert rot["signer_root_kid"] == "root_2026_01"
    assert c.verify_envelope("root_rotation", rot, pub_map) == SIG3_ENV
    # server_time v2.3 signed attestation
    st = {"v": 1, "type": "server_time", "root_kid": "root_2026_01",
          "device_id": "dev_demo_001", "server_time_ms": 1797650000123,
          "server_time_seq": 1, "issued_at": 1797650000}
    env = c.make_envelope("server_time", st, ROOT1_SEED)
    assert c.verify_envelope("server_time", env, pub_map) == st
    # seq 0 / inconsistent issued_at rejected by schema
    for bad in ({**st, "server_time_seq": 0}, {**st, "issued_at": 1797650001}):
        with pytest.raises(c.ContractError) as ei:
            c.validate_payload("server_time", bad)
        assert ei.value.code == "sig_payload_schema_invalid"
    # schema strictness: unexpected worker-supplied sensitive field rejected
    with pytest.raises(c.ContractError):
        c.validate_payload("status", {**SIG2_ENV, "sensitive": True})
    # b64 invalid padding / chars
    with pytest.raises(c.ContractError):
        c.b64url_decode("abc=")
    with pytest.raises(c.ContractError):
        c.b64url_decode("ab+c")