//! 内置 CDP（Chrome DevTools Protocol）客户端。
//!
//! 设计目标：不引入额外 HTTP/WebSocket crate，直接用 std TcpStream 访问本机
//! Chromium 内核浏览器的 localhost 调试端口；只在需要时懒启动 Chrome（找不到则 Edge）。
//! 所有阻塞操作都通过 Tauri 的 spawn_blocking 在后台线程执行，避免卡住 UI 线程。

use serde_json::{json, Value};
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

static RAND_STATE: AtomicU64 = AtomicU64::new(0x9E37_79B9_7F4A_7C15);

struct CdpState {
    port: Option<u16>,
    browser_path: Option<String>,
    child: Option<Child>,
    external: bool,
    active_target: Option<String>,
}

static STATE: OnceLock<Mutex<CdpState>> = OnceLock::new();

fn state() -> &'static Mutex<CdpState> {
    STATE.get_or_init(|| {
        Mutex::new(CdpState {
            port: None,
            browser_path: None,
            child: None,
            external: false,
            active_target: None,
        })
    })
}

fn lock_state() -> std::sync::MutexGuard<'static, CdpState> {
    state().lock().unwrap_or_else(|e| e.into_inner())
}

fn app_data_dir() -> PathBuf {
    if let Ok(appdata) = env::var("APPDATA") {
        if !appdata.trim().is_empty() {
            return PathBuf::from(appdata).join("com.repaceclaw.pcapp");
        }
    }
    env::temp_dir().join("com.repaceclaw.pcapp")
}

fn find_browser() -> Result<String, String> {
    if let Ok(over) = env::var("REPACECLAW_CDP_BROWSER") {
        let over = over.trim();
        if !over.is_empty() {
            if Path::new(over).is_file() {
                return Ok(over.to_string());
            }
            return Err(format!(
                "browser_not_found: REPACECLAW_CDP_BROWSER 指向的文件不存在: {over}"
            ));
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(pf) = env::var("ProgramFiles") {
        candidates.push(PathBuf::from(&pf).join("Google\\Chrome\\Application\\chrome.exe"));
    } else {
        candidates.push(PathBuf::from(
            "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        ));
    }
    if let Ok(pf86) = env::var("ProgramFiles(x86)") {
        candidates.push(PathBuf::from(&pf86).join("Google\\Chrome\\Application\\chrome.exe"));
    } else {
        candidates.push(PathBuf::from(
            "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        ));
    }
    if let Ok(local) = env::var("LOCALAPPDATA") {
        candidates.push(PathBuf::from(&local).join("Google\\Chrome\\Application\\chrome.exe"));
    }
    if let Ok(pf86) = env::var("ProgramFiles(x86)") {
        candidates.push(PathBuf::from(&pf86).join("Microsoft\\Edge\\Application\\msedge.exe"));
    } else {
        candidates.push(PathBuf::from(
            "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        ));
    }
    if let Ok(pf) = env::var("ProgramFiles") {
        candidates.push(PathBuf::from(&pf).join("Microsoft\\Edge\\Application\\msedge.exe"));
    } else {
        candidates.push(PathBuf::from(
            "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        ));
    }
    if let Ok(local) = env::var("LOCALAPPDATA") {
        candidates.push(PathBuf::from(&local).join("Microsoft\\Edge\\Application\\msedge.exe"));
    }

    for p in candidates {
        if p.is_file() {
            return Ok(p.to_string_lossy().to_string());
        }
    }
    Err("browser_not_found: 未找到 Chrome 或 Edge 可执行文件".to_string())
}

fn choose_port() -> Result<u16, String> {
    // 优先固定 9333；被占用则让系统分配一个本机空闲端口。
    if let Ok(listener) = TcpListener::bind(("127.0.0.1", 9333)) {
        let port = listener.local_addr().map(|a| a.port()).unwrap_or(9333);
        drop(listener);
        return Ok(port);
    }
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("browser_start_failed: 找不到空闲端口: {e}"))?;
    let port = listener
        .local_addr()
        .map(|a| a.port())
        .map_err(|e| format!("browser_start_failed: 获取空闲端口失败: {e}"))?;
    drop(listener);
    Ok(port)
}

fn kill_process_tree(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill")
            .args(["-9", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

// ---------------------------------------------------------------------------
// 极简 HTTP（仅访问 127.0.0.1 的 CDP HTTP 端点）
// ---------------------------------------------------------------------------

fn decode_chunked(mut body: &str) -> String {
    let mut out = String::new();
    loop {
        let Some(pos) = body.find("\r\n") else { break };
        let size_str = body[..pos].split(';').next().unwrap_or("").trim();
        let Ok(size) = usize::from_str_radix(size_str, 16) else {
            break;
        };
        body = &body[pos + 2..];
        if size == 0 {
            break;
        }
        if body.len() < size {
            out.push_str(body);
            break;
        }
        out.push_str(&body[..size]);
        body = &body[size..];
        if body.starts_with("\r\n") {
            body = &body[2..];
        }
    }
    out
}

fn http_request(port: u16, method: &str, path: &str, timeout_ms: u64) -> Result<(u16, String), String> {
    let addr = format!("127.0.0.1:{port}");
    let sock_addr = addr
        .parse()
        .map_err(|e| format!("browser_start_failed: 非法本机地址 {addr}: {e}"))?;
    let mut stream = TcpStream::connect_timeout(&sock_addr, Duration::from_millis(timeout_ms.clamp(100, 3000)))
        .map_err(|e| format!("browser_not_found: 连接 CDP 端口 {port} 失败: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(timeout_ms.max(100))));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(timeout_ms.max(100))));
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("browser_not_found: 发送 CDP HTTP 请求失败: {e}"))?;
    let mut raw = Vec::new();
    let mut tmp = [0u8; 4096];
    let mut header_end: Option<usize> = None;
    let mut content_length: Option<usize> = None;
    let mut is_chunked = false;
    loop {
        match stream.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&tmp[..n]);
                if header_end.is_none() {
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = Some(pos);
                        let head = String::from_utf8_lossy(&raw[..pos]).to_ascii_lowercase();
                        for line in head.lines() {
                            if let Some(v) = line.strip_prefix("content-length:") {
                                content_length = v.trim().parse::<usize>().ok();
                            }
                            if line.starts_with("transfer-encoding:") && line.contains("chunked") {
                                is_chunked = true;
                            }
                        }
                    }
                }
                if let Some(pos) = header_end {
                    let body_len = raw.len() - (pos + 4);
                    if let Some(cl) = content_length {
                        if body_len >= cl {
                            break;
                        }
                    } else if is_chunked && raw[pos + 4..].windows(5).any(|w| w == b"0\r\n\r\n") {
                        break;
                    }
                }
            }
            Err(e) => {
                let kind = e.kind();
                if kind == std::io::ErrorKind::WouldBlock || kind == std::io::ErrorKind::TimedOut {
                    // 已经读到响应内容就按已有的解析；连响应头都没有才算超时
                    if header_end.is_none() {
                        return Err(format!("timeout: 读取 CDP HTTP 响应失败: {e}"));
                    }
                    break;
                }
                if raw.is_empty() {
                    return Err(format!("timeout: 读取 CDP HTTP 响应失败: {e}"));
                }
                break;
            }
        }
    }
    let Some(header_end) = header_end else {
        return Err("cdp_error: CDP HTTP 响应格式非法".to_string());
    };
    let text = String::from_utf8_lossy(&raw).to_string();
    let head = &text[..header_end];
    let body_raw = &text[header_end + 4..];
    let status = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    let body = if is_chunked {
        decode_chunked(body_raw)
    } else if let Some(cl) = content_length {
        body_raw.as_bytes().get(..cl).map(|b| String::from_utf8_lossy(b).to_string()).unwrap_or_else(|| body_raw.to_string())
    } else {
        body_raw.to_string()
    };
    Ok((status, body))
}

fn get_json(port: u16, path: &str, timeout_ms: u64) -> Result<Value, String> {
    let (status, body) = http_request(port, "GET", path, timeout_ms)?;
    if !(200..300).contains(&status) {
        return Err(format!("cdp_error: GET {path} 返回 HTTP {status}"));
    }
    serde_json::from_str(&body).map_err(|e| format!("cdp_error: 解析 {path} JSON 失败: {e}"))
}

fn get_version(port: u16, timeout_ms: u64) -> Result<Value, String> {
    get_json(port, "/json/version", timeout_ms)
}

fn wait_for_version(port: u16, timeout: Duration) -> Result<Value, String> {
    let deadline = Instant::now() + timeout;
    let mut last_err = "missing webSocketDebuggerUrl".to_string();
    loop {
        match get_version(port, 1000) {
            Ok(v) => {
                if v.get("webSocketDebuggerUrl").and_then(Value::as_str).is_some() {
                    return Ok(v);
                }
                if v.is_object() {
                    return Ok(v);
                }
            }
            Err(e) => last_err = e,
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "timeout: 等待浏览器 CDP 端口 {port} 就绪超时（{last_err}）"
            ));
        }
        std::thread::sleep(Duration::from_millis(120));
    }
}

fn list_pages(port: u16) -> Result<Vec<Value>, String> {
    let v = get_json(port, "/json/list", 3000)?;
    let mut out = Vec::new();
    if let Some(arr) = v.as_array() {
        for item in arr {
            if item.get("type").and_then(Value::as_str) == Some("page") {
                let u = item.get("url").and_then(Value::as_str).unwrap_or("");
                // Edge 自带同步确认弹窗也暴露成 page，不能抢当前标签
                if u.starts_with("edge://sync-confirmation-dialog") {
                    continue;
                }
                out.push(item.clone());
            }
        }
    }
    Ok(out)
}

fn percent_encode(input: &str) -> String {
    let mut out = String::new();
    for b in input.as_bytes() {
        let c = *b as char;
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~') {
            out.push(c);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

// ---------------------------------------------------------------------------
// 极简 WebSocket 客户端（RFC 6455，仅 ws://127.0.0.1）
// ---------------------------------------------------------------------------

fn next_rand_bytes(n: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(n);
    let mut seed = RAND_STATE.fetch_add(0x9E37_79B9_7F4A_7C15, Ordering::Relaxed)
        ^ SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0x1234_5678)
        ^ ((std::process::id() as u64) << 17);
    while out.len() < n {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        let bytes = seed.to_le_bytes();
        for b in bytes {
            if out.len() < n {
                out.push(b);
            }
        }
    }
    out
}

fn b64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    let mut i = 0;
    while i < data.len() {
        let b0 = data[i] as u32;
        let b1 = if i + 1 < data.len() { data[i + 1] as u32 } else { 0 };
        let b2 = if i + 2 < data.len() { data[i + 2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if i + 1 < data.len() {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if i + 2 < data.len() {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        i += 3;
    }
    out
}

fn b64_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut table = [255u8; 256];
    let chars = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for (i, c) in chars.iter().enumerate() {
        table[*c as usize] = i as u8;
    }
    let mut out = Vec::new();
    let mut buf = 0u32;
    let mut bits = 0u32;
    for b in input.bytes() {
        if b == b'=' || b == b'\n' || b == b'\r' || b == b' ' || b == b'\t' {
            continue;
        }
        let v = table[b as usize];
        if v == 255 {
            return Err("cdp_error: screenshot base64 非法字符".to_string());
        }
        buf = (buf << 6) | (v as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Ok(out)
}

struct WsConn {
    stream: TcpStream,
    buf: Vec<u8>,
    frag: Vec<u8>,
    next_id: u64,
}

impl WsConn {
    fn connect(ws_url: &str, timeout_ms: u64) -> Result<WsConn, String> {
        let rest = ws_url
            .strip_prefix("ws://")
            .ok_or_else(|| format!("cdp_error: 不支持的 WebSocket URL: {ws_url}"))?;
        let (hostport, path) = match rest.find('/') {
            Some(idx) => (&rest[..idx], &rest[idx..]),
            None => (rest, "/"),
        };
        let (host, port) = match hostport.rsplit_once(':') {
            Some((h, p)) => (h.to_string(), p.parse::<u16>().unwrap_or(80)),
            None => (hostport.to_string(), 80),
        };
        let addr = format!("{host}:{port}");
        let sock_addr = addr
            .parse()
            .map_err(|e| format!("cdp_error: 非法 WebSocket 地址 {addr}: {e}"))?;
        let mut stream = TcpStream::connect_timeout(&sock_addr, Duration::from_millis(timeout_ms.clamp(100, 5000)))
            .map_err(|e| format!("browser_not_found: 连接 CDP WebSocket 失败: {e}"))?;
        let _ = stream.set_read_timeout(Some(Duration::from_millis(timeout_ms.clamp(100, 5000))));
        let _ = stream.set_write_timeout(Some(Duration::from_millis(timeout_ms.clamp(100, 5000))));
        let key = b64_encode(&next_rand_bytes(16));
        let req = format!(
            "GET {path} HTTP/1.1\r\nHost: {hostport}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        stream
            .write_all(req.as_bytes())
            .map_err(|e| format!("cdp_error: WebSocket 握手发送失败: {e}"))?;
        let mut raw = Vec::new();
        let mut tmp = [0u8; 1024];
        let header_end = loop {
            let n = stream
                .read(&mut tmp)
                .map_err(|e| format!("timeout: WebSocket 握手读取失败: {e}"))?;
            if n == 0 {
                return Err("cdp_error: WebSocket 握手期间连接被关闭".to_string());
            }
            raw.extend_from_slice(&tmp[..n]);
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos;
            }
            if raw.len() > 16384 {
                return Err("cdp_error: WebSocket 握手响应过大".to_string());
            }
        };
        let head = String::from_utf8_lossy(&raw[..header_end]).to_string();
        if !head.starts_with("HTTP/1.1 101") && !head.starts_with("HTTP/1.0 101") {
            let first = head.lines().next().unwrap_or("").to_string();
            return Err(format!("cdp_error: WebSocket 握手失败: {first}"));
        }
        let leftover = raw[header_end + 4..].to_vec();
        Ok(WsConn {
            stream,
            buf: leftover,
            frag: Vec::new(),
            next_id: 1,
        })
    }

    fn write_frame(&mut self, opcode: u8, payload: &[u8]) -> Result<(), String> {
        let mut frame = Vec::with_capacity(payload.len() + 14);
        frame.push(0x80 | (opcode & 0x0F));
        let len = payload.len();
        if len < 126 {
            frame.push(0x80 | (len as u8));
        } else if len <= 65535 {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(len as u16).to_be_bytes());
        } else {
            frame.push(0x80 | 127);
            frame.extend_from_slice(&(len as u64).to_be_bytes());
        }
        let mask = next_rand_bytes(4);
        frame.extend_from_slice(&mask);
        for (i, b) in payload.iter().enumerate() {
            frame.push(*b ^ mask[i % 4]);
        }
        self.stream
            .write_all(&frame)
            .map_err(|e| format!("cdp_error: WebSocket 发送失败: {e}"))
    }

    fn send_text(&mut self, text: &str) -> Result<(), String> {
        self.write_frame(0x1, text.as_bytes())
    }

    /// 从缓冲区解析一帧；数据不够返回 Ok(None)，需要继续读 socket。
    fn try_take_frame(&mut self) -> Result<Option<(bool, u8, Vec<u8>)>, String> {
        if self.buf.len() < 2 {
            return Ok(None);
        }
        let b0 = self.buf[0];
        let b1 = self.buf[1];
        let fin = (b0 & 0x80) != 0;
        let opcode = b0 & 0x0F;
        let masked = (b1 & 0x80) != 0;
        let mut len = (b1 & 0x7F) as usize;
        let mut off = 2usize;
        if len == 126 {
            if self.buf.len() < 4 {
                return Ok(None);
            }
            len = u16::from_be_bytes([self.buf[2], self.buf[3]]) as usize;
            off = 4;
        } else if len == 127 {
            if self.buf.len() < 10 {
                return Ok(None);
            }
            let mut arr = [0u8; 8];
            arr.copy_from_slice(&self.buf[2..10]);
            len = u64::from_be_bytes(arr) as usize;
            off = 10;
        }
        let mask_off = off;
        if masked {
            off += 4;
        }
        if self.buf.len() < off + len {
            return Ok(None);
        }
        let mut payload = self.buf[off..off + len].to_vec();
        if masked {
            let mask = [
                self.buf[mask_off],
                self.buf[mask_off + 1],
                self.buf[mask_off + 2],
                self.buf[mask_off + 3],
            ];
            for (i, b) in payload.iter_mut().enumerate() {
                *b ^= mask[i % 4];
            }
        }
        self.buf.drain(..off + len);
        Ok(Some((fin, opcode, payload)))
    }

    fn read_text(&mut self, deadline: Instant) -> Result<String, String> {
        loop {
            if let Some((fin, opcode, payload)) = self.try_take_frame()? {
                match opcode {
                    0x1 => {
                        self.frag.clear();
                        self.frag.extend_from_slice(&payload);
                        if fin {
                            let text = String::from_utf8_lossy(&self.frag).to_string();
                            self.frag.clear();
                            return Ok(text);
                        }
                    }
                    0x0 => {
                        self.frag.extend_from_slice(&payload);
                        if fin {
                            let text = String::from_utf8_lossy(&self.frag).to_string();
                            self.frag.clear();
                            return Ok(text);
                        }
                    }
                    0x9 => {
                        // ping -> pong
                        let _ = self.write_frame(0xA, &payload);
                    }
                    0xA => {}
                    0x8 => {
                        return Err("cdp_closed: 浏览器关闭了 CDP WebSocket".to_string());
                    }
                    _ => {}
                }
                continue;
            }
            let now = Instant::now();
            if now >= deadline {
                return Err("timeout: CDP WebSocket 响应超时".to_string());
            }
            let remaining = deadline - now;
            let wait = remaining.min(Duration::from_millis(1000)).max(Duration::from_millis(10));
            let _ = self.stream.set_read_timeout(Some(wait));
            let mut tmp = [0u8; 8192];
            match self.stream.read(&mut tmp) {
                Ok(0) => return Err("cdp_closed: CDP WebSocket 连接已关闭".to_string()),
                Ok(n) => self.buf.extend_from_slice(&tmp[..n]),
                Err(e) => {
                    let kind = e.kind();
                    if kind == std::io::ErrorKind::WouldBlock || kind == std::io::ErrorKind::TimedOut {
                        continue;
                    }
                    return Err(format!("cdp_error: 读取 CDP WebSocket 失败: {e}"));
                }
            }
        }
    }

    fn call(&mut self, method: &str, params: Value, timeout_ms: u64) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let payload = json!({ "id": id, "method": method, "params": params }).to_string();
        self.send_text(&payload)?;
        let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(100));
        loop {
            if Instant::now() >= deadline {
                return Err(format!("timeout: CDP 命令 {method} 超时"));
            }
            let text = self.read_text(deadline)?;
            let v: Value = match serde_json::from_str(&text) {
                Ok(v) => v,
                Err(_) => continue,
            };
            if v.get("id").and_then(Value::as_u64) == Some(id) {
                if let Some(err) = v.get("error") {
                    let msg = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown CDP error");
                    return Err(format!("cdp_error: {method}: {msg}"));
                }
                return Ok(v.get("result").cloned().unwrap_or(Value::Null));
            }
            // 其他 id 或事件帧：忽略
        }
    }
}

// ---------------------------------------------------------------------------
// 浏览器生命周期与目标选择
// ---------------------------------------------------------------------------

fn cleanup_child(st: &mut CdpState) {
    if let Some(mut child) = st.child.take() {
        let pid = child.id();
        kill_process_tree(pid);
        let _ = child.wait();
    }
    st.port = None;
    st.browser_path = None;
    st.external = false;
    st.active_target = None;
}

fn ensure_browser(st: &mut CdpState) -> Result<u16, String> {
    // 已经在跑且端口可访问：直接复用。
    if let Some(port) = st.port {
        if let Ok(_) = get_version(port, 800) {
            return Ok(port);
        }
        // 已启动的浏览器被关掉了：清理旧状态后按当前配置重启/接管。
        cleanup_child(st);
    }

    // 显式接管已有调试端口
    if let Ok(port_env) = env::var("REPACECLAW_CDP_PORT") {
        let port_env = port_env.trim();
        if !port_env.is_empty() {
            let port: u16 = port_env
                .parse()
                .map_err(|_| format!("browser_start_failed: REPACECLAW_CDP_PORT 非法: {port_env}"))?;
            st.port = Some(port);
            st.external = true;
            st.browser_path = env::var("REPACECLAW_CDP_BROWSER")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| find_browser().ok());
            match wait_for_version(port, Duration::from_secs(10)) {
                Ok(_) => return Ok(port),
                Err(e) => {
                    st.port = None;
                    st.external = false;
                    st.browser_path = None;
                    return Err(format!("browser_not_found: 接管 CDP 端口 {port} 失败: {e}"));
                }
            }
        }
    }

    // 应用重启/异常退出后，旧浏览器可能仍以本客户端 profile 占用默认端口 9333。
    // 此时直接接管，避免因同 profile 重复启动导致新进程立即退出。
    if let Ok(v) = get_version(9333, 800) {
        if v.get("webSocketDebuggerUrl").and_then(Value::as_str).is_some() {
            st.port = Some(9333);
            st.browser_path = find_browser().ok();
            st.external = true;
            st.child = None;
            st.active_target = None;
            return Ok(9333);
        }
    }

    let browser = find_browser()?;
    let port = choose_port()?;
    let profile_dir = app_data_dir().join("cdp-profile");
    fs::create_dir_all(&profile_dir)
        .map_err(|e| format!("browser_start_failed: 创建 CDP profile 目录失败: {e}"))?;

    let mut cmd = Command::new(&browser);
    cmd.arg(format!("--remote-debugging-port={port}"))
        .arg(format!("--user-data-dir={}", profile_dir.to_string_lossy()))
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--remote-allow-origins=*");
    let headless = env::var("REPACECLAW_CDP_HEADLESS")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    if headless {
        cmd.arg("--headless=new").arg("--disable-gpu");
    }
    cmd.arg("about:blank")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("browser_start_failed: 启动浏览器失败({browser}): {e}"))?;
    let pid = child.id();
    st.port = Some(port);
    st.browser_path = Some(browser);
    st.external = false;
    st.active_target = None;

    match wait_for_version(port, Duration::from_secs(10)) {
        Ok(_) => {
            st.child = Some(child);
            Ok(port)
        }
        Err(e) => {
            // 可能在启动早期退出，给一个可读错误
            let exited = matches!(child.try_wait(), Ok(Some(_)));
            kill_process_tree(pid);
            let _ = child.wait();
            st.port = None;
            st.browser_path = None;
            st.child = None;
            if exited {
                Err(format!("browser_start_failed: 浏览器启动后立即退出，{e}"))
            } else {
                Err(e)
            }
        }
    }
}

fn tab_summary(tab: &Value, active: Option<&str>) -> Value {
    let id = tab.get("id").and_then(Value::as_str).unwrap_or("");
    json!({
        "id": id,
        "title": tab.get("title").and_then(Value::as_str).unwrap_or(""),
        "url": tab.get("url").and_then(Value::as_str).unwrap_or(""),
        "type": tab.get("type").and_then(Value::as_str).unwrap_or("page"),
        "active": active == Some(id),
    })
}

fn create_target(port: u16, url: &str) -> Result<Value, String> {
    let path = format!("/json/new?url={}", percent_encode(url));
    let mut last_status = 0u16;
    let mut candidate: Option<Value> = None;
    for method in ["PUT", "GET"] {
        if let Ok((status, body)) = http_request(port, method, &path, 5000) {
            last_status = status;
            if (200..300).contains(&status) {
                if let Ok(v) = serde_json::from_str::<Value>(&body) {
                    if v.get("id").and_then(Value::as_str).is_some() {
                        candidate = Some(v);
                        break;
                    }
                }
            }
        }
    }
    if let Some(v) = candidate {
        return Ok(v);
    }

    // 回退：通过 Browser 级 WebSocket 调 Target.createTarget
    let version = get_version(port, 3000)?;
    let ws_url = version
        .get("webSocketDebuggerUrl")
        .and_then(Value::as_str)
        .ok_or_else(|| "cdp_error: /json/version 缺少 webSocketDebuggerUrl".to_string())?;
    let mut ws = WsConn::connect(ws_url, 5000)?;
    let result = ws.call("Target.createTarget", json!({ "url": url }), 10000)?;
    let target_id = result
        .get("targetId")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("cdp_error: 新建标签失败（HTTP {last_status}）"))?;
    let pages = list_pages(port)?;
    pages
        .into_iter()
        .find(|p| p.get("id").and_then(Value::as_str) == Some(target_id))
        .ok_or_else(|| "cdp_error: 新建标签后未在 /json/list 找到目标".to_string())
}

fn activate_target(port: u16, id: &str) -> Result<(), String> {
    let path = format!("/json/activate/{}", percent_encode(id));
    if let Ok((status, _)) = http_request(port, "GET", &path, 3000) {
        if (200..300).contains(&status) {
            return Ok(());
        }
    }
    // 回退到 Browser 级 Target.activateTarget
    let version = get_version(port, 3000)?;
    if let Some(ws_url) = version.get("webSocketDebuggerUrl").and_then(Value::as_str) {
        if let Ok(mut ws) = WsConn::connect(ws_url, 3000) {
            let _ = ws.call("Target.activateTarget", json!({ "targetId": id }), 5000)?;
            return Ok(());
        }
    }
    Ok(())
}

fn close_target(port: u16, id: &str) -> Result<(), String> {
    let path = format!("/json/close/{}", percent_encode(id));
    if let Ok((status, _)) = http_request(port, "GET", &path, 3000) {
        if (200..300).contains(&status) {
            return Ok(());
        }
    }
    let version = get_version(port, 3000)?;
    if let Some(ws_url) = version.get("webSocketDebuggerUrl").and_then(Value::as_str) {
        if let Ok(mut ws) = WsConn::connect(ws_url, 3000) {
            let _ = ws.call("Target.closeTarget", json!({ "targetId": id }), 5000)?;
            return Ok(());
        }
    }
    Err("cdp_error: 关闭标签失败".to_string())
}

fn pick_page(st: &mut CdpState, port: u16, create_if_missing: bool) -> Result<Value, String> {
    let mut pages = list_pages(port)?;
    if let Some(active_id) = st.active_target.clone() {
        if let Some(found) = pages
            .iter()
            .find(|p| p.get("id").and_then(Value::as_str) == Some(active_id.as_str()))
            .cloned()
        {
            return Ok(found);
        }
    }
    if pages.is_empty() && create_if_missing {
        let new_tab = create_target(port, "about:blank")?;
        if let Some(id) = new_tab.get("id").and_then(Value::as_str) {
            st.active_target = Some(id.to_string());
        }
        return Ok(new_tab);
    }
    if pages.is_empty() {
        return Err("cdp_error: 没有可用的 page 标签".to_string());
    }
    let chosen = pages.remove(0);
    if let Some(id) = chosen.get("id").and_then(Value::as_str) {
        st.active_target = Some(id.to_string());
    }
    Ok(chosen)
}

fn connect_page_ws(page: &Value, timeout_ms: u64) -> Result<WsConn, String> {
    let ws_url = page
        .get("webSocketDebuggerUrl")
        .and_then(Value::as_str)
        .ok_or_else(|| "cdp_error: page 目标缺少 webSocketDebuggerUrl".to_string())?;
    WsConn::connect(ws_url, timeout_ms)
}

fn eval_remote(ws: &mut WsConn, expression: &str, timeout_ms: u64) -> Result<Value, String> {
    let result = ws.call(
        "Runtime.evaluate",
        json!({
            "expression": expression,
            "returnByValue": true,
            "awaitPromise": true,
            "userGesture": true
        }),
        timeout_ms,
    )?;
    if let Some(exc) = result.get("exceptionDetails") {
        let desc = exc
            .get("exception")
            .and_then(|e| e.get("description").or_else(|| e.get("value")))
            .and_then(Value::as_str)
            .or_else(|| exc.get("text").and_then(Value::as_str))
            .unwrap_or("JavaScript exception");
        return Err(format!("javascript_exception: {desc}"));
    }
    Ok(result.get("result").cloned().unwrap_or(Value::Null))
}

fn js_string_literal(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string())
}

// ---------------------------------------------------------------------------
// 对外命令实现
// ---------------------------------------------------------------------------

pub fn open_impl(url: String) -> Result<Value, String> {
    if url.trim().is_empty() {
        return Err("empty_url: url 不能为空".to_string());
    }
    let mut st = lock_state();
    let port = ensure_browser(&mut st)?;
    let page = pick_page(&mut st, port, true)?;
    let target_id = page.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let mut ws = connect_page_ws(&page, 5000)?;
    let _ = ws.call("Page.enable", json!({}), 5000);
    let nav = ws.call("Page.navigate", json!({ "url": url }), 15000)?;
    if let Some(err_text) = nav.get("errorText").and_then(Value::as_str) {
        if !err_text.trim().is_empty() {
            return Err(format!("navigation_failed: {err_text}"));
        }
    }
    if nav.get("frameId").map(|v| v.is_null()).unwrap_or(true) && nav.get("loaderId").is_none() {
        // about:blank 等可能是正常无 loaderId，不直接报错；只对明确 errorText 报错
    }

    let wait_deadline = Instant::now() + Duration::from_millis(15000);
    let mut timed_out = false;
    let mut ready_state = String::new();
    let want_about_blank = url.trim().eq_ignore_ascii_case("about:blank");
    // 给导航提交一点时间，避免第一次轮询读到旧页面的 about:blank / complete
    std::thread::sleep(Duration::from_millis(150));
    loop {
        let remaining_ms = wait_deadline
            .saturating_duration_since(Instant::now())
            .as_millis() as u64;
        let eval_timeout = remaining_ms.clamp(500, 3000);
        let probe_expr = "JSON.stringify({readyState: document.readyState, href: location.href})";
        match eval_remote(&mut ws, probe_expr, eval_timeout) {
            Ok(remote) => {
                let parsed = remote
                    .get("value")
                    .and_then(Value::as_str)
                    .and_then(|s| serde_json::from_str::<Value>(s).ok());
                if let Some(p) = parsed {
                    let rs = p.get("readyState").and_then(Value::as_str).unwrap_or("").to_string();
                    let href = p.get("href").and_then(Value::as_str).unwrap_or("").to_string();
                    ready_state = rs.clone();
                    let still_old_blank = !want_about_blank && href == "about:blank";
                    if rs == "complete" && !still_old_blank {
                        break;
                    }
                }
            }
            Err(_) => {
                // 导航切换执行上下文时 CDP 可能短暂报错，继续轮询直到超时兜底
            }
        }
        if Instant::now() >= wait_deadline {
            timed_out = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(180));
    }

    let info_expr = "JSON.stringify({url: location.href, title: document.title, readyState: document.readyState})";
    let info_val = eval_remote(&mut ws, info_expr, 5000)
        .ok()
        .and_then(|r| r.get("value").and_then(Value::as_str).map(|s| s.to_string()))
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .unwrap_or_else(|| json!({ "url": url, "title": "", "readyState": ready_state }));
    Ok(json!({
        "url": info_val.get("url").cloned().unwrap_or(json!(url)),
        "title": info_val.get("title").cloned().unwrap_or(json!("")),
        "readyState": info_val.get("readyState").cloned().unwrap_or(json!(ready_state)),
        "target_id": target_id,
        "timed_out": timed_out
    }))
}

pub fn eval_impl(javascript: String, timeout_ms: Option<u64>) -> Result<Value, String> {
    if javascript.trim().is_empty() {
        return Err("empty_javascript: javascript 不能为空".to_string());
    }
    let timeout = timeout_ms.unwrap_or(30000).clamp(1000, 120000);
    let mut st = lock_state();
    let port = ensure_browser(&mut st)?;
    let page = pick_page(&mut st, port, true)?;
    let mut ws = connect_page_ws(&page, 5000)?;
    let remote = eval_remote(&mut ws, &javascript, timeout)?;
    let rtype = remote
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("undefined")
        .to_string();
    let value = remote.get("value").cloned().unwrap_or(Value::Null);
    Ok(json!({
        "type": rtype,
        "value": value,
        "raw": remote
    }))
}

pub fn click_impl(selector: String, index: Option<usize>) -> Result<Value, String> {
    if selector.trim().is_empty() {
        return Err("empty_selector: selector 不能为空".to_string());
    }
    let idx = index.unwrap_or(0);
    let sel_lit = js_string_literal(&selector);
    let expr = format!(
        "(()=>{{try{{const els=Array.from(document.querySelectorAll({sel_lit}));const el=els[{idx}];if(!el)return {{found:false,count:els.length}};el.scrollIntoView({{block:'center',inline:'center',behavior:'instant'}});const r=el.getBoundingClientRect();return {{found:true,count:els.length,x:r.left+r.width/2,y:r.top+r.height/2,w:r.width,h:r.height,tag:el.tagName}};}}catch(e){{return {{found:false,error:String(e),count:0}};}}}})()"
    );
    let mut st = lock_state();
    let port = ensure_browser(&mut st)?;
    let page = pick_page(&mut st, port, true)?;
    let mut ws = connect_page_ws(&page, 5000)?;
    let remote = eval_remote(&mut ws, &expr, 8000)?;
    let val = remote.get("value").cloned().unwrap_or(Value::Null);
    if let Some(err) = val.get("error").and_then(Value::as_str) {
        return Err(format!("invalid_selector: {err}"));
    }
    let found = val.get("found").and_then(Value::as_bool).unwrap_or(false);
    if !found {
        return Ok(json!({
            "found": false,
            "selector": selector,
            "index": idx,
            "count": val.get("count").cloned().unwrap_or(json!(0))
        }));
    }
    let x = val.get("x").and_then(Value::as_f64).unwrap_or(0.0);
    let y = val.get("y").and_then(Value::as_f64).unwrap_or(0.0);
    let _ = ws.call(
        "Input.dispatchMouseEvent",
        json!({ "type": "mouseMoved", "x": x, "y": y }),
        5000,
    );
    ws.call(
        "Input.dispatchMouseEvent",
        json!({ "type": "mousePressed", "x": x, "y": y, "button": "left", "clickCount": 1 }),
        5000,
    )?;
    ws.call(
        "Input.dispatchMouseEvent",
        json!({ "type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": 1 }),
        5000,
    )?;
    Ok(json!({
        "found": true,
        "clicked": true,
        "selector": selector,
        "index": idx,
        "count": val.get("count").cloned().unwrap_or(json!(0)),
        "x": x,
        "y": y,
        "tag": val.get("tag").cloned().unwrap_or(json!(""))
    }))
}

pub fn fill_impl(selector: String, text: String) -> Result<Value, String> {
    if selector.trim().is_empty() {
        return Err("empty_selector: selector 不能为空".to_string());
    }
    let sel_lit = js_string_literal(&selector);
    let text_lit = js_string_literal(&text);
    let expr = format!(
        "(()=>{{try{{const el=document.querySelector({sel_lit});if(!el)return {{found:false}};el.scrollIntoView({{block:'center',inline:'center',behavior:'instant'}});if(el.focus)el.focus();const isInput=el instanceof HTMLInputElement||el instanceof HTMLTextAreaElement;if(isInput){{const proto=el instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;const desc=Object.getOwnPropertyDescriptor(proto,'value');if(desc&&desc.set)desc.set.call(el,{text_lit});else el.value={text_lit};el.dispatchEvent(new Event('input',{{bubbles:true}}));el.dispatchEvent(new Event('change',{{bubbles:true}}));}}else if(el.isContentEditable){{el.textContent={text_lit};el.dispatchEvent(new Event('input',{{bubbles:true}}));}}else{{el.value={text_lit};el.dispatchEvent(new Event('input',{{bubbles:true}}));el.dispatchEvent(new Event('change',{{bubbles:true}}));}}return {{found:true,value:('value' in el && el.value!==undefined)?el.value:(el.innerText||el.textContent||''),tag:el.tagName}};}}catch(e){{return {{found:false,error:String(e)}};}}}})()"
    );
    let mut st = lock_state();
    let port = ensure_browser(&mut st)?;
    let page = pick_page(&mut st, port, true)?;
    let mut ws = connect_page_ws(&page, 5000)?;
    let remote = eval_remote(&mut ws, &expr, 8000)?;
    let val = remote.get("value").cloned().unwrap_or(Value::Null);
    if let Some(err) = val.get("error").and_then(Value::as_str) {
        return Err(format!("invalid_selector: {err}"));
    }
    let found = val.get("found").and_then(Value::as_bool).unwrap_or(false);
    if !found {
        return Ok(json!({ "found": false, "selector": selector }));
    }
    Ok(json!({
        "found": true,
        "selector": selector,
        "value": val.get("value").cloned().unwrap_or(json!(text)),
        "tag": val.get("tag").cloned().unwrap_or(json!(""))
    }))
}

pub fn text_impl(selector: String) -> Result<Value, String> {
    let sel = if selector.trim().is_empty() {
        "body".to_string()
    } else {
        selector
    };
    let sel_lit = js_string_literal(&sel);
    let expr = format!(
        "(()=>{{try{{const el=({sel_lit}==='body'||{sel_lit}==='')?document.body:document.querySelector({sel_lit});if(!el)return {{found:false}};const text=(el.innerText!==undefined&&el.innerText!==null)?el.innerText:(el.textContent||'');return {{found:true,text:text,length:text.length,tag:el.tagName||'',title:document.title,url:location.href}};}}catch(e){{return {{found:false,error:String(e)}};}}}})()"
    );
    let mut st = lock_state();
    let port = ensure_browser(&mut st)?;
    let page = pick_page(&mut st, port, true)?;
    let mut ws = connect_page_ws(&page, 5000)?;
    let remote = eval_remote(&mut ws, &expr, 8000)?;
    let val = remote.get("value").cloned().unwrap_or(Value::Null);
    if let Some(err) = val.get("error").and_then(Value::as_str) {
        return Err(format!("invalid_selector: {err}"));
    }
    let found = val.get("found").and_then(Value::as_bool).unwrap_or(false);
    if !found {
        return Ok(json!({ "found": false, "selector": sel }));
    }
    Ok(json!({
        "found": true,
        "selector": sel,
        "text": val.get("text").cloned().unwrap_or(json!("")),
        "length": val.get("length").cloned().unwrap_or(json!(0)),
        "title": val.get("title").cloned().unwrap_or(json!("")),
        "url": val.get("url").cloned().unwrap_or(json!(""))
    }))
}

fn parse_png_size(bytes: &[u8]) -> (Option<u32>, Option<u32>) {
    if bytes.len() >= 24 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        (Some(w), Some(h))
    } else {
        (None, None)
    }
}

fn timestamp_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

pub fn screenshot_impl(path: Option<String>) -> Result<Value, String> {
    let mut st = lock_state();
    let port = ensure_browser(&mut st)?;
    let page = pick_page(&mut st, port, true)?;
    let mut ws = connect_page_ws(&page, 5000)?;
    let shot = ws.call(
        "Page.captureScreenshot",
        json!({ "format": "png", "fromSurface": true }),
        30000,
    )?;
    let data = shot
        .get("data")
        .and_then(Value::as_str)
        .ok_or_else(|| "cdp_error: Page.captureScreenshot 未返回 data".to_string())?;
    let bytes = b64_decode(data)?;
    if bytes.is_empty() {
        return Err("cdp_error: screenshot 数据为空".to_string());
    }
    let default_dir = app_data_dir().join("cdp-screenshots");
    let target_path: PathBuf = match path {
        Some(p) if !p.trim().is_empty() => {
            let trimmed = p.trim();
            let pb = PathBuf::from(trimmed);
            if trimmed.ends_with('/') || trimmed.ends_with('\\') || pb.is_dir() {
                pb.join(format!("shot-{}.png", timestamp_ms()))
            } else if pb.is_absolute() {
                pb
            } else {
                default_dir.join(pb)
            }
        }
        _ => default_dir.join(format!("shot-{}.png", timestamp_ms())),
    };
    if let Some(parent) = target_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("cdp_error: 创建截图目录失败: {e}"))?;
        }
    }
    fs::write(&target_path, &bytes)
        .map_err(|e| format!("cdp_error: 写入截图文件失败: {e}"))?;
    let (width, height) = parse_png_size(&bytes);
    Ok(json!({
        "path": target_path.to_string_lossy().to_string(),
        "bytes": bytes.len(),
        "width": width,
        "height": height,
        "target_id": page.get("id").cloned().unwrap_or(Value::Null)
    }))
}

pub fn tabs_impl(
    action: String,
    url: Option<String>,
    id: Option<String>,
    index: Option<usize>,
) -> Result<Value, String> {
    let act = action.trim().to_ascii_lowercase();
    let mut st = lock_state();
    let port = ensure_browser(&mut st)?;
    match act.as_str() {
        "list" => {
            let pages = list_pages(port)?;
            let active_id = st.active_target.clone();
            let tabs: Vec<Value> = pages
                .iter()
                .map(|p| tab_summary(p, active_id.as_deref()))
                .collect();
            Ok(json!({
                "action": "list",
                "tabs": tabs,
                "count": tabs.len(),
                "active_id": active_id,
                "current_tab": tabs.iter().find(|t| t.get("active").and_then(Value::as_bool) == Some(true)).cloned().unwrap_or(Value::Null)
            }))
        }
        "new" => {
            let target_url = url.unwrap_or_else(|| "about:blank".to_string());
            let new_tab = create_target(port, &target_url)?;
            let new_id = new_tab
                .get("id")
                .and_then(Value::as_str)
                .map(|s| s.to_string())
                .ok_or_else(|| "cdp_error: 新建标签缺少 id".to_string())?;
            st.active_target = Some(new_id.clone());
            let pages = list_pages(port)?;
            let tabs: Vec<Value> = pages.iter().map(|p| tab_summary(p, Some(&new_id))).collect();
            Ok(json!({
                "action": "new",
                "tab": tab_summary(&new_tab, Some(&new_id)),
                "active_id": new_id,
                "tabs": tabs,
                "count": tabs.len()
            }))
        }
        "select" => {
            let pages = list_pages(port)?;
            let chosen_id: Option<String> = if let Some(id) = id.filter(|s| !s.trim().is_empty()) {
                pages
                    .iter()
                    .find(|p| p.get("id").and_then(Value::as_str) == Some(id.as_str()))
                    .and_then(|p| p.get("id").and_then(Value::as_str))
                    .map(|s| s.to_string())
            } else if let Some(u) = url.filter(|s| !s.trim().is_empty()) {
                pages
                    .iter()
                    .find(|p| p.get("url").and_then(Value::as_str).unwrap_or("").contains(&u))
                    .and_then(|p| p.get("id").and_then(Value::as_str))
                    .map(|s| s.to_string())
            } else if let Some(idx) = index {
                pages
                    .get(idx)
                    .and_then(|p| p.get("id").and_then(Value::as_str))
                    .map(|s| s.to_string())
            } else {
                st.active_target.clone().filter(|active| {
                    pages.iter().any(|p| p.get("id").and_then(Value::as_str) == Some(active.as_str()))
                })
            };
            let chosen_id = chosen_id.ok_or_else(|| "invalid_target: 未找到要选择的标签".to_string())?;
            activate_target(port, &chosen_id)?;
            st.active_target = Some(chosen_id.clone());
            let active = pages
                .iter()
                .find(|p| p.get("id").and_then(Value::as_str) == Some(chosen_id.as_str()))
                .cloned()
                .unwrap_or(Value::Null);
            let tabs: Vec<Value> = pages.iter().map(|p| tab_summary(p, Some(&chosen_id))).collect();
            Ok(json!({
                "action": "select",
                "tab": tab_summary(&active, Some(&chosen_id)),
                "active_id": chosen_id,
                "tabs": tabs,
                "count": tabs.len()
            }))
        }
        "close" => {
            let pages = list_pages(port)?;
            let chosen_id: Option<String> = if let Some(id) = id.filter(|s| !s.trim().is_empty()) {
                Some(id)
            } else if let Some(u) = url.filter(|s| !s.trim().is_empty()) {
                pages
                    .iter()
                    .find(|p| p.get("url").and_then(Value::as_str).unwrap_or("").contains(&u))
                    .and_then(|p| p.get("id").and_then(Value::as_str))
                    .map(|s| s.to_string())
            } else if let Some(idx) = index {
                pages
                    .get(idx)
                    .and_then(|p| p.get("id").and_then(Value::as_str))
                    .map(|s| s.to_string())
            } else {
                st.active_target.clone()
            };
            let chosen_id = chosen_id.ok_or_else(|| "invalid_target: 没有可关闭的标签".to_string())?;
            close_target(port, &chosen_id)?;
            if st.active_target.as_deref() == Some(chosen_id.as_str()) {
                st.active_target = None;
            }
            std::thread::sleep(Duration::from_millis(120));
            let remaining = list_pages(port).unwrap_or_default();
            let active_id = st.active_target.clone();
            let tabs: Vec<Value> = remaining
                .iter()
                .map(|p| tab_summary(p, active_id.as_deref()))
                .collect();
            Ok(json!({
                "action": "close",
                "closed": chosen_id,
                "active_id": active_id,
                "tabs": tabs,
                "count": tabs.len()
            }))
        }
        other => Err(format!(
            "invalid_action: 不支持的 tabs action '{other}'（支持 list/new/select/close）"
        )),
    }
}

pub fn status_impl() -> Result<Value, String> {
    let mut st = lock_state();
    let Some(port) = st.port else {
        return Ok(json!({
            "started": false,
            "browser_path": Value::Null,
            "port": Value::Null,
            "webSocketDebuggerUrl": Value::Null,
            "active_id": Value::Null,
            "current_tab": Value::Null,
            "tabs": [],
            "external": false
        }));
    };
    let version = get_version(port, 1000);
    match version {
        Ok(v) => {
            let ws_url = v.get("webSocketDebuggerUrl").cloned().unwrap_or(Value::Null);
            let pages = list_pages(port).unwrap_or_default();
            let active_id = st.active_target.clone();
            let tabs: Vec<Value> = pages
                .iter()
                .map(|p| tab_summary(p, active_id.as_deref()))
                .collect();
            let current_tab = tabs
                .iter()
                .find(|t| t.get("active").and_then(Value::as_bool) == Some(true))
                .cloned()
                .unwrap_or(Value::Null);
            Ok(json!({
                "started": true,
                "browser_path": st.browser_path,
                "port": port,
                "webSocketDebuggerUrl": ws_url,
                "active_id": active_id,
                "current_tab": current_tab,
                "tabs": tabs,
                "external": st.external,
                "browser_version": v.get("Browser").cloned().unwrap_or(Value::Null),
                "protocol_version": v.get("Protocol-Version").cloned().unwrap_or(Value::Null)
            }))
        }
        Err(_) => {
            // 端口已失效，顺手清理状态
            cleanup_child(&mut st);
            Ok(json!({
                "started": false,
                "browser_path": Value::Null,
                "port": Value::Null,
                "webSocketDebuggerUrl": Value::Null,
                "active_id": Value::Null,
                "current_tab": Value::Null,
                "tabs": [],
                "external": false
            }))
        }
    }
}

pub fn close_impl() -> Result<Value, String> {
    let mut st = lock_state();
    let was_running = st.port.is_some();
    let old_port = st.port;
    let external = st.external;
    if external {
        if let Some(port) = old_port {
            if let Ok(v) = get_version(port, 800) {
                if let Some(ws_url) = v.get("webSocketDebuggerUrl").and_then(Value::as_str) {
                    if let Ok(mut ws) = WsConn::connect(ws_url, 2000) {
                        let _ = ws.call("Browser.close", json!({}), 2000);
                    }
                }
            }
        }
        st.port = None;
        st.browser_path = None;
        st.external = false;
        st.active_target = None;
    } else {
        cleanup_child(&mut st);
    }
    Ok(json!({
        "closed": true,
        "was_running": was_running,
        "port": old_port
    }))
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn cdp_open(url: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || open_impl(url))
        .await
        .map_err(|e| format!("cdp_error: 任务执行失败: {e}"))?
}

#[tauri::command]
pub async fn cdp_eval(javascript: String, timeout_ms: Option<u64>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || eval_impl(javascript, timeout_ms))
        .await
        .map_err(|e| format!("cdp_error: 任务执行失败: {e}"))?
}

#[tauri::command]
pub async fn cdp_click(selector: String, index: Option<usize>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || click_impl(selector, index))
        .await
        .map_err(|e| format!("cdp_error: 任务执行失败: {e}"))?
}

#[tauri::command]
pub async fn cdp_fill(selector: String, text: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || fill_impl(selector, text))
        .await
        .map_err(|e| format!("cdp_error: 任务执行失败: {e}"))?
}

#[tauri::command]
pub async fn cdp_text(selector: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || text_impl(selector))
        .await
        .map_err(|e| format!("cdp_error: 任务执行失败: {e}"))?
}

#[tauri::command]
pub async fn cdp_screenshot(path: Option<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || screenshot_impl(path))
        .await
        .map_err(|e| format!("cdp_error: 任务执行失败: {e}"))?
}

#[tauri::command]
pub async fn cdp_tabs(
    action: String,
    url: Option<String>,
    id: Option<String>,
    index: Option<usize>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || tabs_impl(action, url, id, index))
        .await
        .map_err(|e| format!("cdp_error: 任务执行失败: {e}"))?
}

#[tauri::command]
pub async fn cdp_status() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(status_impl)
        .await
        .map_err(|e| format!("cdp_error: 任务执行失败: {e}"))?
}

#[tauri::command]
pub async fn cdp_close() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(close_impl)
        .await
        .map_err(|e| format!("cdp_error: 任务执行失败: {e}"))?
}