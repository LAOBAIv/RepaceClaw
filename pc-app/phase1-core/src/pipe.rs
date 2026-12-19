//! Named-pipe bootstrap and Broker A/B pipe servers with ACL skeleton (v2.2 §6.4 / v2.3 R4-P2-08).
//!
//! Windows-only implementation using `CreateNamedPipeW` with
//! `FILE_FLAG_FIRST_PIPE_INSTANCE | PIPE_REJECT_REMOTE_CLIENTS` and an explicit SDDL.
//! Layer 1/2 inherited-handle handoff and child-process attribute-list skeleton live in
//! `pipe_handoff.rs` (G1 compile/test only; real worker launch is not enabled).

use std::ptr;

pub const BOOTSTRAP_PAYLOAD_MAX_BYTES: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SddlProfile {
    /// M1: same user + SYSTEM (`OW` owner-rights ACE binds to the creator/owner).
    M1SameUserSystem,
    /// M2: explicit rc-supervisor + rc-broker SIDs.
    M2SupervisorBroker,
    /// M2: explicit rc-supervisor + rc-worker SIDs (Layer 2 worker bootstrap pipe).
    M2SupervisorWorker,
}

pub fn pipe_sddl(profile: SddlProfile, supervisor_sid: Option<&str>, broker_sid: Option<&str>) -> Result<String, String> {
    match profile {
        SddlProfile::M1SameUserSystem => Ok("D:P(A;;GA;;;SY)(A;;GA;;;OW)".to_string()),
        SddlProfile::M2SupervisorBroker | SddlProfile::M2SupervisorWorker => {
            let sup = supervisor_sid.ok_or("supervisor SID required")?;
            let broker = broker_sid.ok_or("peer SID required")?;
            for sid in [sup, broker] {
                if !sid.starts_with("S-1-") || !sid.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
                    return Err(format!("invalid SID: {sid}"));
                }
            }
            Ok(format!("D:P(A;;GA;;;{sup})(A;;GA;;;{broker})"))
        }
    }
}

/// Peer process identity captured from the OS for bootstrap pipe verification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerProcessIdentity {
    pub pid: u32,
    pub sid: String,
    /// Windows FILETIME creation time (100ns since 1601-01-01 UTC).
    pub creation_time_100ns: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BootstrapPayload {
    pub pipe_a_name: String,
    pub pipe_b_name: String,
    pub worker_session_secret: String,
}

impl BootstrapPayload {
    pub fn validate(&self) -> Result<(), String> {
        for name in [&self.pipe_a_name, &self.pipe_b_name] {
            if !name.starts_with(r"\\.\pipe\rc-") {
                return Err(format!("invalid broker pipe name: {name}"));
            }
            if name.len() > 200
                || name.chars().any(|c| {
                    c.is_control()
                        || !(c.is_ascii_alphanumeric() || matches!(c, '\\' | '.' | '-' | '_' | ':'))
                })
            {
                return Err(format!("invalid broker pipe name: {name}"));
            }
        }
        if self.worker_session_secret.len() < 32 || !self.worker_session_secret.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err("worker_session_secret must be >=16 bytes hex".into());
        }
        if self.encode().len() > BOOTSTRAP_PAYLOAD_MAX_BYTES {
            return Err("bootstrap payload exceeds 4KB".into());
        }
        Ok(())
    }

    pub fn encode(&self) -> String {
        format!(
            "{{\"pipe_a_name\":\"{}\",\"pipe_b_name\":\"{}\",\"worker_session_secret\":\"{}\"}}",
            self.pipe_a_name.replace('\\', "\\\\"),
            self.pipe_b_name.replace('\\', "\\\\"),
            self.worker_session_secret
        )
    }

    /// Small fixed-shape parser for the skeleton bootstrap payload; unknown fields are rejected.
    pub fn decode(input: &str) -> Result<Self, String> {
        if input.len() > BOOTSTRAP_PAYLOAD_MAX_BYTES {
            return Err("bootstrap payload exceeds 4KB".into());
        }
        let get = |key: &str| -> Result<String, String> {
            let marker = format!("\"{key}\":\"");
            let start = input.find(&marker).ok_or_else(|| format!("missing {key}"))? + marker.len();
            let rest = &input[start..];
            let mut out = String::new();
            let mut chars = rest.chars();
            while let Some(c) = chars.next() {
                if c == '"' {
                    return Ok(out);
                }
                if c == '\\' {
                    let n = chars.next().ok_or("bad escape")?;
                    match n {
                        '\\' => out.push('\\'),
                        '"' => out.push('"'),
                        _ => return Err("unsupported escape".into()),
                    }
                } else {
                    out.push(c);
                }
            }
            Err("unterminated string".into())
        };
        let p = Self {
            pipe_a_name: get("pipe_a_name")?,
            pipe_b_name: get("pipe_b_name")?,
            worker_session_secret: get("worker_session_secret")?,
        };
        p.validate()?;
        Ok(p)
    }
}

/// Broker-issued names: A = control/action control channel, B = action channel.
pub fn generate_broker_pipe_names() -> Result<(String, String), String> {
    let (a, b) = random_pipe_names()?;
    Ok((a, b))
}

pub fn generate_bootstrap_pipe_name() -> Result<String, String> {
    Ok(format!(r"\\.\pipe\rc-bootstrap-{}", hex(&random_bytes(16)?)))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::ffi::c_void;
        use std::mem::size_of;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, RawHandle};
    use std::time::Duration;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, LocalFree, ERROR_PIPE_CONNECTED, FILETIME, GENERIC_READ, GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Security::Cryptography::{
        BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
    };
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, ReadFile, WriteFile, FILE_FLAGS_AND_ATTRIBUTES, FILE_FLAG_FIRST_PIPE_INSTANCE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
        PIPE_ACCESS_DUPLEX,
    };
    use windows_sys::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeClientProcessId,
        GetNamedPipeServerProcessId, PIPE_READMODE_BYTE,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
    };
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    struct OwnedHandle(HANDLE);
    // A uniquely owned kernel HANDLE may be moved to another thread; it is not cloned.
    unsafe impl Send for OwnedHandle {}
    impl OwnedHandle {
        fn new(h: HANDLE) -> Result<Self, String> {
            if h == INVALID_HANDLE_VALUE || h.is_null() {
                return Err(format!("win32 error {}", unsafe { GetLastError() }));
            }
            Ok(Self(h))
        }
    }
    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    /// Query a process's user SID and creation time via Win32 (fail-closed).
    pub fn process_identity(pid: u32) -> Result<PeerProcessIdentity, String> {
        if pid == 0 {
            return Err("invalid pid 0".into());
        }
        let proc = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if proc.is_null() {
            return Err(format!("OpenProcess({pid}) failed: win32 error {}", unsafe { GetLastError() }));
        }
        // Creation time.
        let mut creation = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let mut exit_t = creation;
        let mut kernel_t = creation;
        let mut user_t = creation;
        let ok = unsafe { GetProcessTimes(proc, &mut creation, &mut exit_t, &mut kernel_t, &mut user_t) };
        if ok == 0 {
            let e = unsafe { GetLastError() };
            unsafe { CloseHandle(proc) };
            return Err(format!("GetProcessTimes({pid}) failed: win32 error {e}"));
        }
        let creation_time_100ns =
            ((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64;
        // Token user SID.
        let mut token: HANDLE = ptr::null_mut();
        let ok = unsafe { OpenProcessToken(proc, TOKEN_QUERY, &mut token) };
        if ok == 0 {
            let e = unsafe { GetLastError() };
            unsafe { CloseHandle(proc) };
            return Err(format!("OpenProcessToken({pid}) failed: win32 error {e}"));
        }
        let mut needed: u32 = 0;
        unsafe {
            GetTokenInformation(token, TokenUser, ptr::null_mut(), 0, &mut needed);
        }
        if needed == 0 {
            let e = unsafe { GetLastError() };
            unsafe {
                CloseHandle(token);
                CloseHandle(proc);
            }
            return Err(format!("GetTokenInformation size query failed: win32 error {e}"));
        }
        let mut buf = vec![0u8; needed as usize];
        let ok = unsafe {
            GetTokenInformation(token, TokenUser, buf.as_mut_ptr() as *mut c_void, needed, &mut needed)
        };
        if ok == 0 {
            let e = unsafe { GetLastError() };
            unsafe {
                CloseHandle(token);
                CloseHandle(proc);
            }
            return Err(format!("GetTokenInformation(TokenUser) failed: win32 error {e}"));
        }
        let sid_ptr = unsafe { (*(buf.as_ptr() as *const TOKEN_USER)).User.Sid };
        let mut sid_w: *mut u16 = ptr::null_mut();
        let ok = unsafe { ConvertSidToStringSidW(sid_ptr, &mut sid_w) };
        if ok == 0 || sid_w.is_null() {
            let e = unsafe { GetLastError() };
            unsafe {
                CloseHandle(token);
                CloseHandle(proc);
            }
            return Err(format!("ConvertSidToStringSidW failed: win32 error {e}"));
        }
        let mut len = 0usize;
        while unsafe { *sid_w.add(len) } != 0 {
            len += 1;
        }
        let sid = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(sid_w, len) });
        unsafe {
            LocalFree(sid_w as *mut c_void);
            CloseHandle(token);
            CloseHandle(proc);
        }
        Ok(PeerProcessIdentity { pid, sid, creation_time_100ns })
    }

    pub fn current_process_identity() -> Result<PeerProcessIdentity, String> {
        process_identity(std::process::id())
    }

    pub fn named_pipe_client_pid(h: HANDLE) -> Result<u32, String> {
        let mut pid: u32 = 0;
        let ok = unsafe { GetNamedPipeClientProcessId(h, &mut pid) };
        if ok == 0 {
            return Err(format!("GetNamedPipeClientProcessId failed: win32 error {}", unsafe { GetLastError() }));
        }
        Ok(pid)
    }

    pub fn named_pipe_server_pid(h: HANDLE) -> Result<u32, String> {
        let mut pid: u32 = 0;
        let ok = unsafe { GetNamedPipeServerProcessId(h, &mut pid) };
        if ok == 0 {
            return Err(format!("GetNamedPipeServerProcessId failed: win32 error {}", unsafe { GetLastError() }));
        }
        Ok(pid)
    }

    pub fn random_bytes(n: usize) -> Result<Vec<u8>, String> {
        let mut buf = vec![0u8; n];
        let status = unsafe {
            BCryptGenRandom(
                ptr::null_mut(),
                buf.as_mut_ptr(),
                n as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status < 0 {
            return Err(format!("BCryptGenRandom failed: NTSTATUS {status:#x}"));
        }
        Ok(buf)
    }

    pub fn random_pipe_names() -> Result<(String, String), String> {
        let a = random_bytes(16)?;
        let b = random_bytes(16)?;
        Ok((
            format!(r"\\.\pipe\rc-a-{}", hex(&a)),
            format!(r"\\.\pipe\rc-b-{}", hex(&b)),
        ))
    }

    pub fn validate_sddl(sddl: &str) -> Result<(), String> {
        let w = wide(sddl);
        let mut sd: *mut c_void = ptr::null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                w.as_ptr(),
                SDDL_REVISION,
                &mut sd,
                ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(format!("invalid SDDL: win32 error {}", unsafe { GetLastError() }));
        }
        if !sd.is_null() {
            unsafe {
                LocalFree(sd);
            }
        }
        Ok(())
    }

    /// Create a named-pipe server with explicit SDDL and FIRST_PIPE_INSTANCE | REJECT_REMOTE.
    pub struct NamedPipeServer {
        handle: OwnedHandle,
        name: String,
        sddl: String,
    }

    impl NamedPipeServer {
        pub fn create(name: &str, sddl: &str) -> Result<Self, String> {
            validate_sddl(sddl)?;
            let w_sddl = wide(sddl);
            let mut sd: *mut c_void = ptr::null_mut();
            let ok = unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    w_sddl.as_ptr(),
                    SDDL_REVISION,
                    &mut sd,
                    ptr::null_mut(),
                )
            };
            if ok == 0 {
                return Err(format!("ConvertStringSecurityDescriptor failed: {}", unsafe { GetLastError() }));
            }
            let sa = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: sd,
                bInheritHandle: 0,
            };
            let w_name = wide(name);
            let open_mode: FILE_FLAGS_AND_ATTRIBUTES =
                PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE;
            let pipe_mode = PIPE_TYPE_BYTE
                | PIPE_READMODE_BYTE
                | PIPE_WAIT
                | PIPE_REJECT_REMOTE_CLIENTS;
            let h = unsafe {
                CreateNamedPipeW(
                    w_name.as_ptr(),
                    open_mode,
                    pipe_mode,
                    PIPE_UNLIMITED_INSTANCES,
                    4096,
                    4096,
                    0,
                    &sa,
                )
            };
            let last_err = unsafe { GetLastError() };
            unsafe {
                LocalFree(sd);
            }
            if h == INVALID_HANDLE_VALUE || h.is_null() {
                return Err(format!("CreateNamedPipeW failed: win32 error {last_err}"));
            }
            Ok(Self {
                handle: OwnedHandle(h),
                name: name.to_string(),
                sddl: sddl.to_string(),
            })
        }

        pub fn name(&self) -> &str {
            &self.name
        }
        pub fn sddl(&self) -> &str {
            &self.sddl
        }

        pub fn connect(&mut self) -> Result<(), String> {
            let ok = unsafe { ConnectNamedPipe(self.handle.0, ptr::null_mut()) };
            if ok != 0 {
                return Ok(());
            }
            let err = unsafe { GetLastError() };
            if err == ERROR_PIPE_CONNECTED {
                Ok(())
            } else {
                Err(format!("ConnectNamedPipe failed: win32 error {err}"))
            }
        }

        pub fn read_exact(&mut self, buf: &mut [u8]) -> Result<(), String> {
            let mut read_total = 0usize;
            while read_total < buf.len() {
                let mut n = 0u32;
                let ok = unsafe {
                    ReadFile(
                        self.handle.0,
                        buf[read_total..].as_mut_ptr(),
                        (buf.len() - read_total) as u32,
                        &mut n,
                        ptr::null_mut(),
                    )
                };
                if ok == 0 || n == 0 {
                    return Err(format!("pipe read failed: win32 error {}", unsafe { GetLastError() }));
                }
                read_total += n as usize;
            }
            Ok(())
        }

        pub fn write_all(&mut self, data: &[u8]) -> Result<(), String> {
            let mut written_total = 0usize;
            while written_total < data.len() {
                let mut n = 0u32;
                let ok = unsafe {
                    WriteFile(
                        self.handle.0,
                        data[written_total..].as_ptr(),
                        (data.len() - written_total) as u32,
                        &mut n,
                        ptr::null_mut(),
                    )
                };
                if ok == 0 || n == 0 {
                    return Err(format!("pipe write failed: win32 error {}", unsafe { GetLastError() }));
                }
                written_total += n as usize;
            }
            Ok(())
        }

        pub fn disconnect(&mut self) {
            unsafe {
                DisconnectNamedPipe(self.handle.0);
            }
        }

        /// Validate the connected pipe client's PID + user SID (+ persistent process creation
        /// time) against expected values. Rejects on any mismatch.
        pub fn validate_client_peer(
            &self,
            expected_sid: &str,
            expected_creation_time_100ns: Option<u64>,
        ) -> Result<PeerProcessIdentity, String> {
            let pid = named_pipe_client_pid(self.handle.0)?;
            let id = process_identity(pid)?;
            if !id.sid.eq_ignore_ascii_case(expected_sid) {
                return Err(format!("pipe client SID mismatch: got {}", id.sid));
            }
            if let Some(t) = expected_creation_time_100ns {
                if id.creation_time_100ns != t {
                    return Err("pipe client process creation time mismatch".into());
                }
            }
            Ok(id)
        }
    }

    pub struct PipeClient {
        handle: OwnedHandle,
    }

    impl PipeClient {
        /// Adopt an inherited pipe client HANDLE (e.g. from PROCESS_INFORMATION handle list).
        /// Takes ownership and closes it on drop.
        pub unsafe fn from_raw_handle(raw: HANDLE) -> Result<Self, String> {
            Ok(Self {
                handle: OwnedHandle::new(raw)?,
            })
        }

        pub fn as_raw_handle(&self) -> HANDLE {
            self.handle.0
        }

        /// Validate the connected pipe server's PID + user SID (+ creation time) from the
        /// client side (e.g. worker verifying Supervisor bootstrap server).
        pub fn validate_server_peer(
            &self,
            expected_sid: &str,
            expected_creation_time_100ns: Option<u64>,
        ) -> Result<PeerProcessIdentity, String> {
            let pid = named_pipe_server_pid(self.handle.0)?;
            let id = process_identity(pid)?;
            if !id.sid.eq_ignore_ascii_case(expected_sid) {
                return Err(format!("pipe server SID mismatch: got {}", id.sid));
            }
            if let Some(t) = expected_creation_time_100ns {
                if id.creation_time_100ns != t {
                    return Err("pipe server process creation time mismatch".into());
                }
            }
            Ok(id)
        }

        /// Create an inheritable client handle to an already-created pipe server instance.
        /// Used by Supervisor before `CreateProcessW` with PROCESS_INFORMATION handle list.
        pub fn connect_inheritable(name: &str) -> Result<Self, String> {
            use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
            let w_name = wide(name);
            let sa = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: ptr::null_mut(),
                bInheritHandle: 1,
            };
            let h = unsafe {
                CreateFileW(
                    w_name.as_ptr(),
                    GENERIC_READ | GENERIC_WRITE,
                    FILE_SHARE_READ | FILE_SHARE_WRITE,
                    &sa,
                    OPEN_EXISTING,
                    0,
                    ptr::null_mut(),
                )
            };
            if h == INVALID_HANDLE_VALUE || h.is_null() {
                return Err(format!("CreateFileW inheritable pipe client failed: win32 error {}", unsafe {
                    GetLastError()
                }));
            }
            if unsafe { SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
                let e = unsafe { GetLastError() };
                unsafe { CloseHandle(h) };
                return Err(format!("SetHandleInformation failed: win32 error {e}"));
            }
            Ok(Self {
                handle: OwnedHandle::new(h)?,
            })
        }

        pub fn connect(name: &str) -> Result<Self, String> {
            let w_name = wide(name);
            let mut last = 0u32;
            for _ in 0..100 {
                let h = unsafe {
                    CreateFileW(
                        w_name.as_ptr(),
                        GENERIC_READ | GENERIC_WRITE,
                        FILE_SHARE_READ | FILE_SHARE_WRITE,
                        ptr::null(),
                        OPEN_EXISTING,
                        0,
                        ptr::null_mut(),
                    )
                };
                if h != INVALID_HANDLE_VALUE && !h.is_null() {
                    return Ok(Self {
                        handle: OwnedHandle(h),
                    });
                }
                last = unsafe { GetLastError() };
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(format!("CreateFileW pipe client failed: win32 error {last}"))
        }

        pub fn read_exact(&mut self, buf: &mut [u8]) -> Result<(), String> {
            let mut total = 0usize;
            while total < buf.len() {
                let mut n = 0u32;
                let ok = unsafe {
                    ReadFile(
                        self.handle.0,
                        buf[total..].as_mut_ptr(),
                        (buf.len() - total) as u32,
                        &mut n,
                        ptr::null_mut(),
                    )
                };
                if ok == 0 || n == 0 {
                    return Err(format!("client pipe read failed: {}", unsafe { GetLastError() }));
                }
                total += n as usize;
            }
            Ok(())
        }

        pub fn write_all(&mut self, data: &[u8]) -> Result<(), String> {
            let mut total = 0usize;
            while total < data.len() {
                let mut n = 0u32;
                let ok = unsafe {
                    WriteFile(
                        self.handle.0,
                        data[total..].as_ptr(),
                        (data.len() - total) as u32,
                        &mut n,
                        ptr::null_mut(),
                    )
                };
                if ok == 0 || n == 0 {
                    return Err(format!("client pipe write failed: {}", unsafe { GetLastError() }));
                }
                total += n as usize;
            }
            Ok(())
        }
    }

    // Keep pointer imports referenced in non-test builds where the helpers above are used.
    #[allow(dead_code)]
    fn _assert_raw_handle_roundtrip() {
        fn _f(h: RawHandle) -> HANDLE {
            h as HANDLE
        }
        fn _g(f: std::fs::File) -> RawHandle {
            f.as_raw_handle()
        }
        fn _h(h: RawHandle) -> std::fs::File {
            unsafe { std::fs::File::from_raw_handle(h) }
        }
        let _ = (_f, _g, _h, size_of::<c_void>());
    }
}

#[cfg(windows)]
pub use win::{
        current_process_identity, process_identity, random_bytes, random_pipe_names, validate_sddl,
        NamedPipeServer, PipeClient,
    };

/// Length-prefixed bootstrap payload framing: 4-byte little-endian length (<=4096) + UTF-8.
pub fn write_framed_utf8(write_all: &mut dyn FnMut(&[u8]) -> Result<(), String>, payload: &str) -> Result<(), String> {
    let b = payload.as_bytes();
    if b.len() > BOOTSTRAP_PAYLOAD_MAX_BYTES {
        return Err("bootstrap payload exceeds 4KB".into());
    }
    write_all(&(b.len() as u32).to_le_bytes())?;
    write_all(b)
}

/// Reads one framed payload; `read_exact` must fill the buffer or return error.
pub fn read_framed_utf8(read_exact: &mut dyn FnMut(&mut [u8]) -> Result<(), String>) -> Result<String, String> {
    let mut len_buf = [0u8; 4];
    read_exact(&mut len_buf)?;
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > BOOTSTRAP_PAYLOAD_MAX_BYTES {
        return Err(format!("invalid bootstrap frame length: {len}"));
    }
    let mut buf = vec![0u8; len];
    read_exact(&mut buf)?;
    String::from_utf8(buf).map_err(|_| "bootstrap payload not utf8".into())
}

/// Supervisor→worker bootstrap payload (second layer, v2.3 R4-P2-08): only B pipe name +
/// worker session secret; never the A pipe name and never over argv/env/log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkerBootstrapPayload {
    pub pipe_b_name: String,
    pub worker_session_secret: String,
}

impl WorkerBootstrapPayload {
    pub fn validate(&self) -> Result<(), String> {
        let p = BootstrapPayload {
            pipe_a_name: self.pipe_b_name.clone(),
            pipe_b_name: self.pipe_b_name.clone(),
            worker_session_secret: self.worker_session_secret.clone(),
        };
        p.validate()?;
        // `pipe_a_name` and `pipe_b_name` validate identically; ensure rc-b prefix.
        if !self.pipe_b_name.starts_with(r"\\.\pipe\rc-b-") {
            return Err("worker bootstrap must carry rc-b pipe name".into());
        }
        Ok(())
    }
    pub fn encode(&self) -> String {
        format!(
            "{{\"pipe_b_name\":\"{}\",\"worker_session_secret\":\"{}\"}}",
            self.pipe_b_name.replace('\\', "\\\\"),
            self.worker_session_secret
        )
    }
    pub fn decode(input: &str) -> Result<Self, String> {
        if input.len() > BOOTSTRAP_PAYLOAD_MAX_BYTES {
            return Err("bootstrap payload exceeds 4KB".into());
        }
        let get = |key: &str| -> Result<String, String> {
            let marker = format!("\"{key}\":\"");
            let start = input.find(&marker).ok_or_else(|| format!("missing {key}"))? + marker.len();
            let rest = &input[start..];
            let mut out = String::new();
            let mut chars = rest.chars();
            while let Some(c) = chars.next() {
                if c == '"' {
                    return Ok(out);
                }
                if c == '\\' {
                    match chars.next().ok_or("bad escape")? {
                        '\\' => out.push('\\'),
                        '"' => out.push('"'),
                        _ => return Err("unsupported escape".into()),
                    }
                } else {
                    out.push(c);
                }
            }
            Err("unterminated string".into())
        };
        let p = Self {
            pipe_b_name: get("pipe_b_name")?,
            worker_session_secret: get("worker_session_secret")?,
        };
        p.validate()?;
        Ok(p)
    }
}

pub fn generate_worker_bootstrap_pipe_name() -> Result<String, String> {
    Ok(format!(r"\\.\pipe\rc-worker-bootstrap-{}", hex(&random_bytes(16)?)))
}

pub fn framing_selftest() {
    // Placeholder to keep helper references visible if refactored.
}

/// Broker owns both A (control) and B (action) pipe servers; bootstrap handoff payload
/// carries their names + a fresh worker session secret (v2.2 §6.4).
#[cfg(windows)]
pub struct BrokerPipeServers {
    pub control_a: NamedPipeServer,
    pub action_b: NamedPipeServer,
    pub bootstrap_payload: BootstrapPayload,
}

#[cfg(windows)]
impl BrokerPipeServers {
    pub fn create(sddl: &str) -> Result<Self, String> {
        let (a_name, b_name) = generate_broker_pipe_names()?;
        let secret = hex(&random_bytes(32)?);
        let control_a = NamedPipeServer::create(&a_name, sddl)?;
        let action_b = NamedPipeServer::create(&b_name, sddl)?;
        let bootstrap_payload = BootstrapPayload {
            pipe_a_name: a_name,
            pipe_b_name: b_name,
            worker_session_secret: secret,
        };
        bootstrap_payload.validate()?;
        Ok(Self {
            control_a,
            action_b,
            bootstrap_payload,
        })
    }
}

#[cfg(not(windows))]
pub fn random_bytes(_n: usize) -> Result<Vec<u8>, String> {
    Err("Windows only".into())
}
#[cfg(not(windows))]
pub fn random_pipe_names() -> Result<(String, String), String> {
    Err("Windows only".into())
}
#[cfg(not(windows))]
pub fn validate_sddl(_sddl: &str) -> Result<(), String> {
    Err("Windows only".into())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::thread;
    use std::time::Duration;

    #[test]
    fn sddl_profiles_validate_and_generate_unique_pipe_names() {
        let m1 = pipe_sddl(SddlProfile::M1SameUserSystem, None, None).unwrap();
        validate_sddl(&m1).unwrap();
        let m2 = pipe_sddl(
            SddlProfile::M2SupervisorBroker,
            Some("S-1-5-21-1-2-3-1001"),
            Some("S-1-5-21-1-2-3-1002"),
        )
        .unwrap();
        validate_sddl(&m2).unwrap();
        assert!(m2.contains("S-1-5-21-1-2-3-1001"));
        assert!(pipe_sddl(SddlProfile::M2SupervisorBroker, Some("bad"), Some("S-1-5-21-1")).is_err());
        let pair = BrokerPipeServers::create(&m1).unwrap();
        assert!(pair.control_a.name().starts_with(r"\\.\pipe\rc-a-"));
        assert!(pair.action_b.name().starts_with(r"\\.\pipe\rc-b-"));
        pair.bootstrap_payload.validate().unwrap();
        let b = generate_bootstrap_pipe_name().unwrap();
        assert!(b.starts_with(r"\\.\pipe\rc-bootstrap-"));
        assert_eq!(b.len(), r"\\.\pipe\rc-bootstrap-".len() + 32);
        let (a, b2) = generate_broker_pipe_names().unwrap();
        assert!(a.starts_with(r"\\.\pipe\rc-a-") && b2.starts_with(r"\\.\pipe\rc-b-"));
        assert_ne!(a, b2);
    }

    #[test]
    fn bootstrap_payload_roundtrip_and_4kb_limit() {
        let p = BootstrapPayload {
            pipe_a_name: r"\\.\pipe\rc-a-0123456789abcdef0123456789abcdef".into(),
            pipe_b_name: r"\\.\pipe\rc-b-0123456789abcdef0123456789abcdef".into(),
            worker_session_secret: "ab".repeat(32),
        };
        p.validate().unwrap();
        let encoded = p.encode();
        assert!(encoded.len() <= BOOTSTRAP_PAYLOAD_MAX_BYTES);
        let decoded = BootstrapPayload::decode(&encoded).unwrap();
        assert_eq!(decoded, p);
        assert!(BootstrapPayload::decode(&"x".repeat(4097)).is_err());
        let mut bad = p.clone();
        bad.pipe_b_name = r"C:\escape".into();
        assert!(bad.validate().is_err());
    }

    #[test]
    fn named_pipe_first_instance_flag_and_roundtrip() {
        let name = generate_bootstrap_pipe_name().unwrap();
        let sddl = pipe_sddl(SddlProfile::M1SameUserSystem, None, None).unwrap();
        let mut server = NamedPipeServer::create(&name, &sddl).unwrap();
        assert_eq!(server.name(), name);
        assert_eq!(server.sddl(), sddl);
        // Second server with same name must fail due to FILE_FLAG_FIRST_PIPE_INSTANCE.
        assert!(NamedPipeServer::create(&name, &sddl).is_err());

        let cname = name.clone();
        let client = thread::spawn(move || {
            let mut c = PipeClient::connect(&cname).expect("client connect");
            c.write_all(b"ping").unwrap();
            let mut buf = [0u8; 4];
            c.read_exact(&mut buf).unwrap();
            assert_eq!(&buf, b"pong");
        });
        // Give client connect a moment; ConnectNamedPipe blocks until client opens.
        thread::sleep(Duration::from_millis(20));
        server.connect().unwrap();
        let mut buf = [0u8; 4];
        server.read_exact(&mut buf).unwrap();
        assert_eq!(&buf, b"ping");
        server.write_all(b"pong").unwrap();
        client.join().unwrap();
        server.disconnect();
    }

    #[test]
    fn m2_role_sddl_profiles_and_peer_sid_creation_time_validation() {
        let cur = current_process_identity().unwrap();
        assert!(cur.sid.starts_with("S-1-"));
        assert!(cur.creation_time_100ns > 0);
        let sddl_b = pipe_sddl(SddlProfile::M2SupervisorBroker, Some(&cur.sid), Some(&cur.sid)).unwrap();
        let sddl_w = pipe_sddl(SddlProfile::M2SupervisorWorker, Some(&cur.sid), Some(&cur.sid)).unwrap();
        assert!(sddl_b.contains(&cur.sid));
        assert!(sddl_w.contains(&cur.sid));
        validate_sddl(&sddl_b).unwrap();
        validate_sddl(&sddl_w).unwrap();
        assert!(pipe_sddl(SddlProfile::M2SupervisorWorker, Some("not-a-sid"), Some(&cur.sid)).is_err());

        let name = generate_bootstrap_pipe_name().unwrap();
        let mut server = NamedPipeServer::create(&name, &sddl_w).unwrap();
        let cname = name.clone();
        let t = thread::spawn(move || {
            let c = PipeClient::connect(&cname).unwrap();
            // Client-side server identity check (supervisor SID + creation time).
            let sid = c.validate_server_peer(&current_process_identity().unwrap().sid, None).unwrap();
            assert_eq!(sid.pid, std::process::id());
            t_sleep(&c);
        });
        thread::sleep(Duration::from_millis(30));
        server.connect().unwrap();
        let peer = server.validate_client_peer(&cur.sid, Some(cur.creation_time_100ns)).unwrap();
        assert_eq!(peer.pid, std::process::id());
        assert_eq!(peer.sid, cur.sid);
        assert!(server.validate_client_peer("S-1-5-18", None).is_err());
        assert!(server.validate_client_peer(&cur.sid, Some(cur.creation_time_100ns + 1)).is_err());
        t.join().unwrap();
        server.disconnect();
    }

    fn t_sleep(_c: &PipeClient) {
        thread::sleep(Duration::from_millis(50));
    }
}