//! Supervisor single WebSocket client + reconnect skeleton (v2.2 §1 item 4).
//!
//! No network stack is embedded: the skeleton owns connection identity/generation,
//! guarantees at most one active outbound connection, applies 2s→5s→10s→30s backoff, and
//! ignores stale callbacks from superseded connections. Sidecar/WS I/O wiring is G2.

pub const RECONNECT_DELAYS_MS: [i64; 4] = [2_000, 5_000, 10_000, 30_000];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SupervisorPhase {
    Idle,
    Connecting { conn_id: u64 },
    Connected { conn_id: u64 },
    Reconnecting { attempt: u32, next_retry_at_ms: i64 },
    Stopped,
    StoppedForbidden { code: u16 },
    TokenInvalid,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectRequest {
    pub conn_id: u64,
    pub attempt: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CloseOutcome {
    ReconnectScheduled { attempt: u32, next_retry_at_ms: i64 },
    Stopped,
    StoppedImmediate { code: u16 },
    IgnoredStale,
}

#[derive(Debug)]
pub struct SupervisorClient {
    generation: u64,
    next_conn_id: u64,
    phase: SupervisorPhase,
    active_conn_id: Option<u64>,
    attempt: u32,
    pub last_ack_ms: Option<i64>,
    pub connect_requests: Vec<ConnectRequest>,
}

impl SupervisorClient {
    pub fn new() -> Self {
        Self {
            generation: 0,
            next_conn_id: 1,
            phase: SupervisorPhase::Idle,
            active_conn_id: None,
            attempt: 0,
            last_ack_ms: None,
            connect_requests: Vec::new(),
        }
    }

    pub fn phase(&self) -> &SupervisorPhase {
        &self.phase
    }

    pub fn active_connection(&self) -> Option<u64> {
        self.active_conn_id
    }

    fn allocate(&mut self, attempt: u32) -> ConnectRequest {
        let conn_id = self.next_conn_id;
        self.next_conn_id += 1;
        let req = ConnectRequest { conn_id, attempt };
        self.phase = SupervisorPhase::Connecting { conn_id };
        self.active_conn_id = Some(conn_id);
        self.connect_requests.push(req.clone());
        req
    }

    /// Manual start/reconnect: invalidates any previous connection first (never two sockets).
    pub fn start(&mut self, _now_ms: i64) -> ConnectRequest {
        self.generation += 1;
        self.active_conn_id = None;
        self.attempt = 0;
        self.allocate(0)
    }

    pub fn on_open(&mut self, conn_id: u64) -> bool {
        if self.active_conn_id != Some(conn_id) {
            return false;
        }
        if let SupervisorPhase::Connecting { conn_id: c } = self.phase {
            if c == conn_id {
                self.phase = SupervisorPhase::Connected { conn_id };
                return true;
            }
        }
        false
    }

    /// Reset backoff only after the connection is authenticated/registered (not just TCP open).
    pub fn on_registered(&mut self, conn_id: u64) -> bool {
        if !self.accept_from(conn_id) {
            return false;
        }
        self.attempt = 0;
        true
    }

    /// Message/event callback admission: stale conn ids are ignored.
    pub fn accept_from(&self, conn_id: u64) -> bool {
        self.active_conn_id == Some(conn_id)
            && matches!(self.phase, SupervisorPhase::Connected { conn_id: c } if c == conn_id)
    }

    pub fn on_heartbeat_ack(&mut self, conn_id: u64, now_ms: i64) -> bool {
        if !self.accept_from(conn_id) {
            return false;
        }
        self.last_ack_ms = Some(now_ms);
        true
    }

    pub fn on_close(&mut self, conn_id: u64, now_ms: i64) -> CloseOutcome {
        self.on_close_with_code(conn_id, now_ms, None)
    }

    /// Close handling with WS close code. 4403 (revoked/disabled) is an immediate stop:
    /// no backoff, no reconnect scheduling, no token resurrection.
    pub fn on_close_with_code(
        &mut self,
        conn_id: u64,
        now_ms: i64,
        code: Option<u16>,
    ) -> CloseOutcome {
        if self.active_conn_id != Some(conn_id) {
            return CloseOutcome::IgnoredStale;
        }
        self.active_conn_id = None;
        if code == Some(4403) {
            self.generation += 1;
            self.phase = SupervisorPhase::StoppedForbidden { code: 4403 };
            return CloseOutcome::StoppedImmediate { code: 4403 };
        }
        if matches!(
            self.phase,
            SupervisorPhase::Stopped
                | SupervisorPhase::TokenInvalid
                | SupervisorPhase::StoppedForbidden { .. }
        ) {
            return CloseOutcome::Stopped;
        }
        self.attempt = self.attempt.saturating_add(1);
        let idx = ((self.attempt - 1) as usize).min(RECONNECT_DELAYS_MS.len() - 1);
        let next_retry_at_ms = now_ms + RECONNECT_DELAYS_MS[idx];
        self.phase = SupervisorPhase::Reconnecting {
            attempt: self.attempt,
            next_retry_at_ms,
        };
        CloseOutcome::ReconnectScheduled {
            attempt: self.attempt,
            next_retry_at_ms,
        }
    }

    /// Call periodically; schedules exactly one reconnect when backoff deadline is reached.
    pub fn tick(&mut self, now_ms: i64) -> Option<ConnectRequest> {
        if let SupervisorPhase::Reconnecting {
            attempt,
            next_retry_at_ms,
        } = self.phase
        {
            if now_ms >= next_retry_at_ms {
                self.generation += 1;
                return Some(self.allocate(attempt));
            }
        }
        None
    }

    pub fn stop(&mut self, token_invalid: bool) {
        self.generation += 1;
        self.active_conn_id = None;
        self.phase = if token_invalid {
            SupervisorPhase::TokenInvalid
        } else {
            SupervisorPhase::Stopped
        };
    }
}

impl Default for SupervisorClient {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manual_restart_invalidates_previous_socket_and_stale_callbacks() {
        let mut s = SupervisorClient::new();
        let c1 = s.start(0);
        assert!(s.on_open(c1.conn_id));
        assert!(s.accept_from(c1.conn_id));
        let c2 = s.start(10);
        assert_ne!(c1.conn_id, c2.conn_id);
        assert_eq!(s.active_connection(), Some(c2.conn_id));
        assert!(!s.on_open(c1.conn_id), "old conn must not become active");
        assert!(!s.accept_from(c1.conn_id));
        assert!(!s.on_heartbeat_ack(c1.conn_id, 20));
        assert_eq!(s.on_close(c1.conn_id, 30), CloseOutcome::IgnoredStale);
        assert!(s.on_open(c2.conn_id));
        assert_eq!(s.active_connection(), Some(c2.conn_id));
        assert_eq!(s.connect_requests.len(), 2);
    }

    #[test]
    fn reconnect_backoff_2s_5s_10s_30s_cap_and_single_request_per_deadline() {
        let mut s = SupervisorClient::new();
        let c = s.start(1_000);
        assert!(s.on_open(c.conn_id));
        assert_eq!(
            s.on_close(c.conn_id, 2_000),
            CloseOutcome::ReconnectScheduled {
                attempt: 1,
                next_retry_at_ms: 4_000
            }
        );
        assert!(s.tick(3_999).is_none());
        let r1 = s.tick(4_000).unwrap();
        assert_eq!(r1.attempt, 1);
        assert!(s.tick(4_000).is_none(), "same deadline must not schedule twice");
        assert!(s.on_open(r1.conn_id));
        assert_eq!(
            s.on_close(r1.conn_id, 5_000),
            CloseOutcome::ReconnectScheduled {
                attempt: 2,
                next_retry_at_ms: 10_000
            }
        );
        let r2 = s.tick(10_000).unwrap();
        assert!(s.on_open(r2.conn_id));
        assert_eq!(
            s.on_close(r2.conn_id, 11_000),
            CloseOutcome::ReconnectScheduled {
                attempt: 3,
                next_retry_at_ms: 21_000
            }
        );
        let r3 = s.tick(21_000).unwrap();
        assert!(s.on_open(r3.conn_id));
        assert_eq!(
            s.on_close(r3.conn_id, 22_000),
            CloseOutcome::ReconnectScheduled {
                attempt: 4,
                next_retry_at_ms: 52_000
            }
        );
        let r4 = s.tick(52_000).unwrap();
        assert!(s.on_open(r4.conn_id));
        assert_eq!(
            s.on_close(r4.conn_id, 53_000),
            CloseOutcome::ReconnectScheduled {
                attempt: 5,
                next_retry_at_ms: 83_000
            }
        );
    }

    #[test]
    fn stop_and_token_invalid_disable_reconnect() {
        let mut s = SupervisorClient::new();
        let c = s.start(0);
        assert!(s.on_open(c.conn_id));
        s.stop(true);
        assert_eq!(s.phase(), &SupervisorPhase::TokenInvalid);
        assert_eq!(s.on_close(c.conn_id, 10), CloseOutcome::IgnoredStale);
        assert!(s.tick(100_000).is_none());
        let mut s2 = SupervisorClient::new();
        let c2 = s2.start(0);
        assert!(s2.on_open(c2.conn_id));
        s2.stop(false);
        assert_eq!(s2.phase(), &SupervisorPhase::Stopped);
        assert!(s2.tick(100_000).is_none());
    }

    #[test]
    fn close_4403_stops_immediately_without_reconnect_attempt() {
        let mut s = SupervisorClient::new();
        let c = s.start(0);
        assert!(s.on_open(c.conn_id));
        assert_eq!(
            s.on_close_with_code(c.conn_id, 500, Some(4403)),
            CloseOutcome::StoppedImmediate { code: 4403 }
        );
        assert_eq!(s.phase(), &SupervisorPhase::StoppedForbidden { code: 4403 });
        assert_eq!(s.active_connection(), None);
        assert!(s.tick(600_000).is_none(), "4403 must never schedule reconnect");
        assert_eq!(s.connect_requests.len(), 1, "no new connect request after 4403");
        // Stale callbacks after 4403 are ignored.
        assert!(!s.on_open(c.conn_id));
        assert_eq!(s.on_close_with_code(c.conn_id, 501, Some(4403)), CloseOutcome::IgnoredStale);
    }
}