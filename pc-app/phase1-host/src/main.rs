//! WP7 production sidecar for the Phase 1 PC host.
//!
//! Reuses the exact `phase1_runtime.rs` module that is also linked into the Tauri
//! desktop crate (`pc-app/src-tauri/src/phase1_runtime.rs`), so the sidecar exercises
//! the same config + native-tls wss + Ed25519 approval grant code in local smoke tests.
//! Normal invocation requires `--phase1-cli <config|approve>`; default config is disabled.

#[path = "../../src-tauri/src/phase1_runtime.rs"]
mod phase1_runtime;

fn main() {
    std::process::exit(phase1_runtime::phase1_cli_entry().unwrap_or(2));
}