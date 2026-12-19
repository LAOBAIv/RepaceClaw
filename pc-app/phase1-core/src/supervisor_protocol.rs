//! Supervisor protocol post-hello / refresh / close handling skeleton (WP4, G1 code-only).
//!
//! Aligns the PC side with the QA integration matrix:
//! - `broker_grant` and `approval_resume` may be re-sent after `hello_ack`/reconnect or
//!   token refresh; dedupe state is intentionally preserved across those events so a
//!   duplicate is never forwarded twice to Broker/worker (exact-content duplicates are
//!   idempotently ignored; conflicting reuse of the same key fails closed).
//! - `runtime_status` is a valid late frame per the frozen final contract (v2.2 §5.2:
//!   heartbeat / runtime_event / runtime_status / runtime_result) and is applied through
//!   `Lease::on_frame` unchanged; if a drifted server answers `runtime_ack` with
//!   `deprecated_frame`, the PC records it and falls back to heartbeat.
//! - Close code 4403 (revoked/disabled) is an immediate stop: no reconnect scheduling.
//!
//! No network/WS I/O happens in this module; it consumes already-parsed `Json` frames.

use crate::json::Json;
use crate::lease::{
    FrameOutcome, FrameValidity, Lease, LeaseEvent, ValidFrameKind,
};
use crate::sha256::sha256_hex;
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProtocolError {
    InvalidFrame(String),
    Conflict(String),
}

impl std::fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ProtocolError::InvalidFrame(m) => write!(f, "invalid_frame: {m}"),
            ProtocolError::Conflict(m) => write!(f, "conflict: {m}"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SupervisorProtocolAction {
    ForwardBrokerGrant {
        grant_id: String,
        approval_id: String,
        task_id: String,
        step_id: Option<String>,
        approval_token: String,
    },
    DuplicateBrokerGrant {
        grant_id: String,
    },
    ForwardApprovalResume {
        approval_id: String,
        task_id: String,
        step_id: Option<String>,
        decision: String,
        worker_id: Option<String>,
    },
    DuplicateApprovalResume {
        approval_id: String,
        step_id: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefreshRequest {
    pub refresh_id: String,
    pub new_jti: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeStatusAckOutcome {
    pub accepted: bool,
    pub code: Option<String>,
    /// Contract expects accepted runtime_status; if server reports deprecated_frame,
    /// PC immediately uses heartbeat for lease continuity instead of assuming renewal.
    pub fallback_to_heartbeat: bool,
}

#[derive(Debug, Clone, Default)]
pub struct SupervisorProtocolState {
    seen_grants: HashMap<String, String>,
    seen_resumes: HashMap<String, String>,
    pub hello_acks: u64,
    pub refresh_acks: u64,
    pub duplicate_grants: u64,
    pub duplicate_resumes: u64,
    pub runtime_status_late_frames_accepted: u64,
    pub last_close_code: Option<u16>,
    pub stopped_forbidden: bool,
}

fn field_str(frame: &Json, key: &str) -> Result<String, ProtocolError> {
    frame
        .get(key)
        .and_then(Json::as_str)
        .map(str::to_string)
        .ok_or_else(|| ProtocolError::InvalidFrame(format!("missing or non-string field: {key}")))
}

fn field_opt_str(frame: &Json, key: &str) -> Option<String> {
    frame.get(key).and_then(Json::as_str).map(str::to_string)
}

impl SupervisorProtocolState {
    pub fn new() -> Self {
        Self::default()
    }

    /// `hello_ack` after reconnect or refresh. Dedupe state MUST survive this event:
    /// the server may resend un-consumed/duplicate broker_grant/approval_resume frames.
    pub fn on_hello_ack(&mut self, frame: &Json) -> Result<(), ProtocolError> {
        let typ = frame.get("type").and_then(Json::as_str).unwrap_or("");
        if typ != "hello_ack" {
            return Err(ProtocolError::InvalidFrame(format!("expected hello_ack, got {typ}")));
        }
        self.hello_acks += 1;
        Ok(())
    }

    /// `device_token_refresh` (downlink) or its ack. Dedupe state MUST survive refresh:
    /// per v2.2 §5.3 the old WS stays open and the server can resend refresh_id/frames.
    pub fn on_refresh(&mut self, frame: &Json) -> Result<RefreshRequest, ProtocolError> {
        let typ = frame.get("type").and_then(Json::as_str).unwrap_or("");
        if typ != "device_token_refresh" && typ != "device_token_refresh_ack" {
            return Err(ProtocolError::InvalidFrame(format!(
                "expected device_token_refresh, got {typ}"
            )));
        }
        let refresh_id = field_str(frame, "refresh_id")?;
        let new_jti = field_opt_str(frame, "jti")
            .or_else(|| field_opt_str(frame, "new_jti"))
            .ok_or_else(|| ProtocolError::InvalidFrame("missing jti/new_jti".into()))?;
        if refresh_id.is_empty() || new_jti.is_empty() {
            return Err(ProtocolError::InvalidFrame("empty refresh_id/token jti".into()));
        }
        self.refresh_acks += 1;
        Ok(RefreshRequest { refresh_id, new_jti })
    }

    /// Idempotent handling of a `broker_grant` frame (may arrive twice after hello/refresh).
    pub fn on_broker_grant(&mut self, frame: &Json) -> Result<SupervisorProtocolAction, ProtocolError> {
        let grant_id = field_str(frame, "grant_id")?;
        let approval_id = field_str(frame, "approval_id")?;
        let approval_token = field_str(frame, "approval_token")?;
        if grant_id.is_empty() || approval_id.is_empty() || approval_token.is_empty() {
            return Err(ProtocolError::InvalidFrame("empty grant_id/approval_id/token".into()));
        }
        let task_id = field_opt_str(frame, "task_id").unwrap_or_default();
        let step_id = field_opt_str(frame, "step_id");
        let action_digest = field_opt_str(frame, "action_digest").unwrap_or_default();
        let fingerprint = sha256_hex(
            format!(
                "{}\u{1f}{}\u{1f}{}\u{1f}{}",
                approval_id,
                step_id.as_deref().unwrap_or(""),
                action_digest,
                approval_token
            )
            .as_bytes(),
        );
        if let Some(prev) = self.seen_grants.get(&grant_id) {
            if prev != &fingerprint {
                return Err(ProtocolError::Conflict(format!(
                    "broker_grant {grant_id} replayed with different content"
                )));
            }
            self.duplicate_grants += 1;
            return Ok(SupervisorProtocolAction::DuplicateBrokerGrant { grant_id });
        }
        self.seen_grants.insert(grant_id.clone(), fingerprint);
        Ok(SupervisorProtocolAction::ForwardBrokerGrant {
            grant_id,
            approval_id,
            task_id,
            step_id,
            approval_token,
        })
    }

    /// Idempotent handling of an `approval_resume` frame (may arrive twice after hello/refresh).
    pub fn on_approval_resume(
        &mut self,
        frame: &Json,
    ) -> Result<SupervisorProtocolAction, ProtocolError> {
        let approval_id = field_str(frame, "approval_id")?;
        let decision = field_str(frame, "decision")?;
        if approval_id.is_empty() || decision.is_empty() {
            return Err(ProtocolError::InvalidFrame("empty approval_id/decision".into()));
        }
        let task_id = field_opt_str(frame, "task_id").unwrap_or_default();
        let step_id = field_opt_str(frame, "step_id");
        let worker_id = field_opt_str(frame, "worker_id");
        let action_digest = field_opt_str(frame, "action_digest").unwrap_or_default();
        let key = format!(
            "{}\u{1f}{}\u{1f}{}",
            approval_id,
            step_id.as_deref().unwrap_or(""),
            decision
        );
        let fingerprint = sha256_hex(format!("{task_id}\u{1f}{action_digest}").as_bytes());
        if let Some(prev) = self.seen_resumes.get(&key) {
            if prev != &fingerprint {
                return Err(ProtocolError::Conflict(format!(
                    "approval_resume {approval_id} replayed with different content"
                )));
            }
            self.duplicate_resumes += 1;
            return Ok(SupervisorProtocolAction::DuplicateApprovalResume {
                approval_id,
                step_id,
            });
        }
        self.seen_resumes.insert(key, fingerprint);
        Ok(SupervisorProtocolAction::ForwardApprovalResume {
            approval_id,
            task_id,
            step_id,
            decision,
            worker_id,
        })
    }

    /// Generic dispatcher for parsed WS frames. Returns `None` for frames not handled here
    /// (they remain available to the caller via `SupervisorEvent::Generic`).
    pub fn on_frame(
        &mut self,
        frame: &Json,
    ) -> Result<Option<SupervisorProtocolAction>, ProtocolError> {
        match frame.get("type").and_then(Json::as_str).unwrap_or("") {
            "broker_grant" => self.on_broker_grant(frame).map(Some),
            "approval_resume" => self.on_approval_resume(frame).map(Some),
            "hello_ack" => {
                self.on_hello_ack(frame)?;
                Ok(None)
            }
            "device_token_refresh" | "device_token_refresh_ack" => {
                let _ = self.on_refresh(frame)?;
                Ok(None)
            }
            "close" => {
                if let Some(code) = frame.get("code").and_then(Json::as_u64) {
                    let _ = self.on_close_code(code as u16);
                }
                Ok(None)
            }
            _ => Ok(None),
        }
    }

    /// Apply a `runtime_status` frame to a lease under the final frozen contract
    /// (v2.2 §5.2 includes `runtime_status` in the valid late-frame set). At/after the
    /// grace deadline `Lease::on_frame` still returns `LeaseExpired`.
    pub fn accept_runtime_status_late_frame(
        &mut self,
        lease: &mut Lease,
        now_ms: i64,
        conn_id: u64,
        validity: FrameValidity,
        has_uncommitted_intent: bool,
    ) -> (FrameOutcome, Vec<LeaseEvent>) {
        let out = lease.on_frame(
            now_ms,
            conn_id,
            ValidFrameKind::RuntimeStatus,
            validity,
            has_uncommitted_intent,
        );
        if matches!(
            out.0,
            FrameOutcome::Renewed { .. } | FrameOutcome::LateFrameResumed { .. }
        ) {
            self.runtime_status_late_frames_accepted += 1;
        }
        out
    }

    /// Interpret a server `runtime_ack` for a `runtime_status` frame. Contract expects
    /// accepted=true; if server says deprecated_frame, PC records the drift and falls back
    /// to heartbeat rather than assuming the lease was renewed.
    pub fn classify_runtime_status_ack(&self, frame: &Json) -> RuntimeStatusAckOutcome {
        let accepted = frame.get("accepted").and_then(Json::as_bool).unwrap_or(false);
        let code = field_opt_str(frame, "code");
        let fallback_to_heartbeat = !accepted && code.as_deref() == Some("deprecated_frame");
        RuntimeStatusAckOutcome {
            accepted,
            code,
            fallback_to_heartbeat,
        }
    }

    /// Close code 4403 (revoked/disabled) means immediate stop; returns true if forbidden.
    pub fn on_close_code(&mut self, code: u16) -> bool {
        self.last_close_code = Some(code);
        if code == 4403 {
            self.stopped_forbidden = true;
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::parse;
    use crate::lease::LeaseState;

    fn json(s: &str) -> Json {
        parse(s).unwrap()
    }

    fn grant_frame(gid: &str, token: &str) -> Json {
        json(&format!(
            r#"{{"type":"broker_grant","grant_id":"{gid}","approval_id":"apr_1","task_id":"task_1","step_id":"step-1","lease_id":"ls_1","attempt":1,"action":"browser.type","action_digest":"sha256:aa","approval_token":"{token}"}}"#
        ))
    }

    fn resume_frame(decision: &str) -> Json {
        json(&format!(
            r#"{{"type":"approval_resume","approval_id":"apr_1","task_id":"task_1","worker_id":"worker-1","step_id":"step-1","action_digest":"sha256:aa","decision":"{decision}"}}"#
        ))
    }

    fn hello_ack() -> Json {
        json(r#"{"type":"hello_ack","v":1,"resume":{"action":"resume"}}"#)
    }

    fn refresh_frame() -> Json {
        json(r#"{"type":"device_token_refresh","v":1,"refresh_id":"ref_1","token":"new-token","jti":"jti_new","expires_at":"2026-12-20T00:00:00Z","token_version":1}"#)
    }

    #[test]
    fn broker_grant_and_approval_resume_are_idempotent_across_hello_and_refresh() {
        let mut st = SupervisorProtocolState::new();
        let g = grant_frame("grant_1", "signed-token-1");
        assert_eq!(
            st.on_broker_grant(&g).unwrap(),
            SupervisorProtocolAction::ForwardBrokerGrant {
                grant_id: "grant_1".into(),
                approval_id: "apr_1".into(),
                task_id: "task_1".into(),
                step_id: Some("step-1".into()),
                approval_token: "signed-token-1".into(),
            }
        );
        let r = resume_frame("allow");
        assert!(matches!(
            st.on_approval_resume(&r).unwrap(),
            SupervisorProtocolAction::ForwardApprovalResume { .. }
        ));

        // Reconnect hello_ack and token refresh occur; server re-sends both frames.
        st.on_hello_ack(&hello_ack()).unwrap();
        let req = st.on_refresh(&refresh_frame()).unwrap();
        assert_eq!(req.refresh_id, "ref_1");
        assert_eq!(req.new_jti, "jti_new");
        assert_eq!(
            st.on_broker_grant(&g).unwrap(),
            SupervisorProtocolAction::DuplicateBrokerGrant {
                grant_id: "grant_1".into()
            }
        );
        assert_eq!(
            st.on_approval_resume(&r).unwrap(),
            SupervisorProtocolAction::DuplicateApprovalResume {
                approval_id: "apr_1".into(),
                step_id: Some("step-1".into())
            }
        );
        assert_eq!(st.duplicate_grants, 1);
        assert_eq!(st.duplicate_resumes, 1);
        assert_eq!(st.hello_acks, 1);
        assert_eq!(st.refresh_acks, 1);

        // A genuinely new grant after refresh still forwards once.
        let g2 = grant_frame("grant_2", "signed-token-2");
        assert!(matches!(
            st.on_broker_grant(&g2).unwrap(),
            SupervisorProtocolAction::ForwardBrokerGrant { grant_id, .. } if grant_id == "grant_2"
        ));
    }

    #[test]
    fn conflicting_replay_same_grant_id_or_resume_key_fails_closed() {
        let mut st = SupervisorProtocolState::new();
        st.on_broker_grant(&grant_frame("grant_1", "token-A")).unwrap();
        let err = st.on_broker_grant(&grant_frame("grant_1", "token-B")).unwrap_err();
        assert!(matches!(err, ProtocolError::Conflict(_)), "{err}");
        st.on_approval_resume(&resume_frame("allow")).unwrap();
        // Same approval/step but different decision under same key is a protocol conflict.
        let mut bad = resume_frame("deny");
        // Force the same dedupe key by leaving approval/step as-is but decision differs:
        // key includes decision, so this is a new key; instead alter digest with same key.
        if let Json::Object(ref mut fields) = bad {
            for (k, v) in fields.iter_mut() {
                if k == "action_digest" {
                    *v = Json::Str("sha256:bb".into());
                }
            }
        }
        assert!(st.on_approval_resume(&bad).is_ok(), "different decision is a different event");
        let mut tampered = resume_frame("allow");
        if let Json::Object(ref mut fields) = tampered {
            for (k, v) in fields.iter_mut() {
                if k == "action_digest" {
                    *v = Json::Str("sha256:cc".into());
                }
            }
        }
        let err = st.on_approval_resume(&tampered).unwrap_err();
        assert!(matches!(err, ProtocolError::Conflict(_)), "{err}");
    }

    #[test]
    fn runtime_status_late_frame_resumes_active_at_32s_and_50s_but_expires_at_105s() {
        for (now, expect_expires) in [(32_000i64, 62_000i64), (50_000i64, 80_000i64)] {
            let mut lease = Lease::new_active("task_1", "lease_1", 1, 0, 7);
            lease.observe_report_seq(4);
            let mut ev = lease.tick(30_000, false);
            assert!(matches!(ev.first(), Some(LeaseEvent::EnteredGrace { .. })));
            ev.clear();
            assert_eq!(lease.state, LeaseState::Grace);
            let mut st = SupervisorProtocolState::new();
            let (outcome, events) =
                st.accept_runtime_status_late_frame(&mut lease, now, 7, FrameValidity::Valid, false);
            assert_eq!(
                outcome,
                FrameOutcome::LateFrameResumed {
                    expires_at_ms: expect_expires,
                    reason: "late_frame"
                }
            );
            assert_eq!(lease.state, LeaseState::Active);
            assert_eq!(lease.grace_deadline_ms, None);
            assert_eq!(lease.expected_report_seq, 5, "report_seq cursor must not reset");
            assert!(events.iter().any(|e| matches!(
                e,
                LeaseEvent::BrokerLeaseResume { reason: "late_frame", expires_at_ms, .. }
                    if *expires_at_ms == expect_expires
            )));
            assert_eq!(st.runtime_status_late_frames_accepted, 1);
        }

        // At grace_deadline (105s) runtime_status is rejected lease_expired.
        let mut lease = Lease::new_active("task_1", "lease_1", 1, 0, 7);
        let _ = lease.tick(30_000, false);
        let mut st = SupervisorProtocolState::new();
        let (outcome, events) =
            st.accept_runtime_status_late_frame(&mut lease, 105_000, 7, FrameValidity::Valid, false);
        assert_eq!(outcome, FrameOutcome::LeaseExpired);
        assert!(events.is_empty());
        assert_eq!(st.runtime_status_late_frames_accepted, 0);
        let expired = lease.tick(105_000, false);
        assert!(expired.iter().any(|e| matches!(e, LeaseEvent::LeaseExpired { .. })));
    }

    #[test]
    fn runtime_status_ack_drift_falls_back_to_heartbeat() {
        let st = SupervisorProtocolState::new();
        let ok = st.classify_runtime_status_ack(&json(r#"{"type":"runtime_ack","accepted":true}"#));
        assert!(ok.accepted && !ok.fallback_to_heartbeat);
        let deprecated = st.classify_runtime_status_ack(
            &json(r#"{"type":"runtime_ack","accepted":false,"code":"deprecated_frame"}"#),
        );
        assert!(!deprecated.accepted);
        assert_eq!(deprecated.code.as_deref(), Some("deprecated_frame"));
        assert!(deprecated.fallback_to_heartbeat);
    }

    #[test]
    fn close_4403_marks_forbidden_stop_and_other_codes_do_not() {
        let mut st = SupervisorProtocolState::new();
        assert!(!st.on_close_code(1000));
        assert!(!st.stopped_forbidden);
        assert!(st.on_close_code(4403));
        assert!(st.stopped_forbidden);
        assert_eq!(st.last_close_code, Some(4403));
    }
}