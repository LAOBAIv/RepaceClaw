//! Request-stage-only Fetch interception interface skeleton (v2.2 §3.1).
//!
//! This module models CDP `Fetch.requestPaused` handling as a pure decision engine. It
//! never sends CDP commands itself; callers translate `Decision` to `Fetch.continueRequest`
//! or `Fetch.failRequest{errorReason:"BlockedByClient"}`. Response stage, `Location`
//! parsing and `Fetch.continueResponse` are not represented at all.

use crate::egress::{redact_url, EgressCdpRecord};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchEnableConfig {
    pub patterns: Vec<FetchPattern>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchPattern {
    pub url_pattern: &'static str,
    pub request_stage: &'static str,
}

impl FetchEnableConfig {
    /// Frozen: Fetch.enable{patterns:[{urlPattern:"*",requestStage:"Request"}]} + Network.enable.
    pub fn request_stage_only() -> Self {
        Self {
            patterns: vec![FetchPattern {
                url_pattern: "*",
                request_stage: "Request",
            }],
        }
    }

    pub fn to_cdp_params_json(&self) -> String {
        let pats = self
            .patterns
            .iter()
            .map(|p| {
                format!(
                    "{{\"urlPattern\":\"{}\",\"requestStage\":\"{}\"}}",
                    p.url_pattern, p.request_stage
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        format!("{{\"patterns\":[{}]}}", pats)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PausedRequest {
    pub request_id: String,
    pub url: String,
    pub method: String,
    pub resource_type: String,
    pub target_id: String,
    pub frame_id: String,
    /// CDP `Fetch.requestPaused.redirectedRequestId` when this is a redirected hop.
    pub redirected_request_id: Option<String>,
    /// Set by caller when a redirect pause lacked `redirectedRequestId`; fail-closed.
    pub redirect_context_required: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequestContext {
    pub ts: String,
    pub task_id: String,
    pub step_id: String,
    pub action_ctx_id: String,
    pub grant_id: Option<String>,
    /// True only when the current step has an approved mutate action context.
    pub approved_action: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// Caller sends `Fetch.continueRequest{requestId}`.
    Continue,
    /// Caller sends `Fetch.failRequest{requestId,errorReason:"BlockedByClient"}`.
    FailBlockedByClient { reason: &'static str },
}

#[derive(Debug, Clone)]
pub struct RequestRecord {
    pub request_id: String,
    pub url_redacted: String,
    pub method: String,
    pub target_id: String,
    pub frame_id: String,
    pub parent_request_id: Option<String>,
    pub redirected_from: Option<String>,
}

#[derive(Debug)]
pub struct FetchInterceptor {
    records: HashMap<String, RequestRecord>,
    pub log: Vec<EgressCdpRecord>,
}

impl FetchInterceptor {
    pub fn new() -> Self {
        Self {
            records: HashMap::new(),
            log: Vec::new(),
        }
    }

    fn policy_reason(
        &self,
        host: &str,
        method: &str,
        approved_action: bool,
        allowed_domains: &HashSet<String>,
    ) -> Option<&'static str> {
        let host_allowed = allowed_domains.contains(host);
        if !host_allowed {
            return Some("domain_not_allowed");
        }
        let is_get = method.eq_ignore_ascii_case("GET");
        if is_get {
            Some("allowed_domain")
        } else if approved_action {
            Some("non_get_approved_action")
        } else {
            Some("non_get_outside_approved_action")
        }
    }

    fn push_log(
        &mut self,
        ev: &PausedRequest,
        ctx: &RequestContext,
        parsed: Option<&crate::egress::RedactedUrl>,
        parent_request_id: Option<String>,
        redirect_from: Option<String>,
        redirect_to: Option<String>,
        decision: &'static str,
        reason: &'static str,
    ) {
        let (scheme, host, port, url_redacted) = match parsed {
            Some(p) => (
                p.scheme.clone(),
                p.host.clone(),
                p.port,
                p.url_redacted.clone(),
            ),
            None => (
                "".to_string(),
                "".to_string(),
                0u16,
                "[unparseable]".to_string(),
            ),
        };
        self.log.push(EgressCdpRecord {
            ts: ctx.ts.clone(),
            task_id: ctx.task_id.clone(),
            step_id: ctx.step_id.clone(),
            action_ctx_id: ctx.action_ctx_id.clone(),
            request_id: ev.request_id.clone(),
            parent_request_id,
            redirect_from,
            redirect_to,
            method: ev.method.clone(),
            scheme,
            host,
            port,
            url_redacted,
            resource_type: ev.resource_type.clone(),
            target_id: ev.target_id.clone(),
            frame_id: ev.frame_id.clone(),
            decision,
            reason,
            grant_id: ctx.grant_id.clone(),
        });
    }

    pub fn on_request_paused(
        &mut self,
        ev: &PausedRequest,
        ctx: &RequestContext,
        allowed_domains: &HashSet<String>,
    ) -> Decision {
        // Resolve redirect parent first. Missing parent/ambiguous redirect is fail-closed.
        let parent = match (&ev.redirected_request_id, ev.redirect_context_required) {
            (Some(pid), _) => match self.records.get(pid) {
                Some(p) => Some(p.clone()),
                None => {
                    let current = redact_url(&ev.url).ok();
                    self.push_log(
                        ev,
                        ctx,
                        current.as_ref(),
                        Some(pid.clone()),
                        None,
                        None,
                        "deny",
                        "interceptor_error",
                    );
                    return Decision::FailBlockedByClient {
                        reason: "interceptor_error",
                    };
                }
            },
            (None, true) => {
                // A redirect pause without redirectedRequestId cannot be attributed.
                let current = redact_url(&ev.url).ok();
                self.push_log(
                    ev,
                    ctx,
                    current.as_ref(),
                    None,
                    None,
                    None,
                    "deny",
                    "interceptor_error",
                );
                return Decision::FailBlockedByClient {
                    reason: "interceptor_error",
                };
            }
            (None, false) => None,
        };

        let parsed = match redact_url(&ev.url) {
            Ok(p) => p,
            Err(code) => {
                let reason = if code == "blocked_scheme" {
                    "blocked_scheme"
                } else {
                    "interceptor_error"
                };
                self.push_log(ev, ctx, None, parent.as_ref().map(|p| p.request_id.clone()), None, None, "deny", reason);
                return Decision::FailBlockedByClient { reason };
            }
        };

        let redirect_from = parent.as_ref().map(|p| p.url_redacted.clone());
        let redirect_to = parent.as_ref().map(|_| parsed.url_redacted.clone());
        let parent_request_id = parent.as_ref().map(|p| p.request_id.clone());
        let base_reason = self.policy_reason(&parsed.host, &ev.method, ctx.approved_action, allowed_domains);

        let (decision, reason) = match base_reason {
            Some("allowed_domain")
            | Some("non_get_approved_action") => {
                ("allow", base_reason.unwrap())
            }
            Some(other) => {
                let reason = if parent.is_some() {
                    // Any failed policy on a redirected hop is reported as redirect_hop_denied.
                    "redirect_hop_denied"
                } else {
                    other
                };
                let _ = other;
                ("deny", reason)
            }
            None => ("deny", "egress_denied"),
        };

        self.records.insert(
            ev.request_id.clone(),
            RequestRecord {
                request_id: ev.request_id.clone(),
                url_redacted: parsed.url_redacted.clone(),
                method: ev.method.clone(),
                target_id: ev.target_id.clone(),
                frame_id: ev.frame_id.clone(),
                parent_request_id: parent_request_id.clone(),
                redirected_from: redirect_from.clone(),
            },
        );
        self.push_log(
            ev,
            ctx,
            Some(&parsed),
            parent_request_id,
            redirect_from,
            redirect_to,
            decision,
            reason,
        );
        if decision == "allow" {
            Decision::Continue
        } else {
            Decision::FailBlockedByClient { reason }
        }
    }

    pub fn continue_command(request_id: &str) -> String {
        format!("{{\"method\":\"Fetch.continueRequest\",\"params\":{{\"requestId\":\"{request_id}\"}}}}")
    }

    pub fn fail_command(request_id: &str) -> String {
        format!(
            "{{\"method\":\"Fetch.failRequest\",\"params\":{{\"requestId\":\"{request_id}\",\"errorReason\":\"BlockedByClient\"}}}}"
        )
    }
}

impl Default for FetchInterceptor {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx() -> RequestContext {
        RequestContext {
            ts: "2026-12-19T10:00:00.123Z".into(),
            task_id: "t_demo_001".into(),
            step_id: "step-0001".into(),
            action_ctx_id: "act_ctx_7".into(),
            grant_id: None,
            approved_action: false,
        }
    }

    fn req(id: &str, url: &str, redirect_from: Option<&str>, redirect_missing: bool) -> PausedRequest {
        PausedRequest {
            request_id: id.into(),
            url: url.into(),
            method: "GET".into(),
            resource_type: "document".into(),
            target_id: "target_1".into(),
            frame_id: "frame_1".into(),
            redirected_request_id: redirect_from.map(String::from),
            redirect_context_required: redirect_missing,
        }
    }

    #[test]
    fn fetch_enable_is_request_stage_only() {
        let cfg = FetchEnableConfig::request_stage_only();
        let json = cfg.to_cdp_params_json();
        assert_eq!(json, "{\"patterns\":[{\"urlPattern\":\"*\",\"requestStage\":\"Request\"}]}");
        assert!(!json.contains("Response"));
        assert!(!json.contains("continueResponse"));
    }

    #[test]
    fn cross_domain_redirect_hop_is_denied_before_continue() {
        let mut fi = FetchInterceptor::new();
        let domains: HashSet<String> = ["erp.example.com".to_string()].into_iter().collect();
        let d1 = fi.on_request_paused(
            &req("req_1001", "https://erp.example.com/start?token=secret1", None, false),
            &ctx(),
            &domains,
        );
        assert_eq!(d1, Decision::Continue);
        let d2 = fi.on_request_paused(
            &req(
                "req_1002",
                "https://evil.example.net/steal?session=secret2",
                Some("req_1001"),
                false,
            ),
            &ctx(),
            &domains,
        );
        assert_eq!(
            d2,
            Decision::FailBlockedByClient {
                reason: "redirect_hop_denied"
            }
        );
        let last = fi.log.last().unwrap();
        assert_eq!(last.decision, "deny");
        assert_eq!(last.reason, "redirect_hop_denied");
        assert_eq!(last.parent_request_id.as_deref(), Some("req_1001"));
        assert_eq!(
            last.redirect_from.as_deref(),
            Some("https://erp.example.com/start?token=%3Credacted%3E")
        );
        assert_eq!(
            last.redirect_to.as_deref(),
            Some("https://evil.example.net/steal?session=%3Credacted%3E")
        );
        assert_eq!(last.host, "evil.example.net");
        assert!(!last.to_json_line().contains("secret"));
        assert_eq!(fi.records["req_1002"].parent_request_id.as_deref(), Some("req_1001"));
        assert!(FetchInterceptor::fail_command("req_1002").contains("\"errorReason\":\"BlockedByClient\""));
    }

    #[test]
    fn same_domain_redirect_allowed_and_redirect_fields_set() {
        let mut fi = FetchInterceptor::new();
        let domains: HashSet<String> = ["erp.example.com".to_string()].into_iter().collect();
        assert_eq!(
            fi.on_request_paused(&req("r1", "https://erp.example.com/a?x=1", None, false), &ctx(), &domains),
            Decision::Continue
        );
        assert_eq!(
            fi.on_request_paused(
                &req("r2", "https://erp.example.com/b?y=2", Some("r1"), false),
                &ctx(),
                &domains
            ),
            Decision::Continue
        );
        let last = fi.log.last().unwrap();
        assert_eq!(last.decision, "allow");
        assert_eq!(last.reason, "allowed_domain");
        assert_eq!(last.redirect_from.as_deref(), Some("https://erp.example.com/a?x=%3Credacted%3E"));
        assert_eq!(last.redirect_to.as_deref(), Some("https://erp.example.com/b?y=%3Credacted%3E"));
    }

    #[test]
    fn missing_redirected_request_id_fails_closed() {
        let mut fi = FetchInterceptor::new();
        let domains: HashSet<String> = ["erp.example.com".to_string()].into_iter().collect();
        let d = fi.on_request_paused(
            &req("r1", "https://erp.example.com/a?secret=leak", None, true),
            &ctx(),
            &domains,
        );
        assert_eq!(
            d,
            Decision::FailBlockedByClient {
                reason: "interceptor_error"
            }
        );
        let last = fi.log.last().unwrap();
        assert_eq!(last.decision, "deny");
        assert_eq!(last.reason, "interceptor_error");
        assert!(!last.to_json_line().contains("leak"));
        // Unknown parent id also fail-closed.
        let d2 = fi.on_request_paused(
            &req("r2", "https://erp.example.com/b", Some("does-not-exist"), false),
            &ctx(),
            &domains,
        );
        assert_eq!(
            d2,
            Decision::FailBlockedByClient {
                reason: "interceptor_error"
            }
        );
    }

    #[test]
    fn non_get_requires_approved_action_context() {
        let mut fi = FetchInterceptor::new();
        let domains: HashSet<String> = ["erp.example.com".to_string()].into_iter().collect();
        let mut r = req("r1", "https://erp.example.com/api", None, false);
        r.method = "POST".into();
        let mut c = ctx();
        c.approved_action = false;
        assert_eq!(
            fi.on_request_paused(&r, &c, &domains),
            Decision::FailBlockedByClient {
                reason: "non_get_outside_approved_action"
            }
        );
        let mut r2 = req("r2", "https://erp.example.com/api", None, false);
        r2.method = "POST".into();
        c.approved_action = true;
        assert_eq!(fi.on_request_paused(&r2, &c, &domains), Decision::Continue);
        assert_eq!(fi.log.last().unwrap().reason, "non_get_approved_action");
    }
}