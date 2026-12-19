//! `broker_leases` / task lease state machine skeleton (v2.2 §5.2).
//!
//! All times are injected milliseconds (no system clock reads), matching the rest of the
//! skeleton so deterministic contract tests can assert 32s/50s/105s boundaries.

pub const ACTIVE_TTL_MS: i64 = 30_000;
pub const OFFLINE_AFTER_MS: i64 = 45_000;
pub const GRACE_MS: i64 = 60_000;
pub const CANCEL_GRACE_MS: i64 = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeaseState {
    Active,
    Grace,
    Expired,
    Revoked,
    Released,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValidFrameKind {
    Heartbeat,
    RuntimeEvent,
    RuntimeStatus,
    RuntimeResult,
    Hello,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameValidity {
    Valid,
    InvalidAuthentication,
    InvalidProtocol,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LeaseEvent {
    EnteredGrace {
        task_id: String,
        lease_id: String,
        attempt: u32,
        offline_at_ms: i64,
        grace_deadline_ms: i64,
    },
    /// Emitted after a same-WS late valid frame restores an active lease.
    BrokerLeaseResume {
        task_id: String,
        lease_id: String,
        attempt: u32,
        expires_at_ms: i64,
        reason: &'static str, // always "late_frame"
    },
    /// The step journal still has an uncommitted `intent`; do not replay.
    BrokerLeaseResumeDenied {
        task_id: String,
        lease_id: String,
        attempt: u32,
        code: &'static str, // "step_uncertain"
    },
    LeaseResumedLateFrameAudit {
        task_id: String,
        lease_id: String,
        attempt: u32,
    },
    /// New-WS reconnect through device_hello (not a same-WS late frame).
    BrokerResume {
        task_id: String,
        lease_id: String,
        attempt: u32,
        expires_at_ms: i64,
    },
    LeaseExpired {
        task_id: String,
        lease_id: String,
        attempt: u32,
        error_code: &'static str, // "device_offline" or "step_uncertain"
    },
    CancelDeadlineReached {
        task_id: String,
        lease_id: String,
        attempt: u32,
        outcome: &'static str, // "canceled"
    },
    ReconnectExpired {
        task_id: String,
        lease_id: String,
        attempt: u32,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameOutcome {
    Renewed { expires_at_ms: i64 },
    LateFrameResumed {
        expires_at_ms: i64,
        reason: &'static str,
    },
    ResumeDenied { code: &'static str },
    ReconnectRequired,
    InvalidFrameIgnored,
    IgnoredTerminal,
    LeaseExpired,
}

#[derive(Debug, Clone)]
pub struct Lease {
    pub task_id: String,
    pub lease_id: String,
    pub attempt: u32,
    pub state: LeaseState,
    pub expires_at_ms: i64,
    pub last_valid_at_ms: i64,
    pub renewed_at_ms: Option<i64>,
    pub ws_close_at_ms: Option<i64>,
    pub grace_deadline_ms: Option<i64>,
    /// Authenticated, protocol-valid WS connection id. Late-frame recovery requires equality.
    pub conn_id: u64,
    pub connection_state: &'static str,
    pub cancel_deadline_ms: Option<i64>,
    /// Cursor that MUST NOT be reset by grace/recovery.
    pub expected_report_seq: u64,
    pub report_seq: u64,
}

impl Lease {
    pub fn new_active(
        task_id: impl Into<String>,
        lease_id: impl Into<String>,
        attempt: u32,
        now_ms: i64,
        conn_id: u64,
    ) -> Self {
        Self {
            task_id: task_id.into(),
            lease_id: lease_id.into(),
            attempt,
            state: LeaseState::Active,
            expires_at_ms: now_ms + ACTIVE_TTL_MS,
            last_valid_at_ms: now_ms,
            renewed_at_ms: None,
            ws_close_at_ms: None,
            grace_deadline_ms: None,
            conn_id,
            connection_state: "connected",
            cancel_deadline_ms: None,
            expected_report_seq: 0,
            report_seq: 0,
        }
    }

    /// Frozen formula: min(ws_close_at if present, last_valid_at + 45s).
    pub fn offline_at_ms(&self) -> i64 {
        let no_fin = self.last_valid_at_ms + OFFLINE_AFTER_MS;
        match self.ws_close_at_ms {
            Some(close) => close.min(no_fin),
            None => no_fin,
        }
    }

    /// Frozen formula: grace_deadline = offline_at + 60s.
    pub fn computed_grace_deadline_ms(&self) -> i64 {
        self.offline_at_ms() + GRACE_MS
    }

    fn enter_grace(&mut self, now_ms: i64, events: &mut Vec<LeaseEvent>) {
        if self.state != LeaseState::Active {
            return;
        }
        self.state = LeaseState::Grace;
        self.connection_state = "disconnected";
        let deadline = self.computed_grace_deadline_ms();
        self.grace_deadline_ms = Some(deadline);
        events.push(LeaseEvent::EnteredGrace {
            task_id: self.task_id.clone(),
            lease_id: self.lease_id.clone(),
            attempt: self.attempt,
            offline_at_ms: self.offline_at_ms(),
            grace_deadline_ms: deadline,
        });
        let _ = now_ms;
    }

    pub fn start_canceling(&mut self, now_ms: i64) {
        if self.cancel_deadline_ms.is_none() && !matches!(self.state, LeaseState::Released | LeaseState::Revoked) {
            self.cancel_deadline_ms = Some(now_ms + CANCEL_GRACE_MS);
        }
    }

    /// WS close observed at `now_ms`; half-open close arriving late is clamped by offline_at.
    pub fn on_ws_close(&mut self, now_ms: i64, events: &mut Vec<LeaseEvent>) {
        self.ws_close_at_ms = Some(now_ms);
        if self.state == LeaseState::Active {
            self.enter_grace(now_ms, events);
        } else if self.state == LeaseState::Grace && self.grace_deadline_ms.is_none() {
            self.grace_deadline_ms = Some(self.computed_grace_deadline_ms());
        }
    }

    /// Sweeper / timer tick. `has_uncommitted_intent` selects step_uncertain on expiry.
    pub fn tick(&mut self, now_ms: i64, has_uncommitted_intent: bool) -> Vec<LeaseEvent> {
        let mut events = Vec::new();
        if let Some(deadline) = self.cancel_deadline_ms {
            if now_ms >= deadline && self.state != LeaseState::Released && self.state != LeaseState::Expired {
                self.state = LeaseState::Released;
                self.connection_state = "disconnected";
                events.push(LeaseEvent::CancelDeadlineReached {
                    task_id: self.task_id.clone(),
                    lease_id: self.lease_id.clone(),
                    attempt: self.attempt,
                    outcome: "canceled",
                });
                return events;
            }
        }
        match self.state {
            LeaseState::Active => {
                if now_ms >= self.expires_at_ms {
                    // Active expiry while connection is not closed: enter grace; offline_at uses last_valid+45s.
                    self.enter_grace(now_ms, &mut events);
                }
            }
            LeaseState::Grace => {
                let deadline = self.grace_deadline_ms.unwrap_or_else(|| self.computed_grace_deadline_ms());
                if now_ms >= deadline {
                    self.state = LeaseState::Expired;
                    self.connection_state = "disconnected";
                    self.grace_deadline_ms = None;
                    let error_code = if has_uncommitted_intent {
                        "step_uncertain"
                    } else {
                        "device_offline"
                    };
                    events.push(LeaseEvent::LeaseExpired {
                        task_id: self.task_id.clone(),
                        lease_id: self.lease_id.clone(),
                        attempt: self.attempt,
                        error_code,
                    });
                }
            }
            LeaseState::Expired | LeaseState::Revoked | LeaseState::Released => {}
        }
        events
    }

    /// Process a frame received on WS `conn_id`.
    ///
    /// In grace, only the SAME authenticated connection (`conn_id` match) within
    /// `now < grace_deadline` may restore active. Expiry (`now >= grace_deadline`) rejects
    /// even a same-WS late frame with `lease_expired`.
    pub fn on_frame(
        &mut self,
        now_ms: i64,
        conn_id: u64,
        kind: ValidFrameKind,
        validity: FrameValidity,
        has_uncommitted_intent: bool,
    ) -> (FrameOutcome, Vec<LeaseEvent>) {
        let _ = kind;
        let mut events = Vec::new();
        if validity != FrameValidity::Valid {
            return (FrameOutcome::InvalidFrameIgnored, events);
        }
        if !matches!(self.state, LeaseState::Active | LeaseState::Grace) {
            return (FrameOutcome::IgnoredTerminal, events);
        }
        if self.cancel_deadline_ms.is_some() && self.state == LeaseState::Released {
            return (FrameOutcome::IgnoredTerminal, events);
        }
        match self.state {
            LeaseState::Active => {
                if conn_id != self.conn_id {
                    return (FrameOutcome::ReconnectRequired, events);
                }
                // Any valid heartbeat/runtime_event/runtime_status/runtime_result/hello renews.
                if now_ms >= self.expires_at_ms {
                    self.enter_grace(now_ms, &mut events);
                    // Fall through to grace handling on the same frame/now.
                    return self.resume_from_grace(now_ms, conn_id, has_uncommitted_intent, events);
                }
                self.expires_at_ms = now_ms + ACTIVE_TTL_MS;
                self.last_valid_at_ms = now_ms;
                self.renewed_at_ms = Some(now_ms);
                self.connection_state = "connected";
                (FrameOutcome::Renewed { expires_at_ms: self.expires_at_ms }, events)
            }
            LeaseState::Grace => self.resume_from_grace(now_ms, conn_id, has_uncommitted_intent, events),
            _ => (FrameOutcome::IgnoredTerminal, events),
        }
    }

    fn resume_from_grace(
        &mut self,
        now_ms: i64,
        conn_id: u64,
        has_uncommitted_intent: bool,
        mut events: Vec<LeaseEvent>,
    ) -> (FrameOutcome, Vec<LeaseEvent>) {
        let deadline = self.grace_deadline_ms.unwrap_or_else(|| self.computed_grace_deadline_ms());
        if now_ms >= deadline {
            return (FrameOutcome::LeaseExpired, events);
        }
        if conn_id != self.conn_id {
            return (FrameOutcome::ReconnectRequired, events);
        }
        if has_uncommitted_intent {
            events.push(LeaseEvent::BrokerLeaseResumeDenied {
                task_id: self.task_id.clone(),
                lease_id: self.lease_id.clone(),
                attempt: self.attempt,
                code: "step_uncertain",
            });
            return (FrameOutcome::ResumeDenied { code: "step_uncertain" }, events);
        }
        self.state = LeaseState::Active;
        self.expires_at_ms = now_ms + ACTIVE_TTL_MS;
        self.renewed_at_ms = Some(now_ms);
        self.last_valid_at_ms = now_ms;
        self.grace_deadline_ms = None;
        self.ws_close_at_ms = None;
        self.connection_state = "connected";
        events.push(LeaseEvent::BrokerLeaseResume {
            task_id: self.task_id.clone(),
            lease_id: self.lease_id.clone(),
            attempt: self.attempt,
            expires_at_ms: self.expires_at_ms,
            reason: "late_frame",
        });
        events.push(LeaseEvent::LeaseResumedLateFrameAudit {
            task_id: self.task_id.clone(),
            lease_id: self.lease_id.clone(),
            attempt: self.attempt,
        });
        let _ = kind_unused();
        (
            FrameOutcome::LateFrameResumed {
                expires_at_ms: self.expires_at_ms,
                reason: "late_frame",
            },
            events,
        )
    }

    /// New WS reconnect after authenticated `device_hello` (or an explicit broker resume).
    pub fn reconnect_via_hello(
        &mut self,
        now_ms: i64,
        new_conn_id: u64,
        has_uncommitted_intent: bool,
    ) -> (Result<(), &'static str>, Vec<LeaseEvent>) {
        let mut events = Vec::new();
        if self.state == LeaseState::Expired {
            return (Err("lease_expired"), events);
        }
        if self.state == LeaseState::Grace {
            let deadline = self.grace_deadline_ms.unwrap_or_else(|| self.computed_grace_deadline_ms());
            if now_ms >= deadline {
                return (Err("lease_expired"), events);
            }
        }
        if has_uncommitted_intent {
            events.push(LeaseEvent::BrokerLeaseResumeDenied {
                task_id: self.task_id.clone(),
                lease_id: self.lease_id.clone(),
                attempt: self.attempt,
                code: "step_uncertain",
            });
            return (Err("step_uncertain"), events);
        }
        self.state = LeaseState::Active;
        self.conn_id = new_conn_id;
        self.expires_at_ms = now_ms + ACTIVE_TTL_MS;
        self.last_valid_at_ms = now_ms;
        self.renewed_at_ms = Some(now_ms);
        self.grace_deadline_ms = None;
        self.ws_close_at_ms = None;
        self.connection_state = "connected";
        events.push(LeaseEvent::BrokerResume {
            task_id: self.task_id.clone(),
            lease_id: self.lease_id.clone(),
            attempt: self.attempt,
            expires_at_ms: self.expires_at_ms,
        });
        (Ok(()), events)
    }

    /// Record monotonic report_seq from a runtime_event; must never be reset by recovery.
    pub fn observe_report_seq(&mut self, seq: u64) {
        if seq > self.report_seq {
            self.report_seq = seq;
        }
        self.expected_report_seq = seq.wrapping_add(1);
    }
}

fn kind_unused() {}

#[cfg(test)]
mod tests {
    use super::*;

    fn late_frame(now: i64) -> (Lease, FrameOutcome, Vec<LeaseEvent>) {
        let mut l = Lease::new_active("t_demo", "lease-1", 1, 0, 7);
        l.observe_report_seq(4);
        let mut ev = l.tick(30_000, false); // active expires at 30s -> grace, offline_at=45s, deadline=105s
        assert!(matches!(ev.first(), Some(LeaseEvent::EnteredGrace { offline_at_ms: 45_000, grace_deadline_ms: 105_000, .. })));
        assert_eq!(l.state, LeaseState::Grace);
        assert_eq!(l.offline_at_ms(), 45_000);
        assert_eq!(l.grace_deadline_ms, Some(105_000));
        ev.clear();
        let (outcome, events) =
            l.on_frame(now, 7, ValidFrameKind::Heartbeat, FrameValidity::Valid, false);
        (l, outcome, events)
    }

    #[test]
    fn same_ws_32s_late_heartbeat_resumes_active() {
        let (l, outcome, events) = late_frame(32_000);
        assert_eq!(l.state, LeaseState::Active);
        assert_eq!(l.expires_at_ms, 62_000);
        assert_eq!(l.renewed_at_ms, Some(32_000));
        assert_eq!(l.last_valid_at_ms, 32_000);
        assert_eq!(l.grace_deadline_ms, None);
        assert_eq!(l.connection_state, "connected");
        assert_eq!(
            outcome,
            FrameOutcome::LateFrameResumed {
                expires_at_ms: 62_000,
                reason: "late_frame"
            }
        );
        assert!(events.iter().any(|e| matches!(
            e,
            LeaseEvent::BrokerLeaseResume { reason: "late_frame", expires_at_ms: 62_000, .. }
        )));
        assert!(events.iter().any(|e| matches!(e, LeaseEvent::LeaseResumedLateFrameAudit { .. })));
        // report_seq cursor not reset
        assert_eq!(l.expected_report_seq, 5);
        assert_eq!(l.report_seq, 4);
    }

    #[test]
    fn same_ws_50s_late_frame_after_offline_at_but_before_deadline_resumes() {
        let (l, outcome, events) = late_frame(50_000);
        assert_eq!(l.state, LeaseState::Active);
        assert_eq!(l.last_valid_at_ms, 50_000);
        assert_eq!(l.expires_at_ms, 80_000);
        assert_eq!(l.grace_deadline_ms, None);
        assert!(matches!(outcome, FrameOutcome::LateFrameResumed { expires_at_ms: 80_000, .. }));
        assert!(events.iter().any(|e| matches!(e, LeaseEvent::BrokerLeaseResume { .. })));
    }

    #[test]
    fn at_or_after_grace_deadline_rejected_and_sweeper_terminal() {
        let mut l = Lease::new_active("t_demo", "lease-1", 1, 0, 7);
        let _ = l.tick(30_000, false);
        let (outcome, events) = l.on_frame(105_000, 7, ValidFrameKind::RuntimeEvent, FrameValidity::Valid, false);
        assert_eq!(outcome, FrameOutcome::LeaseExpired);
        assert!(events.is_empty());
        let events = l.tick(105_000, false);
        assert_eq!(l.state, LeaseState::Expired);
        assert!(events.iter().any(|e| matches!(e, LeaseEvent::LeaseExpired { error_code: "device_offline", .. })));
    }

    #[test]
    fn offline_formula_half_open_close_uses_last_valid_plus_45s() {
        let mut l = Lease::new_active("t", "l", 1, 0, 1);
        let mut ev = Vec::new();
        l.on_ws_close(100_000, &mut ev); // late FIN after last_valid+45s
        assert_eq!(l.offline_at_ms(), 45_000);
        assert_eq!(l.grace_deadline_ms, Some(105_000));
        let mut l2 = Lease::new_active("t", "l", 1, 0, 1);
        l2.ws_close_at_ms = Some(20_000);
        assert_eq!(l2.offline_at_ms(), 20_000);
        assert_eq!(l2.computed_grace_deadline_ms(), 80_000);
    }

    #[test]
    fn new_ws_40s_reconnect_resumes_original_lease() {
        let mut l = Lease::new_active("t", "l", 1, 0, 7);
        l.on_ws_close(10_000, &mut Vec::new());
        let (res, events) = l.reconnect_via_hello(40_000, 8, false);
        assert_eq!(res, Ok(()));
        assert_eq!(l.state, LeaseState::Active);
        assert_eq!(l.conn_id, 8);
        assert_eq!(l.expires_at_ms, 70_000);
        assert_eq!(l.grace_deadline_ms, None);
        assert!(events.iter().any(|e| matches!(e, LeaseEvent::BrokerResume { .. })));
    }

    #[test]
    fn step_uncertain_denies_resume_without_replay() {
        let mut l = Lease::new_active("t", "l", 1, 0, 7);
        let _ = l.tick(30_000, false);
        let (outcome, events) = l.on_frame(32_000, 7, ValidFrameKind::Heartbeat, FrameValidity::Valid, true);
        assert_eq!(outcome, FrameOutcome::ResumeDenied { code: "step_uncertain" });
        assert!(events.iter().any(|e| matches!(e, LeaseEvent::BrokerLeaseResumeDenied { .. })));
        assert!(!events.iter().any(|e| matches!(e, LeaseEvent::BrokerLeaseResume { .. })));
    }

    #[test]
    fn canceling_10s_forces_canceled() {
        let mut l = Lease::new_active("t", "l", 1, 0, 7);
        l.start_canceling(1_000);
        assert!(l.tick(10_999, true).is_empty());
        let ev = l.tick(11_000, true);
        assert_eq!(l.state, LeaseState::Released);
        assert!(ev.iter().any(|e| matches!(e, LeaseEvent::CancelDeadlineReached { outcome: "canceled", .. })));
    }

    #[test]
    fn no_fin_105s_terminal() {
        let mut l = Lease::new_active("t", "l", 1, 0, 7);
        let _ = l.tick(30_000, false);
        assert!(l.tick(104_999, false).is_empty());
        assert_eq!(l.state, LeaseState::Grace);
        let ev = l.tick(105_000, false);
        assert_eq!(l.state, LeaseState::Expired);
        assert!(!ev.is_empty());
    }

    #[test]
    fn different_conn_frame_requires_reconnect_not_late_frame() {
        let mut l = Lease::new_active("t", "l", 1, 0, 7);
        let _ = l.tick(30_000, false);
        let (outcome, _) = l.on_frame(32_000, 8, ValidFrameKind::Heartbeat, FrameValidity::Valid, false);
        assert_eq!(outcome, FrameOutcome::ReconnectRequired);
        assert_eq!(l.state, LeaseState::Grace);
    }
}