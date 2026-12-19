//! WP3 local E2E against the server-phase1 WP3 fixture (`scripts/e2e_phase1_local.py`).
//!
//! G1 code-only: loopback only, temporary fixture DB, no real Chrome/CDP, no install.
//! Run after starting the fixture in `--mode serve`:
//!   RC_WP3_FIXTURE_JSON=<workdir>/fixture.json cargo test --offline -j 1 \
//!     --test wp3_server_e2e -- --ignored --nocapture
//!
//! Flow: real WS hello -> signed server_time_attestation -> broker_key_sync (root-signed
//! key_bundle) -> lease_acquire -> runtime_event -> approval_request -> local HTTP allow ->
//! broker_grant with real server-minted Ed25519 compact-JWS -> verify_approval_token with
//! `ed25519-dalek` + server key_bundle public key.

use repaceclaw_phase1_core::approval_token::{
    verify_approval_token, ApprovalKey, ApprovalKeyRegistry, ApprovalKeyStatus,
};
use repaceclaw_phase1_core::crypto::{b64url_decode, ed25519_public_from_seed, ed25519_verify};
use repaceclaw_phase1_core::json::{self, Json};
use repaceclaw_phase1_core::server_time::{RootKey, RootKeyStatus, RootKeyStore};
use repaceclaw_phase1_core::transport::TcpTransport;
use repaceclaw_phase1_core::ws_client::{SupervisorEvent, WsSupervisorSession};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const BUNDLE_DOMAIN: &[u8] = b"rc-broker-key-bundle-v1\n";

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
}

fn f_str<'a>(v: &'a Json, k: &str) -> &'a str {
    v.get(k).and_then(Json::as_str).unwrap_or_else(|| panic!("missing str field {k}: {v:?}"))
}

fn parse_url(ws_url: &str) -> (String, String) {
    let rest = ws_url.strip_prefix("ws://").expect("ws:// fixture url");
    let (host, path) = rest.split_once('/').expect("url path");
    (host.to_string(), format!("/{path}"))
}

fn http_post_decision(http_base: &str, approval_id: &str, user_token: &str) -> String {
    let host = http_base.strip_prefix("http://").expect("http base");
    let body = r#"{"decision":"allow"}"#;
    let path = format!("/api/v1/runtime/approvals/{approval_id}/decision");
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {user_token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let mut s = TcpStream::connect(host).expect("connect fixture http");
    s.set_read_timeout(Some(Duration::from_secs(8))).unwrap();
    s.write_all(req.as_bytes()).unwrap();
    s.flush().unwrap();
    let mut resp = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match s.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => resp.extend_from_slice(&buf[..n]),
            Err(e) => panic!("http read failed: {e}"),
        }
    }
    String::from_utf8_lossy(&resp).into_owned()
}

fn recv_until<F: Fn(&Json) -> bool>(
    sess: &mut WsSupervisorSession<TcpTransport>,
    want: &str,
    pred: F,
) -> Json {
    for _ in 0..40 {
        let ev = sess.recv_event(now_ms()).unwrap_or_else(|e| panic!("recv waiting {want}: {e:?}"));
        match ev {
            SupervisorEvent::Generic(frame) => {
                let typ = frame.get("type").and_then(Json::as_str).unwrap_or("");
                if typ == want && pred(&frame) {
                    return frame;
                }
                eprintln!("[e2e recv other] {typ}");
            }
            other => eprintln!("[e2e recv event] {other:?}"),
        }
    }
    panic!("timeout waiting for {want}");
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
    assert_eq!(payload.get("v").and_then(Json::as_i64), Some(1));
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
#[ignore = "requires local server fixture: RC_WP3_FIXTURE_JSON=<workdir>/fixture.json"]
fn wp3_local_server_fixture_ws_and_real_approval_token_verify() {
    let fixture_path = std::env::var("RC_WP3_FIXTURE_JSON").expect("set RC_WP3_FIXTURE_JSON");
    let fixture = json::parse(&std::fs::read_to_string(&fixture_path).expect("read fixture")).unwrap();
    let ws_url = f_str(&fixture, "ws_url").to_string();
    let http_base = f_str(&fixture, "http_base").to_string();
    let device_id = f_str(&fixture, "device_id").to_string();
    let device_token = f_str(&fixture, "device_token").to_string();
    let boot_id = f_str(&fixture, "boot_id").to_string();
    let worker_id = f_str(&fixture, "worker_id").to_string();
    let user_token = f_str(&fixture, "user_token").to_string();
    let task_id = f_str(&fixture, "task_id").to_string();
    let root_kid = f_str(&fixture, "root_kid").to_string();
    let root_dir = f_str(&fixture, "root_signing_dir").to_string();

    // Fixture scope guard: loopback only.
    assert!(ws_url.starts_with("ws://127.0.0.1:") && http_base.starts_with("http://127.0.0.1:"));

    // Local fixture root seed (32 bytes) -> public key for pinned root verification.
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

    let (host_port, path) = parse_url(&ws_url);
    let transport = TcpTransport::connect(&host_port).expect("tcp connect fixture ws");
    let mut sess = WsSupervisorSession::connect(
        transport, &host_port, &path, Some(&device_token), &device_id, roots,
    )
    .expect("ws handshake fixture");

    // 1) device_hello (v2 fields accepted by server-phase1 ws.py) -> hello_ack + signed server_time.
    let hello = json::parse(&format!(
        r#"{{"type":"device_hello","msg_id":"e2e_pc_hello","protocol_version":2,"device_id":"{device_id}","boot_id":"{boot_id}","mode":"local","provider":"device_local","workers":[{{"worker_id":"{worker_id}","runtime":"browser_use","ready":true}}],"active_tasks":[]}}"#
    ))
    .unwrap();
    sess.send_json(&hello).expect("send hello");
    loop {
        match sess.recv_event(now_ms()).expect("recv hello_ack") {
            SupervisorEvent::HelloAck { server_time_seq, clock_healthy } => {
                assert!(server_time_seq >= 1 && clock_healthy, "signed server_time not applied on hello_ack");
                eprintln!("[e2e] hello_ack typed server_time_seq={server_time_seq} clock_healthy={clock_healthy}");
                break;
            }
            other => eprintln!("[e2e hello recv other] {other:?}"),
        }
    }
    let srv_now = sess.trust.now_srv_est(now_ms()).expect("signed server_time applied");
    assert!(sess.is_clock_healthy(now_ms()));
    let mut max_server_time_seq = sess.trust.last_server_time_seq();
    eprintln!("[e2e] hello_ack server_time_seq={max_server_time_seq} srv_now={srv_now} clock_healthy={}", sess.is_clock_healthy(now_ms()));

    // 2) broker_key_sync -> root-signed key_bundle + key_status.
    sess.send_json(&json::parse(r#"{"type":"broker_key_sync","msg_id":"e2e_pc_key_sync"}"#).unwrap())
        .expect("send broker_key_sync");
    let mut key_bundle: Option<Json> = None;
    let mut key_status_seen = false;
    for _ in 0..12 {
        let ev = sess.recv_event(now_ms()).expect("recv key frames");
        if let SupervisorEvent::Generic(f) = ev {
            match f.get("type").and_then(Json::as_str) {
                Some("key_bundle") => key_bundle = Some(f),
                Some("key_status") => key_status_seen = true,
                other => eprintln!("[e2e key recv other] {other:?}"),
            }
        }
        max_server_time_seq = max_server_time_seq.max(sess.trust.last_server_time_seq());
        if key_bundle.is_some() && key_status_seen {
            break;
        }
    }
    let key_bundle = key_bundle.expect("fixture key_bundle after broker_key_sync");
    assert!(key_status_seen, "fixture key_status after broker_key_sync");
    let (registry, kids) = verify_key_bundle_and_build_registry(&key_bundle, &root_pub, &device_id);
    assert!(!kids.is_empty());
    eprintln!("[e2e] key_bundle verified kids={kids:?}");

    // 3) lease_acquire -> broker_lease_grant.
    let lease_req = json::parse(&format!(
        r#"{{"type":"lease_acquire","msg_id":"e2e_pc_lease","task_id":"{task_id}","worker_id":"{worker_id}","boot_id":"{boot_id}"}}"#
    ))
    .unwrap();
    sess.send_json(&lease_req).expect("send lease_acquire");
    let lg = recv_until(&mut sess, "broker_lease_grant", |_| true);
    let lease_id = f_str(&lg, "lease_id").to_string();
    let attempt = lg.get("attempt").and_then(Json::as_i64).unwrap_or(0);
    // Some fixtures may also emit lease_resume/resume frames after grant; drain those by type below.
    eprintln!("[e2e] broker_lease_grant lease_id={lease_id} attempt={attempt}");
    assert!(attempt >= 1);

    // 4) runtime_event -> runtime_event_ack.
    let ev_raw = format!(
        r#"{{"type":"runtime_event","msg_id":"e2e_pc_ev1","task_id":"{task_id}","worker_id":"{worker_id}","lease_id":"{lease_id}","attempt":{attempt},"report_seq":1,"event_type":"observe","event_id":"{task_id}:{worker_id}:{attempt}:1","payload":{{"summary":"PC WP3 本地 E2E 观察"}}}}"#
    );
    sess.send_json(&json::parse(&ev_raw).unwrap()).expect("send runtime_event");
    let ev_ack = recv_until(&mut sess, "runtime_event_ack", |f| {
        f.get("ack_report_seq").and_then(Json::as_i64) == Some(1)
    });
    assert!(ev_ack.get("code").map(|c| matches!(c, Json::Null)).unwrap_or(true), "runtime_event_ack error: {ev_ack:?}");
    eprintln!("[e2e] runtime_event_ack ok");

    // 5) approval_request -> approval_request_ack (pending).
    let step_id = "step_e2e_pc_wp3";
    let digest = format!("sha256:{}", "e".repeat(64));
    let ap_raw = format!(
        r##"{{"type":"approval_request","msg_id":"e2e_pc_ap","task_id":"{task_id}","worker_id":"{worker_id}","step_id":"{step_id}","lease_id":"{lease_id}","attempt":{attempt},"action":"browser.click","target":{{"selector":"#e2e-submit"}},"action_digest":"{digest}","risk_level":"high","summary":"PC WP3 E2E 点击提交","expires_in_s":120}}"##
    );
    sess.send_json(&json::parse(&ap_raw).unwrap()).expect("send approval_request");
    let ap_ack = recv_until(&mut sess, "approval_request_ack", |_| true);
    assert_eq!(f_str(&ap_ack, "status"), "pending", "approval_request_ack: {ap_ack:?}");
    let approval_id = f_str(&ap_ack, "approval_id").to_string();
    eprintln!("[e2e] approval_request_ack approval_id={approval_id}");

    // 6) Local HTTP decision allow (user token; never returns approval_token).
    let http_resp = http_post_decision(&http_base, &approval_id, &user_token);
    let first_line = http_resp.lines().next().unwrap_or("");
    assert!(first_line.contains(" 200 "), "decision HTTP failed: {first_line}");
    assert!(!http_resp.contains("approval_token"), "HTTP decision must not leak approval_token");

    // 7) Receive approval frames; token only in broker_grant.
    let mut frames: Vec<Json> = Vec::new();
    for _ in 0..12 {
        let ev = sess.recv_event(now_ms()).expect("recv approval frames");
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
        max_server_time_seq = max_server_time_seq.max(sess.trust.last_server_time_seq());
    }
    let grant = frames.iter().find(|f| f.get("type").and_then(Json::as_str) == Some("broker_grant"))
        .expect("broker_grant frame").clone();
    let result_frame = frames.iter().find(|f| f.get("type").and_then(Json::as_str) == Some("runtime_approval_result"))
        .expect("runtime_approval_result");
    let resume_frame = frames.iter().find(|f| f.get("type").and_then(Json::as_str) == Some("approval_resume"))
        .expect("approval_resume");
    assert!(!json::encode_compact(result_frame).contains("approval_token"));
    assert!(!json::encode_compact(resume_frame).contains("approval_token"));
    let token = f_str(&grant, "approval_token").to_string();
    assert_eq!(token.split('.').count(), 3, "compact JWS has 3 parts");
    eprintln!("[e2e] broker_grant received token_len={} grant_frame_has_token=true runtime_approval_result_has_token=false approval_resume_has_token=false", token.len());

    // 8) Verify real server-minted Ed25519 token offline against server key_bundle.
    let verify_now = sess.trust.now_srv_est(now_ms()).unwrap_or(srv_now);
    let verified = verify_approval_token(&token, &registry, verify_now)
        .unwrap_or_else(|e| panic!("server approval_token failed Ed25519/JWS verification: {e:?}"));
    assert_eq!(verified.kid, verified.claims.kid);
    assert!(kids.contains(&verified.kid), "token kid must come from verified key bundle");
    assert_eq!(verified.claims.approval_id, approval_id);
    assert_eq!(verified.claims.task_id, task_id);
    assert_eq!(verified.claims.worker_id, worker_id);
    assert_eq!(verified.claims.lease_id, lease_id);
    assert_eq!(verified.claims.attempt as i64, attempt);
    assert_eq!(verified.claims.step_id, step_id);
    assert_eq!(verified.claims.action, "browser.click");
    assert_eq!(verified.claims.action_digest, digest);
    assert!(!verified.claims.jti.is_empty());
    // Grant identifiers agree with the signed claims.
    assert_eq!(f_str(&grant, "approval_id"), verified.claims.approval_id);
    assert_eq!(f_str(&grant, "step_id"), verified.claims.step_id);
    assert_eq!(f_str(&grant, "lease_id"), verified.claims.lease_id);
    assert_eq!(f_str(&grant, "action_digest"), verified.claims.action_digest);
    assert!(verified.claims.expires_at_ms > verify_now);
    eprintln!(
        "[e2e] APPROVAL_TOKEN_VERIFIED kid={} jti={} verified_now_ms={} token_exp_ms={} server_time_seq={}",
        verified.kid, verified.claims.jti, verify_now, verified.claims.expires_at_ms, max_server_time_seq
    );

    let _ = sess.send_close(1000, "e2e_done");
    println!(
        "WP3_SERVER_E2E_OK task_id={task_id} lease_id={lease_id} approval_id={approval_id} kid={} key_bundle_kids={} token_verified=ed25519_dalek server_time_seq={}",
        verified.kid, kids.len(), max_server_time_seq
    );
}