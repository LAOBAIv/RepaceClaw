//! WP7 production integration for the Phase 1 browser automation channel.
//!
//! The desktop app links `repaceclaw-phase1-core` (native-tls/SChannel wss, Ed25519
//! approval grant verification, lease/reconnect state machines) and ships the Phase 1
//! worker sidecar. Integration is **disabled by default** (`enabled: false`) and the
//! existing M1 Tauri UI/commands are untouched.
//!
//! Headless CLI (`repaceclaw-pc.exe --phase1-cli <config|approve> ...`) is used for
//! local build smoke tests; `approve` exercises the real phase1-core wss + Ed25519
//! approval grant flow against the local server-phase1 TLS fixture and writes JSON.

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
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const DEFAULT_SERVER_WS_URL: &str = "wss://ai.repaceclaw.com/agent-channel-v2";
pub const DEFAULT_OFFLINE_AFTER_MS: u64 = 45_000;
pub const DEFAULT_RECONNECT_BACKOFF_MS: [u64; 5] = [1_000, 2_000, 5_000, 10_000, 30_000];
const BUNDLE_DOMAIN: &[u8] = b"rc-broker-key-bundle-v1\n";
const APP_CONFIG_DIR: &str = "com.repaceclaw.pcapp";
const CONFIG_FILE: &str = "phase1-config.json";
const PAIRING_TOKEN_FILE_DEFAULT: &str = "phase1-device.token";
const PAIRING_TOKEN_ENV_DEFAULT: &str = "REPACECLAW_PHASE1_DEVICE_TOKEN";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Phase1PinnedRootKey {
    pub root_kid: String,
    /// Hex-encoded 32-byte Ed25519 public key pinned by deployment/config.
    pub public_key_hex: String,
    #[serde(default = "default_true")]
    pub active: bool,
}

fn default_true() -> bool {
    true
}

fn default_ws_url() -> String {
    DEFAULT_SERVER_WS_URL.to_string()
}

fn default_pairing_token_file() -> String {
    PAIRING_TOKEN_FILE_DEFAULT.to_string()
}

fn default_pairing_token_env() -> String {
    PAIRING_TOKEN_ENV_DEFAULT.to_string()
}

fn default_backoff() -> Vec<u64> {
    DEFAULT_RECONNECT_BACKOFF_MS.to_vec()
}

fn default_offline_after_ms() -> u64 {
    DEFAULT_OFFLINE_AFTER_MS
}

fn default_approval_required() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct Phase1Config {
    /// Master switch. MUST remain false by default; enabled only by explicit operator
    /// config/env in a later rollout gate.
    pub enabled: bool,
    /// Production control-plane endpoint (wss only, certificate/hostname verified).
    pub server_ws_url: String,
    /// Registered device id; may also come from existing device.json.
    pub device_id: String,
    /// Device pairing token file, relative to app config dir unless absolute.
    pub pairing_token_file: String,
    /// Optional env var that overrides the pairing token file.
    pub pairing_token_env: String,
    /// Optional extra CA PEM for private/test deployments; system roots stay enabled.
    pub tls_extra_ca_file: Option<String>,
    /// Offline reconnect backoff schedule in milliseconds (clamped at last value).
    pub reconnect_backoff_ms: Vec<u64>,
    /// Broker lease offline_at = last_valid_at + offline_after_ms (contract: 45s).
    pub offline_after_ms: u64,
    /// Approval grants (server-signed Ed25519 token) are mandatory.
    pub approval_grant_required: bool,
    /// Root keys pinned by deployment for server_time/key_bundle/approval verification.
    pub pinned_root_keys: Vec<Phase1PinnedRootKey>,
}

impl Default for Phase1Config {
    fn default() -> Self {
        Self {
            enabled: false,
            server_ws_url: default_ws_url(),
            device_id: String::new(),
            pairing_token_file: default_pairing_token_file(),
            pairing_token_env: default_pairing_token_env(),
            tls_extra_ca_file: None,
            reconnect_backoff_ms: default_backoff(),
            offline_after_ms: default_offline_after_ms(),
            approval_grant_required: default_approval_required(),
            pinned_root_keys: Vec::new(),
        }
    }
}

impl Phase1Config {
    pub fn load(path: &Path) -> Result<Self, String> {
        if !path.exists() {
            return Ok(Self::default());
        }
        let raw = std::fs::read_to_string(path)
            .map_err(|e| format!("read phase1 config failed: {e}"))?;
        let cfg: Phase1Config =
            serde_json::from_str(&raw).map_err(|e| format!("parse phase1 config failed: {e}"))?;
        cfg.validate()?;
        Ok(cfg)
    }

    pub fn validate(&self) -> Result<(), String> {
        let parsed = parse_wss_url(&self.server_ws_url)?;
        if parsed.path.is_empty() || !parsed.path.starts_with('/') {
            return Err("server_ws_url must include an absolute path".into());
        }
        if self.pairing_token_file.trim().is_empty() && self.pairing_token_env.trim().is_empty() {
            return Err("pairing token file and env cannot both be empty".into());
        }
        if self.reconnect_backoff_ms.is_empty()
            || self.reconnect_backoff_ms.iter().any(|v| *v < 100)
        {
            return Err("reconnect_backoff_ms must be a non-empty list of >=100ms values".into());
        }
        if self.offline_after_ms != DEFAULT_OFFLINE_AFTER_MS {
            return Err(format!(
                "offline_after_ms must remain the contract value {DEFAULT_OFFLINE_AFTER_MS}"
            ));
        }
        if !self.approval_grant_required {
            return Err("approval_grant_required cannot be disabled".into());
        }
        for root in &self.pinned_root_keys {
            if root.root_kid.trim().is_empty() || root.public_key_hex.trim().is_empty() {
                return Err("pinned_root_keys entries need root_kid and public_key_hex".into());
            }
        }
        Ok(())
    }

    /// Apply explicit smoke/operator environment overrides on top of file/default config.
    pub fn with_env_overrides(mut self) -> Result<Self, String> {
        if let Ok(v) = std::env::var("REPACECLAW_PHASE1_ENABLED") {
            let v = v.trim().to_ascii_lowercase();
            if !v.is_empty() {
                self.enabled = matches!(v.as_str(), "1" | "true" | "yes" | "on");
            }
        }
        if let Ok(v) = std::env::var("REPACECLAW_PHASE1_WS_URL") {
            if !v.trim().is_empty() {
                self.server_ws_url = v.trim().to_string();
            }
        }
        if let Ok(v) = std::env::var("REPACECLAW_PHASE1_DEVICE_ID") {
            if !v.trim().is_empty() {
                self.device_id = v.trim().to_string();
            }
        }
        if let Ok(v) = std::env::var("REPACECLAW_PHASE1_TLS_CA") {
            if !v.trim().is_empty() {
                self.tls_extra_ca_file = Some(v.trim().to_string());
            }
        }
        self.validate()?;
        Ok(self)
    }

    /// Clamped reconnect delay for attempt 0,1,2... using configured backoff schedule.
    pub fn reconnect_delay_ms(&self, attempt: u32) -> u64 {
        let idx = (attempt as usize).min(self.reconnect_backoff_ms.len().saturating_sub(1));
        self.reconnect_backoff_ms.get(idx).copied().unwrap_or(30_000)
    }

    /// Resolve pairing token (env > explicit file > legacy device.json device_token).
    /// Returns (token, source); caller must never log the token.
    pub fn resolve_pairing_token(&self, config_dir: &Path) -> Result<(String, String), String> {
        if !self.pairing_token_env.trim().is_empty() {
            if let Ok(v) = std::env::var(self.pairing_token_env.trim()) {
                let v = v.trim().to_string();
                if !v.is_empty() {
                    return Ok((v, format!("env:{}", self.pairing_token_env)));
                }
            }
        }
        let token_path = resolve_relative(config_dir, &self.pairing_token_file);
        if token_path.is_file() {
            let v = std::fs::read_to_string(&token_path)
                .map_err(|e| format!("read pairing token file failed: {e}"))?
                .trim()
                .to_string();
            if !v.is_empty() {
                return Ok((v, "pairing_token_file".into()));
            }
        }
        let device_json = config_dir.join("device.json");
        if device_json.is_file() {
            if let Ok(raw) = std::fs::read_to_string(&device_json) {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                    if let Some(tok) = v.get("device_token").and_then(|x| x.as_str()) {
                        let tok = tok.trim().to_string();
                        if !tok.is_empty() {
                            return Ok((tok, "device.json".into()));
                        }
                    }
                }
            }
        }
        Err("phase1 pairing token not found (env, phase1-device.token, or device.json)".into())
    }

    /// Sanitized status view: token never included, only presence/source.
    pub fn sanitized(&self, config_dir: &Path) -> serde_json::Value {
        let token = self.resolve_pairing_token(config_dir).ok();
        let extra_ca_present = self
            .tls_extra_ca_file
            .as_ref()
            .map(|p| resolve_relative(config_dir, p).is_file())
            .unwrap_or(false);
        serde_json::json!({
            "phase1_integrated": true,
            "phase1_gate": "G1-code-only-not-installed-not-enabled",
            "enabled": self.enabled,
            "server_ws_url": self.server_ws_url,
            "device_id": self.device_id,
            "pairing_token_present": token.is_some(),
            "pairing_token_source": token.as_ref().map(|(_, s)| s.clone()),
            "tls_extra_ca_file_present": extra_ca_present,
            "reconnect_backoff_ms": self.reconnect_backoff_ms,
            "offline_after_ms": self.offline_after_ms,
            "approval_grant_required": self.approval_grant_required,
            "pinned_root_key_count": self.pinned_root_keys.len(),
            "core": {
                "ws_supervisor": "repaceclaw_phase1_core::ws_client",
                "tls": "native-tls/SChannel hostname+cert verification",
                "approval_verify": "ed25519_dalek",
                "lease_offline_formula": "last_valid_at_ms + 45000",
            }
        })
    }
}

fn resolve_relative(config_dir: &Path, p: &str) -> PathBuf {
    let path = Path::new(p);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        config_dir.join(path)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedWssUrl {
    pub host: String,
    pub port: u16,
    pub path: String,
}

/// Minimal strict wss URL parser (scheme must be wss://; no ws:// fallback).
pub fn parse_wss_url(url: &str) -> Result<ParsedWssUrl, String> {
    let rest = url
        .strip_prefix("wss://")
        .ok_or_else(|| "server_ws_url must start with wss://".to_string())?;
    if rest.is_empty() || rest.contains(' ') || rest.contains('@') {
        return Err("invalid wss URL authority".into());
    }
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    if authority.is_empty() || authority.contains('\\') {
        return Err("invalid wss URL host".into());
    }
    let (host, port) = if authority.starts_with('[') {
        // IPv6 literal [::1]:port
        let end = authority
            .find(']')
            .ok_or_else(|| "invalid IPv6 host".to_string())?;
        let host = authority[1..end].to_string();
        let after = &authority[end + 1..];
        let port = if after.is_empty() {
            443
        } else {
            after
                .strip_prefix(':')
                .ok_or_else(|| "invalid wss port".to_string())?
                .parse::<u16>()
                .map_err(|_| "invalid wss port".to_string())?
        };
        (host, port)
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        let port = p.parse::<u16>().map_err(|_| "invalid wss port".to_string())?;
        (h.to_string(), port)
    } else {
        (authority.to_string(), 443)
    };
    if host.is_empty() || port == 0 {
        return Err("invalid wss host/port".into());
    }
    Ok(ParsedWssUrl {
        host,
        port,
        path: path.to_string(),
    })
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn default_config_path() -> PathBuf {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    base.join(APP_CONFIG_DIR).join(CONFIG_FILE)
}

fn app_config_dir_from_env() -> PathBuf {
    default_config_path()
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(std::env::temp_dir)
}

/// Sanitized status JSON for the app config dir, usable from Tauri commands or sidecar.
pub fn sanitized_for_dir(dir: &Path) -> Result<serde_json::Value, String> {
    let cfg = Phase1Config::load(&dir.join(CONFIG_FILE))?.with_env_overrides()?;
    Ok(cfg.sanitized(dir))
}

pub fn status_json() -> serde_json::Value {
    serde_json::json!({
        "phase1_integrated": true,
        "default_enabled": false,
        "server_default": DEFAULT_SERVER_WS_URL,
        "running": false,
        "note": "Phase1 runtime is linked but disabled by default; no worker/Edge is started unless explicitly enabled."
    })
}

fn arg_value(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
}

/// Called from main() before Tauri starts. Returns Some(exit_code) for --phase1-cli.
pub fn phase1_cli_entry() -> Option<i32> {
    let args: Vec<String> = std::env::args().collect();
    let idx = args.iter().position(|a| a == "--phase1-cli")?;
    let sub = args.get(idx + 1).map(String::as_str).unwrap_or("");
    let code = match sub {
        "config" => cli_config(&args),
        "approve" => cli_approve(&args),
        other => {
            eprintln!("unknown --phase1-cli subcommand: {other}");
            2
        }
    };
    Some(code)
}

fn cli_config(args: &[String]) -> i32 {
    let config_path = arg_value(args, "--config")
        .map(PathBuf::from)
        .unwrap_or_else(default_config_path);
    let out_path = arg_value(args, "--out");
    let config_dir = config_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(app_config_dir_from_env);
    let result = Phase1Config::load(&config_path).and_then(|c| {
        let effective = if args.iter().any(|a| a == "--with-env") {
            c.with_env_overrides()?
        } else {
            c.validate()?;
            c
        };
        Ok(effective.sanitized(&config_dir))
    });
    let (code, value) = match result {
        Ok(v) => (0, v),
        Err(e) => (1, serde_json::json!({"ok": false, "error": e})),
    };
    if let Some(p) = out_path {
        let _ = std::fs::write(&p, serde_json::to_string_pretty(&value).unwrap_or_default() + "\n");
    }
    code
}

fn cli_approve(args: &[String]) -> i32 {
    let out_path = arg_value(args, "--out").unwrap_or_else(|| {
        std::env::temp_dir()
            .join("phase1-approve-result.json")
            .to_string_lossy()
            .to_string()
    });
    let selector = arg_value(args, "--selector").unwrap_or_else(|| "#submit".to_string());
    let action_digest = match arg_value(args, "--action-digest") {
        Some(v) if v.starts_with("sha256:") && v.len() == 71 => v,
        _ => {
            let _ = std::fs::write(
                &out_path,
                "{\"ok\":false,\"error\":\"invalid or missing --action-digest\"}\n",
            );
            return 2;
        }
    };
    let fixture_path = arg_value(args, "--fixture")
        .or_else(|| std::env::var("RC_WP7_WSS_FIXTURE_JSON").ok());
    let fixture_path = match fixture_path {
        Some(p) => p,
        None => {
            let _ = std::fs::write(
                &out_path,
                "{\"ok\":false,\"error\":\"--fixture required for local approval smoke\"}\n",
            );
            return 2;
        }
    };

    let run = || -> Result<serde_json::Value, String> {
        let fixture = json::parse(
            &std::fs::read_to_string(&fixture_path)
                .map_err(|e| format!("read fixture failed: {e}"))?,
        )
        .map_err(|e| format!("parse fixture failed: {e:?}"))?;
        let ws_url = f_str(&fixture, "ws_url")?;
        let port = fixture
            .get("port")
            .and_then(Json::as_i64)
            .ok_or_else(|| "fixture missing port".to_string())?;
        let device_id = f_str(&fixture, "device_id")?;
        let device_token = f_str(&fixture, "device_token")?;
        let boot_id = f_str(&fixture, "boot_id")?;
        let worker_id = f_str(&fixture, "worker_id")?;
        let approver_token = f_str(&fixture, "approver_token")?;
        let task_id = f_str(&fixture, "task_id")?;
        let root_kid = f_str(&fixture, "root_kid")?;
        let root_dir = f_str(&fixture, "root_signing_dir")?;
        let tls_ca = f_str(&fixture, "tls_ca")?;
        let expected_ws = format!("wss://localhost:{port}/agent-channel-v2");
        if ws_url != expected_ws {
            return Err(format!("unexpected fixture ws_url: {ws_url}"));
        }
        let ca_pem = std::fs::read(&tls_ca).map_err(|e| format!("read TLS ca failed: {e}"))?;
        let seed_bytes = std::fs::read(format!("{root_dir}/{root_kid}.ed25519"))
            .map_err(|e| format!("read fixture root seed failed: {e}"))?;
        let seed: [u8; 32] = seed_bytes
            .try_into()
            .map_err(|_| "root seed must be 32 bytes".to_string())?;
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
        let addr = format!("127.0.0.1:{port}");
        let host_header = format!("localhost:{port}");
        // Mandatory native-tls/SChannel verification (fixture CA added; hostname localhost).
        let tls = TlsTransport::connect("localhost", &addr, Duration::from_secs(5), &[&ca_pem])
            .map_err(|e| format!("TLS handshake failed: {e}"))?;
        let mut sess = WsSupervisorSession::connect(
            tls,
            &host_header,
            "/agent-channel-v2",
            Some(&device_token),
            &device_id,
            roots,
        )
        .map_err(|e| format!("wss handshake failed: {e:?}"))?;

        let hello = json::parse(&format!(
            r#"{{"type":"device_hello","msg_id":"wp7_pc_hello","protocol_version":2,"device_id":"{device_id}","boot_id":"{boot_id}","mode":"local","provider":"device_local","workers":[{{"worker_id":"{worker_id}","runtime":"browser_use","ready":true}}],"active_tasks":[]}}"#
        ))
        .map_err(|e| format!("hello json: {e:?}"))?;
        sess.send_json(&hello).map_err(|e| format!("send hello: {e:?}"))?;
        let mut server_time_seq: u64 = 0;
        for _ in 0..80 {
            if let SupervisorEvent::HelloAck { server_time_seq: seq, clock_healthy } =
                sess.recv_event(now_ms()).map_err(|e| format!("recv hello_ack: {e:?}"))?
            {
                if seq >= 1 && clock_healthy {
                    server_time_seq = seq;
                    break;
                }
            }
        }
        if server_time_seq < 1 {
            return Err("missing signed hello_ack/server_time".into());
        }

        sess.send_json(
            &json::parse(r#"{"type":"broker_key_sync","msg_id":"wp7_pc_key_sync"}"#)
                .map_err(|e| format!("key_sync json: {e:?}"))?,
        )
        .map_err(|e| format!("send broker_key_sync: {e:?}"))?;
        let mut key_bundle: Option<Json> = None;
        let mut key_status_seen = false;
        for _ in 0..24 {
            if let SupervisorEvent::Generic(f) = sess
                .recv_event(now_ms())
                .map_err(|e| format!("recv key frames: {e:?}"))?
            {
                match f.get("type").and_then(Json::as_str) {
                    Some("key_bundle") => key_bundle = Some(f),
                    Some("key_status") => key_status_seen = true,
                    _ => {}
                }
            }
            if key_bundle.is_some() && key_status_seen {
                break;
            }
        }
        let key_bundle = key_bundle.ok_or_else(|| "missing key_bundle".to_string())?;
        if !key_status_seen {
            return Err("missing key_status".into());
        }
        let registry = verify_key_bundle_and_build_registry(&key_bundle, &root_pub, &device_id)?;

        let lease_req = json::parse(&format!(
            r#"{{"type":"lease_acquire","msg_id":"wp7_pc_lease","task_id":"{task_id}","worker_id":"{worker_id}","boot_id":"{boot_id}"}}"#
        ))
        .map_err(|e| format!("lease json: {e:?}"))?;
        sess.send_json(&lease_req)
            .map_err(|e| format!("send lease_acquire: {e:?}"))?;
        let lg = recv_until(&mut sess, "broker_lease_grant")?;
        let lease_id = f_str(&lg, "lease_id")?;
        let attempt = lg.get("attempt").and_then(Json::as_i64).unwrap_or(1);

        let step_id = "step_wp7_browser_click_submit";
        let ap_raw = format!(
            r##"{{"type":"approval_request","msg_id":"wp7_pc_ap","task_id":"{task_id}","worker_id":"{worker_id}","step_id":"{step_id}","lease_id":"{lease_id}","attempt":{attempt},"action":"browser.click","target":{{"selector":"{selector}"}},"action_digest":"{action_digest}","risk_level":"high","summary":"WP7 BU local Edge click approval","expires_in_s":120}}"##
        );
        sess.send_json(&json::parse(&ap_raw).map_err(|e| format!("approval_request json: {e:?}"))?)
            .map_err(|e| format!("send approval_request: {e:?}"))?;
        let ap_ack = recv_until(&mut sess, "approval_request_ack")?;
        if f_str(&ap_ack, "status")? != "pending" {
            return Err(format!("approval_request_ack not pending: {ap_ack:?}"));
        }
        let approval_id = f_str(&ap_ack, "approval_id")?;

        let https_resp =
            https_post_decision(&addr, &host_header, &ca_pem, &approval_id, &approver_token)?;
        let first_line = https_resp.lines().next().unwrap_or("");
        if !first_line.contains(" 200 ") {
            return Err(format!(
                "HTTPS decision failed: {}",
                &https_resp[..https_resp.len().min(300)]
            ));
        }
        if https_resp.contains("approval_token") {
            return Err("HTTPS decision leaked approval_token".into());
        }

        let mut frames: Vec<Json> = Vec::new();
        for _ in 0..60 {
            if let SupervisorEvent::Generic(f) = sess
                .recv_event(now_ms())
                .map_err(|e| format!("recv approval frames: {e:?}"))?
            {
                let typ = f.get("type").and_then(Json::as_str).unwrap_or("").to_string();
                frames.push(f);
                if typ == "broker_grant" || typ == "runtime_approval_result" || typ == "approval_resume" {
                    let have = |t: &str| {
                        frames
                            .iter()
                            .any(|x| x.get("type").and_then(Json::as_str) == Some(t))
                    };
                    if have("broker_grant") && have("runtime_approval_result") && have("approval_resume") {
                        break;
                    }
                }
            }
        }
        let grant = frames
            .iter()
            .find(|f| f.get("type").and_then(Json::as_str) == Some("broker_grant"))
            .cloned()
            .ok_or_else(|| "missing broker_grant frame".to_string())?;
        let token = f_str(&grant, "approval_token")?;
        if token.split('.').count() != 3 {
            return Err("approval_token is not compact JWS".into());
        }
        let verify_now = sess.trust.now_srv_est(now_ms()).unwrap_or_else(now_ms);
        let verified = verify_approval_token(&token, &registry, verify_now)
            .map_err(|e| format!("server approval_token Ed25519 verification failed: {e:?}"))?;
        if verified.claims.approval_id != approval_id
            || verified.claims.task_id != task_id
            || verified.claims.action_digest != action_digest
            || f_str(&grant, "approval_id")? != approval_id
        {
            return Err("approval grant claims mismatch".into());
        }
        let _ = sess.send_close(1000, "wp7_desktop_approval_done");
        Ok(serde_json::json!({
            "ok": true,
            "live_verified": true,
            "built_artifact_entry": "phase1-host.exe --phase1-cli approve (shared phase1_runtime.rs)",
            "ws_url": ws_url,
            "tls_host": "localhost",
            "tls_addr": addr,
            "cert_verified": true,
            "hostname_verified": true,
            "server_time_seq": server_time_seq,
            "task_id": task_id,
            "lease_id": lease_id,
            "approval_id": approval_id,
            "kid": verified.kid,
            "action_digest": action_digest,
            "target_selector": selector,
            "token_verified": "ed25519_dalek",
            "phase1_core_linked": true
        }))
    };

    match run() {
        Ok(v) => {
            let _ = std::fs::write(&out_path, serde_json::to_string_pretty(&v).unwrap() + "\n");
            eprintln!(
                "WP7_DESKTOP_APPROVAL_OK approval_id={} kid={} token_verified=ed25519_dalek",
                v.get("approval_id").and_then(|x| x.as_str()).unwrap_or(""),
                v.get("kid").and_then(|x| x.as_str()).unwrap_or("")
            );
            0
        }
        Err(e) => {
            let _ = std::fs::write(
                &out_path,
                serde_json::to_string_pretty(&serde_json::json!({"ok": false, "error": e})).unwrap() + "\n",
            );
            eprintln!("WP7_DESKTOP_APPROVAL_FAILED: {e}");
            1
        }
    }
}

fn f_str(v: &Json, k: &str) -> Result<String, String> {
    v.get(k)
        .and_then(Json::as_str)
        .map(str::to_string)
        .ok_or_else(|| format!("missing string field {k}"))
}

fn recv_until<T: ByteTransport>(
    sess: &mut WsSupervisorSession<T>,
    want: &str,
) -> Result<Json, String> {
    for _ in 0..80 {
        match sess
            .recv_event(now_ms())
            .map_err(|e| format!("recv waiting {want}: {e:?}"))?
        {
            SupervisorEvent::Generic(frame) => {
                if frame.get("type").and_then(Json::as_str) == Some(want) {
                    return Ok(frame);
                }
            }
            _ => {}
        }
    }
    Err(format!("timeout waiting for {want}"))
}

fn https_post_decision(
    addr: &str,
    host_header: &str,
    ca_pem: &[u8],
    approval_id: &str,
    token: &str,
) -> Result<String, String> {
    let body = r#"{"decision":"allow"}"#;
    let path = format!("/api/v1/runtime/approvals/{approval_id}/decision");
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: {host_header}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let mut t = TlsTransport::connect("localhost", addr, Duration::from_secs(5), &[ca_pem])
        .map_err(|e| format!("TLS connect for HTTPS decision failed: {e}"))?;
    t.write_all(req.as_bytes())
        .map_err(|e| format!("write HTTPS decision: {e}"))?;
    let mut resp = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match t.read_some(&mut buf) {
            Ok(0) => break,
            Ok(n) => resp.extend_from_slice(&buf[..n]),
            Err(_) => break,
        }
    }
    Ok(String::from_utf8_lossy(&resp).into_owned())
}

fn verify_key_bundle_and_build_registry(
    frame: &Json,
    root_pub: &[u8; 32],
    device_id: &str,
) -> Result<ApprovalKeyRegistry, String> {
    let env = frame
        .get("envelope")
        .ok_or_else(|| "key_bundle.envelope missing".to_string())?;
    let payload_b64 = f_str(env, "payload")?;
    let sig_b64 = f_str(env, "signature")?;
    let root_kid = f_str(env, "root_kid")?;
    let payload_bytes = b64url_decode(&payload_b64).map_err(|e| format!("b64url payload: {e:?}"))?;
    let sig = b64url_decode(&sig_b64).map_err(|e| format!("b64url signature: {e:?}"))?;
    if sig.len() != 64 {
        return Err("key_bundle signature must be 64 bytes".into());
    }
    let mut msg = Vec::new();
    msg.extend_from_slice(BUNDLE_DOMAIN);
    msg.extend_from_slice(&payload_bytes);
    if !ed25519_verify(root_pub, &sig, &msg) {
        return Err("root-signed key_bundle signature verification failed".into());
    }
    let payload_str = std::str::from_utf8(&payload_bytes)
        .map_err(|e| format!("key_bundle payload utf8: {e}"))?;
    let payload = json::parse(payload_str).map_err(|e| format!("key_bundle payload json: {e:?}"))?;
    if payload.get("type").and_then(Json::as_str) != Some("broker_key_bundle")
        || payload.get("device_id").and_then(Json::as_str) != Some(device_id)
        || payload.get("root_kid").and_then(Json::as_str) != Some(root_kid.as_str())
    {
        return Err("key_bundle payload mismatch".into());
    }
    let mut reg = ApprovalKeyRegistry::new();
    let keys = payload
        .get("keys")
        .and_then(Json::as_array)
        .ok_or_else(|| "key_bundle keys missing".to_string())?;
    for k in keys {
        let kid = f_str(k, "kid")?;
        let pub_raw = b64url_decode(&f_str(k, "approval_pub")?)
            .map_err(|e| format!("approval_pub b64url: {e:?}"))?;
        let public_key: [u8; 32] = pub_raw
            .try_into()
            .map_err(|_| "approval_pub must be 32 bytes".to_string())?;
        let status = match f_str(k, "status")?.as_str() {
            "active" => ApprovalKeyStatus::Active,
            "previous" => ApprovalKeyStatus::Previous,
            "revoked" => ApprovalKeyStatus::Revoked,
            other => return Err(format!("unknown approval key status {other}")),
        };
        reg.insert(ApprovalKey {
            kid,
            public_key,
            not_before_s: k
                .get("not_before")
                .and_then(Json::as_i64)
                .ok_or_else(|| "key missing not_before".to_string())?,
            not_after_s: k
                .get("not_after")
                .and_then(Json::as_i64)
                .ok_or_else(|| "key missing not_after".to_string())?,
            status,
        });
    }
    if keys.is_empty() {
        return Err("key_bundle has no approval keys".into());
    }
    Ok(reg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_is_disabled_and_targets_production_wss() {
        let cfg = Phase1Config::default();
        assert!(!cfg.enabled, "default switch must be off");
        assert_eq!(cfg.server_ws_url, "wss://ai.repaceclaw.com/agent-channel-v2");
        assert_eq!(cfg.offline_after_ms, 45_000);
        assert!(cfg.approval_grant_required);
        assert_eq!(cfg.reconnect_delay_ms(0), 1_000);
        assert_eq!(cfg.reconnect_delay_ms(99), 30_000);
        cfg.validate().expect("default config must validate");
    }

    #[test]
    fn parse_wss_url_production_and_local() {
        let prod = parse_wss_url(DEFAULT_SERVER_WS_URL).unwrap();
        assert_eq!(prod.host, "ai.repaceclaw.com");
        assert_eq!(prod.port, 443);
        assert_eq!(prod.path, "/agent-channel-v2");
        let local = parse_wss_url("wss://localhost:18443/agent-channel-v2").unwrap();
        assert_eq!(local.host, "localhost");
        assert_eq!(local.port, 18443);
        assert_eq!(local.path, "/agent-channel-v2");
        assert!(parse_wss_url("ws://ai.repaceclaw.com/agent-channel-v2").is_err());
        assert!(parse_wss_url("https://ai.repaceclaw.com/agent-channel-v2").is_err());
    }

    #[test]
    fn validation_rejects_disabled_approval_or_bad_offline_formula() {
        let mut cfg = Phase1Config::default();
        cfg.approval_grant_required = false;
        assert!(cfg.validate().is_err());
        let mut cfg = Phase1Config::default();
        cfg.offline_after_ms = 10_000;
        assert!(cfg.validate().is_err());
        let mut cfg = Phase1Config::default();
        cfg.reconnect_backoff_ms.clear();
        assert!(cfg.validate().is_err());
    }

    #[test]
    fn sanitized_config_never_exposes_pairing_token() {
        let dir = std::env::temp_dir().join(format!("phase1-runtime-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let token = "pairing-token-canary-wp7";
        let token_file = dir.join(PAIRING_TOKEN_FILE_DEFAULT);
        std::fs::write(&token_file, token).unwrap();
        let cfg = Phase1Config {
            device_id: "device-wp7".into(),
            pairing_token_env: "REPACECLAW_PHASE1_DEVICE_TOKEN_UNSET_TEST".into(),
            ..Phase1Config::default()
        };
        let view = cfg.sanitized(&dir);
        assert_eq!(view["enabled"], false);
        assert_eq!(view["pairing_token_present"], true);
        let text = serde_json::to_string(&view).unwrap();
        assert!(!text.contains(token), "sanitized config leaked token");
        let _ = std::fs::remove_dir_all(&dir);
    }
}