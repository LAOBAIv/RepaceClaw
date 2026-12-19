//! Supervisor real WebSocket client session: HTTP Upgrade handshake, masked client
//! frames, heartbeat/ping-pong, signed `server_time_attestation` verification and
//! reconnect integration with `SupervisorClient`.
//!
//! Transport is a `ByteTransport`: loopback `TcpTransport` for local fixtures or
//! `tls_transport::TlsTransport` (native-tls/SChannel) for production `wss://`.

use crate::json::{encode_compact, parse, Json};
use crate::server_time::{extract_attestation, RootKeyStore, ServerTimeError, TrustState};
use crate::transport::ByteTransport;
use crate::ws_codec::{
    base64_standard_encode, build_client_handshake, encode_client_frame,
    validate_server_handshake, WsDecoder, WsError, WsEvent, OP_CLOSE, OP_PING,
    OP_PONG, OP_TEXT,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsClientError {
    Transport(String),
    Protocol(String),
    ServerTime(ServerTimeError),
    /// Non-normal server close frame (e.g. 4403 revoked/disabled) carrying the WS code.
    ServerClosed { code: u16, reason: String },
    Closed,
}

impl WsClientError {
    pub fn code(&self) -> String {
        match self {
            WsClientError::Transport(_) => "transport_error".into(),
            WsClientError::Protocol(m) => format!("ws_protocol_error: {m}"),
            WsClientError::ServerTime(e) => e.code().into(),
            WsClientError::ServerClosed { code, .. } => format!("ws_closed_{code}"),
            WsClientError::Closed => "connection_closed".into(),
        }
    }
}

impl From<WsError> for WsClientError {
    fn from(e: WsError) -> Self {
        match e {
            WsError::Protocol(m) => WsClientError::Protocol(m),
            WsError::Incomplete => WsClientError::Protocol("incomplete".into()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SupervisorEvent {
    Registered { server_time_seq: u64, clock_healthy: bool },
    HelloAck { server_time_seq: u64, clock_healthy: bool },
    HeartbeatAck { seq: Option<u64>, server_time_seq: u64, clock_healthy: bool },
    Pong(Vec<u8>),
    Generic(Json),
}

pub struct WsSupervisorSession<T: ByteTransport> {
    transport: T,
    decoder: WsDecoder,
    pub trust: TrustState,
    roots: RootKeyStore,
    device_id: String,
    pub heartbeat_seq: u64,
    pub pings_sent: u64,
    pub pongs_sent: u64,
    pub pongs_received: u64,
    closed: bool,
}

fn random_bytes_or_err(n: usize) -> Result<Vec<u8>, WsClientError> {
    crate::pipe::random_bytes(n).map_err(WsClientError::Transport)
}

impl<T: ByteTransport> WsSupervisorSession<T> {
    pub fn connect(
        transport: T,
        host: &str,
        path: &str,
        bearer: Option<&str>,
        device_id: &str,
        roots: RootKeyStore,
    ) -> Result<Self, WsClientError> {
        let key_bytes = random_bytes_or_err(16)?;
        let key = base64_standard_encode(&key_bytes);
        Self::connect_owned_with_key(transport, host, path, bearer, device_id, roots, &key)
    }

    /// Testable variant with caller-provided handshake key.
    pub fn connect_owned_with_key(
        mut transport: T,
        host: &str,
        path: &str,
        bearer: Option<&str>,
        device_id: &str,
        roots: RootKeyStore,
        key_b64: &str,
    ) -> Result<Self, WsClientError> {
        let req = build_client_handshake(host, path, key_b64, bearer);
        transport.write_all(req.as_bytes()).map_err(WsClientError::Transport)?;
        let mut raw = Vec::new();
        let mut tmp = [0u8; 4096];
        let head_end = loop {
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
            if raw.len() > 16 * 1024 {
                return Err(WsClientError::Protocol("handshake response too large".into()));
            }
            let n = transport.read_some(&mut tmp).map_err(WsClientError::Transport)?;
            if n == 0 {
                return Err(WsClientError::Closed);
            }
            raw.extend_from_slice(&tmp[..n]);
        };
        validate_server_handshake(&raw[..head_end], key_b64)?;
        let leftover = &raw[head_end..];
        let mut decoder = WsDecoder::new(false);
        if !leftover.is_empty() {
            decoder.push(leftover);
        }
        Ok(Self {
            transport,
            decoder,
            trust: TrustState::new(),
            roots,
            device_id: device_id.to_string(),
            heartbeat_seq: 0,
            pings_sent: 0,
            pongs_sent: 0,
            pongs_received: 0,
            closed: false,
        })
    }

    fn next_mask(&self) -> Result<[u8; 4], WsClientError> {
        let b = random_bytes_or_err(4)?;
        Ok([b[0], b[1], b[2], b[3]])
    }

    pub fn send_text(&mut self, text: &str) -> Result<(), WsClientError> {
        let mask = self.next_mask()?;
        let bytes = encode_client_frame(true, OP_TEXT, text.as_bytes(), mask)?;
        self.transport.write_all(&bytes).map_err(WsClientError::Transport)
    }

    pub fn send_json(&mut self, v: &Json) -> Result<(), WsClientError> {
        self.send_text(&encode_compact(v))
    }

    pub fn send_hello(&mut self, conn_id: u64) -> Result<(), WsClientError> {
        let hello = Json::Object(vec![
            ("type".into(), Json::Str("device_hello".into())),
            ("v".into(), Json::Int(1)),
            ("device_id".into(), Json::Str(self.device_id.clone())),
            ("conn_id".into(), Json::Int(conn_id as i64)),
        ]);
        self.send_json(&hello)
    }

    pub fn send_heartbeat(&mut self) -> Result<u64, WsClientError> {
        self.heartbeat_seq += 1;
        let seq = self.heartbeat_seq;
        let hb = Json::Object(vec![
            ("type".into(), Json::Str("heartbeat".into())),
            ("v".into(), Json::Int(1)),
            ("seq".into(), Json::Int(seq as i64)),
            ("device_id".into(), Json::Str(self.device_id.clone())),
        ]);
        self.send_json(&hb)?;
        Ok(seq)
    }

    pub fn send_ws_ping(&mut self, payload: &[u8]) -> Result<(), WsClientError> {
        if payload.len() > 125 {
            return Err(WsClientError::Protocol("ping payload too large".into()));
        }
        let mask = self.next_mask()?;
        let bytes = encode_client_frame(true, OP_PING, payload, mask)?;
        self.transport.write_all(&bytes).map_err(WsClientError::Transport)?;
        self.pings_sent += 1;
        Ok(())
    }

    fn send_pong(&mut self, payload: &[u8]) -> Result<(), WsClientError> {
        let mask = self.next_mask()?;
        let bytes = encode_client_frame(true, OP_PONG, payload, mask)?;
        self.transport.write_all(&bytes).map_err(WsClientError::Transport)?;
        self.pongs_sent += 1;
        Ok(())
    }

    pub fn send_close(&mut self, code: u16, reason: &str) -> Result<(), WsClientError> {
        let mut payload = code.to_be_bytes().to_vec();
        payload.extend_from_slice(reason.as_bytes());
        let mask = self.next_mask()?;
        let bytes = encode_client_frame(true, OP_CLOSE, &payload, mask)?;
        self.transport.write_all(&bytes).map_err(WsClientError::Transport)?;
        self.closed = true;
        Ok(())
    }

    pub fn is_clock_healthy(&self, now_utc_ms: i64) -> bool {
        self.trust.is_healthy(now_utc_ms)
    }

    /// Receive one application/heartbeat event, auto-replying to WS PING and verifying
    /// every `server_time_attestation` with the root key store.
    pub fn recv_event(&mut self, now_utc_ms: i64) -> Result<SupervisorEvent, WsClientError> {
        if self.closed {
            return Err(WsClientError::Closed);
        }
        loop {
            // Prefer already buffered frames; otherwise read more bytes from transport.
            let event = match self.decoder.next_event()? {
                Some(e) => e,
                None => {
                    let mut buf = [0u8; 4096];
                    let n = self.transport.read_some(&mut buf).map_err(WsClientError::Transport)?;
                    if n == 0 {
                        self.closed = true;
                        return Err(WsClientError::Closed);
                    }
                    self.decoder.push(&buf[..n]);
                    continue;
                }
            };
            match event {
                WsEvent::Ping(data) => {
                    self.send_pong(&data)?;
                    continue;
                }
                WsEvent::Pong(data) => {
                    self.pongs_received += 1;
                    return Ok(SupervisorEvent::Pong(data));
                }
                WsEvent::Close(code, reason) => {
                    self.closed = true;
                    return match code {
                        Some(c) if c != 1000 && c != 1001 => {
                            Err(WsClientError::ServerClosed { code: c, reason })
                        }
                        _ => Err(WsClientError::Closed),
                    };
                }
                WsEvent::Binary(_) => {
                    return Err(WsClientError::Protocol("binary frame not allowed for supervisor".into()));
                }
                WsEvent::Text(text) => {
                    let frame = parse(&text).map_err(|e| WsClientError::Protocol(format!("bad json: {e}")))?;
                    let typ = frame
                        .get("type")
                        .and_then(Json::as_str)
                        .ok_or_else(|| WsClientError::Protocol("missing frame type".into()))?;
                    // Only signed attestation is accepted; plaintext server_time is ignored
                    // (never updates TrustState).
                    if let Some(att) = extract_attestation(&frame) {
                        self.trust
                            .apply_server_time_attestation(att, &self.device_id, &self.roots, now_utc_ms)
                            .map_err(WsClientError::ServerTime)?;
                    }
                    let healthy = self.trust.is_healthy(now_utc_ms);
                    let seq = self.trust.last_server_time_seq();
                    return match typ {
                        "registered" => Ok(SupervisorEvent::Registered { server_time_seq: seq, clock_healthy: healthy }),
                        "hello_ack" => Ok(SupervisorEvent::HelloAck { server_time_seq: seq, clock_healthy: healthy }),
                        "heartbeat_ack" => Ok(SupervisorEvent::HeartbeatAck {
                            seq: frame.get("seq").and_then(Json::as_u64),
                            server_time_seq: seq,
                            clock_healthy: healthy,
                        }),
                        _ => Ok(SupervisorEvent::Generic(frame)),
                    };
                }
            }
        }
    }
}

/// Local loopback mock WS server handshake helper for tests (no production use).
#[cfg(test)]
pub(crate) mod test_server {
    use super::*;
    use crate::ws_codec::{encode_server_frame, expected_accept};
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};

    pub fn accept_and_handshake(listener: &TcpListener) -> TcpStream {
        let (mut stream, _) = listener.accept().unwrap();
        let mut head = Vec::new();
        let mut b = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            let n = stream.read(&mut b).unwrap();
            assert_eq!(n, 1);
            head.push(b[0]);
        }
        let text = String::from_utf8(head).unwrap();
        let key = text
            .lines()
            .find_map(|l| l.strip_prefix("Sec-WebSocket-Key: "))
            .unwrap()
            .trim()
            .to_string();
        let accept = expected_accept(&key).unwrap();
        let resp = format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
        );
        stream.write_all(resp.as_bytes()).unwrap();
        stream
    }

    pub fn read_client_event(stream: &mut TcpStream, dec: &mut WsDecoder) -> WsEvent {
        let mut buf = [0u8; 4096];
        loop {
            if let Some(ev) = dec.next_event().unwrap() {
                return ev;
            }
            let n = stream.read(&mut buf).unwrap();
            assert!(n > 0, "client closed unexpectedly");
            dec.push(&buf[..n]);
        }
    }

    pub fn send_server_event(stream: &mut TcpStream, ev: &WsEvent) {
        let bytes = match ev {
            WsEvent::Text(s) => encode_server_frame(true, OP_TEXT, s.as_bytes()).unwrap(),
            WsEvent::Ping(d) => encode_server_frame(true, OP_PING, d).unwrap(),
            WsEvent::Pong(d) => encode_server_frame(true, OP_PONG, d).unwrap(),
            WsEvent::Close(code, reason) => {
                let mut p = code.unwrap_or(1000).to_be_bytes().to_vec();
                p.extend_from_slice(reason.as_bytes());
                encode_server_frame(true, OP_CLOSE, &p).unwrap()
            }
            _ => panic!("unsupported test server event"),
        };
        stream.write_all(&bytes).unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::test_server::*;
    use super::*;
    use crate::crypto::b64url_encode;
    use crate::server_time::{RootKey, RootKeyStatus};
    use crate::ws_codec::{encode_server_frame, expected_accept};
    use crate::transport::{MemoryTransport, TcpTransport};
    use std::net::TcpListener;
    use std::thread;

    const ROOT1_PUB: &str = "03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8";
    const ENV_SEQ1: &str = r#"{"payload":"eyJkZXZpY2VfaWQiOiJkZXZfZGVtb18wMDEiLCJpc3N1ZWRfYXQiOjE3OTc2NTAwMDAsInJvb3Rfa2lkIjoicm9vdF8yMDI2XzAxIiwic2VydmVyX3RpbWVfbXMiOjE3OTc2NTAwMDAxMjMsInNlcnZlcl90aW1lX3NlcSI6MSwidHlwZSI6InNlcnZlcl90aW1lIiwidiI6MX0","root_kid":"root_2026_01","signature":"jpDeDoijjuQ_tlmKO3HopA79P-ZLTDStTgG9ToY_FZRsK-9L9At0RJmbZJTjKn9HPUZcDvXxMcOBKpnjOFymCQ"}"#;
    const ENV_SEQ2: &str = r#"{"payload":"eyJkZXZpY2VfaWQiOiJkZXZfZGVtb18wMDEiLCJpc3N1ZWRfYXQiOjE3OTc2NTAwMDUsInJvb3Rfa2lkIjoicm9vdF8yMDI2XzAxIiwic2VydmVyX3RpbWVfbXMiOjE3OTc2NTAwMDUxMjMsInNlcnZlcl90aW1lX3NlcSI6MiwidHlwZSI6InNlcnZlcl90aW1lIiwidiI6MX0","root_kid":"root_2026_01","signature":"-tmcy8DS10CWBin48M-bjPkDXG3v8TzYatzl41-rA35427i3_1yJ6ejc4Wth8PpXbvUlLwCNgW-x9uyRJTC3Dw"}"#;

    fn roots() -> RootKeyStore {
        RootKeyStore {
            keys: vec![RootKey {
                root_kid: "root_2026_01".into(),
                public_key: {
                    let v: Vec<u8> = (0..ROOT1_PUB.len()).step_by(2).map(|i| u8::from_str_radix(&ROOT1_PUB[i..i + 2], 16).unwrap()).collect();
                    v.try_into().unwrap()
                },
                status: RootKeyStatus::Active,
                not_before_ms: 1_797_000_000_000,
                not_after_ms: 1_800_000_000_000,
                rotation_seq: 0,
            }],
        }
    }

    fn registered_frame(env: &str) -> String {
        format!("{{\"type\":\"registered\",\"v\":1,\"server_time\":1,\"server_time_attestation\":{env}}}")
    }

    fn heartbeat_ack(seq: u64, env: &str) -> String {
        format!("{{\"type\":\"heartbeat_ack\",\"v\":1,\"seq\":{seq},\"server_time_attestation\":{env}}}")
    }

    #[test]
    fn loopback_ws_handshake_heartbeat_attestation_replay_and_ping_pong() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let server = thread::spawn(move || {
            let mut stream = accept_and_handshake(&listener);
            let mut dec = WsDecoder::new(true);
            // hello
            match read_client_event(&mut stream, &mut dec) {
                WsEvent::Text(t) => assert!(t.contains("\"device_hello\""), "{t}"),
                other => panic!("expected hello, got {other:?}"),
            }
            send_server_event(&mut stream, &WsEvent::Text(registered_frame(ENV_SEQ1)));
            match read_client_event(&mut stream, &mut dec) {
                WsEvent::Text(t) => assert!(t.contains("\"heartbeat\"") && t.contains("\"seq\":1"), "{t}"),
                other => panic!("expected heartbeat, got {other:?}"),
            }
            // Replay seq1 attestation then fresh seq2.
            send_server_event(&mut stream, &WsEvent::Text(heartbeat_ack(1, ENV_SEQ1)));
            send_server_event(&mut stream, &WsEvent::Text(heartbeat_ack(2, ENV_SEQ2)));
            // Server ping, expect client pong.
            send_server_event(&mut stream, &WsEvent::Ping(b"srv-ping".to_vec()));
            match read_client_event(&mut stream, &mut dec) {
                WsEvent::Pong(d) => assert_eq!(d, b"srv-ping"),
                other => panic!("expected pong, got {other:?}"),
            }
            send_server_event(&mut stream, &WsEvent::Close(Some(1000), "bye".into()));
        });

        let t = TcpTransport::connect(&addr).unwrap();
        let mut s = WsSupervisorSession::connect(
            t,
            &addr,
            "/ws/supervisor",
            Some("device-token"),
            "dev_demo_001",
            roots(),
        )
        .unwrap();
        let rx = 1_797_650_000_123i64;
        s.send_hello(1).unwrap();
        assert_eq!(
            s.recv_event(rx).unwrap(),
            SupervisorEvent::Registered { server_time_seq: 1, clock_healthy: true }
        );
        assert_eq!(s.trust.clock().unwrap().clock_skew_ms, 0);
        s.send_heartbeat().unwrap();
        // Replayed seq1: rejected server_time_replayed, clock state unchanged.
        assert_eq!(s.recv_event(rx + 1_000), Err(WsClientError::ServerTime(ServerTimeError::Replayed)));
        assert_eq!(s.trust.last_server_time_seq(), 1);
        // Fresh seq2 accepted (local clock aligned to seq2 time).
        let rx2 = 1_797_650_005_123i64;
        assert_eq!(
            s.recv_event(rx2).unwrap(),
            SupervisorEvent::HeartbeatAck { seq: Some(2), server_time_seq: 2, clock_healthy: true }
        );
        assert_eq!(s.trust.last_server_time_seq(), 2);
        // Client auto-replies PONG to server PING; next frame is server CLOSE.
        assert_eq!(s.recv_event(rx2 + 100), Err(WsClientError::Closed));
        assert_eq!(s.pongs_sent, 1);
        server.join().unwrap();
    }

    #[test]
    fn tampered_attestation_fails_closed_and_plaintext_time_is_not_a_source() {
        let key = base64_standard_encode(&[9u8; 16]);
        let accept = expected_accept(&key).unwrap();
        let tampered_payload = {
            let canonical = r#"{"device_id":"dev_demo_001","issued_at":1797650030,"root_kid":"root_2026_01","server_time_ms":1797650030123,"server_time_seq":1,"type":"server_time","v":1}"#;
            b64url_encode(canonical.as_bytes())
        };
        let env = format!(
            "{{\"payload\":\"{tampered_payload}\",\"root_kid\":\"root_2026_01\",\"signature\":\"jpDeDoijjuQ_tlmKO3HopA79P-ZLTDStTgG9ToY_FZRsK-9L9At0RJmbZJTjKn9HPUZcDvXxMcOBKpnjOFymCQ\"}}"
        );
        let resp = format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n");
        let mut inbound = resp.into_bytes();
        let mut t = MemoryTransport::default();
        t.inbound.push_back(inbound.clone());
        // Connect consumes only handshake bytes.
        let mut s = WsSupervisorSession::connect_owned_with_key(
            t,
            "127.0.0.1:1",
            "/ws",
            None,
            "dev_demo_001",
            roots(),
            &key,
        )
        .unwrap();
        // Inject a registered frame with tampered payload which was not re-signed.
        inbound.clear();
        let frame = encode_server_frame(true, OP_TEXT, registered_frame(&env).as_bytes()).unwrap();
        s.decoder.push(&frame);
        let now = 1_797_650_000_123i64;
        assert_eq!(s.recv_event(now), Err(WsClientError::ServerTime(ServerTimeError::Invalid)));
        assert_eq!(s.trust.last_server_time_seq(), 0, "state unchanged on invalid attestation");
        assert!(!s.is_clock_healthy(now));
        // Plaintext server_time only (no attestation) must not update clock.
        let plain = encode_server_frame(
            true,
            OP_TEXT,
            b"{\"type\":\"registered\",\"v\":1,\"server_time\":1797650000123}",
        )
        .unwrap();
        s.decoder.push(&plain);
        let ev = s.recv_event(now).unwrap();
        assert_eq!(ev, SupervisorEvent::Registered { server_time_seq: 0, clock_healthy: false });
        assert!(!s.is_clock_healthy(now));
    }

    #[test]
    fn reconnect_after_close_uses_backoff_and_persists_server_time_seq() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let server = thread::spawn(move || {
            // Connection 1: register + close.
            {
                let mut stream = accept_and_handshake(&listener);
                let mut dec = WsDecoder::new(true);
                let _ = read_client_event(&mut stream, &mut dec);
                send_server_event(&mut stream, &WsEvent::Text(registered_frame(ENV_SEQ1)));
                send_server_event(&mut stream, &WsEvent::Close(Some(1000), "tcp restart".into()));
            }
            // Connection 2: replay seq1 (must reject), then seq2 accepted.
            {
                let mut stream = accept_and_handshake(&listener);
                let mut dec = WsDecoder::new(true);
                match read_client_event(&mut stream, &mut dec) {
                    WsEvent::Text(t) => assert!(t.contains("\"device_hello\"")),
                    other => panic!("expected hello, got {other:?}"),
                }
                send_server_event(&mut stream, &WsEvent::Text(heartbeat_ack(1, ENV_SEQ1)));
                send_server_event(&mut stream, &WsEvent::Text(heartbeat_ack(2, ENV_SEQ2)));
                // Keep connection open briefly until client reads both.
                thread::sleep(std::time::Duration::from_millis(100));
            }
        });

        let rx = 1_797_650_000_123i64;
        let mut sup = crate::supervisor::SupervisorClient::new();
        let c1 = sup.start(rx);
        assert!(sup.on_open(c1.conn_id));
        let t1 = TcpTransport::connect(&addr).unwrap();
        let mut s1 = WsSupervisorSession::connect(t1, &addr, "/ws", None, "dev_demo_001", roots()).unwrap();
        s1.send_hello(c1.conn_id).unwrap();
        assert!(matches!(s1.recv_event(rx).unwrap(), SupervisorEvent::Registered { server_time_seq: 1, .. }));
        assert!(sup.on_registered(c1.conn_id));
        // Server sends close; client sees Closed and schedules reconnect in 2s.
        assert_eq!(s1.recv_event(rx + 100), Err(WsClientError::Closed));
        match sup.on_close(c1.conn_id, rx + 100) {
            crate::supervisor::CloseOutcome::ReconnectScheduled { attempt: 1, next_retry_at_ms } => {
                assert_eq!(next_retry_at_ms, rx + 100 + 2_000);
            }
            other => panic!("unexpected close outcome {other:?}"),
        }
        assert!(sup.tick(rx + 2_099).is_none());
        let c2 = sup.tick(rx + 2_100).expect("reconnect due after 2s");
        assert!(sup.on_open(c2.conn_id));
        let t2 = TcpTransport::connect(&addr).unwrap();
        let mut s2 = WsSupervisorSession::connect(t2, &addr, "/ws", None, "dev_demo_001", roots()).unwrap();
        // Persist trust across reconnect from session 1.
        s2.trust = s1.trust.clone();
        s2.send_hello(c2.conn_id).unwrap();
        // Replayed seq1 on new connection rejected; seq2 then accepted.
        let rx2 = rx + 2_100;
        assert_eq!(s2.recv_event(rx2), Err(WsClientError::ServerTime(ServerTimeError::Replayed)));
        assert_eq!(s2.trust.last_server_time_seq(), 1);
        // seq2 timestamp is 1797650005123; local rx2 is ~1797650002223 => skew ~2.9s healthy.
        assert!(matches!(s2.recv_event(rx2).unwrap(), SupervisorEvent::HeartbeatAck { server_time_seq: 2, clock_healthy: true, .. }));
        assert!(sup.on_registered(c2.conn_id));
        server.join().unwrap();
    }

    #[test]
    fn server_close_4403_is_reported_with_code_and_supervisor_stops_immediately() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let server = thread::spawn(move || {
            let mut stream = accept_and_handshake(&listener);
            let mut dec = WsDecoder::new(true);
            let _ = read_client_event(&mut stream, &mut dec);
            send_server_event(&mut stream, &WsEvent::Text(registered_frame(ENV_SEQ1)));
            send_server_event(&mut stream, &WsEvent::Close(Some(4403), "device revoked".into()));
        });
        let rx = 1_797_650_000_123i64;
        let mut sup = crate::supervisor::SupervisorClient::new();
        let c = sup.start(rx);
        assert!(sup.on_open(c.conn_id));
        let t = TcpTransport::connect(&addr).unwrap();
        let mut s = WsSupervisorSession::connect(t, &addr, "/ws", None, "dev_demo_001", roots()).unwrap();
        s.send_hello(c.conn_id).unwrap();
        assert!(matches!(s.recv_event(rx).unwrap(), SupervisorEvent::Registered { .. }));
        assert_eq!(
            s.recv_event(rx + 10),
            Err(WsClientError::ServerClosed { code: 4403, reason: "device revoked".into() })
        );
        assert_eq!(s.recv_event(rx + 11), Err(WsClientError::Closed));
        assert_eq!(
            sup.on_close_with_code(c.conn_id, rx + 10, Some(4403)),
            crate::supervisor::CloseOutcome::StoppedImmediate { code: 4403 }
        );
        assert_eq!(
            sup.phase(),
            &crate::supervisor::SupervisorPhase::StoppedForbidden { code: 4403 }
        );
        assert!(sup.tick(rx + 600_000).is_none(), "no reconnect after 4403");
        server.join().unwrap();
    }
}