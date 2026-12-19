//! Action schema validation skeleton (v2.2 §2.1-§2.3).
//!
//! Scope of this skeleton: request-level validation, canonical forms and GV-6 digest.
//! Real Win32 CreateFileW / GetFinalPathNameByHandleW reparse + handle-bound SHA-256
//! verification for `workspace_ref` is intentionally behind interfaces and not executed
//! here (G2 / integration boundary).

use crate::sha256::sha256_hex;
use crate::workspace_file::resolve_workspace_file;
use std::collections::{HashMap, HashSet};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActionError {
    pub code: &'static str,
    pub message: String,
}

impl ActionError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

// ---------------------------------------------------------------------------
// browser.type: submit removed
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TypeInput {
    pub selector: String,
    pub value: String,
    pub clear: Option<bool>,
    /// Presence of `submit` in any form (even false) must be rejected.
    pub submit_present: bool,
    pub unknown_fields: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TypeCanonical {
    pub selector: String,
    pub value: String,
    pub clear: bool,
}

pub fn validate_browser_type(input: TypeInput) -> Result<TypeCanonical, ActionError> {
    if input.submit_present {
        return Err(ActionError::new(
            "invalid_action_params",
            "use browser.submit_form",
        ));
    }
    if !input.unknown_fields.is_empty() {
        return Err(ActionError::new(
            "invalid_action_params",
            format!("unknown fields: {}", input.unknown_fields.join(",")),
        ));
    }
    if input.selector.is_empty() {
        return Err(ActionError::new("invalid_action_params", "selector required"));
    }
    Ok(TypeCanonical {
        selector: input.selector,
        value: input.value,
        clear: input.clear.unwrap_or(true),
    })
}

// ---------------------------------------------------------------------------
// browser.upload_file: basename + locator + metadata validation
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadConfig {
    pub max_upload_bytes: u64,
    pub max_total_bytes: u64,
    pub max_files: usize,
}

impl Default for UploadConfig {
    fn default() -> Self {
        Self {
            max_upload_bytes: 25 * 1024 * 1024,
            max_total_bytes: 100 * 1024 * 1024,
            max_files: 10,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadFileItem {
    pub file_id: Option<String>,
    pub workspace_ref: Option<String>,
    pub name: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub forbidden_fields: Vec<String>,
    pub unknown_fields: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadFileRequest {
    pub task_id: String,
    pub step_id: String,
    pub files: Vec<UploadFileItem>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagedFileMeta {
    pub file_id: String,
    pub task_id: String,
    pub step_id: String,
    pub original_name: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub consumed_at_ms: Option<i64>,
}

pub trait StagedFileStore {
    fn lookup(&self, file_id: &str) -> Option<StagedFileMeta>;
    fn mark_consumed(&mut self, file_id: &str, now_ms: i64) -> Result<(), ActionError>;
}

#[derive(Debug, Default)]
pub struct InMemoryStagedFiles {
    pub files: HashMap<String, StagedFileMeta>,
}

impl StagedFileStore for InMemoryStagedFiles {
    fn lookup(&self, file_id: &str) -> Option<StagedFileMeta> {
        self.files.get(file_id).cloned()
    }
    fn mark_consumed(&mut self, file_id: &str, now_ms: i64) -> Result<(), ActionError> {
        let f = self
            .files
            .get_mut(file_id)
            .ok_or_else(|| ActionError::new("file_not_found", "staged file missing"))?;
        f.consumed_at_ms = Some(now_ms);
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadCanonicalFile {
    pub name: String,
    pub size_bytes: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadCanonical {
    pub files: Vec<UploadCanonicalFile>,
}

fn valid_task_or_step_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn is_reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
}

fn has_combining_mark(s: &str) -> bool {
    // Exact NFC check via unicode-normalization (WP3): reject strings whose NFC form differs.
    use unicode_normalization::UnicodeNormalization;
    !s.nfc().eq(s.chars())
}

/// Basename contract v2.2 §2.1. Returns `invalid_file_ref`.
pub fn validate_basename(name: &str) -> Result<(), ActionError> {
    let err = |msg: &str| Err(ActionError::new("invalid_file_ref", msg));
    if name.is_empty() || name.chars().count() > 128 {
        return err("basename length must be 1..128 Unicode chars");
    }
    if has_combining_mark(name) {
        return err("basename must be NFC");
    }
    if name.chars().any(|c| c.is_control()) {
        return err("control character forbidden");
    }
    if name
        .chars()
        .any(|c| matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
    {
        return err("path/separator/forbidden character in basename");
    }
    if name == "." || name == ".." || name.ends_with(' ') || name.ends_with('.') {
        return err("trailing dot/space or dot entry forbidden");
    }
    if name.starts_with('/') || name.starts_with("\\\\") {
        return err("absolute/UNC path forbidden");
    }
    if is_reserved_device_name(name) {
        return err("Windows reserved device name forbidden");
    }
    Ok(())
}

fn is_uuid_v4(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 36 {
        return false;
    }
    for (i, c) in b.iter().enumerate() {
        match i {
            8 | 13 | 18 | 23 => {
                if *c != b'-' {
                    return false;
                }
            }
            _ => {
                if !c.is_ascii_hexdigit() {
                    return false;
                }
            }
        }
    }
    b[14].eq_ignore_ascii_case(&b'4') && matches!(b[19], b'8' | b'9' | b'a' | b'b' | b'A' | b'B')
}

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn canonical_lower_name(name: &str) -> String {
    name.to_lowercase()
}

/// Structural validation without disk access (WP1 unit boundary).
pub fn validate_upload_file(
    req: &UploadFileRequest,
    config: &UploadConfig,
    staged: &mut dyn StagedFileStore,
    now_ms: i64,
) -> Result<UploadCanonical, ActionError> {
    validate_upload_file_impl(None, req, config, staged, now_ms)
}

/// v2.3 R4-P2-06: structural validation + Win32 handle/reparse/final-path/streamed-hash
/// verification for every `workspace_ref` item under `root_dir`.
pub fn validate_upload_file_in_workspace(
    root_dir: &Path,
    req: &UploadFileRequest,
    config: &UploadConfig,
    staged: &mut dyn StagedFileStore,
    now_ms: i64,
) -> Result<UploadCanonical, ActionError> {
    validate_upload_file_impl(Some(root_dir), req, config, staged, now_ms)
}

fn validate_upload_file_impl(
    root_dir: Option<&Path>,
    req: &UploadFileRequest,
    config: &UploadConfig,
    staged: &mut dyn StagedFileStore,
    now_ms: i64,
) -> Result<UploadCanonical, ActionError> {
    if !valid_task_or_step_id(&req.task_id) || !valid_task_or_step_id(&req.step_id) {
        return Err(ActionError::new("invalid_file_ref", "task_id/step_id invalid"));
    }
    if req.files.is_empty() {
        return Err(ActionError::new("invalid_action_params", "files must not be empty"));
    }
    if req.files.len() > config.max_files {
        return Err(ActionError::new("too_many_files", "more than 10 files"));
    }
    let mut seen_names = HashSet::new();
    let mut total: u64 = 0;
    let mut canonical_files = Vec::with_capacity(req.files.len());
    let mut consume_ids: Vec<String> = Vec::new();

    for item in &req.files {
        if !item.forbidden_fields.is_empty() {
            return Err(ActionError::new(
                "invalid_action_params",
                format!("forbidden fields: {}", item.forbidden_fields.join(",")),
            ));
        }
        if !item.unknown_fields.is_empty() {
            return Err(ActionError::new(
                "invalid_action_params",
                format!("unknown fields: {}", item.unknown_fields.join(",")),
            ));
        }
        if item.file_id.is_some() == item.workspace_ref.is_some() {
            return Err(ActionError::new(
                "invalid_file_ref",
                "exactly one of file_id/workspace_ref is required",
            ));
        }
        validate_basename(&item.name)?;
        let norm = canonical_lower_name(&item.name);
        if !seen_names.insert(norm) {
            return Err(ActionError::new("duplicate_file_name", "duplicate file name"));
        }
        if item.size_bytes > config.max_upload_bytes {
            return Err(ActionError::new("file_too_large", "single file exceeds max_upload_bytes"));
        }
        total = total.saturating_add(item.size_bytes);
        if total > config.max_total_bytes {
            return Err(ActionError::new("total_size_exceeded", "total files exceed 100 MiB"));
        }
        if !is_sha256_hex(&item.sha256) {
            return Err(ActionError::new("invalid_action_params", "sha256 must be 64 hex chars"));
        }

        if let Some(file_id) = &item.file_id {
            if !is_uuid_v4(file_id) {
                return Err(ActionError::new("invalid_file_ref", "file_id must be UUIDv4"));
            }
            let meta = staged
                .lookup(file_id)
                .ok_or_else(|| ActionError::new("file_not_found", "staged file not found"))?;
            if meta.task_id != req.task_id || meta.step_id != req.step_id {
                return Err(ActionError::new("invalid_file_ref", "file_id bound to another task/step"));
            }
            if meta.consumed_at_ms.is_some() {
                return Err(ActionError::new("file_id_consumed", "file_id already consumed"));
            }
            if meta.original_name != item.name {
                return Err(ActionError::new("file_metadata_mismatch", "name != original_name"));
            }
            if meta.size_bytes != item.size_bytes {
                return Err(ActionError::new("file_size_mismatch", "size mismatch"));
            }
            if !meta.sha256.eq_ignore_ascii_case(&item.sha256) {
                return Err(ActionError::new("file_digest_mismatch", "sha256 mismatch"));
            }
            consume_ids.push(file_id.clone());
        } else if let Some(workspace_ref) = &item.workspace_ref {
            validate_basename(workspace_ref)?;
            if workspace_ref != &item.name {
                return Err(ActionError::new(
                    "file_metadata_mismatch",
                    "name must equal workspace_ref",
                ));
            }
            if let Some(root) = root_dir {
                let verified = resolve_workspace_file(
                    root,
                    workspace_ref,
                    item.size_bytes,
                    &item.sha256,
                    config.max_upload_bytes,
                )?;
                if verified.size_bytes != item.size_bytes
                    || !verified.sha256.eq_ignore_ascii_case(&item.sha256)
                {
                    return Err(ActionError::new(
                        "file_digest_mismatch",
                        "verified workspace file metadata mismatch",
                    ));
                }
            }
        }
        canonical_files.push(UploadCanonicalFile {
            name: item.name.clone(),
            size_bytes: item.size_bytes,
            sha256: item.sha256.to_ascii_lowercase(),
        });
    }
    for id in consume_ids {
        staged.mark_consumed(&id, now_ms)?;
    }
    Ok(UploadCanonical {
        files: canonical_files,
    })
}

// ---------------------------------------------------------------------------
// browser.key_press whitelist + canonical digest
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyPressInput {
    pub key: String,
    pub modifiers: Option<Vec<String>>,
    pub unknown_fields: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyPressCanonical {
    pub key: String,
    pub modifiers: Vec<String>,
}

fn key_allowed_without_modifier(key: &str) -> bool {
    if key.len() == 1 {
        let b = key.as_bytes()[0];
        return b.is_ascii_lowercase() || b.is_ascii_digit();
    }
    matches!(
        key,
        "space"
            | "enter"
            | "tab"
            | "escape"
            | "backspace"
            | "delete"
            | "arrowleft"
            | "arrowright"
            | "arrowup"
            | "arrowdown"
            | "home"
            | "end"
            | "pageup"
            | "pagedown"
    )
}

/// v2.2 §2.2 whitelist + v2.3 R4-P2-05: duplicate modifiers are an
/// `invalid_action_params` schema error; `key_not_allowed` is reserved for combos outside
/// the whitelist.
pub fn validate_key_press(input: KeyPressInput) -> Result<KeyPressCanonical, ActionError> {
    if !input.unknown_fields.is_empty() {
        return Err(ActionError::new("invalid_action_params", "unknown fields in key_press"));
    }
    let denied = || ActionError::new("key_not_allowed", "key or modifier combination not allowed");
    let modifiers = input.modifiers.unwrap_or_default();
    let mut seen = HashSet::new();
    for m in &modifiers {
        if *m != "control" && *m != "shift" {
            return Err(denied());
        }
        if !seen.insert(m.clone()) {
            return Err(ActionError::new(
                "invalid_action_params",
                "duplicate modifier in key_press.modifiers",
            ));
        }
    }
    let mut sorted = modifiers.clone();
    sorted.sort();
    let key = input.key.as_str();
    let allowed = match sorted.as_slice() {
        [] => key_allowed_without_modifier(key),
        [m] if m == "control" => matches!(key, "a" | "c" | "v" | "x" | "z"),
        [a, b] if a == "control" && b == "shift" => key == "z",
        _ => false,
    };
    if !allowed {
        return Err(denied());
    }
    Ok(KeyPressCanonical {
        key: input.key,
        modifiers: sorted,
    })
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Minimal RC-CANON-1-shaped serializer for GV-6 (top-level and `params` keys sorted).
pub fn canonical_key_press_json(
    task_id: &str,
    step_id: &str,
    target: &str,
    params: &KeyPressCanonical,
) -> String {
    let mods = params
        .modifiers
        .iter()
        .map(|m| json_escape(m))
        .collect::<Vec<_>>()
        .join(",");
    format!(
        "{{\"action\":\"browser.key_press\",\"params\":{{\"key\":{},\"modifiers\":[{}]}},\"step_id\":{},\"target\":{},\"task_id\":{},\"v\":1}}",
        json_escape(&params.key),
        mods,
        json_escape(step_id),
        json_escape(target),
        json_escape(task_id)
    )
}

pub fn action_digest_for_canonical(canonical: &str) -> String {
    // RC-CANON-1 / action_digest domain separation: "rc-action-digest-v1\n" || canonical.
    let mut input = Vec::with_capacity(20 + canonical.len());
    input.extend_from_slice(b"rc-action-digest-v1\n");
    input.extend_from_slice(canonical.as_bytes());
    format!("sha256:{}", sha256_hex(&input))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item_ws(name: &str, size: u64, sha: &str) -> UploadFileItem {
        UploadFileItem {
            file_id: None,
            workspace_ref: Some(name.into()),
            name: name.into(),
            size_bytes: size,
            sha256: sha.into(),
            forbidden_fields: vec![],
            unknown_fields: vec![],
        }
    }

    const SHA0: &str = "0000000000000000000000000000000000000000000000000000000000000000";

    #[test]
    fn type_rejects_submit_with_fixed_message_and_defaults_clear_true() {
        let err = validate_browser_type(TypeInput {
            selector: "#q".into(),
            value: "x".into(),
            clear: None,
            submit_present: true,
            unknown_fields: vec![],
        })
        .unwrap_err();
        assert_eq!(err.code, "invalid_action_params");
        assert_eq!(err.message, "use browser.submit_form");
        let ok = validate_browser_type(TypeInput {
            selector: "#q".into(),
            value: "x".into(),
            clear: None,
            submit_present: false,
            unknown_fields: vec![],
        })
        .unwrap();
        assert_eq!(ok.clear, true);
        let unknown = validate_browser_type(TypeInput {
            selector: "#q".into(),
            value: "x".into(),
            clear: Some(false),
            submit_present: false,
            unknown_fields: vec!["extra".into()],
        })
        .unwrap_err();
        assert_eq!(unknown.code, "invalid_action_params");
    }

    #[test]
    fn basename_rejects_traversal_reserved_and_illegal_chars() {
        for bad in [
            "",
            ".",
            "..",
            "../escape.txt",
            "a/b.txt",
            "a\\b.txt",
            "/abs.txt",
            "\\\\server\\share.txt",
            "C:\\x.txt",
            "CON",
            "con.txt",
            "LPT1.log",
            "name.",
            "name ",
            "bad:name",
            "bad*name",
            "bad?name",
            "bad\"name",
            "bad<name",
            "bad>name",
            "bad|name",
            "bad\u{0001}.txt",
            "e\u{0301}.txt", // decomposed NFC fail-closed
        ] {
            assert_eq!(
                validate_basename(bad).unwrap_err().code,
                "invalid_file_ref",
                "bad name: {bad:?}"
            );
        }
        assert!(validate_basename("报价单-2026年12月.xlsx").is_ok());
        assert!(validate_basename("COM10.txt").is_ok());
    }

    #[test]
    fn upload_workspace_ref_duplicate_and_size_limits() {
        let cfg = UploadConfig::default();
        let mut store = InMemoryStagedFiles::default();
        let ok = validate_upload_file(
            &UploadFileRequest {
                task_id: "t_demo_001".into(),
                step_id: "step-0003".into(),
                files: vec![item_ws("a.txt", 3, SHA0)],
            },
            &cfg,
            &mut store,
            1,
        )
        .unwrap();
        assert_eq!(ok.files.len(), 1);
        assert_eq!(ok.files[0].name, "a.txt");

        let dup = validate_upload_file(
            &UploadFileRequest {
                task_id: "t_demo_001".into(),
                step_id: "step-0003".into(),
                files: vec![item_ws("Quote.xlsx", 1, SHA0), item_ws("quote.xlsx", 1, SHA0)],
            },
            &cfg,
            &mut store,
            1,
        )
        .unwrap_err();
        assert_eq!(dup.code, "duplicate_file_name");

        let too_big = validate_upload_file(
            &UploadFileRequest {
                task_id: "t_demo_001".into(),
                step_id: "step-0003".into(),
                files: vec![item_ws("big.bin", 25 * 1024 * 1024 + 1, SHA0)],
            },
            &cfg,
            &mut store,
            1,
        )
        .unwrap_err();
        assert_eq!(too_big.code, "file_too_large");

        let mut many = Vec::new();
        for i in 0..11 {
            many.push(item_ws(&format!("f{i}.txt"), 1, SHA0));
        }
        let too_many = validate_upload_file(
            &UploadFileRequest {
                task_id: "t_demo_001".into(),
                step_id: "step-0003".into(),
                files: many,
            },
            &cfg,
            &mut store,
            1,
        )
        .unwrap_err();
        assert_eq!(too_many.code, "too_many_files");

        let mut total_files = Vec::new();
        for i in 0..5 {
            total_files.push(item_ws(&format!("t{i}.txt"), 21 * 1024 * 1024, SHA0));
        }
        let total_err = validate_upload_file(
            &UploadFileRequest {
                task_id: "t_demo_001".into(),
                step_id: "step-0003".into(),
                files: total_files,
            },
            &cfg,
            &mut store,
            1,
        )
        .unwrap_err();
        assert_eq!(total_err.code, "total_size_exceeded");
    }

    #[test]
    fn upload_file_id_metadata_and_one_time_consumption() {
        let cfg = UploadConfig::default();
        let fid = "550e8400-e29b-41d4-a716-446655440000";
        let mut store = InMemoryStagedFiles::default();
        store.files.insert(
            fid.into(),
            StagedFileMeta {
                file_id: fid.into(),
                task_id: "t_demo".into(),
                step_id: "step-1".into(),
                original_name: "doc.pdf".into(),
                size_bytes: 4,
                sha256: SHA0.into(),
                consumed_at_ms: None,
            },
        );
        let make = |name: &str, size: u64, sha: &str| UploadFileRequest {
            task_id: "t_demo".into(),
            step_id: "step-1".into(),
            files: vec![UploadFileItem {
                file_id: Some(fid.into()),
                workspace_ref: None,
                name: name.into(),
                size_bytes: size,
                sha256: sha.into(),
                forbidden_fields: vec![],
                unknown_fields: vec![],
            }],
        };
        assert_eq!(
            validate_upload_file(&make("other.pdf", 4, SHA0), &cfg, &mut store, 1)
                .unwrap_err()
                .code,
            "file_metadata_mismatch"
        );
        assert_eq!(
            validate_upload_file(&make("doc.pdf", 5, SHA0), &cfg, &mut store, 1)
                .unwrap_err()
                .code,
            "file_size_mismatch"
        );
        assert_eq!(
            validate_upload_file(&make("doc.pdf", 4, &"a".repeat(64)), &cfg, &mut store, 1)
                .unwrap_err()
                .code,
            "file_digest_mismatch"
        );
        let ok = validate_upload_file(&make("doc.pdf", 4, SHA0), &cfg, &mut store, 10).unwrap();
        assert_eq!(ok.files[0].name, "doc.pdf");
        assert!(store.files[fid].consumed_at_ms.is_some());
        assert_eq!(
            validate_upload_file(&make("doc.pdf", 4, SHA0), &cfg, &mut store, 11)
                .unwrap_err()
                .code,
            "file_id_consumed"
        );
        // locator missing/both + forbidden path/url
        let mut bad = make("doc.pdf", 4, SHA0);
        bad.files[0].file_id = None;
        assert_eq!(
            validate_upload_file(&bad, &cfg, &mut store, 12).unwrap_err().code,
            "invalid_file_ref"
        );
        let mut bad2 = make("doc.pdf", 4, SHA0);
        bad2.files[0].workspace_ref = Some("doc.pdf".into());
        assert_eq!(
            validate_upload_file(&bad2, &cfg, &mut store, 12).unwrap_err().code,
            "invalid_file_ref"
        );
        let mut bad3 = make("doc.pdf", 4, SHA0);
        bad3.files[0].forbidden_fields = vec!["path".into()];
        assert_eq!(
            validate_upload_file(&bad3, &cfg, &mut store, 12).unwrap_err().code,
            "invalid_action_params"
        );
    }

    #[test]
    fn key_press_whitelist_negative_cases_and_gv6_digest() {
        let ok = validate_key_press(KeyPressInput {
            key: "a".into(),
            modifiers: Some(vec!["control".into()]),
            unknown_fields: vec![],
        })
        .unwrap();
        assert_eq!(ok.modifiers, vec!["control".to_string()]);
        let canonical = canonical_key_press_json(
            "t_demo_001",
            "step-0006",
            "https://erp.example.com/form",
            &ok,
        );
        assert_eq!(
            canonical,
            r#"{"action":"browser.key_press","params":{"key":"a","modifiers":["control"]},"step_id":"step-0006","target":"https://erp.example.com/form","task_id":"t_demo_001","v":1}"#
        );
        assert_eq!(
            action_digest_for_canonical(&canonical),
            "sha256:4cdb87e9e762e82431db7e762af2e41868a8f2b210f9ce2aadb897b6b3d3d2c0"
        );
        // modifiers are sorted lexicographically in canonical
        let redo = validate_key_press(KeyPressInput {
            key: "z".into(),
            modifiers: Some(vec!["shift".into(), "control".into()]),
            unknown_fields: vec![],
        })
        .unwrap();
        assert_eq!(redo.modifiers, vec!["control".to_string(), "shift".to_string()]);

        let negatives = [
            ("f12", None),
            ("l", Some(vec!["control"])),
            ("a", Some(vec!["alt"])),
            ("Enter", None),
            ("tab", Some(vec!["shift"])),
        ];
        for (key, mods) in negatives {
            let mods_for_arg = mods.as_ref().map(|v| v.iter().map(|s| s.to_string()).collect());
            let e = validate_key_press(KeyPressInput {
                key: key.into(),
                modifiers: mods_for_arg,
                unknown_fields: vec![],
            })
            .unwrap_err();
            assert_eq!(e.code, "key_not_allowed", "key={key} mods={mods:?}");
        }
        // R4-P2-05: duplicate modifier -> invalid_action_params (schema-level).
        let dup = validate_key_press(KeyPressInput {
            key: "a".into(),
            modifiers: Some(vec!["control".into(), "control".into()]),
            unknown_fields: vec![],
        })
        .unwrap_err();
        assert_eq!(dup.code, "invalid_action_params");
    }
}