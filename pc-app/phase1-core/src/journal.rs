//! `broker_step_journal` and `broker_consumed_jti` skeleton (v2.2 §4.5 / §6.5).
//!
//! In-memory equivalent of INSERT-first semantics: consume_jti inserts before calling the
//! execution closure, so a duplicate jti returns `token_already_used` and never runs the
//! closure.

use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JournalState {
    Intent,
    Committed,
    Uncertain,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JournalEntry {
    pub state: JournalState,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConsumedJti {
    pub jti: String,
    pub approval_id: String,
    pub task_id: String,
    pub step_id: String,
    pub consumed_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoreError {
    TokenAlreadyUsed,
    JournalConflict,
    ApprovalNotFound,
    ApprovalNotGranted,
    ApprovalExpired,
    ApprovalDenied,
    ApprovalCanceled,
    IdempotencyConflict,
}

impl StoreError {
    pub fn code(self) -> &'static str {
        match self {
            StoreError::TokenAlreadyUsed => "token_already_used",
            StoreError::JournalConflict => "journal_conflict",
            StoreError::ApprovalNotFound => "approval_not_found",
            StoreError::ApprovalNotGranted => "approval_not_granted",
            StoreError::ApprovalExpired => "approval_expired",
            StoreError::ApprovalDenied => "approval_denied",
            StoreError::ApprovalCanceled => "approval_canceled",
            StoreError::IdempotencyConflict => "idempotency_conflict",
        }
    }
}

#[derive(Debug, Default)]
pub struct StepJournal {
    entries: HashMap<(String, String), JournalEntry>,
    consumed_jti: HashMap<String, ConsumedJti>,
    consumed_order: Vec<ConsumedJti>,
}

impl StepJournal {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn begin_intent(
        &mut self,
        task_id: &str,
        step_id: &str,
        now_ms: i64,
    ) -> Result<(), StoreError> {
        let key = (task_id.to_string(), step_id.to_string());
        if let Some(existing) = self.entries.get(&key) {
            return match existing.state {
                JournalState::Intent => Err(StoreError::JournalConflict),
                // Repeating a committed step is idempotent; an uncertain step must never replay.
                JournalState::Committed => Ok(()),
                JournalState::Uncertain => Err(StoreError::JournalConflict),
            };
        }
        self.entries.insert(
            key,
            JournalEntry {
                state: JournalState::Intent,
                updated_at_ms: now_ms,
            },
        );
        Ok(())
    }

    pub fn mark_committed(&mut self, task_id: &str, step_id: &str, now_ms: i64) -> Result<(), StoreError> {
        let key = (task_id.to_string(), step_id.to_string());
        let entry = self.entries.get_mut(&key).ok_or(StoreError::JournalConflict)?;
        if entry.state == JournalState::Uncertain {
            return Err(StoreError::JournalConflict);
        }
        entry.state = JournalState::Committed;
        entry.updated_at_ms = now_ms;
        Ok(())
    }

    pub fn mark_uncertain(&mut self, task_id: &str, step_id: &str, now_ms: i64) -> Result<(), StoreError> {
        let key = (task_id.to_string(), step_id.to_string());
        let entry = self.entries.get_mut(&key).ok_or(StoreError::JournalConflict)?;
        entry.state = JournalState::Uncertain;
        entry.updated_at_ms = now_ms;
        Ok(())
    }

    pub fn state(&self, task_id: &str, step_id: &str) -> Option<JournalState> {
        self.entries
            .get(&(task_id.to_string(), step_id.to_string()))
            .map(|e| e.state)
    }

    /// True iff any step of `task_id` is still `intent` (not committed): blocks resume.
    pub fn has_uncommitted_intent(&self, task_id: &str) -> bool {
        self.entries
            .iter()
            .any(|((t, _), e)| t == task_id && e.state == JournalState::Intent)
    }

    /// True iff any step of `task_id` is `Intent` or `Uncertain`: both block lease resume
    /// (an uncertain step has unknown side effects and must never be replayed either).
    pub fn has_resume_blocking_step(&self, task_id: &str) -> bool {
        self.entries.iter().any(|((t, _), e)| {
            t == task_id && matches!(e.state, JournalState::Intent | JournalState::Uncertain)
        })
    }

    /// One-time jti consumption. Inserts first; duplicate → `token_already_used`.
    pub fn consume_jti(&mut self, record: ConsumedJti) -> Result<(), StoreError> {
        if self.consumed_jti.contains_key(&record.jti) {
            return Err(StoreError::TokenAlreadyUsed);
        }
        self.consumed_jti.insert(record.jti.clone(), record.clone());
        self.consumed_order.push(record);
        Ok(())
    }

    /// Execute closure only after the jti insert succeeds. If `execute` fails, the jti stays
    /// consumed (one-time semantics; side effect uncertainty is owned by step journal).
    pub fn consume_then_execute<T, E>(
        &mut self,
        record: ConsumedJti,
        execute: impl FnOnce() -> Result<T, E>,
    ) -> Result<T, StoreErrorOr<E>> {
        self.consume_jti(record).map_err(StoreErrorOr::Store)?;
        execute().map_err(StoreErrorOr::Exec)
    }

    pub fn consumed_jti(&self, jti: &str) -> Option<&ConsumedJti> {
        self.consumed_jti.get(jti)
    }

    pub fn consumed_audit(&self) -> &[ConsumedJti] {
        &self.consumed_order
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum StoreErrorOr<E> {
    Store(StoreError),
    Exec(E),
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jti(n: &str) -> ConsumedJti {
        ConsumedJti {
            jti: n.into(),
            approval_id: "appr-1".into(),
            task_id: "t_demo".into(),
            step_id: "step-1".into(),
            consumed_at_ms: 100,
        }
    }

    #[test]
    fn jti_insert_first_blocks_duplicate_and_second_exec() {
        let mut j = StepJournal::new();
        let mut runs = 0;
        let first: Result<u32, StoreErrorOr<()>> = j.consume_then_execute(jti("j1"), || {
            runs += 1;
            Ok(7)
        });
        assert_eq!(first, Ok(7));
        let second: Result<u32, StoreErrorOr<()>> = j.consume_then_execute(jti("j1"), || {
            runs += 1;
            Ok(8)
        });
        assert_eq!(second, Err(StoreErrorOr::Store(StoreError::TokenAlreadyUsed)));
        assert_eq!(runs, 1);
        assert_eq!(j.consumed_audit().len(), 1);
        assert_eq!(j.consumed_jti("j1").unwrap().approval_id, "appr-1");
    }

    #[test]
    fn failed_execution_still_consumes_jti() {
        let mut j = StepJournal::new();
        let r: Result<(), StoreErrorOr<&'static str>> =
            j.consume_then_execute(jti("j2"), || Err("exec_failed"));
        assert_eq!(r, Err(StoreErrorOr::Exec("exec_failed")));
        assert_eq!(j.consume_jti(jti("j2")), Err(StoreError::TokenAlreadyUsed));
    }

    #[test]
    fn step_journal_intent_blocks_resume_and_uncertain_never_replays() {
        let mut j = StepJournal::new();
        j.begin_intent("t_demo", "step-1", 10).unwrap();
        assert!(j.has_uncommitted_intent("t_demo"));
        assert_eq!(j.begin_intent("t_demo", "step-1", 11), Err(StoreError::JournalConflict));
        j.mark_uncertain("t_demo", "step-1", 12).unwrap();
        assert_eq!(j.state("t_demo", "step-1"), Some(JournalState::Uncertain));
        assert!(!j.has_uncommitted_intent("t_demo"));
        assert_eq!(j.begin_intent("t_demo", "step-1", 13), Err(StoreError::JournalConflict));
        assert_eq!(j.mark_committed("t_demo", "step-1", 14), Err(StoreError::JournalConflict));
    }

    #[test]
    fn committed_step_is_idempotent_and_has_no_uncommitted_intent() {
        let mut j = StepJournal::new();
        j.begin_intent("t", "s", 1).unwrap();
        j.mark_committed("t", "s", 2).unwrap();
        assert!(!j.has_uncommitted_intent("t"));
        assert_eq!(j.begin_intent("t", "s", 3), Ok(()));
        assert_eq!(j.state("t", "s"), Some(JournalState::Committed));
    }
}