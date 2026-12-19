//! Local Action Proxy approval closed-loop simulator (v2.2 §4.5 / v2.3 §1.2, G1 only).
//!
//! WP3: grants now carry a real Ed25519 compact-JWS `ApprovalToken` signed by the
//! configured issuer key and verified by Broker with `verify_approval_token` (signature,
//! header/claims schema, kid status/time, exp/iat) before claim equality, approval/time
//! checks, one-time jti consumption, journal intent→committed, and `step_uncertain`.

use crate::approval::{Approval, ApprovalError, ApprovalErrorOr, ApprovalState, ApprovalStore, DecisionOutcome};
use crate::approval_token::{
    mint_approval_token, verify_approval_token, ApprovalKey, ApprovalKeyRegistry, ApprovalKeyStatus,
    ApprovalToken, ApprovalTokenError,
};
use crate::crypto::ed25519_public_from_seed;
use crate::journal::{JournalState, StepJournal, StoreError};
use std::collections::HashMap;

pub use crate::approval_token::ApprovalTokenClaims;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BrokerGrant {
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
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
}

impl BrokerGrant {
    fn from_claims(c: &ApprovalTokenClaims) -> Self {
        Self {
            approval_id: c.approval_id.clone(),
            task_id: c.task_id.clone(),
            worker_id: c.worker_id.clone(),
            lease_id: c.lease_id.clone(),
            attempt: c.attempt,
            step_id: c.step_id.clone(),
            action: c.action.clone(),
            action_digest: c.action_digest.clone(),
            kid: c.kid.clone(),
            jti: c.jti.clone(),
            issued_at_ms: c.issued_at_ms,
            expires_at_ms: c.expires_at_ms,
        }
    }
    fn matches_claims(&self, c: &ApprovalTokenClaims) -> bool {
        let g = Self::from_claims(c);
        *self == g
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingAction {
    pub approval_id: String,
    pub status: &'static str,
    pub outcome: DecisionOutcome,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProxyError<E = ()> {
    Approval { code: &'static str },
    TokenClaimMismatch,
    GrantMismatch,
    TokenSignatureInvalid,
    TokenMalformed,
    TokenAlreadyUsed,
    ApprovalExpired,
    NotApproved,
    StepUncertain,
    Store(StoreError),
    Exec(E),
}

impl<E> ProxyError<E> {
    pub fn code(&self) -> &'static str {
        match self {
            ProxyError::Approval { code } => code,
            ProxyError::TokenClaimMismatch => "token_claim_mismatch",
            ProxyError::GrantMismatch => "grant_mismatch",
            ProxyError::TokenSignatureInvalid => "token_signature_invalid",
            ProxyError::TokenMalformed => "token_malformed",
            ProxyError::TokenAlreadyUsed => "token_already_used",
            ProxyError::ApprovalExpired => "approval_expired",
            ProxyError::NotApproved => "approval_not_approved",
            ProxyError::StepUncertain => "step_uncertain",
            ProxyError::Store(StoreError::TokenAlreadyUsed) => "token_already_used",
            ProxyError::Store(_) => "journal_conflict",
            ProxyError::Exec(_) => "execution_failed",
        }
    }
}

fn token_err<E>(e: ApprovalTokenError) -> ProxyError<E> {
    match e {
        ApprovalTokenError::Expired | ApprovalTokenError::KeyExpired => ProxyError::ApprovalExpired,
        ApprovalTokenError::SignatureInvalid => ProxyError::TokenSignatureInvalid,
        ApprovalTokenError::Malformed => ProxyError::TokenMalformed,
        ApprovalTokenError::KidUnknown => ProxyError::Approval { code: "token_kid_unknown" },
        ApprovalTokenError::KidRevoked => ProxyError::Approval { code: "key_revoked" },
        ApprovalTokenError::KeyNotYetValid | ApprovalTokenError::NotYetValid => {
            ProxyError::Approval { code: "token_not_yet_valid" }
        }
    }
}

fn approval_err<E>(e: ApprovalError) -> ProxyError<E> {
    match e {
        ApprovalError::Expired => ProxyError::ApprovalExpired,
        ApprovalError::NotApproved => ProxyError::NotApproved,
        ApprovalError::AlreadyExecuted => ProxyError::TokenAlreadyUsed,
        ApprovalError::Conflict { state } => ProxyError::Approval {
            code: match state {
                ApprovalState::Pending => "approval_pending",
                ApprovalState::Approved => "approval_approved",
                ApprovalState::Denied => "approval_denied",
                ApprovalState::Expired => "approval_expired",
                ApprovalState::Canceled => "approval_canceled",
            },
        },
        ApprovalError::IdempotencyConflict => ProxyError::Approval { code: "idempotency_conflict" },
        ApprovalError::NotFound => ProxyError::Approval { code: "approval_not_found" },
        ApprovalError::Store(s) => ProxyError::Store(s),
    }
}

#[derive(Debug)]
pub struct ActionProxySimulator {
    approvals: ApprovalStore,
    pub journal: StepJournal,
    tokens: HashMap<String, (ApprovalToken, BrokerGrant)>,
    keys: ApprovalKeyRegistry,
    issuer_seed: [u8; 32],
    issuer_kid: String,
    next_seq: u64,
    pub approval_ttl_ms: i64,
    pub grants_issued: u64,
}

/// Local test issuer kid (matches v2.2 fixture). Production control plane mints tokens with
/// device approval keys; Broker only verifies via its key registry.
pub const TEST_ISSUER_KID: &str = "dev_demo_001_k12";

impl ActionProxySimulator {
    pub fn new(approval_ttl_ms: i64) -> Self {
        // Deterministic LOCAL TEST issuer seed. This is a real Ed25519 key/signature, not a
        // mock marker; it must never be used in production.
        let issuer_seed = [0x42u8; 32];
        let issuer_kid = TEST_ISSUER_KID.to_string();
        let mut keys = ApprovalKeyRegistry::new();
        keys.insert(ApprovalKey {
            kid: issuer_kid.clone(),
            public_key: ed25519_public_from_seed(&issuer_seed),
            not_before_s: 0,
            not_after_s: i64::MAX / 2000,
            status: ApprovalKeyStatus::Active,
        });
        Self {
            approvals: ApprovalStore::new(),
            journal: StepJournal::new(),
            tokens: HashMap::new(),
            keys,
            issuer_seed,
            issuer_kid,
            next_seq: 0,
            approval_ttl_ms,
            grants_issued: 0,
        }
    }

    /// Broker-side constructor with an externally supplied key registry (no issuer key).
    /// `allow_and_issue_grant` remains test/local-only; verification paths use `keys`.
    pub fn with_registry(approval_ttl_ms: i64, keys: ApprovalKeyRegistry) -> Self {
        let mut s = Self::new(approval_ttl_ms);
        s.keys = keys;
        s
    }

    #[allow(clippy::too_many_arguments)]
    pub fn request_mutation(
        &mut self,
        task_id: &str,
        worker_id: &str,
        lease_id: &str,
        attempt: u32,
        step_id: &str,
        action: &str,
        action_digest: &str,
        now_srv_ms: i64,
    ) -> Result<PendingAction, ProxyError> {
        // A step that is already committed is idempotent; uncertain blocks new attempts.
        match self.journal.state(task_id, step_id) {
            Some(JournalState::Committed) => {
                return Ok(PendingAction {
                    approval_id: String::new(),
                    status: "already_committed",
                    outcome: DecisionOutcome::AlreadyInTargetState,
                });
            }
            Some(JournalState::Uncertain) => return Err(ProxyError::StepUncertain),
            Some(JournalState::Intent) => return Err(ProxyError::Approval { code: "step_in_progress" }),
            None => {}
        }
        self.next_seq += 1;
        let approval_id = format!("ap-{:04}", self.next_seq);
        let jti = format!("jti-{:04}", self.next_seq);
        let idem = format!("{task_id}:{worker_id}:{attempt}:{step_id}");
        let approval = Approval {
            approval_id: approval_id.clone(),
            task_id: task_id.into(),
            worker_id: worker_id.into(),
            lease_id: lease_id.into(),
            attempt,
            step_id: step_id.into(),
            action: action.into(),
            action_digest: action_digest.into(),
            jti,
            created_at_ms: now_srv_ms,
            expires_at_ms: now_srv_ms + self.approval_ttl_ms,
            state: ApprovalState::Pending,
            decided_at_ms: None,
            executed_at_ms: None,
        };
        let (id, outcome) = self
            .approvals
            .create_pending(&approval_id, &idem, approval)
            .map_err(approval_err)?;
        Ok(PendingAction { approval_id: id, status: "approval_required", outcome })
    }

    /// Approve and issue matching token + broker_grant (idempotent for an already approved
    /// pending approval: returns the same jti/token/grant).
    pub fn allow_and_issue_grant(
        &mut self,
        approval_id: &str,
        now_srv_ms: i64,
        kid: &str,
    ) -> Result<(ApprovalToken, BrokerGrant), ProxyError> {
        if let Some((tok, grant)) = self.tokens.get(approval_id) {
            return Ok((tok.clone(), grant.clone()));
        }
        let approval = self
            .approvals
            .get(approval_id)
            .ok_or(ProxyError::Approval { code: "approval_not_found" })?
            .clone();
        let _ = self.approvals.approve(approval_id, now_srv_ms).map_err(approval_err)?;
        if kid != self.issuer_kid {
            return Err(ProxyError::Approval { code: "token_kid_unknown" });
        }
        // Wire token iat/exp are Unix seconds; align claims/grant to the exact second boundary
        // so `verified.claims` equals the locally held token claims (broker_grant time = wire).
        let iat_ms = (now_srv_ms / 1000) * 1000;
        let exp_ms = (approval.expires_at_ms / 1000) * 1000;
        let claims = ApprovalTokenClaims {
            approval_id: approval.approval_id.clone(),
            task_id: approval.task_id.clone(),
            worker_id: approval.worker_id.clone(),
            lease_id: approval.lease_id.clone(),
            attempt: approval.attempt,
            step_id: approval.step_id.clone(),
            action: approval.action.clone(),
            action_digest: approval.action_digest.clone(),
            kid: kid.to_string(),
            jti: approval.jti.clone(),
            issued_at_ms: iat_ms,
            expires_at_ms: exp_ms,
        };
        let compact = mint_approval_token(&self.issuer_seed, kid, &claims)
            .map_err(|_| ProxyError::Approval { code: "token_mint_failed" })?;
        let token = ApprovalToken { compact, claims: claims.clone(), kid: kid.to_string() };
        let grant = BrokerGrant::from_claims(&claims);
        self.tokens.insert(approval_id.to_string(), (token.clone(), grant.clone()));
        self.grants_issued += 1;
        Ok((token, grant))
    }

    pub fn deny(&mut self, approval_id: &str, now_srv_ms: i64) -> Result<DecisionOutcome, ProxyError> {
        self.approvals.deny(approval_id, now_srv_ms).map_err(approval_err)
    }

    pub fn expire(&mut self, approval_id: &str, now_srv_ms: i64) -> Result<DecisionOutcome, ProxyError> {
        self.approvals.expire(approval_id, now_srv_ms).map_err(approval_err)
    }

    pub fn cancel(&mut self, approval_id: &str, now_srv_ms: i64) -> Result<DecisionOutcome, ProxyError> {
        let already_executed = self
            .approvals
            .get(approval_id)
            .map(|a| a.executed_at_ms.is_some())
            .unwrap_or(false);
        self.approvals.cancel(approval_id, now_srv_ms, already_executed).map_err(approval_err)
    }

    pub fn approval_state(&self, approval_id: &str) -> Option<ApprovalState> {
        self.approvals.get(approval_id).map(|a| a.state)
    }

    /// Consume `broker_grant` + token: claim equality, approval/time check, one-time jti
    /// consumption before execution, journal intent→committed; execution error leaves the
    /// step `uncertain` so lease resume is denied with `step_uncertain` and never replays.
    pub fn execute_with_grant<T, E: std::fmt::Debug>(
        &mut self,
        token: &ApprovalToken,
        grant: &BrokerGrant,
        now_srv_ms: i64,
        execute: impl FnOnce() -> Result<T, E>,
    ) -> Result<T, ProxyError<E>> {
        // 1) Real Ed25519 compact-JWS verification (signature/schema/kid/exp/iat).
        let verified = verify_approval_token(&token.compact, &self.keys, now_srv_ms)
            .map_err(token_err)?;
        // Reject in-memory tampering of `token.claims` vs the signed payload.
        if verified.claims != token.claims || verified.kid != token.kid {
            return Err(ProxyError::TokenClaimMismatch);
        }
        // 2) broker_grant must equal the signed token claims on every field.
        if !grant.matches_claims(&verified.claims) {
            return Err(ProxyError::TokenClaimMismatch);
        }
        let c = &verified.claims;
        let approval = self
            .approvals
            .get(&c.approval_id)
            .ok_or(ProxyError::Approval { code: "approval_not_found" })?
            .clone();
        if approval.task_id != c.task_id
            || approval.worker_id != c.worker_id
            || approval.lease_id != c.lease_id
            || approval.attempt != c.attempt
            || approval.step_id != c.step_id
            || approval.action != c.action
            || approval.action_digest != c.action_digest
            || approval.jti != c.jti
        {
            return Err(ProxyError::GrantMismatch);
        }
        if now_srv_ms >= grant.expires_at_ms {
            return Err(ProxyError::ApprovalExpired);
        }
        // Duplicate token replay is rejected before execution even if approval row is already
        // executed; journal stores the consumed jti permanently.
        if self.journal.consumed_jti(&c.jti).is_some() {
            return Err(ProxyError::TokenAlreadyUsed);
        }
        if self.journal.state(&c.task_id, &c.step_id) == Some(JournalState::Uncertain) {
            return Err(ProxyError::StepUncertain);
        }
        let res = self
            .approvals
            .consume_and_execute(&c.approval_id, &mut self.journal, now_srv_ms, execute);
        match res {
            Ok(v) => Ok(v),
            Err(ApprovalErrorOr::Approval(e)) => Err(approval_err(e)),
            Err(ApprovalErrorOr::Exec(e)) => Err(ProxyError::Exec(e)),
        }
    }

    /// Lease resume hook: `true` means uncommitted side-effect -> deny resume step_uncertain.
    pub fn lease_resume_blocked(&self, task_id: &str) -> bool {
        self.journal.has_resume_blocking_step(task_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lease::{
        FrameOutcome, FrameValidity, Lease, LeaseEvent, ValidFrameKind,
    };
    use crate::sha256::sha256_hex;

    const NOW: i64 = 1_797_650_000_000;

    fn request(sim: &mut ActionProxySimulator, step: &str) -> PendingAction {
        sim.request_mutation(
            "t_demo",
            "worker-1",
            "lease-1",
            1,
            step,
            "browser.click",
            &format!("sha256:{}", sha256_hex(format!("click #{step}").as_bytes())),
            NOW,
        )
        .unwrap()
    }

    #[test]
    fn allow_executes_once_with_matching_grant_and_jti_consumed() {
        let mut sim = ActionProxySimulator::new(60_000);
        let p = request(&mut sim, "step-allow");
        assert_eq!(p.status, "approval_required");
        let (token, grant) = sim.allow_and_issue_grant(&p.approval_id, NOW + 100, "dev_demo_001_k12").unwrap();
        // Idempotent repeat returns same token/grant.
        let (t2, g2) = sim.allow_and_issue_grant(&p.approval_id, NOW + 200, "dev_demo_001_k12").unwrap();
        assert_eq!((token.clone(), grant.clone()), (t2, g2));
        assert_eq!(sim.grants_issued, 1);

        let mut calls = 0;
        let r: Result<&str, ProxyError<&str>> = sim.execute_with_grant(&token, &grant, NOW + 300, || {
            calls += 1;
            Ok("clicked")
        });
        assert_eq!(r, Ok("clicked"));
        assert_eq!(calls, 1);
        assert_eq!(sim.journal.state("t_demo", "step-allow"), Some(JournalState::Committed));
        assert!(sim.journal.consumed_jti(&grant.jti).is_some());
        assert_eq!(sim.approval_state(&p.approval_id), Some(ApprovalState::Approved));

        // Replay same grant: rejected with token_already_used, closure not run.
        let replay: Result<(), ProxyError<&str>> = sim.execute_with_grant(&token, &grant, NOW + 400, || {
            calls += 1;
            Ok(())
        });
        assert_eq!(replay, Err(ProxyError::TokenAlreadyUsed));
        assert_eq!(calls, 1);
    }

    #[test]
    fn deny_expire_cancel_block_execution() {
        let mut sim = ActionProxySimulator::new(60_000);
        // deny
        let p1 = request(&mut sim, "step-deny");
        assert_eq!(sim.deny(&p1.approval_id, NOW + 10), Ok(DecisionOutcome::Applied));
        assert_eq!(sim.approval_state(&p1.approval_id), Some(ApprovalState::Denied));
        assert_eq!(
            sim.allow_and_issue_grant(&p1.approval_id, NOW + 20, "kid"),
            Err(ProxyError::Approval { code: "approval_denied" })
        );
        // denial is idempotent
        assert_eq!(sim.deny(&p1.approval_id, NOW + 30), Ok(DecisionOutcome::AlreadyInTargetState));

        // expire pending
        let p2 = request(&mut sim, "step-expire");
        assert_eq!(sim.expire(&p2.approval_id, NOW + 59_999), Err(ProxyError::Approval { code: "approval_pending" }));
        assert_eq!(sim.expire(&p2.approval_id, NOW + 60_000), Ok(DecisionOutcome::Applied));
        assert_eq!(sim.approval_state(&p2.approval_id), Some(ApprovalState::Expired));
        assert_eq!(sim.allow_and_issue_grant(&p2.approval_id, NOW + 60_001, "kid"), Err(ProxyError::Approval { code: "approval_expired" }));

        // cancel approved before execution
        let p3 = request(&mut sim, "step-cancel");
        let (tok, grant) = sim.allow_and_issue_grant(&p3.approval_id, NOW + 100, TEST_ISSUER_KID).unwrap();
        assert_eq!(sim.cancel(&p3.approval_id, NOW + 200), Ok(DecisionOutcome::Applied));
        assert_eq!(sim.cancel(&p3.approval_id, NOW + 210), Ok(DecisionOutcome::AlreadyInTargetState));
        let mut calls = 0;
        let r: Result<(), ProxyError<&str>> = sim.execute_with_grant(&tok, &grant, NOW + 220, || {
            calls += 1;
            Ok(())
        });
        assert_eq!(r, Err(ProxyError::NotApproved));
        assert_eq!(calls, 0);
        assert!(sim.journal.consumed_jti(&grant.jti).is_none());
    }

    #[test]
    fn token_claim_mismatch_and_expired_grant_do_not_execute() {
        let mut sim = ActionProxySimulator::new(60_000);
        let p = request(&mut sim, "step-claims");
        let (token, grant) = sim.allow_and_issue_grant(&p.approval_id, NOW + 10, TEST_ISSUER_KID).unwrap();
        let mut bad_grant = grant.clone();
        bad_grant.step_id = "step-other".into();
        let mut calls = 0;
        let r: Result<(), ProxyError<&str>> = sim.execute_with_grant(&token, &bad_grant, NOW + 20, || {
            calls += 1;
            Ok(())
        });
        assert_eq!(r, Err(ProxyError::TokenClaimMismatch));
        assert_eq!(calls, 0);

        let mut bad_token = token.clone();
        bad_token.claims.action_digest = "sha256:other".into();
        let r2: Result<(), ProxyError<&str>> = sim.execute_with_grant(&bad_token, &grant, NOW + 20, || {
            calls += 1;
            Ok(())
        });
        assert_eq!(r2, Err(ProxyError::TokenClaimMismatch));

        // Expired at T (strict < expires_at).
        let r3: Result<(), ProxyError<&str>> = sim.execute_with_grant(&token, &grant, grant.expires_at_ms, || {
            calls += 1;
            Ok(())
        });
        assert_eq!(r3, Err(ProxyError::ApprovalExpired));
        assert_eq!(calls, 0);
        let r4: Result<&str, ProxyError<&str>> = sim.execute_with_grant(&token, &grant, grant.expires_at_ms - 1, || {
            calls += 1;
            Ok("ok")
        });
        assert_eq!(r4, Ok("ok"));
        assert_eq!(calls, 1);
    }

    #[test]
    fn tampered_compact_signature_and_unknown_kid_are_rejected_before_execution() {
        let mut sim = ActionProxySimulator::new(60_000);
        let p = request(&mut sim, "step-sig");
        let (token, grant) =
            sim.allow_and_issue_grant(&p.approval_id, NOW + 10, TEST_ISSUER_KID).unwrap();
        let mut calls = 0;
        let mut parts: Vec<String> = token.compact.split('.').map(|s| s.to_string()).collect();
        let mut sig = crate::crypto::b64url_decode(&parts[2]).unwrap();
        sig[0] ^= 0x01;
        parts[2] = crate::crypto::b64url_encode(&sig);
        let mut bad = token.clone();
        bad.compact = parts.join(".");
        let r: Result<(), ProxyError<&str>> = sim.execute_with_grant(&bad, &grant, NOW + 20, || {
            calls += 1;
            Ok(())
        });
        assert_eq!(r, Err(ProxyError::TokenSignatureInvalid));
        assert_eq!(calls, 0);
        // Unknown kid cannot be issued by the test issuer.
        let p_unknown = request(&mut sim, "step-kid");
        assert_eq!(
            sim.allow_and_issue_grant(&p_unknown.approval_id, NOW + 30, "unknown_kid"),
            Err(ProxyError::Approval { code: "token_kid_unknown" })
        );
    }

    #[test]
    fn execution_failure_marks_step_uncertain_and_lease_resume_is_denied() {
        let mut sim = ActionProxySimulator::new(60_000);
        let p = request(&mut sim, "step-fail");
        let (token, grant) = sim.allow_and_issue_grant(&p.approval_id, NOW + 10, TEST_ISSUER_KID).unwrap();
        let r: Result<(), ProxyError<&str>> = sim.execute_with_grant(&token, &grant, NOW + 20, || {
            Err("cdp_died_after_side_effect")
        });
        assert_eq!(r, Err(ProxyError::Exec("cdp_died_after_side_effect")));
        assert_eq!(sim.journal.state("t_demo", "step-fail"), Some(JournalState::Uncertain));
        assert!(sim.journal.consumed_jti(&grant.jti).is_some());
        assert!(sim.lease_resume_blocked("t_demo"));

        // Replay same token is rejected (never retried).
        let replay: Result<(), ProxyError<&str>> = sim.execute_with_grant(&token, &grant, NOW + 30, || Ok(()));
        assert_eq!(replay, Err(ProxyError::TokenAlreadyUsed));
        // New approval for same step is blocked with step_uncertain.
        let again = sim.request_mutation(
            "t_demo", "worker-1", "lease-1", 1, "step-fail", "browser.click", "sha256:x", NOW + 40,
        );
        assert_eq!(again, Err(ProxyError::StepUncertain));

        // Lease resume with uncommitted intent is denied step_uncertain; with clean task allowed.
        let mut lease = Lease::new_active("t_demo", "lease-1", 1, NOW, 7);
        assert_eq!(lease.state, crate::lease::LeaseState::Active);
        let (out1, _) = lease.on_frame(NOW + 31_000, 7, ValidFrameKind::Heartbeat, FrameValidity::Valid, false);
        assert!(matches!(out1, FrameOutcome::LateFrameResumed { .. }));
        assert_eq!(lease.state, crate::lease::LeaseState::Active);
        // Force grace again with a quiet window.
        let (out_grace, _) = lease.on_frame(NOW + 62_000, 7, ValidFrameKind::Heartbeat, FrameValidity::InvalidAuthentication, false);
        assert!(matches!(out_grace, FrameOutcome::InvalidFrameIgnored));
        let (_, events) = {
            // tick transitions active->grace at expires_at
            let ev = lease.tick(NOW + 92_000, false);
            ((), ev)
        };
        assert_eq!(lease.state, crate::lease::LeaseState::Grace);
        let _ = events;
        let (denied, denied_events) =
            lease.on_frame(NOW + 93_000, 7, ValidFrameKind::Heartbeat, FrameValidity::Valid, true);
        assert_eq!(denied, FrameOutcome::ResumeDenied { code: "step_uncertain" });
        assert!(denied_events.iter().any(|e| matches!(e, LeaseEvent::BrokerLeaseResumeDenied { .. })));
        assert_eq!(lease.state, crate::lease::LeaseState::Grace);
        let (resumed, resumed_events) =
            lease.on_frame(NOW + 94_000, 7, ValidFrameKind::Heartbeat, FrameValidity::Valid, false);
        assert!(matches!(resumed, FrameOutcome::LateFrameResumed { reason: "late_frame", .. }));
        assert!(resumed_events.iter().any(|e| matches!(e, LeaseEvent::BrokerLeaseResume { reason: "late_frame", .. })));
        assert_eq!(lease.state, crate::lease::LeaseState::Active);
    }
}