//! Byte-stream transport abstraction for the Supervisor WebSocket client.
//!
//! WP3: production `wss://` is provided by `tls_transport::TlsTransport` (native-tls /
//! Windows SChannel, certificate + hostname verification always on). This module keeps
//! `ByteTransport`, loopback-only `TcpTransport` (`ws://127.0.0.1`) and `MemoryTransport`.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

pub trait ByteTransport {
    fn write_all(&mut self, data: &[u8]) -> Result<(), String>;
    /// Read at least 1 byte; return Ok(0) on clean EOF.
    fn read_some(&mut self, buf: &mut [u8]) -> Result<usize, String>;
}

#[derive(Debug)]
pub struct TcpTransport {
    stream: TcpStream,
}

impl TcpTransport {
    pub fn connect(host_port: &str) -> Result<Self, String> {
        let stream = TcpStream::connect(host_port).map_err(|e| format!("tcp connect failed: {e}"))?;
        let _ = stream.set_nodelay(true);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
        Ok(Self { stream })
    }
}

impl ByteTransport for TcpTransport {
    fn write_all(&mut self, data: &[u8]) -> Result<(), String> {
        self.stream.write_all(data).map_err(|e| format!("tcp write failed: {e}"))
    }
    fn read_some(&mut self, buf: &mut [u8]) -> Result<usize, String> {
        self.stream.read(buf).map_err(|e| format!("tcp read failed: {e}"))
    }
}

/// In-memory transport for deterministic codec/session tests (no OS sockets).
#[derive(Debug, Default)]
pub struct MemoryTransport {
    pub inbound: std::collections::VecDeque<Vec<u8>>,
    pub outbound: Vec<u8>,
    pub closed: bool,
}

impl ByteTransport for MemoryTransport {
    fn write_all(&mut self, data: &[u8]) -> Result<(), String> {
        self.outbound.extend_from_slice(data);
        Ok(())
    }
    fn read_some(&mut self, buf: &mut [u8]) -> Result<usize, String> {
        if let Some(front) = self.inbound.front_mut() {
            let n = front.len().min(buf.len());
            buf[..n].copy_from_slice(&front[..n]);
            front.drain(..n);
            if front.is_empty() {
                self.inbound.pop_front();
            }
            return Ok(n);
        }
        if self.closed {
            return Ok(0);
        }
        Err("would block".into())
    }
}