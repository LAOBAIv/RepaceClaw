//! WP5 restricted-token three-process bootstrap spike (example only; not production, not wired).
//!
//! Launches three independent processes, each with its own `CreateRestrictedToken(DISABLE_MAX_PRIVILEGE)`
//! token:
//!   supervisor -> Broker (Layer-1 bootstrap inherited HANDLE -> A/B pipe names + session secret)
//!              -> Worker  (Layer-2 inherited HANDLE -> B pipe name + secret only)
//! Broker/Worker never receive the bootstrap secret in argv or environment; they read it over the
//! inherited named-pipe HANDLE (closed immediately after bootstrap), then connect Broker B pipe.
//! All named pipes use the M2 production SDDL builder (explicit SIDs only), peer SID/PID/creation
//! time checks are enforced via Win32, and all three roles report their own argv/env secret scan.
//!
//! Local-only spike: loopback/pipe only, no browser, no network, no install.
//! Run:
//!   cargo run --offline -j 1 --example wp5_restricted_bootstrap -- launch --workdir <dir>

use repaceclaw_phase1_core::json::{self, Json};
use repaceclaw_phase1_core::pipe::{
    pipe_sddl, read_framed_utf8, write_framed_utf8, BootstrapPayload, BrokerPipeServers,
    NamedPipeServer, PeerProcessIdentity, PipeClient, SddlProfile, WorkerBootstrapPayload,
};
use repaceclaw_phase1_core::pipe_handoff::{
    process_identity_for_pid, supervisor_create_bootstrap_server_production,
    supervisor_create_worker_bootstrap_server_production, ProcThreadAttributeList,
};
use repaceclaw_phase1_core::sha256::sha256_hex;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use repaceclaw_phase1_core::pipe::{current_process_identity, PeerProcessIdentity as Identity};
#[cfg(windows)]
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE};
#[cfg(windows)]
use windows_sys::Win32::Security::{
    CreateRestrictedToken, CreateWellKnownSid, GetTokenInformation, IsTokenRestricted,
    SID_AND_ATTRIBUTES, TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE, TOKEN_QUERY, TOKEN_USER,
    TokenUser, WinAuthenticatedUserSid, WinBuiltinUsersSid, WinWorldSid, DISABLE_MAX_PRIVILEGE,
};
use windows_sys::Win32::Security::PSID;
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{
    CreateProcessAsUserW, GetCurrentProcess, GetExitCodeProcess, OpenProcessToken, TerminateProcess,
    WaitForSingleObject, CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT,
    EXTENDED_STARTUPINFO_PRESENT, PROCESS_INFORMATION, STARTUPINFOEXW, STARTUPINFOW,
};

fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis()
}

fn esc(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

fn log_role(work: &Path, role: &str, msg: &str) {
    let _ = std::fs::create_dir_all(work);
    let line = format!("{{\"ts_unix_ms\":{},\"role\":\"{}\",\"msg\":\"{}\"}}\n", now_ms(), esc(role), esc(msg));
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(work.join(format!("{role}.log"))) {
        let _ = f.write_all(line.as_bytes());
    }
}

fn write_result(work: &Path, role: &str, body: &str) -> Result<(), String> {
    std::fs::create_dir_all(work).map_err(|e| format!("mkdir workdir: {e}"))?;
    std::fs::write(work.join(format!("result-{role}.json")), body).map_err(|e| format!("write result-{role}: {e}"))
}

fn arg_val(args: &[String], key: &str) -> Result<String, String> {
    args.windows(2)
        .find(|w| w[0] == key)
        .map(|w| w[1].clone())
        .ok_or_else(|| format!("missing argument {key}"))
}

fn arg_parse<T: std::str::FromStr>(args: &[String], key: &str) -> Result<T, String> {
    arg_val(args, key)?.parse::<T>().map_err(|_| format!("invalid value for {key}"))
}

fn parse_frame(text: &str) -> Result<Json, String> {
    json::parse(text).map_err(|e| format!("json parse: {e:?}"))
}

fn jstr<'a>(v: &'a Json, key: &str) -> Result<&'a str, String> {
    v.get(key).and_then(Json::as_str).ok_or_else(|| format!("missing/str json field {key}"))
}

fn ju64(v: &Json, key: &str) -> Result<u64, String> {
    v.get(key).and_then(Json::as_u64).ok_or_else(|| format!("missing/u64 json field {key}"))
}

fn read_server_frame(server: &mut NamedPipeServer) -> Result<String, String> {
    let mut r = |b: &mut [u8]| server.read_exact(b);
    read_framed_utf8(&mut r)
}

fn write_server_frame(server: &mut NamedPipeServer, text: &str) -> Result<(), String> {
    let mut w = |b: &[u8]| server.write_all(b);
    write_framed_utf8(&mut w, text)
}

fn read_client_frame(client: &mut PipeClient) -> Result<String, String> {
    let mut r = |b: &mut [u8]| client.read_exact(b);
    read_framed_utf8(&mut r)
}

fn write_client_frame(client: &mut PipeClient, text: &str) -> Result<(), String> {
    let mut w = |b: &[u8]| client.write_all(b);
    write_framed_utf8(&mut w, text)
}

fn secret_in_argv(secret: &str) -> bool {
    std::env::args().any(|a| a.contains(secret))
}

fn secret_in_env(secret: &str) -> bool {
    std::env::vars().any(|(k, v)| k.contains(secret) || v.contains(secret))
}

#[cfg(windows)]
struct ChildProc {
    process: HANDLE,
    pid: u32,
}

#[cfg(windows)]
unsafe impl Send for ChildProc {}

#[cfg(windows)]
impl ChildProc {
    fn wait_or_kill(&mut self, timeout_ms: u32, kill_code: u32) -> Result<(u32, bool), String> {
        let w = unsafe { WaitForSingleObject(self.process, timeout_ms) };
        if w == 258 {
            let ok = unsafe { TerminateProcess(self.process, kill_code) };
            if ok == 0 {
                return Err(format!("TerminateProcess failed: {}", unsafe { GetLastError() }));
            }
            let w2 = unsafe { WaitForSingleObject(self.process, 5000) };
            if w2 != 0 {
                return Err(format!("wait after TerminateProcess failed: {w2}"));
            }
            let mut code = 0u32;
            if unsafe { GetExitCodeProcess(self.process, &mut code) } == 0 {
                return Err(format!("GetExitCodeProcess failed: {}", unsafe { GetLastError() }));
            }
            return Ok((code, true));
        }
        if w != 0 {
            return Err(format!("WaitForSingleObject failed: {w}"));
        }
        let mut code = 0u32;
        if unsafe { GetExitCodeProcess(self.process, &mut code) } == 0 {
            return Err(format!("GetExitCodeProcess failed: {}", unsafe { GetLastError() }));
        }
        Ok((code, false))
    }
}

#[cfg(windows)]
impl Drop for ChildProc {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.process);
        }
    }
}

#[cfg(windows)]
fn is_self_restricted() -> Result<bool, String> {
    let mut token: HANDLE = std::ptr::null_mut();
    let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) };
    if ok == 0 {
        return Err(format!("OpenProcessToken(QUERY) failed: {}", unsafe { GetLastError() }));
    }
    let restricted = unsafe { IsTokenRestricted(token) } != 0;
    unsafe {
        CloseHandle(token);
    }
    Ok(restricted)
}

#[cfg(windows)]
fn spawn_restricted(exe: &str, cmdline: &str, handles: &[HANDLE]) -> Result<ChildProc, String> {
    let mut token: HANDLE = std::ptr::null_mut();
    let ok = unsafe {
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY,
            &mut token,
        )
    };
    if ok == 0 {
        return Err(format!("OpenProcessToken failed: win32 {}", unsafe { GetLastError() }));
    }
    // Restricting SIDs: current user SID + Everyone. The resulting token is a true restricted
    // token (`IsTokenRestricted` true) and still permits own files/pipes via explicit user SID.
    let mut needed: u32 = 0;
    unsafe {
        GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut needed);
    }
    if needed == 0 {
        unsafe { CloseHandle(token); }
        return Err("GetTokenInformation(TokenUser) size query failed".into());
    }
    let mut user_buf = vec![0u8; needed as usize];
    let ok = unsafe {
        GetTokenInformation(
            token,
            TokenUser,
            user_buf.as_mut_ptr() as *mut std::ffi::c_void,
            needed,
            &mut needed,
        )
    };
    if ok == 0 {
        let e = unsafe { GetLastError() };
        unsafe { CloseHandle(token); }
        return Err(format!("GetTokenInformation(TokenUser) failed: win32 {e}"));
    }
    let user_sid: PSID = unsafe { (*(user_buf.as_ptr() as *const TOKEN_USER)).User.Sid };
    let mut world_buf = [0u8; 128];
    let mut world_len: u32 = world_buf.len() as u32;
    let ok = unsafe {
        CreateWellKnownSid(
            WinWorldSid,
            std::ptr::null_mut(),
            world_buf.as_mut_ptr() as PSID,
            &mut world_len,
        )
    };
    if ok == 0 {
        let e = unsafe { GetLastError() };
        unsafe { CloseHandle(token); }
        return Err(format!("CreateWellKnownSid(WinWorldSid) failed: win32 {e}"));
    }
    let mut auth_buf = [0u8; 128];
    let mut auth_len: u32 = auth_buf.len() as u32;
    if unsafe {
        CreateWellKnownSid(WinAuthenticatedUserSid, std::ptr::null_mut(), auth_buf.as_mut_ptr() as PSID, &mut auth_len)
    } == 0
    {
        let e = unsafe { GetLastError() };
        unsafe { CloseHandle(token); }
        return Err(format!("CreateWellKnownSid(AuthenticatedUsers) failed: win32 {e}"));
    }
    let mut users_buf = [0u8; 128];
    let mut users_len: u32 = users_buf.len() as u32;
    if unsafe {
        CreateWellKnownSid(WinBuiltinUsersSid, std::ptr::null_mut(), users_buf.as_mut_ptr() as PSID, &mut users_len)
    } == 0
    {
        let e = unsafe { GetLastError() };
        unsafe { CloseHandle(token); }
        return Err(format!("CreateWellKnownSid(BuiltinUsers) failed: win32 {e}"));
    }
    // Restricting SIDs match the local ACLs for this workspace (Authenticated Users/Users)
    // plus own user SID and Everyone; Administrators is NOT included (normal token has it
    // deny-only anyway), so the restricted token cannot use admin group access.
    let restrict_sids = [
        SID_AND_ATTRIBUTES { Sid: user_sid, Attributes: 0 },
        SID_AND_ATTRIBUTES { Sid: world_buf.as_mut_ptr() as PSID, Attributes: 0 },
        SID_AND_ATTRIBUTES { Sid: auth_buf.as_mut_ptr() as PSID, Attributes: 0 },
        SID_AND_ATTRIBUTES { Sid: users_buf.as_mut_ptr() as PSID, Attributes: 0 },
    ];
    let mut restricted: HANDLE = std::ptr::null_mut();
    let ok = unsafe {
        CreateRestrictedToken(
            token,
            DISABLE_MAX_PRIVILEGE,
            0,
            std::ptr::null(),
            0,
            std::ptr::null(),
            restrict_sids.len() as u32,
            restrict_sids.as_ptr(),
            &mut restricted,
        )
    };
    let create_err = unsafe { GetLastError() };
    unsafe {
        CloseHandle(token);
    }
    drop(user_buf);
    if ok == 0 {
        return Err(format!("CreateRestrictedToken failed: win32 {create_err}"));
    }

    let exe_w: Vec<u16> = exe.encode_utf16().chain(std::iter::once(0)).collect();
    let mut cmd_w: Vec<u16> = cmdline.encode_utf16().chain(std::iter::once(0)).collect();
    let attr_opt = if handles.is_empty() {
        None
    } else {
        Some(ProcThreadAttributeList::handle_list(handles)?)
    };
    let mut si_ex: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
    let mut si_plain: STARTUPINFOW = unsafe { std::mem::zeroed() };
    let mut flags = CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT;
    let si_ptr: *const STARTUPINFOW = if let Some(attr) = attr_opt.as_ref() {
        si_ex.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
        si_ex.lpAttributeList = attr.raw();
        flags |= EXTENDED_STARTUPINFO_PRESENT;
        &si_ex.StartupInfo as *const STARTUPINFOW
    } else {
        si_plain.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        &si_plain as *const STARTUPINFOW
    };
    let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    let inherit = if handles.is_empty() { 0 } else { 1 };
    let ok = unsafe {
        CreateProcessAsUserW(
            restricted,
            exe_w.as_ptr(),
            cmd_w.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            inherit,
            flags,
            std::ptr::null(),
            std::ptr::null(),
            si_ptr,
            &mut pi,
        )
    };
    let create_err = unsafe { GetLastError() };
    unsafe {
        CloseHandle(restricted);
    }
    drop(attr_opt);
    if ok == 0 {
        return Err(format!("CreateProcessAsUserW failed: win32 {create_err}"));
    }
    unsafe {
        CloseHandle(pi.hThread);
    }
    Ok(ChildProc { process: pi.hProcess, pid: pi.dwProcessId })
}

#[cfg(windows)]
fn exe_path_string() -> Result<String, String> {
    let p = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    Ok(p.to_string_lossy().into_owned())
}

fn write_role_error(work: &Path, role: &str, err: &str) {
    let body = format!(
        "{{\"role\":\"{}\",\"ok\":false,\"error\":\"{}\"}}\n",
        esc(role),
        esc(err)
    );
    let _ = write_result(work, role, &body);
    log_role(work, role, &format!("ERROR: {err}"));
}

// ------------------------------- supervisor -------------------------------

#[cfg(windows)]
fn run_supervisor(_args: &[String], work: &Path) -> Result<(), String> {
    log_role(work, "supervisor", "start");
    let restricted = is_self_restricted()?;
    if !restricted {
        return Err("supervisor is not running under a restricted token".into());
    }
    let me: Identity = current_process_identity().map_err(|e| format!("self identity: {e}"))?;
    let sid = me.sid.clone();
    let exe = exe_path_string()?;

    // Layer 1: Supervisor creates bootstrap server, connects inheritable client, spawns Broker.
    let mut l1_server = supervisor_create_bootstrap_server_production(&sid, &sid)?;
    let l1_sddl = l1_server.sddl().to_string();
    let l1_name = l1_server.name().to_string();
    let l1_client = PipeClient::connect_inheritable(&l1_name)?;
    let handle_str = l1_client.as_raw_handle() as usize;
    let broker_cmdline = format!(
        "\"{exe}\" broker --workdir \"{}\" --bootstrap-handle {handle_str} --expected-supervisor-sid {sid} --expected-supervisor-pid {} --expected-supervisor-created {}",
        work.to_string_lossy(), me.pid, me.creation_time_100ns
    );
    let mut broker_child = spawn_restricted(&exe, &broker_cmdline, &[l1_client.as_raw_handle()])
        .map_err(|e| format!("spawn broker restricted: {e}"))?;
    let broker_pid = broker_child.pid;
    drop(l1_client);
    let broker_ident: PeerProcessIdentity = process_identity_for_pid(broker_pid)?;
    if !broker_ident.sid.eq_ignore_ascii_case(&sid) || broker_ident.creation_time_100ns == 0 {
        return Err("broker spawn identity SID/creation time invalid".into());
    }
    let broker_spawn_identity_ok =
        broker_ident.sid.eq_ignore_ascii_case(&sid) && broker_ident.creation_time_100ns != 0;
    log_role(work, "supervisor", &format!("broker spawned pid={broker_pid} restricted_spawn=true"));

    l1_server.connect()?;
    // Win32 fact: the inherited client HANDLE was created by Supervisor (`connect_inheritable`),
    // so GetNamedPipeClientProcessId on the bootstrap server reports Supervisor (the creator),
    // not the child. Validate that expectation explicitly; actual child identity is checked via
    // process_identity_for_pid(spawned pid), while the child validates Supervisor's server peer.
    let l1_creator = l1_server.validate_client_peer(&sid, Some(me.creation_time_100ns))
        .map_err(|e| format!("layer1 inherited client creator validation: {e}"))?;
    if l1_creator.pid != me.pid {
        return Err(format!("layer1 inherited client creator pid {} != supervisor {}", l1_creator.pid, me.pid));
    }
    let l1_text = read_server_frame(&mut l1_server)?;
    drop(l1_server);
    let payload = BootstrapPayload::decode(&l1_text).map_err(|e| format!("decode bootstrap payload: {e}"))?;
    log_role(work, "supervisor", "layer1 bootstrap payload received and peer validated");

    let secret = payload.worker_session_secret.clone();
    let secret_sha = sha256_hex(secret.as_bytes());
    let secret_in_sup_argv = secret_in_argv(&secret);
    let secret_in_sup_env = secret_in_env(&secret);
    let broker_cmdline_has_secret = broker_cmdline.contains(&secret);

    // Layer 2: Supervisor creates worker bootstrap server, spawns Worker, sends B name + secret.
    let mut l2_server = supervisor_create_worker_bootstrap_server_production(&sid, &sid)?;
    let l2_sddl = l2_server.sddl().to_string();
    let l2_name = l2_server.name().to_string();
    let l2_client = PipeClient::connect_inheritable(&l2_name)?;
    let w_handle_str = l2_client.as_raw_handle() as usize;
    let worker_cmdline = format!(
        "\"{exe}\" worker --workdir \"{}\" --bootstrap-handle {w_handle_str} --expected-supervisor-sid {sid} --expected-supervisor-pid {} --expected-supervisor-created {} --expected-broker-sid {sid} --expected-broker-pid {broker_pid} --expected-broker-created {}",
        work.to_string_lossy(), me.pid, me.creation_time_100ns, broker_ident.creation_time_100ns
    );
    let mut worker_child = spawn_restricted(&exe, &worker_cmdline, &[l2_client.as_raw_handle()])
        .map_err(|e| format!("spawn worker restricted: {e}"))?;
    let worker_pid = worker_child.pid;
    drop(l2_client);
    let worker_ident: PeerProcessIdentity = process_identity_for_pid(worker_pid)?;
    if !worker_ident.sid.eq_ignore_ascii_case(&sid) || worker_ident.creation_time_100ns == 0 {
        return Err("worker spawn identity SID/creation time invalid".into());
    }
    let worker_spawn_identity_ok =
        worker_ident.sid.eq_ignore_ascii_case(&sid) && worker_ident.creation_time_100ns != 0;
    log_role(work, "supervisor", &format!("worker spawned pid={worker_pid} restricted_spawn=true"));

    l2_server.connect()?;
    let l2_creator = l2_server.validate_client_peer(&sid, Some(me.creation_time_100ns))
        .map_err(|e| format!("layer2 inherited client creator validation: {e}"))?;
    if l2_creator.pid != me.pid {
        return Err(format!("layer2 inherited client creator pid {} != supervisor {}", l2_creator.pid, me.pid));
    }
    let worker_payload = WorkerBootstrapPayload {
        pipe_b_name: payload.pipe_b_name.clone(),
        worker_session_secret: secret.clone(),
    };
    worker_payload.validate()?;
    let w_text = worker_payload.encode();
    write_server_frame(&mut l2_server, &w_text)?;
    drop(l2_server);
    let worker_cmdline_has_secret = worker_cmdline.contains(&secret);
    log_role(work, "supervisor", "layer2 worker bootstrap sent; bootstrap server closed");

    // Connect Broker A control pipe, verify Broker server peer, send worker identity handshake.
    let mut a = PipeClient::connect(&payload.pipe_a_name)?;
    let a_peer = a.validate_server_peer(&sid, Some(broker_ident.creation_time_100ns))
        .map_err(|e| format!("A server peer validation: {e}"))?;
    if a_peer.pid != broker_pid || a_peer.creation_time_100ns != broker_ident.creation_time_100ns {
        return Err("A server peer pid/creation mismatch".into());
    }
    let handshake = format!(
        "{{\"type\":\"supervisor_handshake\",\"worker_pid\":{worker_pid},\"worker_created\":\"{}\",\"worker_sid\":\"{}\"}}",
        worker_ident.creation_time_100ns, sid
    );
    write_client_frame(&mut a, &handshake)?;
    let ack_text = read_client_frame(&mut a)?;
    let ack = parse_frame(&ack_text)?;
    if jstr(&ack, "type")? != "broker_handshake_ack" {
        return Err(format!("unexpected A ack: {ack_text}"));
    }
    let worker_ready_ack = ack.get("worker_ready").and_then(Json::as_bool).unwrap_or(false);
    drop(a);

    let (broker_code, broker_killed) = broker_child.wait_or_kill(15_000, 99)?;
    let (worker_code, worker_killed) = worker_child.wait_or_kill(15_000, 99)?;
    log_role(work, "supervisor", &format!("children exited broker={broker_code} worker={worker_code}"));

    let broker_result_path = work.join("result-broker.json");
    let worker_result_path = work.join("result-worker.json");
    let broker_result_text = std::fs::read_to_string(&broker_result_path).unwrap_or_default();
    let worker_result_text = std::fs::read_to_string(&worker_result_path).unwrap_or_default();
    let secret_not_in_role_results = !broker_result_text.contains(&secret) && !worker_result_text.contains(&secret);
    let role_results_have_secret = !secret_not_in_role_results;

    let ok = restricted
        && broker_spawn_identity_ok
        && worker_spawn_identity_ok
        && !secret_in_sup_argv
        && !secret_in_sup_env
        && !broker_cmdline_has_secret
        && !worker_cmdline_has_secret
        && secret_not_in_role_results
        && worker_ready_ack
        && broker_code == 0
        && worker_code == 0
        && !broker_killed
        && !worker_killed;

    let body = format!(
        concat!(
            "{{\n",
            "  \"role\": \"supervisor\",\n",
            "  \"ok\": {ok},\n",
            "  \"pid\": {pid},\n",
            "  \"restricted\": {restricted},\n",
            "  \"sid\": \"{sid}\",\n",
            "  \"creation_time_100ns\": \"{created}\",\n",
            "  \"sddl_layer1\": \"{l1_sddl}\",\n",
            "  \"sddl_layer2\": \"{l2_sddl}\",\n",
            "  \"broker_pid\": {broker_pid},\n",
            "  \"broker_spawn_identity_pid_ok\": {broker_spawn_identity_ok},\n",
            "  \"broker_spawn_identity_sid_ok\": {broker_spawn_identity_ok},\n",
            "  \"broker_spawn_identity_creation_time_ok\": {broker_spawn_identity_ok},\n",
            "  \"broker_bootstrap_inherited_client_creator_pid_is_supervisor\": true,\n",
            "  \"worker_pid\": {worker_pid},\n",
            "  \"worker_spawn_identity_pid_ok\": {worker_spawn_identity_ok},\n",
            "  \"worker_spawn_identity_sid_ok\": {worker_spawn_identity_ok},\n",
            "  \"worker_spawn_identity_creation_time_ok\": {worker_spawn_identity_ok},\n",
            "  \"worker_bootstrap_inherited_client_creator_pid_is_supervisor\": true,\n",
            "  \"a_server_peer_pid_ok\": true,\n",
            "  \"a_server_peer_creation_time_ok\": true,\n",
            "  \"broker_handshake_ack_worker_ready\": {worker_ready_ack},\n",
            "  \"broker_exit_code\": {broker_code},\n",
            "  \"broker_killed_timeout\": {broker_killed},\n",
            "  \"worker_exit_code\": {worker_code},\n",
            "  \"worker_killed_timeout\": {worker_killed},\n",
            "  \"worker_session_secret_sha256\": \"{secret_sha}\",\n",
            "  \"secret_in_supervisor_argv\": {secret_in_sup_argv},\n",
            "  \"secret_in_supervisor_env\": {secret_in_sup_env},\n",
            "  \"secret_in_broker_cmdline\": {broker_cmdline_has_secret},\n",
            "  \"secret_in_worker_cmdline\": {worker_cmdline_has_secret},\n",
            "  \"secret_in_role_result_files\": {role_results_have_secret},\n",
            "  \"secret_in_supervisor_summary\": false\n",
            "}}\n"
        ),
        ok = ok,
        pid = me.pid,
        restricted = restricted,
        sid = esc(&sid),
        created = me.creation_time_100ns,
        l1_sddl = esc(&l1_sddl),
        l2_sddl = esc(&l2_sddl),
        broker_pid = broker_pid,
        broker_spawn_identity_ok = broker_spawn_identity_ok,
        worker_pid = worker_pid,
        worker_spawn_identity_ok = worker_spawn_identity_ok,
        worker_ready_ack = worker_ready_ack,
        broker_code = broker_code,
        broker_killed = broker_killed,
        worker_code = worker_code,
        worker_killed = worker_killed,
        secret_sha = secret_sha,
        secret_in_sup_argv = secret_in_sup_argv,
        secret_in_sup_env = secret_in_sup_env,
        broker_cmdline_has_secret = broker_cmdline_has_secret,
        worker_cmdline_has_secret = worker_cmdline_has_secret,
        role_results_have_secret = role_results_have_secret,
    );
    if body.contains(&secret) {
        return Err("refusing to write supervisor summary containing secret".into());
    }
    write_result(work, "supervisor", &body)?;
    log_role(work, "supervisor", &format!("done ok={ok}"));
    if ok {
        Ok(())
    } else {
        Err("supervisor checks failed; see result-supervisor.json".into())
    }
}

// --------------------------------- broker ---------------------------------

#[cfg(windows)]
fn run_broker(args: &[String], work: &Path) -> Result<(), String> {
    log_role(work, "broker", "start");
    let restricted = is_self_restricted()?;
    if !restricted {
        return Err("broker is not running under a restricted token".into());
    }
    let me: Identity = current_process_identity()?;
    let sid = me.sid.clone();
    let handle_raw: usize = arg_parse(args, "--bootstrap-handle")?;
    let sup_sid: String = arg_val(args, "--expected-supervisor-sid")?;
    let sup_pid: u32 = arg_parse(args, "--expected-supervisor-pid")?;
    let sup_created: u64 = arg_parse(args, "--expected-supervisor-created")?;

    let mut bs = unsafe { PipeClient::from_raw_handle(handle_raw as HANDLE)? };
    let sup_peer = bs.validate_server_peer(&sup_sid, Some(sup_created))
        .map_err(|e| format!("broker validate supervisor bootstrap server peer: {e}"))?;
    if sup_peer.pid != sup_pid || sup_peer.creation_time_100ns != sup_created {
        return Err("broker supervisor peer pid/creation mismatch".into());
    }
    log_role(work, "broker", "inherited bootstrap HANDLE server peer validated");

    let sddl = pipe_sddl(SddlProfile::M2SupervisorBroker, Some(&sup_sid), Some(&sid))?;
    let mut pair = BrokerPipeServers::create(&sddl)?;
    let sddl_a = pair.control_a.sddl().to_string();
    let sddl_b = pair.action_b.sddl().to_string();
    let payload = pair.bootstrap_payload.clone();
    let secret = payload.worker_session_secret.clone();
    let secret_sha = sha256_hex(secret.as_bytes());
    let secret_in_argv_b = secret_in_argv(&secret);
    let secret_in_env_b = secret_in_env(&secret);
    let encoded = payload.encode();
    write_client_frame(&mut bs, &encoded)?;
    drop(bs);
    log_role(work, "broker", "bootstrap payload sent over inherited HANDLE and closed");

    // Accept A control from Supervisor, validate supervisor peer, read worker identity handshake.
    pair.control_a.connect()?;
    let a_peer = pair.control_a.validate_client_peer(&sup_sid, Some(sup_created))
        .map_err(|e| format!("broker validate A client supervisor peer: {e}"))?;
    if a_peer.pid != sup_pid || a_peer.creation_time_100ns != sup_created {
        return Err("broker A client peer pid/creation mismatch".into());
    }
    let hs_text = read_server_frame(&mut pair.control_a)?;
    let hs = parse_frame(&hs_text)?;
    if jstr(&hs, "type")? != "supervisor_handshake" {
        return Err("broker expected supervisor_handshake on A".into());
    }
    let worker_pid = ju64(&hs, "worker_pid")? as u32;
    let worker_created: u64 = jstr(&hs, "worker_created")?.parse::<u64>().map_err(|_| "bad worker_created")?;
    let worker_sid = jstr(&hs, "worker_sid")?.to_string();
    log_role(work, "broker", "A handshake received; accepting B worker pipe");

    // Accept B action pipe from Worker, validate worker peer, complete ready/dispatch/receipt.
    pair.action_b.connect()?;
    let b_peer = pair.action_b.validate_client_peer(&worker_sid, Some(worker_created))
        .map_err(|e| format!("broker validate B client worker peer: {e}"))?;
    if b_peer.pid != worker_pid || b_peer.creation_time_100ns != worker_created {
        return Err("broker B client peer pid/creation mismatch".into());
    }
    let ready_text = read_server_frame(&mut pair.action_b)?;
    let ready = parse_frame(&ready_text)?;
    if jstr(&ready, "type")? != "worker_ready" {
        return Err(format!("unexpected worker ready frame: {ready_text}"));
    }
    let ready_sha = jstr(&ready, "secret_sha256")?.to_string();
    if ready_sha != secret_sha {
        return Err("worker_ready secret_sha256 mismatch".into());
    }
    let dispatch = r#"{"type":"dispatch","dispatch_id":"wp5-restricted-dispatch-1","task":"mock-browser-task"}"#;
    write_server_frame(&mut pair.action_b, dispatch)?;
    let receipt_text = read_server_frame(&mut pair.action_b)?;
    let receipt = parse_frame(&receipt_text)?;
    if jstr(&receipt, "type")? != "receipt" || jstr(&receipt, "status")? != "completed" {
        return Err(format!("unexpected receipt: {receipt_text}"));
    }
    let ack = r#"{"type":"broker_handshake_ack","worker_ready":true,"receipt_status":"completed"}"#;
    write_server_frame(&mut pair.control_a, ack)?;
    let shutdown = r#"{"type":"shutdown"}"#;
    write_server_frame(&mut pair.action_b, shutdown)?;
    let bye_text = read_server_frame(&mut pair.action_b)?;
    let bye = parse_frame(&bye_text)?;
    if jstr(&bye, "type")? != "bye" {
        return Err(format!("unexpected bye: {bye_text}"));
    }
    log_role(work, "broker", "A ack sent; B dispatch/receipt/shutdown/bye complete");

    let body = format!(
        concat!(
            "{{\n",
            "  \"role\": \"broker\",\n",
            "  \"ok\": true,\n",
            "  \"pid\": {pid},\n",
            "  \"restricted\": {restricted},\n",
            "  \"sid\": \"{sid}\",\n",
            "  \"sddl_a\": \"{sddl_a}\",\n",
            "  \"sddl_b\": \"{sddl_b}\",\n",
            "  \"supervisor_bootstrap_server_peer_pid_ok\": true,\n",
            "  \"supervisor_bootstrap_server_peer_creation_time_ok\": true,\n",
            "  \"supervisor_a_client_peer_pid_ok\": true,\n",
            "  \"supervisor_a_client_peer_creation_time_ok\": true,\n",
            "  \"worker_peer_pid_ok\": true,\n",
            "  \"worker_peer_creation_time_ok\": true,\n",
            "  \"worker_sid_from_handshake\": \"{worker_sid}\",\n",
            "  \"bootstrap_payload_sent_and_closed\": true,\n",
            "  \"worker_ready_sha256_matches\": true,\n",
            "  \"dispatch_receipt_status\": \"completed\",\n",
            "  \"secret_sha256\": \"{secret_sha}\",\n",
            "  \"secret_in_argv\": {secret_in_argv_b},\n",
            "  \"secret_in_env\": {secret_in_env_b}\n",
            "}}\n"
        ),
        pid = me.pid,
        restricted = restricted,
        sid = esc(&sid),
        sddl_a = esc(&sddl_a),
        sddl_b = esc(&sddl_b),
        worker_sid = esc(&worker_sid),
        secret_sha = secret_sha,
        secret_in_argv_b = secret_in_argv_b,
        secret_in_env_b = secret_in_env_b,
    );
    if body.contains(&secret) {
        return Err("broker result would contain secret".into());
    }
    write_result(work, "broker", &body)?;
    log_role(work, "broker", "done");
    Ok(())
}

// --------------------------------- worker ---------------------------------

#[cfg(windows)]
fn run_worker(args: &[String], work: &Path) -> Result<(), String> {
    log_role(work, "worker", "start");
    let restricted = is_self_restricted()?;
    if !restricted {
        return Err("worker is not running under a restricted token".into());
    }
    let me: Identity = current_process_identity()?;
    let handle_raw: usize = arg_parse(args, "--bootstrap-handle")?;
    let sup_sid: String = arg_val(args, "--expected-supervisor-sid")?;
    let sup_pid: u32 = arg_parse(args, "--expected-supervisor-pid")?;
    let sup_created: u64 = arg_parse(args, "--expected-supervisor-created")?;
    let broker_sid: String = arg_val(args, "--expected-broker-sid")?;
    let broker_pid: u32 = arg_parse(args, "--expected-broker-pid")?;
    let broker_created: u64 = arg_parse(args, "--expected-broker-created")?;

    let mut bs = unsafe { PipeClient::from_raw_handle(handle_raw as HANDLE)? };
    let sup_peer = bs.validate_server_peer(&sup_sid, Some(sup_created))
        .map_err(|e| format!("worker validate supervisor bootstrap server peer: {e}"))?;
    if sup_peer.pid != sup_pid || sup_peer.creation_time_100ns != sup_created {
        return Err("worker supervisor peer pid/creation mismatch".into());
    }
    let w_text = read_client_frame(&mut bs)?;
    drop(bs);
    let payload = WorkerBootstrapPayload::decode(&w_text).map_err(|e| format!("decode worker bootstrap: {e}"))?;
    log_role(work, "worker", "bootstrap received and handle closed");

    let secret = payload.worker_session_secret.clone();
    let secret_sha = sha256_hex(secret.as_bytes());
    let secret_in_argv_w = secret_in_argv(&secret);
    let secret_in_env_w = secret_in_env(&secret);

    let mut b = PipeClient::connect(&payload.pipe_b_name)?;
    let broker_peer = b.validate_server_peer(&broker_sid, Some(broker_created))
        .map_err(|e| format!("worker validate broker B server peer: {e}"))?;
    if broker_peer.pid != broker_pid || broker_peer.creation_time_100ns != broker_created {
        return Err("worker broker B server peer pid/creation mismatch".into());
    }
    let ready = format!(
        "{{\"type\":\"worker_ready\",\"worker_pid\":{},\"runtime\":\"browser_use\",\"version\":\"1.0.12\",\"secret_sha256\":\"{}\"}}",
        me.pid, secret_sha
    );
    write_client_frame(&mut b, &ready)?;
    let dispatch_text = read_client_frame(&mut b)?;
    let dispatch = parse_frame(&dispatch_text)?;
    if jstr(&dispatch, "type")? != "dispatch" {
        return Err(format!("worker expected dispatch: {dispatch_text}"));
    }
    let dispatch_id = jstr(&dispatch, "dispatch_id")?.to_string();
    let receipt = format!(
        "{{\"type\":\"receipt\",\"dispatch_id\":\"{}\",\"worker_pid\":{},\"status\":\"completed\",\"secret_sha256\":\"{}\"}}",
        esc(&dispatch_id), me.pid, secret_sha
    );
    write_client_frame(&mut b, &receipt)?;
    let shutdown_text = read_client_frame(&mut b)?;
    let shutdown = parse_frame(&shutdown_text)?;
    if jstr(&shutdown, "type")? != "shutdown" {
        return Err(format!("worker expected shutdown: {shutdown_text}"));
    }
    let bye = format!("{{\"type\":\"bye\",\"worker_pid\":{},\"secret_sha256\":\"{}\"}}", me.pid, secret_sha);
    write_client_frame(&mut b, &bye)?;
    drop(b);
    log_role(work, "worker", "dispatch/receipt/shutdown/bye complete");

    let body = format!(
        concat!(
            "{{\n",
            "  \"role\": \"worker\",\n",
            "  \"ok\": true,\n",
            "  \"pid\": {pid},\n",
            "  \"restricted\": {restricted},\n",
            "  \"sid\": \"{sid}\",\n",
            "  \"supervisor_bootstrap_server_peer_pid_ok\": true,\n",
            "  \"supervisor_bootstrap_server_peer_creation_time_ok\": true,\n",
            "  \"broker_b_server_peer_pid_ok\": true,\n",
            "  \"broker_b_server_peer_creation_time_ok\": true,\n",
            "  \"bootstrap_handle_closed_before_b\": true,\n",
            "  \"worker_ready_sent\": true,\n",
            "  \"dispatch_id\": \"{dispatch_id}\",\n",
            "  \"receipt_status\": \"completed\",\n",
            "  \"secret_sha256\": \"{secret_sha}\",\n",
            "  \"secret_in_argv\": {secret_in_argv_w},\n",
            "  \"secret_in_env\": {secret_in_env_w}\n",
            "}}\n"
        ),
        pid = me.pid,
        restricted = restricted,
        sid = esc(&me.sid),
        dispatch_id = esc(&dispatch_id),
        secret_sha = secret_sha,
        secret_in_argv_w = secret_in_argv_w,
        secret_in_env_w = secret_in_env_w,
    );
    if body.contains(&secret) {
        return Err("worker result would contain secret".into());
    }
    write_result(work, "worker", &body)?;
    log_role(work, "worker", "done");
    Ok(())
}

// --------------------------------- launch ---------------------------------

#[cfg(windows)]
fn run_launch(_args: &[String], work: &Path) -> Result<(), String> {
    std::fs::create_dir_all(work).map_err(|e| format!("mkdir workdir: {e}"))?;
    for name in ["result-launch.json", "launch.log", "result-supervisor.json", "result-broker.json", "result-worker.json", "error-supervisor.json", "error-broker.json", "error-worker.json", "supervisor.log", "broker.log", "worker.log"] {
        let _ = std::fs::remove_file(work.join(name));
    }
    let exe = exe_path_string()?;
    let cmdline = format!("\"{exe}\" supervisor --workdir \"{}\"", work.to_string_lossy());
    let mut child = spawn_restricted(&exe, &cmdline, &[]).map_err(|e| format!("spawn supervisor restricted: {e}"))?;
    let sup_pid = child.pid;
    let (code, killed) = child.wait_or_kill(30_000, 99)?;
    let result_path = work.join("result-supervisor.json");
    let text = std::fs::read_to_string(&result_path).map_err(|e| {
        format!("supervisor result missing after exit code={code} killed={killed}: {e}")
    })?;
    println!("{text}");
    if code != 0 || killed {
        return Err(format!("supervisor exited code={code} killed={killed}"));
    }
    let v = parse_frame(&text)?;
    if v.get("ok").and_then(Json::as_bool) != Some(true) {
        return Err("supervisor result ok != true".into());
    }
    let _ = sup_pid;
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 4 {
        eprintln!("usage: wp5_restricted_bootstrap <launch|supervisor|broker|worker> --workdir <dir> [...]");
        std::process::exit(2);
    }
    let role = args[1].clone();
    let work = match arg_val(&args, "--workdir") {
        Ok(w) => PathBuf::from(w),
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(2);
        }
    };
    #[cfg(windows)]
    let outcome = match role.as_str() {
        "launch" => run_launch(&args, &work),
        "supervisor" => run_supervisor(&args, &work),
        "broker" => run_broker(&args, &work),
        "worker" => run_worker(&args, &work),
        other => Err(format!("unknown role {other}")),
    };
    #[cfg(not(windows))]
    let outcome: Result<(), String> = Err("Windows only".into());
    match outcome {
        Ok(()) => std::process::exit(0),
        Err(e) => {
            write_role_error(&work, &role, &e);
            eprintln!("{role} error: {e}");
            std::process::exit(1);
        }
    }
}