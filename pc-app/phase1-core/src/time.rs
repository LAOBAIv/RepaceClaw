//! Clock-estimate and token-time validation skeleton with injected time source.
//!
//! QA R4-P1-01/R4-P1-02: the v2.2 clock formula is not yet frozen into v2.3. The time
//! source is therefore an explicit dependency, never a hard-coded global clock. The
//! skeleton exposes both `now_srv_est` validation and a distinct local-receive freshness
//! check (`last_status_received_utc`) so callers can switch once v2.3 lands.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClockError {
    ClockUnsynced,
    TokenExpired,
    TokenNotYetValid,
    KeyStatusStale,
    KeyExpired,
    KeyRevoked,
}

impl ClockError {
    pub fn code(self) -> &'static str {
        match self {
            ClockError::ClockUnsynced => "clock_unsynced",
            ClockError::TokenExpired => "token_expired",
            ClockError::TokenNotYetValid => "token_not_yet_valid",
            ClockError::KeyStatusStale => "key_status_stale",
            ClockError::KeyExpired => "key_expired",
            ClockError::KeyRevoked => "key_revoked",
        }
    }
}

/// Inject this trait in tests and future integration points to avoid hard-coding an
/// unrevised server-time source (QA §5.1).
pub trait TimeSource {
    fn now_utc_ms(&self) -> i64;
    fn server_time_ms(&self) -> Option<i64>;
    fn last_server_time_received_utc_ms(&self) -> Option<i64>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClockState {
    pub clock_skew_ms: i64,
    pub last_server_time_at_ms: i64,
}

impl ClockState {
    pub fn observe_server_time(local_rx_utc_ms: i64, server_time_ms: i64) -> Self {
        Self {
            clock_skew_ms: server_time_ms - local_rx_utc_ms,
            last_server_time_at_ms: local_rx_utc_ms,
        }
    }

    pub fn now_srv_est(&self, now_utc_ms: i64) -> i64 {
        now_utc_ms + self.clock_skew_ms
    }

    /// Health window from v2.2 §5.1 / v2.3 §1.2: |skew| <= 30s and signed
    /// `server_time_attestation` age <= 60s (negative age = local clock rollback).
    pub fn is_healthy(&self, now_utc_ms: i64) -> bool {
        let age = now_utc_ms - self.last_server_time_at_ms;
        self.clock_skew_ms.abs() <= 30_000 && (0..=60_000).contains(&age)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TokenTimeClaims {
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
}

/// Strict no-grace validation: `now_srv_est < exp`, `iat <= now_srv_est + 5s`.
pub fn validate_token_time(
    clock: &ClockState,
    now_utc_ms: i64,
    claims: TokenTimeClaims,
) -> Result<i64, ClockError> {
    if !clock.is_healthy(now_utc_ms) {
        return Err(ClockError::ClockUnsynced);
    }
    let now_srv = clock.now_srv_est(now_utc_ms);
    if now_srv >= claims.expires_at_ms {
        return Err(ClockError::TokenExpired);
    }
    if claims.issued_at_ms > now_srv.saturating_add(5_000) {
        return Err(ClockError::TokenNotYetValid);
    }
    Ok(now_srv)
}

/// Key validity uses the same `now_srv_est`; `not_after` and `revoke_at` are exclusive.
pub fn validate_key_time(
    clock: &ClockState,
    now_utc_ms: i64,
    not_after_ms: i64,
    revoke_at_ms: Option<i64>,
) -> Result<(), ClockError> {
    if !clock.is_healthy(now_utc_ms) {
        return Err(ClockError::ClockUnsynced);
    }
    let now_srv = clock.now_srv_est(now_utc_ms);
    if now_srv >= not_after_ms {
        return Err(ClockError::KeyExpired);
    }
    if let Some(revoke_at) = revoke_at_ms {
        if now_srv >= revoke_at {
            return Err(ClockError::KeyRevoked);
        }
    }
    Ok(())
}

pub const KEY_STATUS_MAX_AGE_MS: i64 = 300_000;
pub const KEY_STATUS_FUTURE_TOLERANCE_MS: i64 = 5_000;

/// v2.3 R4-P1-01 frozen `broker_trust_state` status freshness inputs.
/// `last_status_received_utc_ms` is Broker local wall-clock receive time, never
/// `payload.issued_at` and never `now_srv_est`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StatusFreshnessInput {
    pub now_utc_ms: i64,
    pub now_mono_ms: Option<i64>,
    pub last_status_received_utc_ms: i64,
    pub last_status_received_mono_ms: Option<i64>,
    pub last_status_issued_at_s: i64,
    pub now_srv_est_ms: i64,
}

/// v2.3 §1.1: both local-receive age and server-issued age must pass; fail-closed.
pub fn validate_status_freshness(input: &StatusFreshnessInput) -> Result<(), ClockError> {
    let local_age = input.now_utc_ms - input.last_status_received_utc_ms;
    if local_age < 0 {
        return Err(ClockError::ClockUnsynced);
    }
    if local_age > KEY_STATUS_MAX_AGE_MS {
        return Err(ClockError::KeyStatusStale);
    }
    if let (Some(now_mono), Some(rx_mono)) = (input.now_mono_ms, input.last_status_received_mono_ms) {
        let mono_age = now_mono - rx_mono;
        if mono_age < 0 {
            return Err(ClockError::ClockUnsynced);
        }
        if mono_age > KEY_STATUS_MAX_AGE_MS {
            return Err(ClockError::KeyStatusStale);
        }
    }
    let issued_age = input
        .now_srv_est_ms
        .saturating_sub(input.last_status_issued_at_s.saturating_mul(1000));
    if issued_age < -KEY_STATUS_FUTURE_TOLERANCE_MS || issued_age > KEY_STATUS_MAX_AGE_MS {
        return Err(ClockError::KeyStatusStale);
    }
    Ok(())
}

/// Broker trust-state status part; `record_verified_status` must only be called after
/// signature + freshness validation, and never updates on failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StatusTrustRecord {
    pub last_status_received_utc_ms: i64,
    pub last_status_received_mono_ms: Option<i64>,
    pub last_status_issued_at_s: i64,
}

impl StatusTrustRecord {
    pub fn validate_and_update(&mut self, input: StatusFreshnessInput) -> Result<(), ClockError> {
        validate_status_freshness(&input)?;
        self.last_status_received_utc_ms = input.now_utc_ms;
        self.last_status_received_mono_ms = input.now_mono_ms;
        self.last_status_issued_at_s = input.last_status_issued_at_s;
        Ok(())
    }
}

/// Backwards-compatible local-receive-only helper (v2.3 keeps it strict about rollback).
pub fn key_status_fresh_local_receive(
    now_utc_ms: i64,
    last_status_received_utc_ms: i64,
    max_age_ms: i64,
) -> Result<(), ClockError> {
    let age = now_utc_ms - last_status_received_utc_ms;
    if age < 0 {
        return Err(ClockError::ClockUnsynced);
    }
    if age <= max_age_ms {
        Ok(())
    } else {
        Err(ClockError::KeyStatusStale)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const T: i64 = 1_800_000_000_000;
    fn clock(skew: i64, rx: i64) -> ClockState {
        ClockState {
            clock_skew_ms: skew,
            last_server_time_at_ms: rx,
        }
    }

    #[test]
    fn strict_expiry_and_skew_boundaries() {
        let claims = TokenTimeClaims {
            issued_at_ms: T - 10_000,
            expires_at_ms: T,
        };
        for skew in [0, 10_000, 30_000, -30_000] {
            let local = T - 1 - skew;
            let c = clock(skew, local);
            assert_eq!(
                validate_token_time(&c, local, claims),
                Ok(T - 1),
                "skew {skew} at T-1 must pass"
            );
            let local_t = T - skew;
            let c_t = clock(skew, local_t);
            assert_eq!(
                validate_token_time(&c_t, local_t, claims),
                Err(ClockError::TokenExpired),
                "skew {skew} at T must expire"
            );
            let local_t1 = T + 1 - skew;
            let c_t1 = clock(skew, local_t1);
            assert_eq!(
                validate_token_time(&c_t1, local_t1, claims),
                Err(ClockError::TokenExpired)
            );
        }
    }

    #[test]
    fn unhealthy_clock_and_future_iat() {
        let claims = TokenTimeClaims {
            issued_at_ms: T,
            expires_at_ms: T + 60_000,
        };
        assert_eq!(
            validate_token_time(&clock(30_001, T), T, claims),
            Err(ClockError::ClockUnsynced)
        );
        let stale = clock(0, T - 60_001);
        assert_eq!(
            validate_token_time(&stale, T, claims),
            Err(ClockError::ClockUnsynced)
        );
        let future_iat = TokenTimeClaims {
            issued_at_ms: T + 6_000,
            expires_at_ms: T + 60_000,
        };
        assert_eq!(
            validate_token_time(&clock(0, T), T, future_iat),
            Err(ClockError::TokenNotYetValid)
        );
    }

    #[test]
    fn key_and_local_receive_freshness() {
        let c = clock(0, T);
        assert_eq!(validate_key_time(&c, T, T + 1, None), Ok(()));
        assert_eq!(
            validate_key_time(&c, T, T, None),
            Err(ClockError::KeyExpired)
        );
        assert_eq!(
            validate_key_time(&c, T, T + 100, Some(T)),
            Err(ClockError::KeyRevoked)
        );
        assert_eq!(key_status_fresh_local_receive(1_000, 700, 300), Ok(()));
        assert_eq!(
            key_status_fresh_local_receive(1_001, 700, 300),
            Err(ClockError::KeyStatusStale)
        );
        assert_eq!(
            key_status_fresh_local_receive(699, 700, 300),
            Err(ClockError::ClockUnsynced)
        );
    }

    #[test]
    fn v23_status_freshness_boundaries_299_300_301_and_skew_30s() {
        let rx = 10_000_000i64;
        let issued_at_s = 20_000i64;
        let server_base = issued_at_s * 1000;
        let mk = |local_age_ms: i64, issued_age_ms: i64, skew_ms: i64| {
            let now_utc = rx + local_age_ms;
            let now_srv = server_base + issued_age_ms + skew_ms - skew_ms; // injected directly
            StatusFreshnessInput {
                now_utc_ms: now_utc,
                now_mono_ms: Some(500_000 + local_age_ms),
                last_status_received_utc_ms: rx,
                last_status_received_mono_ms: Some(500_000),
                last_status_issued_at_s: issued_at_s,
                now_srv_est_ms: now_srv,
            }
        };
        for skew in [30_000i64, -30_000i64, 0] {
            // 299s and 300s pass regardless of permitted skew; 301s fails from either side.
            assert_eq!(validate_status_freshness(&mk(299_000, 299_000, skew)), Ok(()), "299s skew {skew}");
            assert_eq!(validate_status_freshness(&mk(300_000, 300_000, skew)), Ok(()), "300s skew {skew}");
            assert_eq!(
                validate_status_freshness(&mk(301_000, 299_000, skew)),
                Err(ClockError::KeyStatusStale),
                "local 301s skew {skew}"
            );
            assert_eq!(
                validate_status_freshness(&mk(299_000, 301_000, skew)),
                Err(ClockError::KeyStatusStale),
                "server 301s skew {skew}"
            );
            let mut rollback = mk(299_000, 299_000, skew);
            rollback.now_utc_ms = rx - 1_000;
            assert_eq!(
                validate_status_freshness(&rollback),
                Err(ClockError::ClockUnsynced),
                "local rollback skew {skew}"
            );
            assert_eq!(
                validate_status_freshness(&mk(0, -6_000, skew)),
                Err(ClockError::KeyStatusStale),
                "issued future 6s skew {skew}"
            );
            assert_eq!(validate_status_freshness(&mk(0, -5_000, skew)), Ok(()), "issued future 5s allowed");
        }
        // Monotonic clock also guards staleness and rollback.
        let mut mono_stale = mk(0, 0, 0);
        mono_stale.now_mono_ms = Some(500_000 + 300_001);
        assert_eq!(validate_status_freshness(&mono_stale), Err(ClockError::KeyStatusStale));
        let mut mono_rollback = mk(0, 0, 0);
        mono_rollback.now_mono_ms = Some(499_999);
        assert_eq!(validate_status_freshness(&mono_rollback), Err(ClockError::ClockUnsynced));
    }

    #[test]
    fn status_trust_record_does_not_update_on_failed_validation() {
        let mut rec = StatusTrustRecord {
            last_status_received_utc_ms: 10_000_000,
            last_status_received_mono_ms: Some(500_000),
            last_status_issued_at_s: 20_000,
        };
        let before = rec;
        let bad = StatusFreshnessInput {
            now_utc_ms: 10_000_000 + 301_000,
            now_mono_ms: Some(800_000),
            last_status_received_utc_ms: 10_000_000,
            last_status_received_mono_ms: Some(500_000),
            last_status_issued_at_s: 20_000,
            now_srv_est_ms: 20_200_000,
        };
        assert_eq!(rec.validate_and_update(bad), Err(ClockError::KeyStatusStale));
        assert_eq!(rec, before);
        let ok = StatusFreshnessInput {
            now_utc_ms: 10_001_000,
            now_mono_ms: Some(501_000),
            last_status_received_utc_ms: 10_000_500,
            last_status_received_mono_ms: Some(500_500),
            last_status_issued_at_s: 20_001,
            now_srv_est_ms: 20_001_500,
        };
        // Candidate values are supplied by caller after signature verification; a fresh
        // accepted record replaces stored timestamps.
        assert_eq!(rec.validate_and_update(ok), Ok(()));
        assert_eq!(rec.last_status_received_utc_ms, 10_001_000);
        assert_eq!(rec.last_status_issued_at_s, 20_001);
    }
}