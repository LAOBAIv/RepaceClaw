# RepaceClaw PC Phase 1 WP7 package (local build)

This folder is a **sidecar package** produced by `pc-app/scripts/build-wp7-release.ps1`.
It has not been installed, registered, published, or pointed at production during WP7.

## Contents

- `repaceclaw-pc.exe` — existing M1 Tauri desktop binary, byte-identical to the verified
  release build (`sha256` recorded in the WP7 report/SHA256SUMS.txt). Existing features unchanged.
- `phase1-host.exe` — Phase 1 host sidecar built from `pc-app/phase1-host` and the shared
  `pc-app/src-tauri/src/phase1_runtime.rs` module, linking `repaceclaw-phase1-core`
  (native-tls/SChannel wss, Ed25519 approval grant verification, lease/reconnect config).
  Default config is **disabled** (`enabled: false`).
- `phase1-config.example.json` — production config template.
- `phase1-worker/` — production worker sidecar (`worker_main.py`, `worker_adapter.py`,
  `bootstrap_client.py`) plus vendored patched browser-use 1.0.12 tree, upstream MIT
  license, patch and manifest under `vendor/browser_use_1_0_12/`.
- `python/` — portable Python 3.13 runtime with the worker's dependencies
  (`openai`, `pydantic`, `httpx`, `dotenv`, `websockets`, etc.); run
  `python\python.exe phase1-worker\worker_main.py ...`.

## Requirements

- Windows 10/11 x64, WebView2 Runtime (for existing desktop UI).
- Microsoft Edge installed at
  `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe` (worker enforces this exact path).
- Outbound wss (443) to `ai.repaceclaw.com` when Phase 1 is explicitly enabled by an operator.

## Install / enable (pilot only; requires later G2/rollout approval)

1. Copy this folder to a versioned directory, e.g. `C:\ProgramData\RepaceClaw\phase1-wp7\`.
   Verify `SHA256SUMS.txt` before proceeding.
2. Create `%APPDATA%\com.repaceclaw.pcapp\phase1-config.json` from
   `phase1-config.example.json`. Keep `"enabled": false` until rollout approval.
3. Set `device_id` and `pinned_root_keys` (root_kid + 32-byte Ed25519 public key hex from
   server trust distribution). Production endpoint is already
   `wss://ai.repaceclaw.com/agent-channel-v2`.
4. Provision the device pairing token either in
   `%APPDATA%\com.repaceclaw.pcapp\phase1-device.token` (current-user ACL only) or in the
   operator-managed env var named by `pairing_token_env`. Never pass tokens in argv or logs.
5. Check config (no token printed):
   `phase1-host.exe --phase1-cli config --out %TEMP%\phase1-config-check.json`.
   Expect `enabled: false`, the production wss URL, `offline_after_ms: 45000`,
   `approval_grant_required: true`.
6. Start `repaceclaw-pc.exe` as usual. With `enabled:false` the Phase 1 host/worker/Edge
   must not be started. To enable a controlled pilot later, set `"enabled": true` and
   launch under the approved rollout runbook (approval grants remain mandatory; HTTPS
   certificate + hostname verification cannot be disabled; offline reconnect uses
   1/2/5/10/30s backoff and 45s offline formula).

## Rollback

1. Stop `repaceclaw-pc.exe` (tray → 退出) and any `phase1-host.exe` / `worker_main.py`
   process. If an isolated Edge was launched by the worker, its temporary profile is removed
   on stop; confirm no `msedge.exe` uses the isolated `--user-data-dir`.
2. Set `"enabled": false` in `phase1-config.json` (or delete the file to restore defaults).
3. Restore the previous desktop package/executable if it was replaced; this package keeps
   the original desktop exe unchanged, so no UI rollback is needed unless a later desktop
   rebuild is promoted.
4. Revoke the device pairing token server-side if required; remove `phase1-device.token`.
5. Remove the versioned package directory. No user data migration or registry changes are
   performed by this package; logs/config under `%APPDATA%\com.repaceclaw.pcapp\` are additive.