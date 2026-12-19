//! RFC 6455 WebSocket handshake + frame codec (no external dependency in offline cache).
//!
//! Transport/TLS are abstracted in `transport.rs`; this module only encodes/decodes the
//! wire protocol. Client frames are always masked, server frames must be unmasked, and
//! extension RSV bits are rejected because no extensions are negotiated.

use crate::crypto::{b64url_decode, sha1_bytes};

pub const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
pub const MAX_MESSAGE_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsError {
    Protocol(String),
    Incomplete,
}

impl WsError {
    fn p(msg: &str) -> Self {
        WsError::Protocol(msg.to_string())
    }
}

pub fn base64_standard_encode(data: &[u8]) -> String {
    // RFC 4648 standard alphabet with '=' padding (for HTTP Sec-WebSocket-*).
    let enc = crate::crypto::b64url_encode(data).replace('-', "+").replace('_', "/");
    let mut s = enc;
    while s.len() % 4 != 0 {
        s.push('=');
    }
    s
}

pub fn base64_standard_decode(s: &str) -> Result<Vec<u8>, WsError> {
    let trimmed = s.trim().trim_end_matches('=');
    let mapped = trimmed.replace('+', "-").replace('/', "_");
    b64url_decode(&mapped).map_err(|_| WsError::p("bad base64"))
}

pub fn expected_accept(key_b64: &str) -> Result<String, WsError> {
    let key = base64_standard_decode(key_b64)?;
    if key.len() != 16 {
        return Err(WsError::p("Sec-WebSocket-Key must decode to 16 bytes"));
    }
    let mut input = Vec::with_capacity(24 + WS_GUID.len());
    input.extend_from_slice(key_b64.trim().as_bytes());
    input.extend_from_slice(WS_GUID.as_bytes());
    let digest = sha1_bytes(&input).ok_or_else(|| WsError::p("sha1 unavailable"))?;
    Ok(base64_standard_encode(&digest))
}

pub fn build_client_handshake(host: &str, path: &str, key_b64: &str, bearer: Option<&str>) -> String {
    let mut s = format!(
        "GET {path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key_b64}\r\nSec-WebSocket-Version: 13\r\n"
    );
    if let Some(t) = bearer {
        s.push_str(&format!("Authorization: Bearer {t}\r\n"));
    }
    s.push_str("\r\n");
    s
}

pub fn validate_server_handshake(response_head: &[u8], key_b64: &str) -> Result<(), WsError> {
    let text = std::str::from_utf8(response_head).map_err(|_| WsError::p("handshake not utf8"))?;
    let mut lines = text.split("\r\n");
    let status = lines.next().ok_or_else(|| WsError::p("empty handshake"))?;
    if !status.starts_with("HTTP/1.1 101 ") && !status.starts_with("HTTP/1.1 101\r\n") && status.trim_end() != "HTTP/1.1 101" && !status.starts_with("HTTP/1.1 101") {
        return Err(WsError::p("expected 101 switching protocols"));
    }
    let mut upgrade = None;
    let mut connection = None;
    let mut accept = None;
    let mut extensions = None;
    for line in lines {
        if line.is_empty() {
            break;
        }
        let (k, v) = line.split_once(':').ok_or_else(|| WsError::p("malformed header"))?;
        let k = k.trim().to_ascii_lowercase();
        let v = v.trim();
        match k.as_str() {
            "upgrade" => upgrade = Some(v.to_ascii_lowercase()),
            "connection" => connection = Some(v.to_ascii_lowercase()),
            "sec-websocket-accept" => accept = Some(v.to_string()),
            "sec-websocket-extensions" => extensions = Some(v.to_string()),
            _ => {}
        }
    }
    if upgrade.as_deref() != Some("websocket") {
        return Err(WsError::p("missing upgrade: websocket"));
    }
    if !connection.unwrap_or_default().split(',').any(|x| x.trim() == "upgrade") {
        return Err(WsError::p("missing connection: upgrade"));
    }
    let exp = expected_accept(key_b64)?;
    if accept.as_deref() != Some(exp.as_str()) {
        return Err(WsError::p("bad Sec-WebSocket-Accept"));
    }
    if extensions.is_some() {
        return Err(WsError::p("unexpected extensions negotiated"));
    }
    Ok(())
}

pub const OP_CONT: u8 = 0x0;
pub const OP_TEXT: u8 = 0x1;
pub const OP_BINARY: u8 = 0x2;
pub const OP_CLOSE: u8 = 0x8;
pub const OP_PING: u8 = 0x9;
pub const OP_PONG: u8 = 0xA;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub fin: bool,
    pub opcode: u8,
    pub payload: Vec<u8>,
}

fn encode_frame(fin: bool, opcode: u8, payload: &[u8], mask: Option<[u8; 4]>) -> Result<Vec<u8>, WsError> {
    if opcode >= 0x8 {
        if !fin || payload.len() > 125 {
            return Err(WsError::p("control frame must be fin and <=125 bytes"));
        }
        if !matches!(opcode, OP_CLOSE | OP_PING | OP_PONG) {
            return Err(WsError::p("reserved control opcode"));
        }
    } else if !matches!(opcode, OP_CONT | OP_TEXT | OP_BINARY) {
        return Err(WsError::p("reserved data opcode"));
    }
    let mut out = Vec::with_capacity(payload.len() + 14);
    out.push((if fin { 0x80 } else { 0 }) | opcode);
    let mask_bit = if mask.is_some() { 0x80 } else { 0 };
    let len = payload.len();
    if len < 126 {
        out.push(mask_bit | len as u8);
    } else if len <= 0xFFFF {
        out.push(mask_bit | 126);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(mask_bit | 127);
        out.extend_from_slice(&(len as u64).to_be_bytes());
    }
    if let Some(m) = mask {
        out.extend_from_slice(&m);
        out.extend(payload.iter().enumerate().map(|(i, b)| b ^ m[i % 4]));
    } else {
        out.extend_from_slice(payload);
    }
    Ok(out)
}

/// Client→server frames MUST be masked.
pub fn encode_client_frame(fin: bool, opcode: u8, payload: &[u8], mask: [u8; 4]) -> Result<Vec<u8>, WsError> {
    encode_frame(fin, opcode, payload, Some(mask))
}

/// Server→client frames MUST NOT be masked (used by the local loopback mock server).
pub fn encode_server_frame(fin: bool, opcode: u8, payload: &[u8]) -> Result<Vec<u8>, WsError> {
    encode_frame(fin, opcode, payload, None)
}

/// Decode one frame from the head of `buf`. Returns `Ok(None)` if incomplete.
pub fn decode_frame(buf: &[u8], expect_masked: bool) -> Result<Option<(Frame, usize)>, WsError> {
    if buf.len() < 2 {
        return Ok(None);
    }
    let b0 = buf[0];
    let b1 = buf[1];
    if b0 & 0x70 != 0 {
        return Err(WsError::p("RSV bits set without negotiated extension"));
    }
    let fin = b0 & 0x80 != 0;
    let opcode = b0 & 0x0F;
    if !matches!(opcode, OP_CONT | OP_TEXT | OP_BINARY | OP_CLOSE | OP_PING | OP_PONG) {
        return Err(WsError::p("unknown opcode"));
    }
    let masked = b1 & 0x80 != 0;
    if masked != expect_masked {
        return Err(WsError::p(if expect_masked {
            "client frame must be masked"
        } else {
            "server frame must not be masked"
        }));
    }
    let len7 = (b1 & 0x7F) as usize;
    let mut idx = 2usize;
    let payload_len: usize = match len7 {
        126 => {
            if buf.len() < idx + 2 {
                return Ok(None);
            }
            let n = u16::from_be_bytes([buf[idx], buf[idx + 1]]) as usize;
            idx += 2;
            if n < 126 {
                return Err(WsError::p("non-minimal 16-bit length"));
            }
            n
        }
        127 => {
            if buf.len() < idx + 8 {
                return Ok(None);
            }
            let mut a = [0u8; 8];
            a.copy_from_slice(&buf[idx..idx + 8]);
            idx += 8;
            let n = u64::from_be_bytes(a);
            if n & (1u64 << 63) != 0 {
                return Err(WsError::p("64-bit length high bit set"));
            }
            if n <= 0xFFFF {
                return Err(WsError::p("non-minimal 64-bit length"));
            }
            n as usize
        }
        n => n,
    };
    if opcode >= 0x8 && (!fin || payload_len > 125) {
        return Err(WsError::p("invalid control frame"));
    }
    let mask_key = if masked {
        if buf.len() < idx + 4 {
            return Ok(None);
        }
        let m = [buf[idx], buf[idx + 1], buf[idx + 2], buf[idx + 3]];
        idx += 4;
        Some(m)
    } else {
        None
    };
    if buf.len() < idx + payload_len {
        return Ok(None);
    }
    let mut payload = buf[idx..idx + payload_len].to_vec();
    if let Some(m) = mask_key {
        for (i, b) in payload.iter_mut().enumerate() {
            *b ^= m[i % 4];
        }
    }
    Ok(Some((Frame { fin, opcode, payload }, idx + payload_len)))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsEvent {
    Text(String),
    Binary(Vec<u8>),
    Ping(Vec<u8>),
    Pong(Vec<u8>),
    Close(Option<u16>, String),
}

/// Incremental decoder with fragmentation + interleaved control frame handling.
pub struct WsDecoder {
    expect_masked: bool,
    buf: Vec<u8>,
    fragmented_opcode: Option<u8>,
    fragmented: Vec<u8>,
    max_message: usize,
}

impl WsDecoder {
    pub fn new(expect_masked: bool) -> Self {
        Self { expect_masked, buf: Vec::new(), fragmented_opcode: None, fragmented: Vec::new(), max_message: MAX_MESSAGE_BYTES }
    }

    pub fn push(&mut self, data: &[u8]) {
        self.buf.extend_from_slice(data);
    }

    pub fn next_event(&mut self) -> Result<Option<WsEvent>, WsError> {
        loop {
            let decoded = decode_frame(&self.buf, self.expect_masked)?;
            let (frame, consumed) = match decoded {
                Some(x) => x,
                None => return Ok(None),
            };
            self.buf.drain(..consumed);
            match frame.opcode {
                OP_PING => return Ok(Some(WsEvent::Ping(frame.payload))),
                OP_PONG => return Ok(Some(WsEvent::Pong(frame.payload))),
                OP_CLOSE => {
                    if frame.payload.len() == 1 {
                        return Err(WsError::p("close payload of 1 byte"));
                    }
                    if frame.payload.len() >= 2 {
                        let code = u16::from_be_bytes([frame.payload[0], frame.payload[1]]);
                        if !valid_close_code(code) {
                            return Err(WsError::p("invalid close code"));
                        }
                        let reason = String::from_utf8(frame.payload[2..].to_vec())
                            .map_err(|_| WsError::p("close reason not utf8"))?;
                        if reason.len() > 123 {
                            return Err(WsError::p("close reason too long"));
                        }
                        return Ok(Some(WsEvent::Close(Some(code), reason)));
                    }
                    return Ok(Some(WsEvent::Close(None, String::new())));
                }
                OP_TEXT | OP_BINARY => {
                    if self.fragmented_opcode.is_some() {
                        return Err(WsError::p("new data frame during fragmented message"));
                    }
                    if frame.fin {
                        return self.finish_data(frame.opcode, frame.payload).map(Some);
                    }
                    if frame.payload.len() > self.max_message {
                        return Err(WsError::p("message too large"));
                    }
                    self.fragmented_opcode = Some(frame.opcode);
                    self.fragmented = frame.payload;
                }
                OP_CONT => {
                    let start = self.fragmented_opcode.ok_or_else(|| WsError::p("continuation without start"))?;
                    if self.fragmented.len() + frame.payload.len() > self.max_message {
                        return Err(WsError::p("message too large"));
                    }
                    self.fragmented.extend_from_slice(&frame.payload);
                    if frame.fin {
                        let op = start;
                        let data = std::mem::take(&mut self.fragmented);
                        self.fragmented_opcode = None;
                        return self.finish_data(op, data).map(Some);
                    }
                }
                _ => return Err(WsError::p("unreachable opcode")),
            }
        }
    }

    fn finish_data(&self, opcode: u8, payload: Vec<u8>) -> Result<WsEvent, WsError> {
        if payload.len() > self.max_message {
            return Err(WsError::p("message too large"));
        }
        if opcode == OP_TEXT {
            let s = String::from_utf8(payload).map_err(|_| WsError::p("text frame is not valid utf8"))?;
            Ok(WsEvent::Text(s))
        } else {
            Ok(WsEvent::Binary(payload))
        }
    }
}

fn valid_close_code(code: u16) -> bool {
    matches!(code, 1000..=1003 | 1007..=1014 | 3000..=4999)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc_handshake_accept_vector_and_builder() {
        let key = "dGhlIHNhbXBsZSBub25jZQ==";
        assert_eq!(expected_accept(key).unwrap(), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
        let req = build_client_handshake("127.0.0.1:9001", "/ws/supervisor", key, Some("tok"));
        assert!(req.starts_with("GET /ws/supervisor HTTP/1.1\r\n"));
        assert!(req.contains("Sec-WebSocket-Version: 13\r\n"));
        assert!(req.ends_with("\r\n\r\n"));
        let resp = b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n";
        validate_server_handshake(resp, key).unwrap();
        let bad = String::from_utf8(resp.to_vec()).unwrap().replace("s3pP", "xxxx");
        assert!(validate_server_handshake(bad.as_bytes(), key).is_err());
        let ext = format!("{}\r\n", String::from_utf8(resp.to_vec()).unwrap().replace("\r\n\r\n", "\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n"));
        assert!(validate_server_handshake(ext.as_bytes(), key).is_err());
    }

    #[test]
    fn masked_client_and_unmasked_server_frames_roundtrip_all_lengths() {
        let mask = [0x37, 0xfa, 0x21, 0x3d];
        for len in [0usize, 5, 125, 126, 127, 65535, 65536] {
            let payload: Vec<u8> = (0..len).map(|i| (i % 256) as u8).collect();
            let client_bytes = encode_client_frame(true, OP_BINARY, &payload, mask).unwrap();
            let (f, used) = decode_frame(&client_bytes, true).unwrap().unwrap();
            assert_eq!(used, client_bytes.len());
            assert_eq!(f.payload, payload);
            assert_eq!(f.opcode, OP_BINARY);
            // Decoding a client frame as server (expect unmasked) must fail.
            assert!(decode_frame(&client_bytes, false).is_err());
            let server_bytes = encode_server_frame(true, OP_BINARY, &payload).unwrap();
            let (f2, _) = decode_frame(&server_bytes, false).unwrap().unwrap();
            assert_eq!(f2.payload, payload);
            assert!(decode_frame(&server_bytes, true).is_err());
        }
    }

    #[test]
    fn fragmentation_ping_interleave_and_protocol_rejections() {
        let mask = [1, 2, 3, 4];
        let mut wire = Vec::new();
        wire.extend_from_slice(&encode_client_frame(false, OP_TEXT, b"hel", mask).unwrap());
        wire.extend_from_slice(&encode_client_frame(true, OP_PING, b"p", mask).unwrap());
        wire.extend_from_slice(&encode_client_frame(true, OP_CONT, b"lo", mask).unwrap());
        let mut dec = WsDecoder::new(true);
        dec.push(&wire);
        assert_eq!(dec.next_event().unwrap(), Some(WsEvent::Ping(b"p".to_vec())));
        assert_eq!(dec.next_event().unwrap(), Some(WsEvent::Text("hello".into())));
        assert_eq!(dec.next_event().unwrap(), None);

        // RSV bit set
        let mut bad = encode_client_frame(true, OP_TEXT, b"x", mask).unwrap();
        bad[0] |= 0x40;
        assert!(decode_frame(&bad, true).is_err());
        // fragmented control frame
        let bad_ctrl = [0x09u8, 0x80, 1, 2, 3, 4]; // ping without FIN
        assert!(decode_frame(&bad_ctrl, true).is_err());
        // invalid UTF-8 text
        let mut d = WsDecoder::new(true);
        d.push(&encode_client_frame(true, OP_TEXT, &[0xff, 0xfe], mask).unwrap());
        assert!(d.next_event().is_err());
        // close frame with valid code
        let mut d2 = WsDecoder::new(true);
        d2.push(&encode_client_frame(true, OP_CLOSE, &[0x03, 0xE8], mask).unwrap());
        assert_eq!(d2.next_event().unwrap(), Some(WsEvent::Close(Some(1000), String::new())));
    }
}