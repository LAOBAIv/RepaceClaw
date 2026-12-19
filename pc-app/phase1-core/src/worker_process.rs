//! Supervisor → real Python worker child-process handoff skeleton (WP4, G1 code-only).
//!
//! This module starts the existing `phase1-worker/worker_adapter.py` as a real child process
//! with exactly one inherited Layer-2 bootstrap client handle (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`),
//! writes the `{pipe_b_name, worker_session_secret}` bootstrap payload over that handle and
//! closes the bootstrap pipe. The worker then connects the Broker B pipe as client and sends
//! `worker_ready` with a digest proof only.
//!
//! G1 boundaries: no Chrome/CDP, no cloud/telemetry, no installation, no production activation.

use crate::pipe::{
    current_process_identity, read_framed_utf8, write_framed_utf8, NamedPipeServer, PipeClient,
    WorkerBootstrapPayload,
};
use crate::pipe_handoff::{
    spawn_with_inherited_handles, supervisor_create_worker_bootstrap_server_production,
    supervisor_send_worker_bootstrap, SpawnedChild,
};

#[derive(Debug, Clone)]
pub struct WorkerProcessConfig {
    pub python_exe: String,
    pub worker_script: String,
}

#[derive(Debug)]
pub struct SpawnedPythonWorker {
    pub child: SpawnedChild,
    pub bootstrap_pipe_name: String,
}

impl SpawnedPythonWorker {
    pub fn pid(&self) -> u32 {
        self.child.pid
    }

    pub fn wait_exit_code(&mut self, timeout_ms: u32) -> Result<u32, String> {
        self.child.wait_exit_code(timeout_ms)
    }

    pub fn wait_or_kill(&mut self, timeout_ms: u32, kill_exit_code: u32) -> Result<(u32, bool), String> {
        self.child.wait_or_kill(timeout_ms, kill_exit_code)
    }
}

/// Spawn the Python worker with one inherited bootstrap handle and hand it the B pipe
/// name + worker session secret over the Layer-2 bootstrap pipe. Bootstrap is closed after
/// the single payload write. The secret is never put in argv, env or log.
pub fn spawn_python_worker(
    config: &WorkerProcessConfig,
    payload: &WorkerBootstrapPayload,
) -> Result<SpawnedPythonWorker, String> {
    payload.validate()?;
    let identity = current_process_identity()?;
    let mut server: NamedPipeServer =
        supervisor_create_worker_bootstrap_server_production(&identity.sid, &identity.sid)?;
    let pipe_name = server.name().to_string();
    let client = PipeClient::connect_inheritable(&pipe_name)?;
    let raw_handle = client.as_raw_handle();
    let handle_value = raw_handle as usize;
    let command_line = format!(
        "\"{}\" \"{}\" --bootstrap-handle {}",
        config.python_exe, config.worker_script, handle_value
    );
    let child = spawn_with_inherited_handles(&config.python_exe, &command_line, &[raw_handle])?;
    // Parent closes its copy; only the child's inherited copy remains (use-and-close).
    drop(client);
    supervisor_send_worker_bootstrap(&mut server, payload)?;
    drop(server);
    Ok(SpawnedPythonWorker {
        child,
        bootstrap_pipe_name: pipe_name,
    })
}

/// Utility for mock Broker/Supervisor tests: write one 4-byte length-prefixed JSON frame
/// into a Brokered named-pipe server (A control or B action pipe).
pub fn write_pipe_frame(server: &mut NamedPipeServer, json: &str) -> Result<(), String> {
    let mut wr = |b: &[u8]| server.write_all(b);
    write_framed_utf8(&mut wr, json)
}

/// Read one 4-byte length-prefixed JSON frame from a named-pipe server.
pub fn read_pipe_frame(server: &mut NamedPipeServer) -> Result<String, String> {
    let mut rd = |b: &mut [u8]| server.read_exact(b);
    read_framed_utf8(&mut rd)
}

/// Write one framed JSON frame from a pipe client (Supervisor A side in tests).
pub fn write_client_frame(client: &mut PipeClient, json: &str) -> Result<(), String> {
    let mut wr = |b: &[u8]| client.write_all(b);
    write_framed_utf8(&mut wr, json)
}

/// Read one framed JSON frame from a pipe client.
pub fn read_client_frame(client: &mut PipeClient) -> Result<String, String> {
    let mut rd = |b: &mut [u8]| client.read_exact(b);
    read_framed_utf8(&mut rd)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::{encode_compact, parse, Json};
    use crate::pipe::{pipe_sddl, BrokerPipeServers, SddlProfile};
    use crate::sha256::sha256_hex;
    use std::path::PathBuf;
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    fn python_exe() -> String {
        std::env::var("RC_WP4_PYTHON")
            .unwrap_or_else(|_| r"D:\agent-workspace\_spike\bu-browseruse-1012\venv\Scripts\python.exe".into())
    }

    fn worker_script() -> String {
        let mut p = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        p.pop();
        p.push("phase1-worker");
        p.push("worker_adapter.py");
        p.to_string_lossy().into_owned()
    }

    fn config() -> WorkerProcessConfig {
        let exe = python_exe();
        assert!(PathBuf::from(&exe).exists(), "WP4 python worker venv missing: {exe}");
        let script = worker_script();
        assert!(PathBuf::from(&script).exists(), "worker_adapter.py missing: {script}");
        WorkerProcessConfig { python_exe: exe, worker_script: script }
    }

    fn json_obj(fields: Vec<(&str, Json)>) -> Json {
        Json::Object(fields.into_iter().map(|(k, v)| (k.to_string(), v)).collect())
    }

    fn server_json(server: &mut NamedPipeServer) -> Json {
        parse(&read_pipe_frame(server).unwrap()).unwrap()
    }

    fn send_server_json(server: &mut NamedPipeServer, v: &Json) {
        write_pipe_frame(server, &encode_compact(v)).unwrap();
    }

    fn client_json(client: &mut PipeClient) -> Json {
        parse(&read_client_frame(client).unwrap()).unwrap()
    }

    fn send_client_json(client: &mut PipeClient, v: &Json) {
        write_client_frame(client, &encode_compact(v)).unwrap();
    }

    #[test]
    fn supervisor_spawns_real_python_worker_handshake_dispatch_receipt_reap() {
        let cfg = config();
        let sddl = pipe_sddl(SddlProfile::M1SameUserSystem, None, None).unwrap();
        let mut broker = BrokerPipeServers::create(&sddl).unwrap();
        let a_name = broker.bootstrap_payload.pipe_a_name.clone();
        let payload = WorkerBootstrapPayload {
            pipe_b_name: broker.bootstrap_payload.pipe_b_name.clone(),
            worker_session_secret: broker.bootstrap_payload.worker_session_secret.clone(),
        };
        let expected_digest = sha256_hex(payload.worker_session_secret.as_bytes());
        let secret_plain = payload.worker_session_secret.clone();

        // Mock Broker thread: owns Broker A/B servers (never real Chrome/CDP/network).
        let broker_thread = thread::spawn(move || {
            // B: worker connects as client, sends worker_ready proof only.
            broker.action_b.connect().unwrap();
            let ready = server_json(&mut broker.action_b);
            assert_eq!(ready.get("worker_ready").and_then(Json::as_bool), Some(true));
            assert_eq!(
                ready.get("secret_sha256").and_then(Json::as_str),
                Some(expected_digest.as_str())
            );
            let ready_wire = encode_compact(&ready);
            assert!(!ready_wire.contains(&secret_plain), "worker_ready must not leak secret");

            // A: Supervisor connects as client, performs control handshake.
            broker.control_a.connect().unwrap();
            let hello = server_json(&mut broker.control_a);
            assert_eq!(hello.get("type").and_then(Json::as_str), Some("supervisor_handshake"));
            send_server_json(
                &mut broker.control_a,
                &json_obj(vec![
                    ("type", Json::Str("broker_handshake_ack".into())),
                    ("worker_ready", Json::Bool(true)),
                ]),
            );

            // Dispatch travels Supervisor→A→(mock Broker)→B→worker.
            let dispatch = server_json(&mut broker.control_a);
            assert_eq!(dispatch.get("type").and_then(Json::as_str), Some("dispatch"));
            assert_eq!(dispatch.get("dispatch_id").and_then(Json::as_str), Some("d-wp4-1"));
            send_server_json(&mut broker.action_b, &dispatch);

            // Receipt travels worker→B→(mock Broker)→A→Supervisor.
            let receipt = server_json(&mut broker.action_b);
            assert_eq!(receipt.get("type").and_then(Json::as_str), Some("receipt"));
            assert_eq!(receipt.get("dispatch_id").and_then(Json::as_str), Some("d-wp4-1"));
            assert_eq!(receipt.get("status").and_then(Json::as_str), Some("completed"));
            send_server_json(&mut broker.control_a, &receipt);

            // Graceful shutdown on B; worker answers bye and exits 0.
            send_server_json(
                &mut broker.action_b,
                &json_obj(vec![("type", Json::Str("shutdown".into()))]),
            );
            let bye = server_json(&mut broker.action_b);
            assert_eq!(bye.get("type").and_then(Json::as_str), Some("bye"));
            receipt
        });

        let mut worker = spawn_python_worker(&cfg, &payload).unwrap();
        assert!(worker.pid() > 0);
        assert!(worker.bootstrap_pipe_name.starts_with(r"\\.\pipe\rc-worker-bootstrap-"));

        // Supervisor A control client.
        let mut a = PipeClient::connect(&a_name).unwrap();
        send_client_json(
            &mut a,
            &json_obj(vec![
                ("type", Json::Str("supervisor_handshake".into())),
                ("v", Json::Int(1)),
            ]),
        );
        let ack = client_json(&mut a);
        assert_eq!(ack.get("type").and_then(Json::as_str), Some("broker_handshake_ack"));

        send_client_json(
            &mut a,
            &json_obj(vec![
                ("type", Json::Str("dispatch".into())),
                ("dispatch_id", Json::Str("d-wp4-1".into())),
                ("task", Json::Str("mock observe-only task".into())),
            ]),
        );

        // Read receipt with bounded timeout; on timeout terminate worker and fail.
        let (tx, rx) = mpsc::channel();
        let reader = thread::spawn(move || {
            let frame = read_client_frame(&mut a).unwrap();
            let _ = tx.send(frame);
        });
        let receipt_wire = match rx.recv_timeout(Duration::from_secs(8)) {
            Ok(w) => w,
            Err(_) => {
                let _ = worker.wait_or_kill(1, 124);
                panic!("timed out waiting for worker receipt");
            }
        };
        reader.join().unwrap();
        let receipt = parse(&receipt_wire).unwrap();
        assert_eq!(receipt.get("dispatch_id").and_then(Json::as_str), Some("d-wp4-1"));
        assert_eq!(receipt.get("status").and_then(Json::as_str), Some("completed"));

        let exit = worker.wait_exit_code(8_000).expect("worker must exit after shutdown");
        assert_eq!(exit, 0, "worker exit code must be 0");
        broker_thread.join().unwrap();
        eprintln!(
            "WP4_WORKER_SPAWN_OK pid={} a_b_handshake=true dispatch_id=d-wp4-1 receipt=completed exit_code={} ready_proof_digest_only=true",
            worker.pid(),
            exit
        );
    }

    #[test]
    fn supervisor_kills_and_reaps_unresponsive_worker_on_timeout() {
        let cfg = config();
        let sddl = pipe_sddl(SddlProfile::M1SameUserSystem, None, None).unwrap();
        let mut broker = BrokerPipeServers::create(&sddl).unwrap();
        let payload = WorkerBootstrapPayload {
            pipe_b_name: broker.bootstrap_payload.pipe_b_name.clone(),
            worker_session_secret: broker.bootstrap_payload.worker_session_secret.clone(),
        };
        let (tx_ready, rx_ready) = mpsc::channel();
        let (tx_done, rx_done) = mpsc::channel::<()>();
        let broker_thread = thread::spawn(move || {
            broker.action_b.connect().unwrap();
            let ready = server_json(&mut broker.action_b);
            assert_eq!(ready.get("worker_ready").and_then(Json::as_bool), Some(true));
            // Mock dispatch mode `hang` makes the worker intentionally never send a receipt.
            send_server_json(
                &mut broker.action_b,
                &json_obj(vec![
                    ("type", Json::Str("dispatch".into())),
                    ("dispatch_id", Json::Str("d-wp4-hang".into())),
                    ("mock_mode", Json::Str("hang".into())),
                ]),
            );
            tx_ready.send(()).unwrap();
            let _ = rx_done.recv_timeout(Duration::from_secs(10));
        });

        let mut worker = spawn_python_worker(&cfg, &payload).unwrap();
        rx_ready.recv_timeout(Duration::from_secs(8)).expect("worker_ready before hang");
        let (code, killed) = worker.wait_or_kill(500, 124).expect("timeout reclaim");
        assert!(killed, "unresponsive worker must be terminated on receipt timeout");
        assert_eq!(code, 124);
        let _ = tx_done.send(());
        broker_thread.join().unwrap();
        eprintln!(
            "WP4_WORKER_TIMEOUT_RECLAIM_OK pid={} killed_on_timeout={} exit_code={}",
            worker.pid(),
            killed,
            code
        );
    }
}