//! WP5 local native-tls (SChannel) wss integration against the server-phase1 WP3 fixture
//! served over TLS by `_spike/bu-browseruse-1012/wp5/wp5_wss_serve.py`.
//!
//! G1/spike only: loopback only, temp fixture DB, no production, no real Chrome/CDP.
//! Run:
//!   RC_WP5_WSS_FIXTURE_JSON=<workdir>/fixture.json cargo test --offline -j 1 \
//!     --test wp5_wss_e2e -- --ignored --nocapture
//!
//! Verifies:
//!  1. wss via `TlsTransport::connect("localhost", 127.0.0.1:<port>, ..., &[ca.pem])`
//!     succeeds with self-signed CA + hostname verification.
//!  2. Same server without extra CA root is rejected (untrusted certificate).
//!  3. Hostname mismatch ("wrong.example.invalid") with CA root is rejected.
//!  4. Full signed wss session: hello -> signed server_time_attestation -> key_bundle ->
//!     lease -> approval_request -> HTTPS decision -> broker_grant Ed25519 verify.

use repaceclaw_phase1_core::approval_token::{
    verify_approval_token, ApprovalKey, ApprovalKeyRegistry, ApprovalKeyStatus,
};
use repaceclaw_phase1_core::crypto::{
    b64url_decode, ed25519_public_from_seed, ed25519_verify,
};
use repaceclaw_phase1_core::json::{self, Json};
use repaceclaw_phase1_core::server_time::{RootKey, RootKeyStatus, RootKeyStore};
use repaceclaw_phase1_core::tls_transport::TlsTransport;
use repaceclaw_phase1_core::transport::ByteTransport;
use repaceclaw_phase1_core::ws_client::{SupervisorEvent, WsSupervisorSession};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const BUNDLE_DOMAIN: &[u8] = b"rc-broker-key-bundle-v1\n";

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
}

fn f_str<'a>(v: &'a Json, k: &str) -> &'a str {
    v.get(k).and_then(Json::as_str).unwrap_or_else(|| panic!("missing str field {k}: {v:?}"))
}

fn recv_until<T: ByteTransport, F: Fn(&Json) -> bool>(
    sess: &mut WsSupervisorSession<T>,
    want: &str,
    pred: F,
) -> Json {
    for _ in 0..50 {
        let ev = sess.recv_event(now_ms()).unwrap_or_else(|e| panic!("recv waiting {want}: {e:?}"));
        match ev {
            SupervisorEvent::Generic(frame) => {
                let typ = frame.get("type").and_then(Json::as_str).unwrap_or("");
                if typ == want && pred(&frame) {
                    return frame;
                }
                eprintln!("[wp5-wss recv other] {typ}");
            }
            other => eprintln!("[wp5-wss recv event] {other:?}"),
        }
    }
    panic!("timeout waiting for {want}");
}

fn https_post_decision(addr: &str, host_header: &str, ca_pem: &[u8], approval_id: &str, token: &str) -> String {
    let body = r#"{"decision":"allow"}"#;
    let path = format!("/api/v1/runtime/approvals/{approval_id}/decision");
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: {host_header}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let mut t = TlsTransport::connect("localhost", addr, Duration::from_secs(5), &[ca_pem])
        .expect("TLS connect for HTTPS decision");
    t.write_all(req.as_bytes()).unwrap();
    let mut resp = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match t.read_some(&mut buf) {
            Ok(0) => break,
            Ok(n) => resp.extend_from_slice(&buf[..n]),
            Err(e) => {
                if resp.is_empty() {
                    panic!("HTTPS decision read failed: {e}");
                }
                break;
            }
        }
    }
    String::from_utf8_lossy(&resp).into_owned()
}

fn verify_key_bundle_and_build_registry(frame: &Json, root_pub: &[u8; 32], device_id: &str) -> (ApprovalKeyRegistry, Vec<String>) {
    let env = frame.get("envelope").expect("key_bundle.envelope");
    let payload_b64 = f_str(env, "payload").to_string();
    let sig_b64 = f_str(env, "signature").to_string();
    let root_kid = f_str(env, "root_kid").to_string();
    let payload_bytes = b64url_decode(&payload_b64).expect("b64url payload");
    let sig = b64url_decode(&sig_b64).expect("b64url signature");
    assert_eq!(sig.len(), 64);
    let mut msg = Vec::new();
    msg.extend_from_slice(BUNDLE_DOMAIN);
    msg.extend_from_slice(&payload_bytes);
    assert!(ed25519_verify(root_pub, &sig, &msg), "root-signed key_bundle signature must verify");
    let payload = json::parse(std::str::from_utf8(&payload_bytes).unwrap()).unwrap();
    assert_eq!(payload.get("type").and_then(Json::as_str), Some("broker_key_bundle"));
    assert_eq!(payload.get("device_id").and_then(Json::as_str), Some(device_id));
    assert_eq!(payload.get("root_kid").and_then(Json::as_str), Some(root_kid.as_str()));
    let mut reg = ApprovalKeyRegistry::new();
    let mut kids = Vec::new();
    for k in payload.get("keys").and_then(Json::as_array).expect("keys array") {
        let kid = f_str(k, "kid").to_string();
        let pub_raw = b64url_decode(f_str(k, "approval_pub")).expect("approval_pub b64url");
        let public_key: [u8; 32] = pub_raw.try_into().expect("approval_pub 32 bytes");
        let status = match f_str(k, "status") {
            "active" => ApprovalKeyStatus::Active,
            "previous" => ApprovalKeyStatus::Previous,
            "revoked" => ApprovalKeyStatus::Revoked,
            other => panic!("unknown key status {other}"),
        };
        reg.insert(ApprovalKey {
            kid: kid.clone(),
            public_key,
            not_before_s: k.get("not_before").and_then(Json::as_i64).unwrap(),
            not_after_s: k.get("not_after").and_then(Json::as_i64).unwrap(),
            status,
        });
        kids.push(kid);
    }
    (reg, kids)
}

#[test]
#[ignore = "requires local TLS fixture: RC_WP5_WSS_FIXTURE_JSON=<workdir>/fixture.json"]
fn wp5_native_tls_wss_local_server_verification_and_full_session() {
    let fixture_path = std::env::var("RC_WP5_WSS_FIXTURE_JSON").expect("set RC_WP5_WSS_FIXTURE_JSON");
    let fixture = json::parse(&std::fs::read_to_string(&fixture_path).expect("read fixture")).unwrap();
    let ws_url = f_str(&fixture, "ws_url").to_string();
    let http_base = f_str(&fixture, "http_base").to_string();
    let port = fixture.get("port").and_then(Json::as_i64).expect("port");
    let device_id = f_str(&fixture, "device_id").to_string();
    let device_token = f_str(&fixture, "device_token").to_string();
    let boot_id = f_str(&fixture, "boot_id").to_string();
    let worker_id = f_str(&fixture, "worker_id").to_string();
    let approver_token = f_str(&fixture, "approver_token").to_string();
    let task_id = f_str(&fixture, "task_id").to_string();
    let root_kid = f_str(&fixture, "root_kid").to_string();
    let root_dir = f_str(&fixture, "root_signing_dir").to_string();
    let tls_ca = f_str(&fixture, "tls_ca").to_string();

    assert!(ws_url == format!("wss://localhost:{port}/agent-channel-v2"), "unexpected ws_url: {ws_url}");
    assert!(http_base == format!("https://localhost:{port}"), "unexpected http_base: {http_base}");
    let addr = format!("127.0.0.1:{port}");
    let host_header = format!("localhost:{port}");
    let ca_pem = std::fs::read(&tls_ca).expect("read TLS fixture ca.pem");

    // Negative 1: untrusted certificate (no extra CA root) must be rejected.
    let untrusted_err = TlsTransport::connect("localhost", &addr, Duration::from_secs(5), &[])
        .err()
        .expect("untrusted self-signed server certificate MUST be rejected");
    assert!(untrusted_err.contains("TLS handshake/verification failed"), "unexpected untrusted error: {untrusted_err}");
    eprintln!("[wp5-wss] NEGATIVE untrusted_certificate_rejected=true err={untrusted_err}");

    // Negative 2: hostname mismatch with trusted CA root must be rejected.
    let mismatch_err = TlsTransport::connect(
        "wrong.example.invalid",
        &addr,
        Duration::from_secs(5),
        &[&ca_pem],
    )
    .err()
    .expect("hostname mismatch MUST be rejected");
    assert!(mismatch_err.contains("TLS handshake/verification failed"), "unexpected mismatch error: {mismatch_err}");
    eprintln!("[wp5-wss] NEGATIVE hostname_mismatch_rejected=true err={mismatch_err}");

    // Root key pinned from local fixture seed.
    let seed_bytes = std::fs::read(format!("{root_dir}/{root_kid}.ed25519")).expect("read fixture root seed");
    let seed: [u8; 32] = seed_bytes.try_into().expect("root seed 32 bytes");
    let root_pub = ed25519_public_from_seed(&seed);
    let t0 = now_ms();
    let roots = RootKeyStore {
        keys: vec![RootKey {
            root_kid: root_kid.clone(),
            public_key: root_pub,
            status: RootKeyStatus::Active,
            not_before_ms: t0 - 7_200_000,
            not_after_ms: t0 + 31 * 86_400_000,
            rotation_seq: 1,
        }],
    };

    // Positive: real native-tls/SChannel handshake + WS handshake on wss://localhost.
    let tls = TlsTransport::connect("localhost", &addr, Duration::from_secs(5), &[&ca_pem])
        .expect("TLS handshake with fixture CA + localhost SAN must succeed");
    let mut sess = WsSupervisorSession::connect(
        tls,
        &host_header,
        "/agent-channel-v2",
        Some(&device_token),
        &device_id,
        roots,
    )
    .expect("wss WS handshake and Upgrade must succeed");
    eprintln!("[wp5-wss] TLS+WS_UPGRADE_OK host=localhost addr={addr} ca={tls_ca}");

    // 1) hello -> hello_ack + signed server_time_attestation verified.
    let hello = json::parse(&format!(
        r#"{{"type":"device_hello","msg_id":"wp5_pc_hello","protocol_version":2,"device_id":"{device_id}","boot_id":"{boot_id}","mode":"local","provider":"device_local","workers":[{{"worker_id":"{worker_id}","runtime":"browser_use","ready":true}}],"active_tasks":[]}}"#
    ))
    .unwrap();
    sess.send_json(&hello).expect("send hello over wss");
    loop {
        match sess.recv_event(now_ms()).expect("recv hello_ack over wss") {
            SupervisorEvent::HelloAck { server_time_seq, clock_healthy } => {
                assert!(server_time_seq >= 1 && clock_healthy, "signed server_time not applied");
                eprintln!("[wp5-wss] hello_ack server_time_seq={server_time_seq} clock_healthy={clock_healthy}");
                break;
            }
            other => eprintln!("[wp5-wss hello recv other] {other:?}"),
        }
    }
    let srv_now = sess.trust.now_srv_est(now_ms()).expect("signed server_time applied");
    assert!(sess.is_clock_healthy(now_ms()));

    // 2) broker_key_sync -> key_bundle + key_status.
    sess.send_json(&json::parse(r#"{"type":"broker_key_sync","msg_id":"wp5_pc_key_sync"}"#).unwrap())
        .expect("send broker_key_sync over wss");
    let mut key_bundle: Option<Json> = None;
    let mut key_status_seen = false;
    for _ in 0..16 {
        let ev = sess.recv_event(now_ms()).expect("recv key frames over wss");
        if let SupervisorEvent::Generic(f) = ev {
            match f.get("type").and_then(Json::as_str) {
                Some("key_bundle") => key_bundle = Some(f),
                Some("key_status") => key_status_seen = true,
                other => eprintln!("[wp5-wss key recv other] {other:?}"),
            }
        }
        if key_bundle.is_some() && key_status_seen {
            break;
        }
    }
    let key_bundle = key_bundle.expect("key_bundle after broker_key_sync");
    assert!(key_status_seen, "key_status after broker_key_sync");
    let (registry, kids) = verify_key_bundle_and_build_registry(&key_bundle, &root_pub, &device_id);
    assert!(!kids.is_empty());
    eprintln!("[wp5-wss] key_bundle verified kids={kids:?}");

    // 3) lease_acquire.
    let lease_req = json::parse(&format!(
        r#"{{"type":"lease_acquire","msg_id":"wp5_pc_lease","task_id":"{task_id}","worker_id":"{worker_id}","boot_id":"{boot_id}"}}"#
    ))
    .unwrap();
    sess.send_json(&lease_req).expect("send lease_acquire over wss");
    let lg = recv_until(&mut sess, "broker_lease_grant", |_| true);
    let lease_id = f_str(&lg, "lease_id").to_string();
    let attempt = lg.get("attempt").and_then(Json::as_i64).unwrap_or(1);
    assert!(attempt >= 1);
    eprintln!("[wp5-wss] broker_lease_grant lease_id={lease_id} attempt={attempt}");

    // 4) approval_request -> pending, then HTTPS decision with TLS verification.
    let step_id = "step_wp5_wss_tls";
    let digest = format!("sha256:{}", "f".repeat(64));
    let ap_raw = format!(
        r##"{{"type":"approval_request","msg_id":"wp5_pc_ap","task_id":"{task_id}","worker_id":"{worker_id}","step_id":"{step_id}","lease_id":"{lease_id}","attempt":{attempt},"action":"browser.click","target":{{"selector":"#wp5-submit"}},"action_digest":"{digest}","risk_level":"high","summary":"WP5 WSS TLS 审批测试","expires_in_s":120}}"##
    );
    sess.send_json(&json::parse(&ap_raw).unwrap()).expect("send approval_request over wss");
    let ap_ack = recv_until(&mut sess, "approval_request_ack", |_| true);
    assert_eq!(f_str(&ap_ack, "status"), "pending", "approval_request_ack: {ap_ack:?}");
    let approval_id = f_str(&ap_ack, "approval_id").to_string();
    let https_resp = https_post_decision(&addr, &host_header, &ca_pem, &approval_id, &approver_token);
    let first_line = https_resp.lines().next().unwrap_or("");
    assert!(first_line.contains(" 200 "), "HTTPS decision failed: {}", &https_resp[..https_resp.len().min(500)]);
    assert!(!https_resp.contains("approval_token"), "HTTPS decision must not leak approval_token");
    eprintln!("[wp5-wss] HTTPS decision status_200=true approval_id={approval_id}");

    // 5) approval frames + real Ed25519 token verification.
    let mut frames: Vec<Json> = Vec::new();
    for _ in 0..16 {
        let ev = sess.recv_event(now_ms()).expect("recv approval frames over wss");
        if let SupervisorEvent::Generic(f) = ev {
            let typ = f.get("type").and_then(Json::as_str).unwrap_or("").to_string();
            let stop = typ == "broker_grant" || typ == "runtime_approval_result" || typ == "approval_resume";
            frames.push(f);
            if stop {
                let have = |t: &str| frames.iter().any(|x| x.get("type").and_then(Json::as_str) == Some(t));
                if have("broker_grant") && have("runtime_approval_result") && have("approval_resume") {
                    break;
                }
            }
        }
    }
    let grant = frames.iter().find(|f| f.get("type").and_then(Json::as_str) == Some("broker_grant"))
        .expect("broker_grant frame").clone();
    let token = f_str(&grant, "approval_token").to_string();
    assert_eq!(token.split('.').count(), 3, "compact JWS has 3 parts");
    let verify_now = sess.trust.now_srv_est(now_ms()).unwrap_or(srv_now);
    let verified = verify_approval_token(&token, &registry, verify_now)
        .unwrap_or_else(|e| panic!("server approval_token failed Ed25519 verification: {e:?}"));
    assert_eq!(verified.claims.approval_id, approval_id);
    assert_eq!(verified.claims.task_id, task_id);
    assert_eq!(verified.claims.action_digest, digest);
    assert_eq!(f_str(&grant, "approval_id"), approval_id);

    let _ = sess.send_close(1000, "wp5_wss_done");
    println!(
        "WP5_WSS_E2E_OK tls_host=localhost tls_addr={addr} cert_verified=true hostname_verified=true untrusted_rejected=true hostname_mismatch_rejected=true server_time_seq={} approval_id={approval_id} kid={} token_verified=ed25519_dalek",
        sess.trust.last_server_time_seq(), verified.kid
    );
}