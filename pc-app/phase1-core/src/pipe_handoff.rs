//! Two-layer bootstrap handoff + worker child process start skeleton (v2.3 R4-P2-08).
//!
//! Layer 1: Supervisor creates `\\.\pipe\rc-bootstrap-<random>` server; Broker inherits a
//! pipe client HANDLE via `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` and sends `BootstrapPayload`
//! (A/B pipe names + worker session secret) over the inherited handle.
//! Layer 2: Supervisor creates `\\.\pipe\rc-worker-bootstrap-<random>` server; worker
//! inherits the client handle, receives only B pipe name + secret, closes bootstrap, then
//! connects Broker B pipe as client.
//!
//! This module provides the compile-tested Windows primitives and local loopback tests.
//! It does not launch a real worker or Chrome in G1; peer SID/PID/creation-time checks and
//! restricted worker tokens are integration items listed in the WP2 report.

use crate::pipe::{
    generate_bootstrap_pipe_name, generate_worker_bootstrap_pipe_name, pipe_sddl, random_bytes,
    read_framed_utf8, write_framed_utf8, BootstrapPayload, NamedPipeServer, PipeClient,
    SddlProfile, WorkerBootstrapPayload,
};
use std::ptr;

#[cfg(windows)]
mod win {
    use super::*;
    use std::ffi::c_void;
    use std::mem::size_of;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetHandleInformation, GetLastError, HANDLE, HANDLE_FLAG_INHERIT,
    };
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, DeleteProcThreadAttributeList, GetCurrentProcess, GetExitCodeProcess,
        InitializeProcThreadAttributeList, TerminateProcess, UpdateProcThreadAttribute,
        WaitForSingleObject, CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT,
        EXTENDED_STARTUPINFO_PRESENT, INFINITE, LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION,
        PROC_THREAD_ATTRIBUTE_HANDLE_LIST, STARTUPINFOEXW,
    };

    /// Owns a `PROC_THREAD_ATTRIBUTE_LIST` initialized with `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`.
    /// The handle array and attribute buffer stay alive until `CreateProcessW` returns.
    pub struct ProcThreadAttributeList {
        buf: Vec<usize>,
        handles: Vec<HANDLE>,
        ptr: LPPROC_THREAD_ATTRIBUTE_LIST,
        initialized: bool,
    }

    unsafe impl Send for ProcThreadAttributeList {}

    impl ProcThreadAttributeList {
        pub fn handle_list(handles: &[HANDLE]) -> Result<Self, String> {
            if handles.is_empty() {
                return Err("handle list must not be empty".into());
            }
            let mut size: usize = 0;
            unsafe {
                InitializeProcThreadAttributeList(ptr::null_mut(), 1, 0, &mut size);
            }
            if size == 0 {
                return Err("InitializeProcThreadAttributeList size query failed".into());
            }
            let words = (size + size_of::<usize>() - 1) / size_of::<usize>();
            let mut buf = vec![0usize; words];
            let ptr = buf.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST;
            let ok = unsafe { InitializeProcThreadAttributeList(ptr, 1, 0, &mut size) };
            if ok == 0 {
                return Err(format!("InitializeProcThreadAttributeList failed: {}", unsafe { GetLastError() }));
            }
            let hs: Vec<HANDLE> = handles.to_vec();
            let cb = hs.len() * size_of::<HANDLE>();
            let ok = unsafe {
                UpdateProcThreadAttribute(
                    ptr,
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                    hs.as_ptr() as *const c_void,
                    cb,
                    ptr::null_mut(),
                    ptr::null(),
                )
            };
            if ok == 0 {
                let e = unsafe { GetLastError() };
                unsafe { DeleteProcThreadAttributeList(ptr) };
                return Err(format!("UpdateProcThreadAttribute failed: {e}"));
            }
            Ok(Self {
                buf,
                handles: hs,
                ptr,
                initialized: true,
            })
        }

        pub fn raw(&self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
            self.ptr
        }
        pub fn handle_count(&self) -> usize {
            self.handles.len()
        }
    }

    impl Drop for ProcThreadAttributeList {
        fn drop(&mut self) {
            if self.initialized {
                unsafe {
                    DeleteProcThreadAttributeList(self.ptr);
                }
            }
            let _ = (&self.buf, &self.handles);
        }
    }

    #[derive(Debug)]
    pub struct SpawnedChild {
        process: HANDLE,
        pub pid: u32,
    }

    impl SpawnedChild {
        pub fn wait_for_exit(&mut self, timeout_ms: u32) -> Result<Option<u32>, String> {
            let wait = unsafe { WaitForSingleObject(self.process, timeout_ms) };
            if wait == 258 {
                return Ok(None);
            }
            if wait != 0 {
                return Err(format!("WaitForSingleObject failed: {wait}"));
            }
            let mut code: u32 = 0;
            if unsafe { GetExitCodeProcess(self.process, &mut code) } == 0 {
                return Err(format!("GetExitCodeProcess failed: {}", unsafe { GetLastError() }));
            }
            Ok(Some(code))
        }

        pub fn wait_exit_code(&mut self, timeout_ms: u32) -> Result<u32, String> {
            let wait = if timeout_ms == 0 { INFINITE } else { timeout_ms };
            let w = unsafe { WaitForSingleObject(self.process, wait) };
            if w != 0 {
                return Err(format!("WaitForSingleObject failed/timeout: {w}"));
            }
            let mut code: u32 = 0;
            if unsafe { GetExitCodeProcess(self.process, &mut code) } == 0 {
                return Err(format!("GetExitCodeProcess failed: {}", unsafe { GetLastError() }));
            }
            Ok(code)
        }

        /// Terminate the child (timeout reclamation). Caller must wait/reap afterwards.
        pub fn terminate(&mut self, exit_code: u32) -> Result<(), String> {
            let ok = unsafe { TerminateProcess(self.process, exit_code) };
            if ok == 0 {
                return Err(format!("TerminateProcess failed: {}", unsafe { GetLastError() }));
            }
            Ok(())
        }

        /// Wait up to `timeout_ms`; on timeout terminate with `kill_exit_code` and reap.
        /// Returns `(exit_code, was_killed_on_timeout)`.
        pub fn wait_or_kill(&mut self, timeout_ms: u32, kill_exit_code: u32) -> Result<(u32, bool), String> {
            if let Some(code) = self.wait_for_exit(timeout_ms)? {
                return Ok((code, false));
            }
            self.terminate(kill_exit_code)?;
            let code = self.wait_exit_code(5_000)?;
            Ok((code, true))
        }
    }

    impl Drop for SpawnedChild {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.process);
            }
        }
    }

    /// CreateProcessW skeleton using `EXTENDED_STARTUPINFO_PRESENT` +
    /// `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` and `bInheritHandles=TRUE`. Only the listed
    /// handles are inherited (not other inheritable handles in the parent).
    pub fn spawn_with_inherited_handles(
        exe: &str,
        command_line: &str,
        handles: &[HANDLE],
    ) -> Result<SpawnedChild, String> {
        let attr = ProcThreadAttributeList::handle_list(handles)?;
        let exe_w: Vec<u16> = exe.encode_utf16().chain(std::iter::once(0)).collect();
        let mut cmd_w: Vec<u16> = command_line.encode_utf16().chain(std::iter::once(0)).collect();
        let mut si: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
        si.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        si.lpAttributeList = attr.raw();
        let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        let flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT;
        let ok = unsafe {
            CreateProcessW(
                exe_w.as_ptr(),
                cmd_w.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                1,
                flags,
                ptr::null(),
                ptr::null(),
                &si.StartupInfo,
                &mut pi,
            )
        };
        if ok == 0 {
            return Err(format!("CreateProcessW failed: win32 error {}", unsafe { GetLastError() }));
        }
        unsafe {
            CloseHandle(pi.hThread);
        }
        // Keep attribute list alive across CreateProcessW; drop happens at return.
        drop(attr);
        Ok(SpawnedChild {
            process: pi.hProcess,
            pid: pi.dwProcessId,
        })
    }

    pub fn handle_is_inheritable(h: HANDLE) -> Result<bool, String> {
        let mut flags: u32 = 0;
        let ok = unsafe { GetHandleInformation(h, &mut flags) };
        if ok == 0 {
            return Err(format!("GetHandleInformation failed: {}", unsafe { GetLastError() }));
        }
        Ok(flags & HANDLE_FLAG_INHERIT != 0)
    }

    /// Opaque non-inheritable pseudo handle useful only to exercise attribute list creation.
    pub fn current_process_handle() -> HANDLE {
        unsafe { GetCurrentProcess() }
    }
}

#[cfg(windows)]
pub use win::{
    current_process_handle, handle_is_inheritable, spawn_with_inherited_handles,
    ProcThreadAttributeList, SpawnedChild,
};

#[cfg(windows)]
pub fn supervisor_create_bootstrap_server() -> Result<NamedPipeServer, String> {
    let name = generate_bootstrap_pipe_name()?;
    let sddl = pipe_sddl(SddlProfile::M1SameUserSystem, None, None)?;
    NamedPipeServer::create(&name, &sddl)
}

#[cfg(windows)]
pub fn supervisor_create_worker_bootstrap_server() -> Result<NamedPipeServer, String> {
    let name = generate_worker_bootstrap_pipe_name()?;
    let sddl = pipe_sddl(SddlProfile::M1SameUserSystem, None, None)?;
    NamedPipeServer::create(&name, &sddl)
}

/// Production SDDL helper: Layer 1 bootstrap pipe SDDL = Supervisor SID + Broker SID only.
#[cfg(windows)]
pub fn supervisor_create_bootstrap_server_production(
    supervisor_sid: &str,
    broker_sid: &str,
) -> Result<NamedPipeServer, String> {
    let name = generate_bootstrap_pipe_name()?;
    let sddl = pipe_sddl(SddlProfile::M2SupervisorBroker, Some(supervisor_sid), Some(broker_sid))?;
    NamedPipeServer::create(&name, &sddl)
}

/// Production SDDL helper: Layer 2 worker bootstrap pipe SDDL = Supervisor SID + Worker SID only.
#[cfg(windows)]
pub fn supervisor_create_worker_bootstrap_server_production(
    supervisor_sid: &str,
    worker_sid: &str,
) -> Result<NamedPipeServer, String> {
    let name = generate_worker_bootstrap_pipe_name()?;
    let sddl = pipe_sddl(SddlProfile::M2SupervisorWorker, Some(supervisor_sid), Some(worker_sid))?;
    NamedPipeServer::create(&name, &sddl)
}

/// Pick up a peer process's identity via Win32 (PID from the named-pipe kernel handle, then
/// user SID + creation time). Used by all four bootstrap peer checks.
#[cfg(windows)]
pub fn process_identity_for_pid(pid: u32) -> Result<crate::pipe::PeerProcessIdentity, String> {
    crate::pipe::process_identity(pid)
}

/// Layer 1 Broker side: adopt inherited handle, send BootstrapPayload, close bootstrap.
#[cfg(windows)]
pub fn broker_send_bootstrap_over_inherited(raw_handle: windows_sys::Win32::Foundation::HANDLE, payload: &BootstrapPayload) -> Result<(), String> {
    payload.validate()?;
    let mut client = unsafe { PipeClient::from_raw_handle(raw_handle)? };
    let encoded = payload.encode();
    let mut write = |b: &[u8]| client.write_all(b);
    write_framed_utf8(&mut write, &encoded)?;
    // `client` closes on drop here (bootstrap use-and-close).
    Ok(())
}

/// Layer 1 Supervisor side: accept once, read framed payload, close bootstrap.
#[cfg(windows)]
pub fn supervisor_read_bootstrap(server: &mut NamedPipeServer) -> Result<BootstrapPayload, String> {
    server.connect()?;
    let mut read = |b: &mut [u8]| server.read_exact(b);
    let text = read_framed_utf8(&mut read)?;
    let payload = BootstrapPayload::decode(&text)?;
    Ok(payload)
}

/// Layer 2 Supervisor side: send only B pipe name + secret over worker bootstrap pipe.
#[cfg(windows)]
pub fn supervisor_send_worker_bootstrap(server: &mut NamedPipeServer, payload: &WorkerBootstrapPayload) -> Result<(), String> {
    payload.validate()?;
    server.connect()?;
    let encoded = payload.encode();
    let mut write = |b: &[u8]| server.write_all(b);
    write_framed_utf8(&mut write, &encoded)
}

/// Layer 2 worker side: adopt inherited handle, read B pipe name + secret, close bootstrap.
#[cfg(windows)]
pub fn worker_read_bootstrap_over_inherited(raw_handle: windows_sys::Win32::Foundation::HANDLE) -> Result<WorkerBootstrapPayload, String> {
    let mut client = unsafe { PipeClient::from_raw_handle(raw_handle)? };
    let mut read = |b: &mut [u8]| client.read_exact(b);
    let text = read_framed_utf8(&mut read)?;
    WorkerBootstrapPayload::decode(&text)
}

pub fn random_handle_marker() -> Result<Vec<u8>, String> {
    random_bytes(4)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::pipe::BrokerPipeServers;
    use std::thread;

    #[test]
    fn broker_bootstrap_layer_roundtrip_over_named_pipe() {
        let mut server = supervisor_create_bootstrap_server().unwrap();
        let client_name = server.name().to_string();
        let pair = BrokerPipeServers::create(server.sddl()).unwrap();
        let payload = pair.bootstrap_payload.clone();
        // Verify two-layer payload shapes before send.
        let worker_payload = WorkerBootstrapPayload {
            pipe_b_name: payload.pipe_b_name.clone(),
            worker_session_secret: payload.worker_session_secret.clone(),
        };
        worker_payload.validate().unwrap();
        let worker_text = worker_payload.encode();
        let worker_dec = WorkerBootstrapPayload::decode(&worker_text).unwrap();
        assert_eq!(worker_dec, worker_payload);
        assert!(!worker_text.contains("pipe_a_name"));
        let mut bad = worker_payload.clone();
        bad.pipe_b_name = r"\\.\pipe\rc-a-0123456789abcdef0123456789abcdef".into();
        assert!(bad.validate().is_err());

        let p2 = payload.clone();
        let t = thread::spawn(move || {
            let mut c = PipeClient::connect(&client_name).unwrap();
            let mut write = |b: &[u8]| c.write_all(b);
            write_framed_utf8(&mut write, &p2.encode()).unwrap();
        });
        let got = supervisor_read_bootstrap(&mut server).unwrap();
        assert_eq!(got, payload);
        t.join().unwrap();
        drop(server);
    }

    #[test]
    fn worker_bootstrap_layer_roundtrip_and_inheritable_handle_flag() {
        let mut server = supervisor_create_worker_bootstrap_server().unwrap();
        let client_name = server.name().to_string();
        let payload = WorkerBootstrapPayload {
            pipe_b_name: r"\\.\pipe\rc-b-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
            worker_session_secret: "cd".repeat(32),
        };
        let t = thread::spawn(move || {
            let mut c = PipeClient::connect(&client_name).unwrap();
            let mut read = |b: &mut [u8]| c.read_exact(b);
            read_framed_utf8(&mut read).unwrap()
        });
        supervisor_send_worker_bootstrap(&mut server, &payload).unwrap();
        let got_text = t.join().unwrap();
        let got = WorkerBootstrapPayload::decode(&got_text).unwrap();
        assert_eq!(got, payload);

        // Create an inheritable client handle and verify HANDLE_FLAG_INHERIT is really set.
        let mut server2 = supervisor_create_bootstrap_server().unwrap();
        let cname = server2.name().to_string();
        let client = PipeClient::connect_inheritable(&cname).unwrap();
        assert!(handle_is_inheritable(client.as_raw_handle()).unwrap());
        // Server accepts the already-connected client (ERROR_PIPE_CONNECTED is OK).
        server2.connect().unwrap();
        drop(client);
        drop(server2);
    }

    #[test]
    fn proc_thread_attribute_handle_list_builds_and_neutral_child_exits() {
        // Compile/execute the PROC_THREAD_ATTRIBUTE_HANDLE_LIST path with a harmless
        // `cmd /c exit 0` child (never a worker or browser). No secret is passed.
        let mut server = supervisor_create_bootstrap_server().unwrap();
        let cname = server.name().to_string();
        let client = PipeClient::connect_inheritable(&cname).unwrap();
        assert!(handle_is_inheritable(client.as_raw_handle()).unwrap());
        server.connect().unwrap();
        let attr = ProcThreadAttributeList::handle_list(&[client.as_raw_handle()]).unwrap();
        assert_eq!(attr.handle_count(), 1);
        drop(attr); // DeleteProcThreadAttributeList must not crash on a valid list.
        let mut child = spawn_with_inherited_handles(
            r"C:\Windows\System32\cmd.exe",
            r"C:\Windows\System32\cmd.exe /c exit 0",
            &[client.as_raw_handle()],
        )
        .unwrap();
        assert!(child.pid > 0);
        assert_eq!(child.wait_exit_code(10_000).unwrap(), 0);
        // Pseudo-handle sanity for attribute construction (not used for child inheritance).
        assert!(!current_process_handle().is_null());
        drop(client);
        drop(server);
        let _ = random_handle_marker().unwrap();
    }

    #[test]
    fn production_sddl_helpers_and_peer_identity_for_pid() {
        let cur = crate::pipe::current_process_identity().unwrap();
        let id = process_identity_for_pid(cur.pid).unwrap();
        assert_eq!(id.sid, cur.sid);
        assert_eq!(id.creation_time_100ns, cur.creation_time_100ns);

        let a = supervisor_create_bootstrap_server_production(&cur.sid, &cur.sid).unwrap();
        // Contract v2.3 R4-P2-08: Layer-1 bootstrap `\\.\pipe\rc-bootstrap-<random>`.
        assert!(a.name().starts_with(r"\\.\pipe\rc-bootstrap-"), "{}", a.name());
        assert!(a.sddl().contains(&cur.sid));
        drop(a);

        let b = supervisor_create_worker_bootstrap_server_production(&cur.sid, &cur.sid).unwrap();
        // Layer-2 worker bootstrap `\\.\pipe\rc-worker-bootstrap-<random>`.
        assert!(b.name().starts_with(r"\\.\pipe\rc-worker-bootstrap-"), "{}", b.name());
        assert!(b.sddl().contains(&cur.sid));
        drop(b);

        assert!(supervisor_create_bootstrap_server_production("not-a-sid", &cur.sid).is_err());
        assert!(supervisor_create_worker_bootstrap_server_production(&cur.sid, "not-a-sid").is_err());
    }
}