//! Action Proxy approval object skeleton: allow / deny / expire / cancel / idempotency.
//!
//! The approval object represents the Broker-side decision state. It is intentionally
//! independent from the worker (the worker never sees approval tokens or jti values).

use crate::journal::{ConsumedJti, StepJournal, StoreError};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalState {
    Pending,
    Approved,
    Denied,
    Expired,
    Canceled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecisionOutcome {
    Applied,
    AlreadyInTargetState,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Approval {
    pub approval_id: String,
    pub task_id: String,
    pub worker_id: String,
    pub lease_id: String,
    pub attempt: u32,
    pub step_id: String,
    pub action: String,
    pub action_digest: String,
    pub jti: String,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    pub state: ApprovalState,
    pub decided_at_ms: Option<i64>,
    pub executed_at_ms: Option<i64>,
}

impl Approval {
    pub fn is_expired_at(&self, now_ms: i64) -> bool {
        now_ms >= self.expires_at_ms
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApprovalError {
    NotFound,
    Conflict {
        state: ApprovalState,
    },
    Expired,
    NotApproved,
    AlreadyExecuted,
    IdempotencyConflict,
    Store(StoreError),
}

#[derive(Debug, Default)]
pub struct ApprovalStore {
    requests: HashMap<String, Approval>,
    /// idempotency key -> approval_id
    idempotency: HashMap<String, String>,
}

impl ApprovalStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Create pending approval. Reusing the same `idempotency_key` with identical request
    /// fields returns the existing approval id; different fields conflict.
    pub fn create_pending(
        &mut self,
        approval_id: &str,
        idempotency_key: &str,
        mut approval: Approval,
    ) -> Result<(String, DecisionOutcome), ApprovalError> {
        approval.state = ApprovalState::Pending;
        approval.decided_at_ms = None;
        approval.executed_at_ms = None;
        if let Some(existing_id) = self.idempotency.get(idempotency_key).cloned() {
            let existing = self.requests.get(&existing_id).ok_or(ApprovalError::NotFound)?;
            let same = existing.task_id == approval.task_id
                && existing.worker_id == approval.worker_id
                && existing.lease_id == approval.lease_id
                && existing.attempt == approval.attempt
                && existing.step_id == approval.step_id
                && existing.action == approval.action
                && existing.action_digest == approval.action_digest;
            if !same {
                return Err(ApprovalError::IdempotencyConflict);
            }
            return Ok((existing_id, DecisionOutcome::AlreadyInTargetState));
        }
        approval.approval_id = approval_id.to_string();
        self.requests.insert(approval_id.to_string(), approval);
        self.idempotency.insert(idempotency_key.to_string(), approval_id.to_string());
        Ok((approval_id.to_string(), DecisionOutcome::Applied))
    }

    pub fn get(&self, approval_id: &str) -> Option<&Approval> {
        self.requests.get(approval_id)
    }

    pub fn approve(&mut self, approval_id: &str, now_ms: i64) -> Result<DecisionOutcome, ApprovalError> {
        let a = self.requests.get_mut(approval_id).ok_or(ApprovalError::NotFound)?;
        match a.state {
            ApprovalState::Approved => return Ok(DecisionOutcome::AlreadyInTargetState),
            ApprovalState::Pending => {}
            other => return Err(ApprovalError::Conflict { state: other }),
        }
        if a.is_expired_at(now_ms) {
            a.state = ApprovalState::Expired;
            a.decided_at_ms = Some(now_ms);
            return Err(ApprovalError::Expired);
        }
        a.state = ApprovalState::Approved;
        a.decided_at_ms = Some(now_ms);
        Ok(DecisionOutcome::Applied)
    }

    pub fn deny(&mut self, approval_id: &str, now_ms: i64) -> Result<DecisionOutcome, ApprovalError> {
        let a = self.requests.get_mut(approval_id).ok_or(ApprovalError::NotFound)?;
        match a.state {
            ApprovalState::Denied => return Ok(DecisionOutcome::AlreadyInTargetState),
            ApprovalState::Pending => {}
            other => return Err(ApprovalError::Conflict { state: other }),
        }
        if a.is_expired_at(now_ms) {
            a.state = ApprovalState::Expired;
            a.decided_at_ms = Some(now_ms);
            return Err(ApprovalError::Expired);
        }
        a.state = ApprovalState::Denied;
        a.decided_at_ms = Some(now_ms);
        Ok(DecisionOutcome::Applied)
    }

    pub fn expire(&mut self, approval_id: &str, now_ms: i64) -> Result<DecisionOutcome, ApprovalError> {
        let a = self.requests.get_mut(approval_id).ok_or(ApprovalError::NotFound)?;
        match a.state {
            ApprovalState::Expired => return Ok(DecisionOutcome::AlreadyInTargetState),
            ApprovalState::Pending if a.is_expired_at(now_ms) => {
                a.state = ApprovalState::Expired;
                a.decided_at_ms = Some(now_ms);
                Ok(DecisionOutcome::Applied)
            }
            ApprovalState::Pending => Err(ApprovalError::Conflict { state: a.state }),
            other => Err(ApprovalError::Conflict { state: other }),
        }
    }

    pub fn cancel(
        &mut self,
        approval_id: &str,
        now_ms: i64,
        already_executed: bool,
    ) -> Result<DecisionOutcome, ApprovalError> {
        let a = self.requests.get_mut(approval_id).ok_or(ApprovalError::NotFound)?;
        if already_executed || a.executed_at_ms.is_some() {
            return Err(ApprovalError::AlreadyExecuted);
        }
        match a.state {
            ApprovalState::Canceled => return Ok(DecisionOutcome::AlreadyInTargetState),
            ApprovalState::Pending | ApprovalState::Approved => {}
            other => return Err(ApprovalError::Conflict { state: other }),
        }
        a.state = ApprovalState::Canceled;
        a.decided_at_ms = Some(now_ms);
        Ok(DecisionOutcome::Applied)
    }

    /// Broker grant consumption path: requires Approved, consumes jti first (insert), then
    /// executes `execute`; marks approval executed only when execution succeeds. A journal
    /// intent is recorded before execution and committed after success; failures mark
    /// uncertain so resume is denied (`step_uncertain`) and never replayed.
    pub fn consume_and_execute<T, E>(
        &mut self,
        approval_id: &str,
        journal: &mut StepJournal,
        now_ms: i64,
        execute: impl FnOnce() -> Result<T, E>,
    ) -> Result<T, ApprovalErrorOr<E>> {
        let jti_record = (|| -> Result<ConsumedJti, ApprovalError> {
            let a = self.requests.get(approval_id).ok_or(ApprovalError::NotFound)?;
            if a.state == ApprovalState::Expired || (a.state == ApprovalState::Pending && a.is_expired_at(now_ms)) {
                return Err(ApprovalError::Expired);
            }
            if a.state != ApprovalState::Approved {
                return Err(ApprovalError::NotApproved);
            }
            if a.executed_at_ms.is_some() {
                return Err(ApprovalError::AlreadyExecuted);
            }
            Ok(ConsumedJti {
                jti: a.jti.clone(),
                approval_id: a.approval_id.clone(),
                task_id: a.task_id.clone(),
                step_id: a.step_id.clone(),
                consumed_at_ms: now_ms,
            })
        })()
        .map_err(ApprovalErrorOr::Approval)?;
        // One-time jti consumption happens before any execution; conflict does not run closure.
        journal
            .consume_jti(jti_record)
            .map_err(|e| ApprovalErrorOr::Approval(ApprovalError::Store(e)))?;
        let (task_id, step_id) = {
            let a = self.requests.get(approval_id).unwrap();
            (a.task_id.clone(), a.step_id.clone())
        };
        journal
            .begin_intent(&task_id, &step_id, now_ms)
            .map_err(|e| ApprovalErrorOr::Approval(ApprovalError::Store(e)))?;
        match execute() {
            Ok(v) => {
                journal
                    .mark_committed(&task_id, &step_id, now_ms)
                    .map_err(|e| ApprovalErrorOr::Approval(ApprovalError::Store(e)))?;
                if let Some(a) = self.requests.get_mut(approval_id) {
                    a.executed_at_ms = Some(now_ms);
                }
                Ok(v)
            }
            Err(e) => {
                let _ = journal.mark_uncertain(&task_id, &step_id, now_ms);
                Err(ApprovalErrorOr::Exec(e))
            }
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum ApprovalErrorOr<E> {
    Approval(ApprovalError),
    Exec(E),
}

fn sample_approval() -> Approval {
    Approval {
        approval_id: String::new(),
        task_id: "t_demo".into(),
        worker_id: "worker-1".into(),
        lease_id: "lease-1".into(),
        attempt: 1,
        step_id: "step-1".into(),
        action: "browser.click".into(),
        action_digest: "sha256:abc".into(),
        jti: "jti-1".into(),
        created_at_ms: 0,
        expires_at_ms: 60_000,
        state: ApprovalState::Pending,
        decided_at_ms: None,
        executed_at_ms: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::{JournalState, StoreError};

    #[test]
    fn allow_deny_expire_cancel_and_idempotency() {
        let mut s = ApprovalStore::new();
        let (id, out) = s.create_pending("ap-1", "idem-1", sample_approval()).unwrap();
        assert_eq!(id, "ap-1");
        assert_eq!(out, DecisionOutcome::Applied);
        let (again, out2) = s.create_pending("ap-other", "idem-1", sample_approval()).unwrap();
        assert_eq!((again.as_str(), out2), ("ap-1", DecisionOutcome::AlreadyInTargetState));
        let mut conflict = sample_approval();
        conflict.action_digest = "sha256:different".into();
        assert_eq!(
            s.create_pending("ap-x", "idem-1", conflict),
            Err(ApprovalError::IdempotencyConflict)
        );
        assert_eq!(s.approve("ap-1", 10).unwrap(), DecisionOutcome::Applied);
        assert_eq!(s.approve("ap-1", 11).unwrap(), DecisionOutcome::AlreadyInTargetState);
        assert_eq!(
            s.deny("ap-1", 12),
            Err(ApprovalError::Conflict { state: ApprovalState::Approved })
        );
        assert_eq!(s.cancel("ap-1", 13, false).unwrap(), DecisionOutcome::Applied);
        assert_eq!(s.cancel("ap-1", 14, false).unwrap(), DecisionOutcome::AlreadyInTargetState);

        // Expire path
        let mut a2 = sample_approval();
        a2.jti = "jti-2".into();
        s.create_pending("ap-2", "idem-2", a2).unwrap();
        assert_eq!(s.approve("ap-2", 60_000), Err(ApprovalError::Expired));
        assert_eq!(s.get("ap-2").unwrap().state, ApprovalState::Expired);
        assert_eq!(s.expire("ap-2", 61_000).unwrap(), DecisionOutcome::AlreadyInTargetState);

        // Deny path
        let mut a3 = sample_approval();
        a3.jti = "jti-3".into();
        s.create_pending("ap-3", "idem-3", a3).unwrap();
        assert_eq!(s.deny("ap-3", 20).unwrap(), DecisionOutcome::Applied);
        assert_eq!(s.deny("ap-3", 21).unwrap(), DecisionOutcome::AlreadyInTargetState);
        assert_eq!(
            s.cancel("ap-3", 22, false),
            Err(ApprovalError::Conflict { state: ApprovalState::Denied })
        );
    }

    #[test]
    fn grant_consumption_is_one_time_and_journal_tracks_intent_to_committed() {
        let mut s = ApprovalStore::new();
        let mut j = StepJournal::new();
        s.create_pending("ap-1", "idem-1", sample_approval()).unwrap();
        s.approve("ap-1", 10).unwrap();
        let mut calls = 0;
        let r: Result<&str, ApprovalErrorOr<()>> = s.consume_and_execute("ap-1", &mut j, 20, || {
            calls += 1;
            Ok("done")
        });
        assert_eq!(r, Ok("done"));
        assert_eq!(calls, 1);
        assert_eq!(j.state("t_demo", "step-1"), Some(JournalState::Committed));
        // second attempt cannot execute
        let r2: Result<&str, ApprovalErrorOr<()>> = s.consume_and_execute("ap-1", &mut j, 21, || {
            calls += 1;
            Ok("done-again")
        });
        assert_eq!(r2, Err(ApprovalErrorOr::Approval(ApprovalError::AlreadyExecuted)));
        assert_eq!(calls, 1);
    }

    #[test]
    fn duplicate_jti_conflict_does_not_execute_and_not_approved_blocks() {
        let mut s = ApprovalStore::new();
        let mut j = StepJournal::new();
        s.create_pending("ap-1", "idem-1", sample_approval()).unwrap();
        let mut calls = 0;
        let r: Result<(), ApprovalErrorOr<()>> = s.consume_and_execute("ap-1", &mut j, 5, || {
            calls += 1;
            Ok(())
        });
        assert_eq!(r, Err(ApprovalErrorOr::Approval(ApprovalError::NotApproved)));
        assert_eq!(calls, 0);

        s.approve("ap-1", 10).unwrap();
        let shared = ConsumedJti {
            jti: "jti-1".into(),
            approval_id: "other".into(),
            task_id: "t_demo".into(),
            step_id: "step-0".into(),
            consumed_at_ms: 11,
        };
        j.consume_jti(shared).unwrap();
        let r2: Result<(), ApprovalErrorOr<()>> = s.consume_and_execute("ap-1", &mut j, 12, || {
            calls += 1;
            Ok(())
        });
        assert_eq!(
            r2,
            Err(ApprovalErrorOr::Approval(ApprovalError::Store(StoreError::TokenAlreadyUsed)))
        );
        assert_eq!(calls, 0);
    }

    #[test]
    fn execution_failure_marks_step_uncertain_and_prevents_resume() {
        let mut s = ApprovalStore::new();
        let mut j = StepJournal::new();
        s.create_pending("ap-1", "idem-1", sample_approval()).unwrap();
        s.approve("ap-1", 10).unwrap();
        let r: Result<(), ApprovalErrorOr<&'static str>> =
            s.consume_and_execute("ap-1", &mut j, 20, || Err("cdp_died"));
        assert_eq!(r, Err(ApprovalErrorOr::Exec("cdp_died")));
        assert_eq!(j.state("t_demo", "step-1"), Some(JournalState::Uncertain));
        assert_eq!(j.consumed_jti("jti-1").unwrap().step_id, "step-1");
        // Executed timestamp stays None so caller must not retry; journal uncertain blocks resume.
        assert_eq!(s.get("ap-1").unwrap().executed_at_ms, None);
    }
}