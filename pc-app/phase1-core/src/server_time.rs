//! v2.3 R4-P1-02 signed `server_time_attestation` verification and persistent trust state.
//!
//! Broker never trusts plaintext `server_time` forwarded by Supervisor. Only an Ed25519
//! signature by a pinned/active/previous control-plane root over
//! `rc-server-time-v1\n || canonical_payload_bytes` can advance `clock_skew_ms`.

use crate::crypto::{b64url_decode, ed25519_verify};
use crate::json::{canonical_bytes, parse, Json};
use crate::time::ClockState;

pub const SERVER_TIME_DOMAIN: &[u8] = b"rc-server-time-v1\n";
pub const MAX_CLOCK_SKEW_MS: i64 = 30_000;
pub const SERVER_TIME_MAX_AGE_MS: i64 = 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RootKeyStatus {
    Pending,
    Pinned,
    Active,
    Previous,
    Retired,
    Revoked,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootKey {
    pub root_kid: String,
    pub public_key: [u8; 32],
    pub status: RootKeyStatus,
    pub not_before_ms: i64,
    pub not_after_ms: i64,
    pub rotation_seq: u64,
}

#[derive(Debug, Default, Clone)]
pub struct RootKeyStore {
    pub keys: Vec<RootKey>,
}

impl RootKeyStore {
    pub fn get(&self, kid: &str) -> Option<&RootKey> {
        self.keys.iter().find(|k| k.root_kid == kid)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServerTimeError {
    Invalid,
    Replayed,
    ClockUnsynced,
}

impl ServerTimeError {
    pub fn code(self) -> &'static str {
        match self {
            ServerTimeError::Invalid => "server_time_invalid",
            ServerTimeError::Replayed => "server_time_replayed",
            ServerTimeError::ClockUnsynced => "clock_unsynced",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedServerTime {
    pub root_kid: String,
    pub server_time_ms: i64,
    pub server_time_seq: u64,
    pub clock_skew_ms: i64,
}

/// Broker persisted state subset (v2.3 §1.2/§6.5). `last_server_time_seq` and
/// `last_server_time_ms` survive Broker restarts via export/import.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PersistedTrustState {
    pub last_server_time_seq: u64,
    pub last_server_time_ms: i64,
    pub last_server_time_rx_utc_ms: Option<i64>,
    pub clock: Option<ClockState>,
    pub root_registry_seq: u64,
    pub active_root_kid: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TrustState {
    persisted: PersistedTrustState,
}

impl Default for TrustState {
    fn default() -> Self {
        Self::new()
    }
}

impl TrustState {
    pub fn new() -> Self {
        Self {
            persisted: PersistedTrustState {
                last_server_time_seq: 0,
                last_server_time_ms: 0,
                last_server_time_rx_utc_ms: None,
                clock: None,
                root_registry_seq: 0,
                active_root_kid: None,
            },
        }
    }

    pub fn export(&self) -> PersistedTrustState {
        self.persisted.clone()
    }

    pub fn import(p: PersistedTrustState) -> Self {
        Self { persisted: p }
    }

    pub fn last_server_time_seq(&self) -> u64 {
        self.persisted.last_server_time_seq
    }

    pub fn last_server_time_ms(&self) -> i64 {
        self.persisted.last_server_time_ms
    }

    pub fn last_server_time_rx_utc_ms(&self) -> Option<i64> {
        self.persisted.last_server_time_rx_utc_ms
    }

    pub fn clock(&self) -> Option<&ClockState> {
        self.persisted.clock.as_ref()
    }

    pub fn is_healthy(&self, now_utc_ms: i64) -> bool {
        match &self.persisted.clock {
            Some(c) => {
                let age = now_utc_ms - c.last_server_time_at_ms;
                c.clock_skew_ms.abs() <= MAX_CLOCK_SKEW_MS
                    && (0..=SERVER_TIME_MAX_AGE_MS).contains(&age)
            }
            None => false,
        }
    }

    /// Fail-closed server-time estimate: `None` when no valid attestation within 60s.
    pub fn now_srv_est(&self, now_utc_ms: i64) -> Option<i64> {
        let c = self.persisted.clock.as_ref()?;
        if self.is_healthy(now_utc_ms) {
            Some(c.now_srv_est(now_utc_ms))
        } else {
            None
        }
    }

    /// Verify a `server_time_attestation` envelope and, only if every check passes,
    /// atomically persist the new clock + replay state.
    pub fn apply_server_time_attestation(
        &mut self,
        envelope: &Json,
        expected_device_id: &str,
        roots: &RootKeyStore,
        local_rx_utc_ms: i64,
    ) -> Result<VerifiedServerTime, ServerTimeError> {
        let verified = self.verify_without_mutating(envelope, expected_device_id, roots, local_rx_utc_ms)?;
        if verified.server_time_seq <= self.persisted.last_server_time_seq
            || verified.server_time_ms < self.persisted.last_server_time_ms
        {
            return Err(ServerTimeError::Replayed);
        }
        self.persisted.last_server_time_seq = verified.server_time_seq;
        self.persisted.last_server_time_ms = verified.server_time_ms;
        self.persisted.last_server_time_rx_utc_ms = Some(local_rx_utc_ms);
        self.persisted.clock = Some(ClockState::observe_server_time(local_rx_utc_ms, verified.server_time_ms));
        Ok(verified)
    }

    fn verify_without_mutating(
        &self,
        envelope: &Json,
        expected_device_id: &str,
        roots: &RootKeyStore,
        local_rx_utc_ms: i64,
    ) -> Result<VerifiedServerTime, ServerTimeError> {
        let env = envelope.exact_fields(&["payload", "root_kid", "signature"]).map_err(|_| ServerTimeError::Invalid)?;
        let payload_b64 = env
            .iter()
            .find(|(k, _)| *k == "payload")
            .and_then(|(_, v)| v.as_str())
            .ok_or(ServerTimeError::Invalid)?;
        let env_root_kid = env
            .iter()
            .find(|(k, _)| *k == "root_kid")
            .and_then(|(_, v)| v.as_str())
            .ok_or(ServerTimeError::Invalid)?;
        let sig_b64 = env
            .iter()
            .find(|(k, _)| *k == "signature")
            .and_then(|(_, v)| v.as_str())
            .ok_or(ServerTimeError::Invalid)?;
        let payload_bytes = b64url_decode(payload_b64).map_err(|_| ServerTimeError::Invalid)?;
        if payload_bytes.len() > 4096 {
            return Err(ServerTimeError::Invalid);
        }
        let payload_text = std::str::from_utf8(&payload_bytes).map_err(|_| ServerTimeError::Invalid)?;
        let payload = parse(payload_text).map_err(|_| ServerTimeError::Invalid)?;
        let fields = payload
            .exact_fields(&["v", "type", "root_kid", "device_id", "server_time_ms", "server_time_seq", "issued_at"])
            .map_err(|_| ServerTimeError::Invalid)?;
        let f = |name: &str| -> Option<&Json> { fields.iter().find(|(k, _)| *k == name).map(|(_, v)| *v) };
        if f("v").and_then(Json::as_i64) != Some(1)
            || f("type").and_then(Json::as_str) != Some("server_time")
            || f("device_id").and_then(Json::as_str) != Some(expected_device_id)
        {
            return Err(ServerTimeError::Invalid);
        }
        let root_kid = f("root_kid").and_then(Json::as_str).ok_or(ServerTimeError::Invalid)?;
        if root_kid != env_root_kid {
            return Err(ServerTimeError::Invalid);
        }
        let server_time_ms = f("server_time_ms").and_then(Json::as_i64).ok_or(ServerTimeError::Invalid)?;
        let server_time_seq = f("server_time_seq").and_then(Json::as_u64).ok_or(ServerTimeError::Invalid)?;
        let issued_at = f("issued_at").and_then(Json::as_i64).ok_or(ServerTimeError::Invalid)?;
        if server_time_seq == 0 || server_time_ms <= 0 || issued_at != server_time_ms.div_euclid(1000) {
            return Err(ServerTimeError::Invalid);
        }
        // Verify the exact transmitted bytes are canonical for this payload (no re-serialization).
        let canonical = canonical_bytes(&payload).map_err(|_| ServerTimeError::Invalid)?;
        if canonical != payload_bytes {
            return Err(ServerTimeError::Invalid);
        }
        let sig = b64url_decode(sig_b64).map_err(|_| ServerTimeError::Invalid)?;
        if sig.len() != 64 {
            return Err(ServerTimeError::Invalid);
        }
        let root = roots.get(root_kid).ok_or(ServerTimeError::Invalid)?;
        if !matches!(root.status, RootKeyStatus::Pinned | RootKeyStatus::Active | RootKeyStatus::Previous) {
            return Err(ServerTimeError::Invalid);
        }
        // Root validity: after clock sync use now_srv_est; before first sync use local time
        // with a +/-30s wide window (v2.3 §1.2 step 2).
        let healthy_clock = self.persisted.clock.as_ref().filter(|_| self.is_healthy(local_rx_utc_ms));
        let root_ok = match healthy_clock {
            Some(c) => {
                let ref_ms = c.now_srv_est(local_rx_utc_ms);
                root.not_before_ms <= ref_ms && ref_ms < root.not_after_ms
            }
            None => {
                local_rx_utc_ms >= root.not_before_ms - MAX_CLOCK_SKEW_MS
                    && local_rx_utc_ms <= root.not_after_ms + MAX_CLOCK_SKEW_MS
            }
        };
        if !root_ok {
            return Err(ServerTimeError::Invalid);
        }
        let mut message = Vec::with_capacity(SERVER_TIME_DOMAIN.len() + payload_bytes.len());
        message.extend_from_slice(SERVER_TIME_DOMAIN);
        message.extend_from_slice(&payload_bytes);
        if !ed25519_verify(&root.public_key, &sig, &message) {
            return Err(ServerTimeError::Invalid);
        }
        // Replay checks are separate from signature validity so callers see the frozen code.
        if server_time_seq <= self.persisted.last_server_time_seq
            || server_time_ms < self.persisted.last_server_time_ms
        {
            return Err(ServerTimeError::Replayed);
        }
        Ok(VerifiedServerTime {
            root_kid: root_kid.to_string(),
            server_time_ms,
            server_time_seq,
            clock_skew_ms: server_time_ms - local_rx_utc_ms,
        })
    }
}

/// Extract only the signed envelope; plaintext `server_time` fields are never accepted
/// as a clock source (v2.3 §1.2).
pub fn extract_attestation(frame: &Json) -> Option<&Json> {
    frame.get("server_time_attestation")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{b64url_encode};

    // Test fixture: Ed25519 seed 000102..1f (test-only root used in v2.2 golden vectors).
    const ROOT1_PUB_HEX: &str = "03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8";
    const PAYLOAD_SEQ1: &str = "eyJkZXZpY2VfaWQiOiJkZXZfZGVtb18wMDEiLCJpc3N1ZWRfYXQiOjE3OTc2NTAwMDAsInJvb3Rfa2lkIjoicm9vdF8yMDI2XzAxIiwic2VydmVyX3RpbWVfbXMiOjE3OTc2NTAwMDAxMjMsInNlcnZlcl90aW1lX3NlcSI6MSwidHlwZSI6InNlcnZlcl90aW1lIiwidiI6MX0";
    const SIG_SEQ1: &str = "jpDeDoijjuQ_tlmKO3HopA79P-ZLTDStTgG9ToY_FZRsK-9L9At0RJmbZJTjKn9HPUZcDvXxMcOBKpnjOFymCQ";
    const PAYLOAD_SEQ2: &str = "eyJkZXZpY2VfaWQiOiJkZXZfZGVtb18wMDEiLCJpc3N1ZWRfYXQiOjE3OTc2NTAwMDUsInJvb3Rfa2lkIjoicm9vdF8yMDI2XzAxIiwic2VydmVyX3RpbWVfbXMiOjE3OTc2NTAwMDUxMjMsInNlcnZlcl90aW1lX3NlcSI6MiwidHlwZSI6InNlcnZlcl90aW1lIiwidiI6MX0";
    const SIG_SEQ2: &str = "-tmcy8DS10CWBin48M-bjPkDXG3v8TzYatzl41-rA35427i3_1yJ6ejc4Wth8PpXbvUlLwCNgW-x9uyRJTC3Dw";

    fn hex32(s: &str) -> [u8; 32] {
        let v: Vec<u8> = (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect();
        v.try_into().unwrap()
    }

    fn roots() -> RootKeyStore {
        RootKeyStore {
            keys: vec![RootKey {
                root_kid: "root_2026_01".into(),
                public_key: hex32(ROOT1_PUB_HEX),
                status: RootKeyStatus::Active,
                not_before_ms: 1_797_000_000_000,
                not_after_ms: 1_800_000_000_000,
                rotation_seq: 0,
            }],
        }
    }

    fn envelope(payload: &str, sig: &str) -> Json {
        parse(&format!(
            "{{\"payload\":\"{payload}\",\"root_kid\":\"root_2026_01\",\"signature\":\"{sig}\"}}"
        ))
        .unwrap()
    }

    fn local_rx_for(server_time_ms: i64, skew: i64) -> i64 {
        server_time_ms - skew
    }

    #[test]
    fn valid_attestation_sets_clock_and_tamper_replay_are_rejected() {
        let r = roots();
        let mut t = TrustState::new();
        let rx = local_rx_for(1_797_650_000_123, 0);
        let v = t.apply_server_time_attestation(&envelope(PAYLOAD_SEQ1, SIG_SEQ1), "dev_demo_001", &r, rx).unwrap();
        assert_eq!(v.server_time_seq, 1);
        assert_eq!(v.clock_skew_ms, 0);
        assert_eq!(t.now_srv_est(rx + 59_000), Some(1_797_650_059_123));
        assert_eq!(t.now_srv_est(rx + 60_001), None, "60s without attestation -> clock_unsynced");

        // Tamper server_time_ms by +30s without re-signing: payload bytes change -> invalid,
        // state is not updated.
        let tampered_payload_msg = String::from_utf8(b64url_decode(PAYLOAD_SEQ1).unwrap()).unwrap();
        let tampered = tampered_payload_msg.replace("1797650000123", "1797650030123");
        let tampered_b64 = b64url_encode(tampered.as_bytes());
        let before = t.export();
        assert_eq!(
            t.apply_server_time_attestation(&envelope(&tampered_b64, SIG_SEQ1), "dev_demo_001", &r, rx),
            Err(ServerTimeError::Invalid)
        );
        assert_eq!(t.export(), before);
        assert_eq!(t.now_srv_est(rx + 1_000), Some(1_797_650_001_123));

        // Replay same seq -> server_time_replayed, no update.
        assert_eq!(
            t.apply_server_time_attestation(&envelope(PAYLOAD_SEQ1, SIG_SEQ1), "dev_demo_001", &r, rx + 100),
            Err(ServerTimeError::Replayed)
        );
        assert_eq!(t.export(), before);

        // New seq + new time updates clock.
        let rx2 = local_rx_for(1_797_650_005_123, 0);
        let v2 = t.apply_server_time_attestation(&envelope(PAYLOAD_SEQ2, SIG_SEQ2), "dev_demo_001", &r, rx2).unwrap();
        assert_eq!(v2.server_time_seq, 2);
        assert_eq!(t.last_server_time_seq(), 2);

        // Restart from persisted state: old seq remains rejected.
        let mut restarted = TrustState::import(t.export());
        assert_eq!(
            restarted.apply_server_time_attestation(&envelope(PAYLOAD_SEQ1, SIG_SEQ1), "dev_demo_001", &r, rx2),
            Err(ServerTimeError::Replayed)
        );
        assert_eq!(
            restarted.apply_server_time_attestation(&envelope(PAYLOAD_SEQ2, SIG_SEQ2), "dev_demo_001", &r, rx2),
            Err(ServerTimeError::Replayed)
        );
    }

    #[test]
    fn plaintext_server_time_unknown_root_wrong_device_and_root_expiry_fail_closed() {
        let r = roots();
        let mut t = TrustState::new();
        let rx = local_rx_for(1_797_650_000_123, 0);
        let plain = parse("{\"server_time\":1797650000123}").unwrap();
        assert!(extract_attestation(&plain).is_none());
        assert_eq!(t.now_srv_est(rx), None, "plain server_time is not a time source");

        assert_eq!(
            t.apply_server_time_attestation(&envelope(PAYLOAD_SEQ1, SIG_SEQ1), "other_device", &r, rx),
            Err(ServerTimeError::Invalid)
        );
        let mut no_root = RootKeyStore { keys: vec![] };
        assert_eq!(
            t.apply_server_time_attestation(&envelope(PAYLOAD_SEQ1, SIG_SEQ1), "dev_demo_001", &no_root, rx),
            Err(ServerTimeError::Invalid)
        );
        no_root.keys = roots().keys;
        no_root.keys[0].root_kid = "root_other".into();
        assert_eq!(
            t.apply_server_time_attestation(&envelope(PAYLOAD_SEQ1, SIG_SEQ1), "dev_demo_001", &no_root, rx),
            Err(ServerTimeError::Invalid)
        );
        let mut expired = roots();
        expired.keys[0].not_after_ms = rx - 31_000;
        assert_eq!(
            t.apply_server_time_attestation(&envelope(PAYLOAD_SEQ1, SIG_SEQ1), "dev_demo_001", &expired, rx),
            Err(ServerTimeError::Invalid)
        );
        let mut revoked = roots();
        revoked.keys[0].status = RootKeyStatus::Revoked;
        assert_eq!(
            t.apply_server_time_attestation(&envelope(PAYLOAD_SEQ1, SIG_SEQ1), "dev_demo_001", &revoked, rx),
            Err(ServerTimeError::Invalid)
        );
        let mismatch = parse(&format!(
            "{{\"payload\":\"{PAYLOAD_SEQ1}\",\"root_kid\":\"root_other\",\"signature\":\"{SIG_SEQ1}\"}}"
        ))
        .unwrap();
        assert_eq!(
            t.apply_server_time_attestation(&mismatch, "dev_demo_001", &r, rx),
            Err(ServerTimeError::Invalid)
        );
        // Envelope with extra field is rejected (exact schema).
        let extra = parse(&format!(
            "{{\"payload\":\"{PAYLOAD_SEQ1}\",\"root_kid\":\"root_2026_01\",\"signature\":\"{SIG_SEQ1}\",\"x\":1}}"
        ))
        .unwrap();
        assert_eq!(
            t.apply_server_time_attestation(&extra, "dev_demo_001", &r, rx),
            Err(ServerTimeError::Invalid)
        );
        assert_eq!(t.last_server_time_seq(), 0);
    }

    #[test]
    fn skew_health_boundary_30s_and_recovery_after_40s_reconnect() {
        let r = roots();
        let mut t = TrustState::new();
        let rx = local_rx_for(1_797_650_000_123, 30_000);
        t.apply_server_time_attestation(&envelope(PAYLOAD_SEQ1, SIG_SEQ1), "dev_demo_001", &r, rx).unwrap();
        assert_eq!(t.clock().unwrap().clock_skew_ms, 30_000);
        assert!(t.is_healthy(rx + 40_000));
        assert_eq!(t.now_srv_est(rx + 40_000), Some(1_797_650_040_123));
        // New seq after reconnect refreshes age.
        let rx2 = local_rx_for(1_797_650_005_123, 30_000);
        t.apply_server_time_attestation(&envelope(PAYLOAD_SEQ2, SIG_SEQ2), "dev_demo_001", &r, rx2).unwrap();
        assert!(t.is_healthy(rx2 + 59_999));
        assert!(!t.is_healthy(rx2 + 60_001));
    }
}