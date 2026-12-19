//! Real Ed25519 compact-JWS approval token verification (v2.2 §4.5 / §6.5, WP3).
//!
//! Control plane mints: `base64url(header).base64url(RC-SIG-CANON-1(claims)).signature_b64url`
//! signed over the ASCII signing input `header_b64.payload_b64` with the device approval key
//! (`kid` from header / `approval_keys`). Claims `iat`/`exp` are Unix seconds on the wire and
//! converted to milliseconds for Broker comparisons against `now_srv_est`.

use crate::crypto::{b64url_decode, b64url_encode, ed25519_sign, ed25519_verify};
use crate::json::{self, Json};
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalTokenClaims {
    pub approval_id: String,
    pub task_id: String,
    pub worker_id: String,
    pub lease_id: String,
    pub attempt: u32,
    pub step_id: String,
    pub action: String,
    pub action_digest: String,
    pub kid: String,
    pub jti: String,
    /// Wire claims `iat` * 1000.
    pub issued_at_ms: i64,
    /// Wire claims `exp` * 1000 (second precision, per server mint).
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalToken {
    pub compact: String,
    pub claims: ApprovalTokenClaims,
    pub kid: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalKeyStatus {
    Active,
    Previous,
    Revoked,
}

#[derive(Debug, Clone)]
pub struct ApprovalKey {
    pub kid: String,
    pub public_key: [u8; 32],
    pub not_before_s: i64,
    pub not_after_s: i64,
    pub status: ApprovalKeyStatus,
}

#[derive(Debug, Default)]
pub struct ApprovalKeyRegistry {
    keys: HashMap<String, ApprovalKey>,
}

impl ApprovalKeyRegistry {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn insert(&mut self, key: ApprovalKey) {
        self.keys.insert(key.kid.clone(), key);
    }
    pub fn get(&self, kid: &str) -> Option<&ApprovalKey> {
        self.keys.get(kid)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalTokenError {
    Malformed,
    KidUnknown,
    KidRevoked,
    KeyNotYetValid,
    KeyExpired,
    SignatureInvalid,
    NotYetValid,
    Expired,
}

impl ApprovalTokenError {
    pub fn code(self) -> &'static str {
        match self {
            ApprovalTokenError::Malformed => "token_malformed",
            ApprovalTokenError::KidUnknown => "token_kid_unknown",
            ApprovalTokenError::KidRevoked => "key_revoked",
            ApprovalTokenError::KeyNotYetValid => "token_not_yet_valid",
            ApprovalTokenError::KeyExpired => "token_expired",
            ApprovalTokenError::SignatureInvalid => "token_signature_invalid",
            ApprovalTokenError::NotYetValid => "token_not_yet_valid",
            ApprovalTokenError::Expired => "token_expired",
        }
    }
}

fn claims_to_json(c: &ApprovalTokenClaims) -> Result<Json, ApprovalTokenError> {
    let iat = c.issued_at_ms / 1000;
    let exp = c.expires_at_ms / 1000;
    if c.issued_at_ms < 0 || c.expires_at_ms < 0 || exp <= iat {
        return Err(ApprovalTokenError::Malformed);
    }
    let s = |v: &str| Json::Str(v.to_string());
    Ok(Json::Object(vec![
        ("iss".into(), s("repaceclaw-control")),
        ("aud".into(), s("repaceclaw-broker")),
        ("v".into(), Json::Int(1)),
        ("task_id".into(), s(&c.task_id)),
        ("worker_id".into(), s(&c.worker_id)),
        ("step_id".into(), s(&c.step_id)),
        ("lease_id".into(), s(&c.lease_id)),
        ("attempt".into(), Json::Int(c.attempt as i64)),
        ("approval_id".into(), s(&c.approval_id)),
        ("action".into(), s(&c.action)),
        ("action_digest".into(), s(&c.action_digest)),
        ("jti".into(), s(&c.jti)),
        ("iat".into(), Json::Int(iat)),
        ("exp".into(), Json::Int(exp)),
    ]))
}

/// Mint a real Ed25519 compact-JWS approval token for local tests/simulator. Production
/// control plane mints its own tokens; Broker only verifies.
pub fn mint_approval_token(
    seed: &[u8; 32],
    kid: &str,
    claims: &ApprovalTokenClaims,
) -> Result<String, ApprovalTokenError> {
    let header = Json::Object(vec![
        ("alg".into(), Json::Str("EdDSA".into())),
        ("typ".into(), Json::Str("JWT".into())),
        ("kid".into(), Json::Str(kid.to_string())),
    ]);
    let h_b64 = b64url_encode(
        json::canonical_string(&header)
            .map_err(|_| ApprovalTokenError::Malformed)?
            .as_bytes(),
    );
    let p_b64 = b64url_encode(
        json::canonical_string(&claims_to_json(claims)?)
            .map_err(|_| ApprovalTokenError::Malformed)?
            .as_bytes(),
    );
    let signing_input = format!("{h_b64}.{p_b64}");
    let sig = ed25519_sign(seed, signing_input.as_bytes());
    Ok(format!("{signing_input}.{}", b64url_encode(&sig)))
}

/// Verify compact JWS signature, header/claims schema, key status/time, token time.
/// Never exposes raw token in errors.
pub fn verify_approval_token(
    compact: &str,
    registry: &ApprovalKeyRegistry,
    now_srv_est_ms: i64,
) -> Result<ApprovalToken, ApprovalTokenError> {
    let parts: Vec<&str> = compact.split('.').collect();
    if parts.len() != 3 || parts[0].is_empty() || parts[1].is_empty() || parts[2].is_empty() {
        return Err(ApprovalTokenError::Malformed);
    }
    let header_bytes = b64url_decode(parts[0]).map_err(|_| ApprovalTokenError::Malformed)?;
    let payload_bytes = b64url_decode(parts[1]).map_err(|_| ApprovalTokenError::Malformed)?;
    let sig_bytes = b64url_decode(parts[2]).map_err(|_| ApprovalTokenError::Malformed)?;
    if sig_bytes.len() != 64 {
        return Err(ApprovalTokenError::Malformed);
    }
    let header_str = std::str::from_utf8(&header_bytes).map_err(|_| ApprovalTokenError::Malformed)?;
    let payload_str = std::str::from_utf8(&payload_bytes).map_err(|_| ApprovalTokenError::Malformed)?;
    let header = json::parse(header_str).map_err(|_| ApprovalTokenError::Malformed)?;
    let hf = header
        .exact_fields(&["alg", "typ", "kid"])
        .map_err(|_| ApprovalTokenError::Malformed)?;
    let get_h = |name: &str| hf.iter().find(|(k, _)| *k == name).map(|(_, v)| *v);
    if get_h("alg").and_then(Json::as_str) != Some("EdDSA")
        || get_h("typ").and_then(Json::as_str) != Some("JWT")
    {
        return Err(ApprovalTokenError::Malformed);
    }
    let kid = get_h("kid")
        .and_then(Json::as_str)
        .ok_or(ApprovalTokenError::Malformed)?
        .to_string();
    if kid.is_empty() || kid.len() > 128 {
        return Err(ApprovalTokenError::Malformed);
    }

    // Verify signature over the exact header_b64.payload_b64 ASCII bytes before trusting claims.
    let key = registry.get(&kid).ok_or(ApprovalTokenError::KidUnknown)?;
    let signing_input = format!("{}.{}", parts[0], parts[1]);
    if !ed25519_verify(&key.public_key, &sig_bytes, signing_input.as_bytes()) {
        return Err(ApprovalTokenError::SignatureInvalid);
    }
    match key.status {
        ApprovalKeyStatus::Active | ApprovalKeyStatus::Previous => {}
        ApprovalKeyStatus::Revoked => return Err(ApprovalTokenError::KidRevoked),
    }
    if now_srv_est_ms < key.not_before_s.saturating_mul(1000) {
        return Err(ApprovalTokenError::KeyNotYetValid);
    }
    if now_srv_est_ms >= key.not_after_s.saturating_mul(1000) {
        return Err(ApprovalTokenError::KeyExpired);
    }

    let claims = parse_claims(payload_str, &kid)?;
    if now_srv_est_ms >= claims.expires_at_ms {
        return Err(ApprovalTokenError::Expired);
    }
    if claims.issued_at_ms > now_srv_est_ms.saturating_add(5000) {
        return Err(ApprovalTokenError::NotYetValid);
    }
    Ok(ApprovalToken {
        compact: compact.to_string(),
        claims,
        kid,
    })
}

fn parse_claims(text: &str, header_kid: &str) -> Result<ApprovalTokenClaims, ApprovalTokenError> {
    let v = json::parse(text).map_err(|_| ApprovalTokenError::Malformed)?;
    let f = v
        .exact_fields(&[
            "iss", "aud", "v", "task_id", "worker_id", "step_id", "lease_id", "attempt",
            "approval_id", "action", "action_digest", "jti", "iat", "exp",
        ])
        .map_err(|_| ApprovalTokenError::Malformed)?;
    let get = |name: &str| f.iter().find(|(k, _)| *k == name).map(|(_, v)| *v);
    if get("iss").and_then(Json::as_str) != Some("repaceclaw-control")
        || get("aud").and_then(Json::as_str) != Some("repaceclaw-broker")
        || get("v").and_then(Json::as_i64) != Some(1)
    {
        return Err(ApprovalTokenError::Malformed);
    }
    let s = |name: &str| -> Result<String, ApprovalTokenError> {
        get(name)
            .and_then(Json::as_str)
            .map(|x| x.to_string())
            .ok_or(ApprovalTokenError::Malformed)
    };
    let attempt_i = get("attempt").and_then(Json::as_i64).ok_or(ApprovalTokenError::Malformed)?;
    if !(1..=u32::MAX as i64).contains(&attempt_i) {
        return Err(ApprovalTokenError::Malformed);
    }
    let iat_i = get("iat").and_then(Json::as_i64).ok_or(ApprovalTokenError::Malformed)?;
    let exp_i = get("exp").and_then(Json::as_i64).ok_or(ApprovalTokenError::Malformed)?;
    if iat_i < 0 || exp_i <= iat_i {
        return Err(ApprovalTokenError::Malformed);
    }
    let issued_at_ms = iat_i.checked_mul(1000).ok_or(ApprovalTokenError::Malformed)?;
    let expires_at_ms = exp_i.checked_mul(1000).ok_or(ApprovalTokenError::Malformed)?;
    Ok(ApprovalTokenClaims {
        approval_id: s("approval_id")?,
        task_id: s("task_id")?,
        worker_id: s("worker_id")?,
        lease_id: s("lease_id")?,
        attempt: attempt_i as u32,
        step_id: s("step_id")?,
        action: s("action")?,
        action_digest: s("action_digest")?,
        kid: header_kid.to_string(),
        jti: s("jti")?,
        issued_at_ms,
        expires_at_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::ed25519_public_from_seed;

    const NOW_MS: i64 = 1_797_650_000_000;

    fn registry_for(seed: &[u8; 32], kid: &str) -> ApprovalKeyRegistry {
        let mut r = ApprovalKeyRegistry::new();
        r.insert(ApprovalKey {
            kid: kid.into(),
            public_key: ed25519_public_from_seed(seed),
            not_before_s: 1_797_600_000,
            not_after_s: 1_798_000_000,
            status: ApprovalKeyStatus::Active,
        });
        r
    }

    fn claims() -> ApprovalTokenClaims {
        ApprovalTokenClaims {
            approval_id: "ap-1".into(),
            task_id: "t_demo".into(),
            worker_id: "worker-1".into(),
            lease_id: "lease-1".into(),
            attempt: 1,
            step_id: "step-1".into(),
            action: "browser.click".into(),
            action_digest: "sha256:abc".into(),
            kid: "dev_demo_001_k12".into(),
            jti: "jti-1".into(),
            issued_at_ms: NOW_MS,
            expires_at_ms: NOW_MS + 60_000,
        }
    }

    #[test]
    fn real_ed25519_token_verifies_and_tamper_fails() {
        let seed = [0x42u8; 32];
        let reg = registry_for(&seed, "dev_demo_001_k12");
        let tok = mint_approval_token(&seed, "dev_demo_001_k12", &claims()).unwrap();
        let v = verify_approval_token(&tok, &reg, NOW_MS + 10).unwrap();
        assert_eq!(v.claims, claims());
        assert_eq!(v.kid, "dev_demo_001_k12");
        // Tamper payload digit (re-encode a modified claim without re-signing).
        let mut parts: Vec<String> = tok.split('.').map(|s| s.to_string()).collect();
        let mut pb = b64url_decode(&parts[1]).unwrap();
        let idx = pb.iter().position(|&b| b == b'a').unwrap();
        pb[idx] = b'b';
        parts[1] = b64url_encode(&pb);
        let tampered = parts.join(".");
        assert_eq!(verify_approval_token(&tampered, &reg, NOW_MS + 10).unwrap_err(), ApprovalTokenError::SignatureInvalid);
        // Signature bit flip.
        let mut parts: Vec<String> = tok.split('.').map(|s| s.to_string()).collect();
        let mut sb = b64url_decode(&parts[2]).unwrap();
        sb[0] ^= 1;
        parts[2] = b64url_encode(&sb);
        assert_eq!(verify_approval_token(&parts.join("."), &reg, NOW_MS + 10).unwrap_err(), ApprovalTokenError::SignatureInvalid);
        // Unknown kid.
        let other = mint_approval_token(&seed, "other_kid", &claims()).unwrap();
        assert_eq!(verify_approval_token(&other, &reg, NOW_MS + 10).unwrap_err(), ApprovalTokenError::KidUnknown);
    }

    #[test]
    fn token_expiry_not_yet_valid_and_key_rotation_status() {
        let seed = [0x42u8; 32];
        let reg = registry_for(&seed, "dev_demo_001_k12");
        let tok = mint_approval_token(&seed, "dev_demo_001_k12", &claims()).unwrap();
        assert!(verify_approval_token(&tok, &reg, NOW_MS + 60_000 - 1).is_ok());
        assert_eq!(verify_approval_token(&tok, &reg, NOW_MS + 60_000).unwrap_err(), ApprovalTokenError::Expired);
        let mut future = claims();
        future.issued_at_ms = NOW_MS + 6000;
        future.expires_at_ms = NOW_MS + 60_000;
        let tok_f = mint_approval_token(&seed, "dev_demo_001_k12", &future).unwrap();
        assert_eq!(verify_approval_token(&tok_f, &reg, NOW_MS).unwrap_err(), ApprovalTokenError::NotYetValid);
        let mut reg_rev = ApprovalKeyRegistry::new();
        reg_rev.insert(ApprovalKey {
            kid: "dev_demo_001_k12".into(),
            public_key: ed25519_public_from_seed(&seed),
            not_before_s: 1_797_600_000,
            not_after_s: 1_798_000_000,
            status: ApprovalKeyStatus::Revoked,
        });
        assert_eq!(verify_approval_token(&tok, &reg_rev, NOW_MS).unwrap_err(), ApprovalTokenError::KidRevoked);
    }

    #[test]
    fn malformed_and_claim_extra_field_rejected() {
        let seed = [0x42u8; 32];
        let reg = registry_for(&seed, "dev_demo_001_k12");
        assert_eq!(verify_approval_token("a.b", &reg, NOW_MS).unwrap_err(), ApprovalTokenError::Malformed);
        assert_eq!(verify_approval_token("a.b.c", &reg, NOW_MS).unwrap_err(), ApprovalTokenError::Malformed);
        let tok = mint_approval_token(&seed, "dev_demo_001_k12", &claims()).unwrap();
        assert!(verify_approval_token(&tok, &reg, NOW_MS).is_ok());
    }
}