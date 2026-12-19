//! 本地产物直传/直取：只读取用户本机已有文件，不落服务端、不暴露路径给前端正文。
//! 产物默认留在生成它的设备上；只有用户手动点击「上传到云端」时前端才把字节上传到资料库。

use serde::Serialize;
use std::fs;
use std::path::Path;

/// 单文件直取上限（base64 IPC 序列化需要内存，超限明确报错而不是卡死应用）
const MAX_ARTIFACT_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Serialize)]
pub struct ArtifactStat {
    pub exists: bool,
    pub is_file: bool,
    pub size: u64,
}

#[derive(Debug, Serialize)]
pub struct ArtifactRead {
    pub name: String,
    pub size: u64,
    pub mime: String,
    pub data: String,
}

fn mime_for(name: &str) -> &'static str {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "txt" | "log" | "md" | "csv" => "text/plain;charset=utf-8",
        "json" => "application/json",
        "html" | "htm" => "text/html;charset=utf-8",
        "zip" => "application/zip",
        "mp4" => "video/mp4",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        _ => "application/octet-stream",
    }
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

/// 探测本地产物是否仍存在：只给前端返回状态，不返回路径。
#[tauri::command]
pub fn artifact_stat(path: String) -> ArtifactStat {
    match fs::metadata(&path) {
        Ok(meta) => ArtifactStat {
            exists: true,
            is_file: meta.is_file(),
            size: if meta.is_file() { meta.len() } else { 0 },
        },
        Err(_) => ArtifactStat {
            exists: false,
            is_file: false,
            size: 0,
        },
    }
}

/// 读取本地产物字节（供「点击下载」直传或用户手动「上传到云端」使用）。
/// 错误文案不包含本地路径，避免任何调用方把路径拼进正文。
#[tauri::command]
pub fn artifact_read(path: String) -> Result<ArtifactRead, String> {
    let p = Path::new(&path);
    let meta = fs::metadata(p).map_err(|_| "文件已不存在或无法读取".to_string())?;
    if !meta.is_file() {
        return Err("目标不是文件，无法读取".to_string());
    }
    if meta.len() > MAX_ARTIFACT_BYTES {
        return Err("文件超过 64MB，暂不支持在应用内直接读取".to_string());
    }
    let name = p
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("artifact")
        .to_string();
    let bytes = fs::read(p).map_err(|_| "读取文件失败".to_string())?;
    Ok(ArtifactRead {
        mime: mime_for(&name).to_string(),
        size: bytes.len() as u64,
        data: encode_base64(&bytes),
        name,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_known_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"hello artifact"), "aGVsbG8gYXJ0aWZhY3Q=");
    }

    #[test]
    fn stat_and_read_real_temp_file() {
        let dir = std::env::temp_dir().join(format!("repace-artifact-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let file = dir.join("产物 demo.txt");
        fs::write(&file, b"artifact-payload").unwrap();
        let st = artifact_stat(file.to_string_lossy().to_string());
        assert!(st.exists && st.is_file);
        assert_eq!(st.size, 16);
        let read = artifact_read(file.to_string_lossy().to_string()).unwrap();
        assert_eq!(read.name, "产物 demo.txt");
        assert_eq!(read.mime, "text/plain;charset=utf-8");
        assert_eq!(read.data, "YXJ0aWZhY3QtcGF5bG9hZA==");
        let _ = fs::remove_dir_all(&dir);
        let gone = artifact_stat(file.to_string_lossy().to_string());
        assert!(!gone.exists);
    }
}