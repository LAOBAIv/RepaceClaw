//! Phase 1 PC local-node skeleton (WP1, G1 code-only).
//!
//! This crate is intentionally standalone: `pc-app` does not reference it from the Tauri
//! binary, no command is registered, no worker is installed, and no real Chrome/CDP or
//! network execution is enabled. Modules are pure/unit-testable state machines and
//! interfaces that freeze the v2.2 contract shapes for later integration.

pub mod action;
pub mod approval;
pub mod crypto;
pub mod json;
pub mod server_time;
pub mod ws_codec;
pub mod transport;
pub mod ws_client;
pub mod action_proxy;
pub mod approval_token;
pub mod tls_transport;
pub mod workspace_file;
pub mod pipe_handoff;
pub mod egress;
pub mod fetch;
pub mod journal;
pub mod lease;
pub mod pipe;
pub mod sha256;
pub mod supervisor;
pub mod supervisor_protocol;
pub mod time;
#[cfg(windows)]
pub mod worker_process;

pub const PHASE1_WP1_GATE: &str = "G1-code-only-not-installed-not-enabled";