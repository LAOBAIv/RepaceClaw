//! Egress structured JSONL writers and URL redaction skeleton (v2.3 §2 R4-P2-01).
//!
//! `url_redacted` query values are frozen to the literal ASCII placeholder
//! `%3Credacted%3E` (no alternate `<redacted>`, hashing, or truncation).

use std::io::{self, Write};

pub const DEFAULT_REDACTED_VALUE: &str = "%3Credacted%3E";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RedactedUrl {
    pub scheme: String,
    pub host: String,
    pub port: u16,
    pub explicit_port: bool,
    pub url_redacted: String,
}

/// Skeleton URL redactor for ASCII hosts. `userinfo` is rejected; fragment dropped;
/// query values always become `%3Credacted%3E` (v2.3 R4-P2-01 frozen, no double encoding).
/// Full IDNA A-label + RC-URL-1 percent normalization are G2 integration items.
pub fn redact_url(url: &str) -> Result<RedactedUrl, &'static str> {
    let placeholder = DEFAULT_REDACTED_VALUE;
    let (scheme, rest) = url.split_once("://").ok_or("missing_scheme")?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err("blocked_scheme");
    }
    let rest = rest;
    let before_frag = rest.split('#').next().unwrap_or("");
    let authority_and_path = before_frag;
    let mut explicit_port = false;

    // Split authority from path/query.
    let (authority, path_and_query) = match authority_and_path.find('/') {
        Some(idx) => (&authority_and_path[..idx], &authority_and_path[idx..]),
        None => (authority_and_path, "/"),
    };
    if authority.contains('@') {
        return Err("userinfo_not_allowed");
    }
    let (host_raw, port_opt) = if authority.starts_with('[') {
        let end = authority.find(']').ok_or("bad_ipv6")?;
        let host = &authority[..=end];
        let port = if let Some(p) = authority[end + 1..].strip_prefix(':') {
            explicit_port = true;
            Some(p.parse::<u16>().map_err(|_| "bad_port")?)
        } else {
            None
        };
        (host, port)
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        if p.is_empty() {
            return Err("bad_port");
        }
        explicit_port = true;
        (h, Some(p.parse::<u16>().map_err(|_| "bad_port")?))
    } else {
        (authority, None)
    };
    if host_raw.is_empty() {
        return Err("missing_host");
    }
    if host_raw.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("bad_host");
    }
    // Host: lowercase; non-IPv6 hosts are converted to IDNA A-labels (IDNA2008/UTS46).
    let host = if host_raw.starts_with('[') {
        host_raw.to_ascii_lowercase()
    } else {
        let lower = host_raw.to_ascii_lowercase();
        idna::domain_to_ascii(&lower).map_err(|_| "bad_host")?
    };
    let default_port = if scheme == "https" { 443 } else { 80 };
    let port = port_opt.unwrap_or(default_port);
    if explicit_port && port == default_port {
        explicit_port = false;
    }

    let (path, query_opt) = match path_and_query.split_once('?') {
        Some((p, q)) => (if p.is_empty() { "/" } else { p }, Some(q)),
        None => (path_and_query, None),
    };
    let mut out = format!("{}://{}", scheme, host);
    if explicit_port {
        out.push(':');
        out.push_str(&port.to_string());
    }
    out.push_str(path);
    if let Some(q) = query_opt {
        let mut pairs = Vec::new();
        for pair in q.split('&') {
            if pair.is_empty() {
                continue;
            }
            let key = pair.split_once('=').map(|(k, _)| k).unwrap_or(pair);
            if key.is_empty() {
                continue;
            }
            pairs.push(format!("{key}={placeholder}"));
        }
        if !pairs.is_empty() {
            out.push('?');
            out.push_str(&pairs.join("&"));
        }
    }
    Ok(RedactedUrl {
        scheme,
        host,
        port,
        explicit_port,
        url_redacted: out,
    })
}

fn json_opt(v: &Option<String>) -> String {
    match v {
        Some(s) => format!("\"{}\"", json_escape(s)),
        None => "null".into(),
    }
}

fn json_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EgressCdpRecord {
    pub ts: String,
    pub task_id: String,
    pub step_id: String,
    pub action_ctx_id: String,
    pub request_id: String,
    pub parent_request_id: Option<String>,
    pub redirect_from: Option<String>,
    pub redirect_to: Option<String>,
    pub method: String,
    pub scheme: String,
    pub host: String,
    pub port: u16,
    pub url_redacted: String,
    pub resource_type: String,
    pub target_id: String,
    pub frame_id: String,
    pub decision: &'static str, // allow | deny
    pub reason: &'static str,
    pub grant_id: Option<String>,
}

impl EgressCdpRecord {
    /// Fixed 19-field order from v2.2 §3.2; no extra synonym fields.
    pub fn to_json_line(&self) -> String {
        format!(
            "{{\"ts\":\"{}\",\"task_id\":\"{}\",\"step_id\":\"{}\",\"action_ctx_id\":\"{}\",\"request_id\":\"{}\",\"parent_request_id\":{},\"redirect_from\":{},\"redirect_to\":{},\"method\":\"{}\",\"scheme\":\"{}\",\"host\":\"{}\",\"port\":{},\"url_redacted\":\"{}\",\"resource_type\":\"{}\",\"target_id\":\"{}\",\"frame_id\":\"{}\",\"decision\":\"{}\",\"reason\":\"{}\",\"grant_id\":{}}}",
            json_escape(&self.ts),
            json_escape(&self.task_id),
            json_escape(&self.step_id),
            json_escape(&self.action_ctx_id),
            json_escape(&self.request_id),
            json_opt(&self.parent_request_id),
            json_opt(&self.redirect_from),
            json_opt(&self.redirect_to),
            json_escape(&self.method),
            json_escape(&self.scheme),
            json_escape(&self.host),
            self.port,
            json_escape(&self.url_redacted),
            json_escape(&self.resource_type),
            json_escape(&self.target_id),
            json_escape(&self.frame_id),
            self.decision,
            self.reason,
            json_opt(&self.grant_id)
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyProtocol {
    Connect,
    Http,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EgressProxyRecord {
    pub ts: String,
    pub task_id: String,
    pub proxy_id: String,
    pub protocol: ProxyProtocol,
    pub host: String,
    pub port: u16,
    pub resolved_ips: Vec<String>,
    pub decision: &'static str,
    pub reason: &'static str,
}

impl EgressProxyRecord {
    pub fn to_json_line(&self) -> String {
        let proto = match self.protocol {
            ProxyProtocol::Connect => "CONNECT",
            ProxyProtocol::Http => "HTTP",
        };
        let ips = self
            .resolved_ips
            .iter()
            .map(|ip| format!("\"{}\"", json_escape(ip)))
            .collect::<Vec<_>>()
            .join(",");
        format!(
            "{{\"ts\":\"{}\",\"task_id\":\"{}\",\"proxy_id\":\"{}\",\"protocol\":\"{}\",\"host\":\"{}\",\"port\":{},\"resolved_ips\":[{}],\"decision\":\"{}\",\"reason\":\"{}\"}}",
            json_escape(&self.ts),
            json_escape(&self.task_id),
            json_escape(&self.proxy_id),
            proto,
            json_escape(&self.host),
            self.port,
            ips,
            self.decision,
            self.reason
        )
    }
}

pub fn write_cdp_jsonl(writer: &mut dyn Write, record: &EgressCdpRecord) -> io::Result<()> {
    writeln!(writer, "{}", record.to_json_line())
}

pub fn write_proxy_jsonl(writer: &mut dyn Write, record: &EgressProxyRecord) -> io::Result<()> {
    writeln!(writer, "{}", record.to_json_line())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_query_values_and_normalizes_default_port() {
        let r = redact_url(
            "HTTPS://ERP.Example.com:443/order/list?page=2&token=secret#frag",
        )
        .unwrap();
        assert_eq!(r.scheme, "https");
        assert_eq!(r.host, "erp.example.com");
        assert_eq!(r.port, 443);
        assert_eq!(
            r.url_redacted,
            "https://erp.example.com/order/list?page=%3Credacted%3E&token=%3Credacted%3E"
        );
        assert!(!r.url_redacted.contains("secret"));
        let r2 = redact_url("http://example.com:8080/a?x=1").unwrap();
        assert_eq!(r2.url_redacted, "http://example.com:8080/a?x=%3Credacted%3E");
        assert_eq!(
            redact_url("ftp://example.com/").unwrap_err(),
            "blocked_scheme"
        );
        assert_eq!(
            redact_url("https://user:pw@example.com/").unwrap_err(),
            "userinfo_not_allowed"
        );
    }

    #[test]
    fn redacts_query_values_with_idna_host() {
        let r = redact_url("https://例子.测试/路径?q=秘密").unwrap();
        assert_eq!(r.scheme, "https");
        assert_eq!(r.host, "xn--fsqu00a.xn--0zwm56d");
        assert_eq!(r.port, 443);
        assert_eq!(r.url_redacted, "https://xn--fsqu00a.xn--0zwm56d/路径?q=%3Credacted%3E");
        assert!(!r.url_redacted.contains("秘密"));
        // Invalid IDNA label fails closed.
        assert_eq!(redact_url("https://exa mple.com/").unwrap_err(), "bad_host");
    }

    #[test]
    fn cdp_and_proxy_jsonl_have_fixed_fields_only() {
        let cdp = EgressCdpRecord {
            ts: "2026-12-19T10:00:00.123Z".into(),
            task_id: "t_demo_001".into(),
            step_id: "step-0001".into(),
            action_ctx_id: "act_ctx_7".into(),
            request_id: "req_1001".into(),
            parent_request_id: None,
            redirect_from: None,
            redirect_to: None,
            method: "GET".into(),
            scheme: "https".into(),
            host: "erp.example.com".into(),
            port: 443,
            url_redacted: "https://erp.example.com/order/list?page=%3Credacted%3E".into(),
            resource_type: "document".into(),
            target_id: "target_1".into(),
            frame_id: "frame_1".into(),
            decision: "allow",
            reason: "allowed_domain",
            grant_id: None,
        };
        let line = cdp.to_json_line();
        let keys = [
            "\"ts\"", "\"task_id\"", "\"step_id\"", "\"action_ctx_id\"", "\"request_id\"",
            "\"parent_request_id\"", "\"redirect_from\"", "\"redirect_to\"", "\"method\"",
            "\"scheme\"", "\"host\"", "\"port\"", "\"url_redacted\"", "\"resource_type\"",
            "\"target_id\"", "\"frame_id\"", "\"decision\"", "\"reason\"", "\"grant_id\"",
        ];
        let mut last = 0;
        for k in keys {
            let pos = line.find(k).expect(k);
            assert!(pos >= last, "field order mismatch at {k}");
            last = pos;
        }
        assert_eq!(line.matches("\":").count(), 19);
        assert!(!line.contains("secret"));

        let proxy = EgressProxyRecord {
            ts: "2026-12-19T10:00:00.100Z".into(),
            task_id: "t_demo_001".into(),
            proxy_id: "p_1".into(),
            protocol: ProxyProtocol::Connect,
            host: "erp.example.com".into(),
            port: 443,
            resolved_ips: vec!["203.0.113.10".into()],
            decision: "allow",
            reason: "allowed_domain",
        };
        let pl = proxy.to_json_line();
        assert_eq!(
            pl,
            "{\"ts\":\"2026-12-19T10:00:00.100Z\",\"task_id\":\"t_demo_001\",\"proxy_id\":\"p_1\",\"protocol\":\"CONNECT\",\"host\":\"erp.example.com\",\"port\":443,\"resolved_ips\":[\"203.0.113.10\"],\"decision\":\"allow\",\"reason\":\"allowed_domain\"}"
        );
        let mut buf: Vec<u8> = Vec::new();
        write_cdp_jsonl(&mut buf, &cdp).unwrap();
        write_proxy_jsonl(&mut buf, &proxy).unwrap();
        assert_eq!(buf.iter().filter(|&&b| b == b'\n').count(), 2);
    }
}