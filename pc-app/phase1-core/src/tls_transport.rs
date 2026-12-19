//! Production TLS transport for `wss://` using `native-tls` (Windows SChannel backend).
//!
//! Certificate verification is mandatory: `danger_accept_invalid_certs` /
//! `danger_accept_invalid_hostnames` are NEVER called. Built-in OS roots remain enabled;
//! callers may add private/self-signed test roots via `extra_roots_pem` (added to the trust
//! store, not replacing verification). Hostname verification is performed by SChannel via
//! `TlsConnector::connect(domain, tcp)`.

use crate::transport::ByteTransport;
use native_tls::{Certificate, TlsConnector, TlsStream};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

pub const DEFAULT_TLS_TIMEOUT: Duration = Duration::from_secs(10);

/// Build a TLS connector with mandatory certificate + hostname validation. Extra roots are
/// added for private CA deployments/tests; built-in roots stay enabled.
pub fn build_tls_connector(extra_roots_pem: &[&[u8]]) -> Result<TlsConnector, String> {
    let mut builder = TlsConnector::builder();
    for (i, pem) in extra_roots_pem.iter().enumerate() {
        let cert = Certificate::from_pem(pem)
            .map_err(|e| format!("invalid extra TLS root #{i}: {e}"))?;
        builder.add_root_certificate(cert);
    }
    builder.build().map_err(|e| format!("build TLS connector failed: {e}"))
}

pub struct TlsTransport {
    stream: TlsStream<TcpStream>,
}

impl TlsTransport {
    /// Connect to `addr` (host:port) and perform a TLS handshake for `host` (SNI + hostname
    /// certificate verification). No certificate validation bypass exists in this API.
    pub fn connect(
        host: &str,
        addr: &str,
        timeout: Duration,
        extra_roots_pem: &[&[u8]],
    ) -> Result<Self, String> {
        if host.is_empty() || host.contains('/') || host.contains(' ') {
            return Err("invalid TLS host name".into());
        }
        let mut addrs = addr
            .to_socket_addrs()
            .map_err(|e| format!("resolve {addr} failed: {e}"))?;
        let sock = addrs.next().ok_or_else(|| format!("no address for {addr}"))?;
        let tcp = TcpStream::connect_timeout(&sock, timeout)
            .map_err(|e| format!("tcp connect {addr} failed: {e}"))?;
        let _ = tcp.set_nodelay(true);
        let _ = tcp.set_read_timeout(Some(timeout));
        let _ = tcp.set_write_timeout(Some(timeout));
        Self::connect_stream(host, tcp, extra_roots_pem)
    }

    pub fn connect_stream(
        host: &str,
        tcp: TcpStream,
        extra_roots_pem: &[&[u8]],
    ) -> Result<Self, String> {
        let connector = build_tls_connector(extra_roots_pem)?;
        let stream = connector
            .connect(host, tcp)
            .map_err(|e| format!("TLS handshake/verification failed for host {host}: {e}"))?;
        Ok(Self { stream })
    }
}

impl ByteTransport for TlsTransport {
    fn write_all(&mut self, data: &[u8]) -> Result<(), String> {
        use std::io::Write;
        self.stream.write_all(data).map_err(|e| format!("tls write failed: {e}"))
    }
    fn read_some(&mut self, buf: &mut [u8]) -> Result<usize, String> {
        use std::io::Read;
        self.stream.read(buf).map_err(|e| format!("tls read failed: {e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use native_tls::{Identity, TlsAcceptor};
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    const CA_PEM: &[u8] = include_bytes!("../tests/fixtures/tls/ca.pem");
    const SERVER_P12: &[u8] = include_bytes!("../tests/fixtures/tls/server.p12");
    const P12_PASS: &str = "wp3-test-pass";

    fn spawn_echo_server() -> (String, thread::JoinHandle<Result<(), String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let identity = Identity::from_pkcs12(SERVER_P12, P12_PASS).unwrap();
        let acceptor = TlsAcceptor::builder(identity).build().unwrap();
        let h = thread::spawn(move || {
            let (tcp, _) = listener.accept().map_err(|e| format!("accept: {e}"))?;
            let mut tls = acceptor.accept(tcp).map_err(|e| format!("accept tls: {e}"))?;
            let mut buf = [0u8; 4];
            tls.read_exact(&mut buf).map_err(|e| format!("server read: {e}"))?;
            if &buf != b"ping" {
                return Err("unexpected probe".into());
            }
            tls.write_all(b"pong").map_err(|e| format!("server write: {e}"))?;
            tls.flush().map_err(|e| format!("server flush: {e}"))?;
            Ok(())
        });
        (addr, h)
    }

    #[test]
    fn tls_with_self_signed_ca_and_hostname_verification_succeeds() {
        let (addr, server) = spawn_echo_server();
        let mut t = TlsTransport::connect("localhost", &addr, Duration::from_secs(5), &[CA_PEM])
            .expect("TLS handshake with pinned test CA + localhost SAN must succeed");
        t.write_all(b"ping").unwrap();
        let mut out = [0u8; 4];
        let mut n = 0;
        while n < 4 {
            n += t.read_some(&mut out[n..]).unwrap();
        }
        assert_eq!(&out, b"pong");
        drop(t);
        server.join().unwrap().unwrap();
    }

    #[test]
    fn tls_rejects_untrusted_certificate_when_no_test_ca_is_supplied() {
        let (addr, server) = spawn_echo_server();
        let err = TlsTransport::connect("localhost", &addr, Duration::from_secs(5), &[])
            .err()
            .expect("self-signed CA must not be trusted without explicit root");
        assert!(err.contains("TLS handshake/verification failed"), "{err}");
        let _ = server.join();
    }

    #[test]
    fn tls_rejects_hostname_mismatch() {
        let (addr, server) = spawn_echo_server();
        let err = TlsTransport::connect(
            "wrong.example.invalid",
            &addr,
            Duration::from_secs(5),
            &[CA_PEM],
        )
        .err()
        .expect("hostname mismatch must fail");
        assert!(err.contains("TLS handshake/verification failed"), "{err}");
        let _ = server.join();
    }

    #[test]
    fn tls_rejects_invalid_host_and_bad_extra_root() {
        assert!(TlsTransport::connect("bad host", "127.0.0.1:9", Duration::from_millis(50), &[]).is_err());
        assert!(build_tls_connector(&[b"not a pem"]).is_err());
    }
}