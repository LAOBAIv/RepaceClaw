//! Win32 `workspace_ref` resolution for `browser.upload_file` (v2.3 R4-P2-06).
//!
//! Opens the file with `CreateFileW(FILE_FLAG_OPEN_REPARSE_POINT)`, rejects
//! `FILE_ATTRIBUTE_REPARSE_POINT` via handle info, validates the final path obtained by
//! `GetFinalPathNameByHandleW` is a direct child of the configured workspace root with the
//! expected basename, checks size, and streams SHA-256 from the same handle (no reopen,
//! no TOCTOU). Any failure returns the frozen `ActionError` codes and performs no upload.

use crate::action::ActionError;
use crate::sha256::Sha256;
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedWorkspaceFile {
    pub workspace_ref: String,
    /// Sanitized canonical path (should not be logged with sensitive data).
    pub final_path: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub volume_serial: u32,
    pub file_index: u64,
}

#[cfg(windows)]
pub fn resolve_workspace_file(
    root_dir: &Path,
    workspace_ref: &str,
    expected_size: u64,
    expected_sha256: &str,
    max_upload_bytes: u64,
) -> Result<VerifiedWorkspaceFile, ActionError> {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, GENERIC_READ, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, GetFinalPathNameByHandleW, ReadFile,
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    fn wide(p: &Path) -> Vec<u16> {
        p.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
    }
    fn final_path(h: HANDLE) -> Result<String, ()> {
        let mut buf = vec![0u16; 32768];
        let n = unsafe { GetFinalPathNameByHandleW(h, buf.as_mut_ptr(), buf.len() as u32, 0) };
        if n == 0 || n as usize >= buf.len() {
            return Err(());
        }
        String::from_utf16(&buf[..n as usize]).map_err(|_| ())
    }

    fn normalize_final_path(raw: &str) -> String {
        let mut s = raw.replace('/', "\\");
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            s = format!(r"\\{rest}");
        } else if let Some(rest) = s.strip_prefix(r"\\?\") {
            s = rest.to_string();
        }
        while s.ends_with('\\') && s.len() > 3 {
            s.pop();
        }
        s
    }
    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
    let err = |code: &'static str, msg: &str| ActionError {
        code,
        message: msg.to_string(),
    };

    // Structural basename check first (defense in depth; caller also validates).
    crate::action::validate_basename(workspace_ref)?;

    // 1. Canonical workspace root via handle (not string join/canonicalize race).
    let root_w = wide(root_dir);
    let root_handle = unsafe {
        CreateFileW(
            root_w.as_ptr(),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            ptr::null_mut(),
        )
    };
    if root_handle == INVALID_HANDLE_VALUE || root_handle.is_null() {
        return Err(err("file_not_found", "workspace root unavailable"));
    }
    let root_guard = HandleGuard(root_handle);
    let root_final = final_path(root_handle).map_err(|_| err("file_ref_outside_workspace", "root final path failed"))?;
    let root_norm = normalize_final_path(&root_final);

    // 2. Open the direct child with OPEN_REPARSE_POINT so a symlink/junction is not followed.
    let target = root_dir.join(workspace_ref);
    let target_w = wide(&target);
    let h = unsafe {
        CreateFileW(
            target_w.as_ptr(),
            GENERIC_READ,
            FILE_SHARE_READ,
            ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        )
    };
    if h == INVALID_HANDLE_VALUE || h.is_null() {
        let e = unsafe { GetLastError() };
        return Err(if e == 2 || e == 3 {
            err("file_not_found", "workspace file not found")
        } else {
            err("file_not_found", "workspace file open failed")
        });
    }
    let guard = HandleGuard(h);

    // 3. Attributes + size from the same opened handle.
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe { GetFileInformationByHandle(h, &mut info) };
    if ok == 0 {
        return Err(err("file_not_found", "GetFileInformationByHandle failed"));
    }
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(err("file_ref_symlink_rejected", "reparse point forbidden"));
    }
    if info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
        return Err(err("file_not_found", "directory is not a file"));
    }
    let size = ((info.nFileSizeHigh as u64) << 32) | info.nFileSizeLow as u64;
    if size > max_upload_bytes {
        return Err(err("file_too_large", "file exceeds max_upload_bytes"));
    }
    if size != expected_size {
        return Err(err("file_size_mismatch", "size mismatch"));
    }

    // 4. Final path must be root + single basename component (direct child).
    let file_final = final_path(h).map_err(|_| err("file_ref_outside_workspace", "file final path failed"))?;
    let file_norm = normalize_final_path(&file_final);
    let prefix = format!("{root_norm}\\");
    let root_cmp = root_norm.to_ascii_lowercase();
    let file_cmp = file_norm.to_ascii_lowercase();
    if !file_cmp.starts_with(&format!("{root_cmp}\\")) {
        return Err(err("file_ref_outside_workspace", "final path outside workspace root"));
    }
    let remainder = &file_norm[prefix.len()..];
    if remainder.contains('\\') || remainder.contains('/') || !remainder.eq_ignore_ascii_case(workspace_ref) {
        return Err(err("file_ref_outside_workspace", "not a direct workspace child"));
    }

    // 5. Stream SHA-256 from the same handle; no path reopen, no TOCTOU.
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut total_read: u64 = 0;
    loop {
        let mut n: u32 = 0;
        let ok = unsafe {
            ReadFile(
                h,
                buf.as_mut_ptr(),
                buf.len() as u32,
                &mut n,
                ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(err("file_digest_mismatch", "handle read failed"));
        }
        if n == 0 {
            break;
        }
        total_read += n as u64;
        if total_read > max_upload_bytes {
            return Err(err("file_too_large", "stream exceeded max_upload_bytes"));
        }
        hasher.update(&buf[..n as usize]);
    }
    if total_read != expected_size {
        return Err(err("file_size_mismatch", "streamed size mismatch"));
    }
    let digest = hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    if !digest.eq_ignore_ascii_case(expected_sha256) {
        return Err(err("file_digest_mismatch", "streamed sha256 mismatch"));
    }
    drop(guard);
    drop(root_guard);
    Ok(VerifiedWorkspaceFile {
        workspace_ref: workspace_ref.to_string(),
        final_path: file_norm,
        size_bytes: size,
        sha256: digest,
        volume_serial: info.dwVolumeSerialNumber,
        file_index: ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64,
    })
}

#[cfg(not(windows))]
pub fn resolve_workspace_file(
    _root_dir: &Path,
    _workspace_ref: &str,
    _expected_size: u64,
    _expected_sha256: &str,
    _max_upload_bytes: u64,
) -> Result<VerifiedWorkspaceFile, ActionError> {
    Err(ActionError {
        code: "file_not_found",
        message: "workspace resolver is Windows-only".into(),
    })
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let p = std::env::temp_dir().join(format!("rc-wp2-{tag}-{}-{n}", std::process::id()));
        fs::create_dir_all(&p).unwrap();
        p
    }

    fn sha(data: &[u8]) -> String {
        crate::sha256::sha256_hex(data)
    }

    #[test]
    fn resolves_file_and_streams_hash_from_same_handle() {
        let root = temp_dir("ok");
        // >64KiB to exercise multiple ReadFile chunks.
        let data: Vec<u8> = (0..(150_000usize)).map(|i| (i % 251) as u8).collect();
        fs::write(root.join("report.bin"), &data).unwrap();
        let digest = sha(&data);
        let v = resolve_workspace_file(&root, "report.bin", data.len() as u64, &digest, 25 * 1024 * 1024).unwrap();
        assert_eq!(v.size_bytes, data.len() as u64);
        assert_eq!(v.sha256, digest);
        assert!(v.final_path.to_ascii_lowercase().ends_with("report.bin"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_missing_size_digest_and_bad_basename() {
        let root = temp_dir("neg");
        fs::write(root.join("a.txt"), b"hello").unwrap();
        let d = sha(b"hello");
        // missing
        assert_eq!(
            resolve_workspace_file(&root, "missing.txt", 5, &d, 1024).unwrap_err().code,
            "file_not_found"
        );
        // size mismatch
        assert_eq!(
            resolve_workspace_file(&root, "a.txt", 6, &d, 1024).unwrap_err().code,
            "file_size_mismatch"
        );
        // digest mismatch
        let bad = sha(b"other");
        assert_eq!(
            resolve_workspace_file(&root, "a.txt", 5, &bad, 1024).unwrap_err().code,
            "file_digest_mismatch"
        );
        // too large
        assert_eq!(
            resolve_workspace_file(&root, "a.txt", 5, &d, 4).unwrap_err().code,
            "file_too_large"
        );
        // traversal / absolute basename rejected before open
        assert_eq!(
            resolve_workspace_file(&root, r"..\a.txt", 5, &d, 1024).unwrap_err().code,
            "invalid_file_ref"
        );
        assert_eq!(
            resolve_workspace_file(&root, "CON", 0, &sha(b""), 1024).unwrap_err().code,
            "invalid_file_ref"
        );
        // directory is rejected
        fs::create_dir(root.join("sub")).unwrap();
        assert_eq!(
            resolve_workspace_file(&root, "sub", 0, &sha(b""), 1024).unwrap_err().code,
            "file_not_found"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_reparse_point_if_symlink_can_be_created() {
        let root = temp_dir("link");
        let outside = temp_dir("outside");
        let data = b"outside secret";
        fs::write(outside.join("secret.txt"), data).unwrap();
        let link = root.join("link.txt");
        let created = std::os::windows::fs::symlink_file(outside.join("secret.txt"), &link).is_ok();
        if created {
            let r = resolve_workspace_file(&root, "link.txt", data.len() as u64, &sha(data), 1024);
            assert_eq!(r.unwrap_err().code, "file_ref_symlink_rejected");
        } else {
            // Without symlink privilege the Windows path is still covered by handle-attribute
            // check above; record that this host skipped link creation.
            eprintln!("symlink creation unavailable on this host; reparse negative skipped");
        }
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }
}