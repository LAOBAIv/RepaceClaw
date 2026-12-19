mod artifact;
mod cdp;
pub mod phase1_runtime;

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, WindowEvent};
use webview2_com::ExecuteScriptCompletedHandler;
use windows::core::HSTRING;

/// stdout / stderr 各自最多回传的字符数
const MAX_OUTPUT_CHARS: usize = 4000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceIdentity {
    pub device_id: String,
    pub device_token: String,
    pub display_name: String,
    pub server_base: String,
    pub registered_at: String,
}

#[derive(Debug, Serialize)]
pub struct ShellOutput {
    pub stdout: String,
    pub stderr: String,
    pub code: i32,
    pub truncated: bool,
    pub elapsed_ms: u64,
    pub timed_out: bool,
    /// 被用户停止（进程树被杀）：前端据此落「已取消」，而不是失败/超时
    pub canceled: bool,
}

#[derive(Debug, Serialize)]
pub struct HostEnv {
    pub os: String,
    pub platform: String,
    pub os_version: String,
    pub arch: String,
    pub shell: String,
    pub shell_version: String,
    pub hostname: String,
    pub agent_version: String,
}

/// 采集宿主环境，供 register 载荷告诉服务端「这台机器说的是哪种 shell 方言」。
/// 服务端 planner 拿到 shell=powershell / shell_version=5.1 才能避免生成 `&&` 之类的 bash 语法。
#[tauri::command]
fn host_env() -> HostEnv {
    // 一次 PowerShell 调用同时拿 shell 版本和 OS 版本；用 OSVersion 而不是 `cmd /c ver`，
    // 因为 ver 的输出随系统语言本地化（中文机上是「版本」），不可解析且带乱码。
    let probe = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$PSVersionTable.PSVersion.ToString() + '|' + [System.Environment]::OSVersion.Version.ToString()",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(0x0800_0000)
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    let mut parts = probe.split('|');
    let shell_version = parts.next().unwrap_or("").trim().to_string();
    let os_version = parts.next().unwrap_or("").trim().to_string();
    let os_version = if os_version.is_empty() {
        "unknown".to_string()
    } else {
        os_version
    };
    HostEnv {
        os: "windows".to_string(),
        platform: format!("windows-{os_version}"),
        os_version,
        arch: std::env::consts::ARCH.to_string(),
        shell: "powershell".to_string(),
        shell_version,
        hostname: host_name(),
        agent_version: env!("CARGO_PKG_VERSION").to_string(),
    }
}

fn log_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("无法解析应用数据目录: {e}"))?;
    Ok(dir.join("logs").join("pc-app.log"))
}

/// 前端日志落盘，便于验收取证（应用数据目录 logs/pc-app.log）
#[tauri::command]
fn write_log(app: tauri::AppHandle, line: String) -> Result<(), String> {
    use std::io::Write;
    let path = log_file(&app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建日志目录失败: {e}"))?;
    }
    let mut f = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("打开日志失败: {e}"))?;
    writeln!(f, "{line}").map_err(|e| format!("写日志失败: {e}"))?;
    Ok(())
}

#[tauri::command]
fn log_path(app: tauri::AppHandle) -> Result<String, String> {
    Ok(log_file(&app)?.to_string_lossy().to_string())
}

fn identity_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("无法解析应用数据目录: {e}"))?;
    Ok(dir.join("device.json"))
}

#[tauri::command]
fn identity_path(app: tauri::AppHandle) -> Result<String, String> {
    Ok(identity_file(&app)?.to_string_lossy().to_string())
}

/// 备用身份来源：开发/停靠场景下 scripts/pc-device.json 已经有可用 device_token，
/// 允许直接继承，避免每次换机器都要手工登录注册。
fn fallback_identity_files() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    if let Ok(p) = std::env::var("REPACECLAW_DEVICE_JSON") {
        if !p.trim().is_empty() {
            out.push(PathBuf::from(p));
        }
    }
    // 仓库内约定位置（任务书要求身份来自 scripts/pc-device.json）
    out.push(PathBuf::from(r"D:\agent-workspace\pc-app\scripts\pc-device.json"));
    // 从 exe 位置向上找 scripts/pc-device.json，兼容 target\release 与安装后的布局
    if let Ok(exe) = std::env::current_exe() {
        let mut dir = exe.parent().map(|p| p.to_path_buf());
        for _ in 0..4 {
            let Some(d) = dir else { break };
            out.push(d.join("scripts").join("pc-device.json"));
            dir = d.parent().map(|p| p.to_path_buf());
        }
    }
    out
}

fn parse_identity(raw: &str, origin: &PathBuf) -> Result<DeviceIdentity, String> {
    let value: serde_json::Value = serde_json::from_str(raw)
        .map_err(|e| format!("解析 {} 失败: {e}", origin.display()))?;
    let token = value
        .get("device_token")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    if token.is_empty() {
        return Err(format!("{} 中没有 device_token", origin.display()));
    }
    let id = value
        .get("device_id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    if id.is_empty() {
        return Err(format!("{} 中没有 device_id", origin.display()));
    }
    Ok(DeviceIdentity {
        device_id: id,
        device_token: token,
        display_name: value
            .get("display_name")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown-host")
            .to_string(),
        server_base: value
            .get("server_base")
            .and_then(|v| v.as_str())
            .unwrap_or("https://ai.repaceclaw.com")
            .to_string(),
        registered_at: value
            .get("registered_at")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
    })
}

#[tauri::command]
fn load_identity(app: tauri::AppHandle) -> Result<Option<DeviceIdentity>, String> {
    resolve_identity(&app)
}

fn resolve_identity(app: &tauri::AppHandle) -> Result<Option<DeviceIdentity>, String> {
    let path = identity_file(&app)?;
    if path.exists() {
        let raw = fs::read_to_string(&path).map_err(|e| format!("读取 {} 失败: {e}", path.display()))?;
        if !raw.trim().is_empty() {
            return parse_identity(&raw, &path).map(Some);
        }
    }

    // 应用数据目录没有身份时，继承 scripts/pc-device.json 并回写到应用数据目录
    for candidate in fallback_identity_files() {
        if !candidate.exists() {
            continue;
        }
        let raw = match fs::read_to_string(&candidate) {
            Ok(r) => r,
            Err(_) => continue,
        };
        let identity = match parse_identity(&raw, &candidate) {
            Ok(i) => i,
            Err(_) => continue,
        };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(&identity) {
            let _ = fs::write(&path, json);
        }
        return Ok(Some(identity));
    }
    Ok(None)
}

#[tauri::command]
fn save_identity(app: tauri::AppHandle, identity: DeviceIdentity) -> Result<(), String> {
    let path = identity_file(&app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    let json = serde_json::to_string_pretty(&identity).map_err(|e| format!("序列化失败: {e}"))?;
    fs::write(&path, json).map_err(|e| format!("写入 {} 失败: {e}", path.display()))?;
    Ok(())
}

#[tauri::command]
fn clear_identity(app: tauri::AppHandle) -> Result<(), String> {
    let path = identity_file(&app)?;
    if path.exists() {
        fs::remove_file(&path).map_err(|e| format!("删除 {} 失败: {e}", path.display()))?;
    }
    Ok(())
}

/// 任务书要求 display_name 用 $env:COMPUTERNAME
#[tauri::command]
fn host_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "unknown-host".to_string())
}

fn truncate_chars(input: &str, max: usize) -> (String, bool) {
    let mut out = String::new();
    let mut count = 0usize;
    for ch in input.chars() {
        if count >= max {
            out.push_str("\n…[truncated]");
            return (out, true);
        }
        out.push(ch);
        count += 1;
    }
    (out, false)
}

/// 在跑的 shell 子进程句柄表：task_id -> pid。`cancel_task` 拿到 pid 后直接杀进程树，
/// 不必等执行线程自己发现取消标志（两条路径互为兜底）。
static SHELL_PIDS: OnceLock<Mutex<HashMap<String, u32>>> = OnceLock::new();

fn shell_pids() -> &'static Mutex<HashMap<String, u32>> {
    SHELL_PIDS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 强杀整棵进程树。用 taskkill /T /F 而不是 child.kill()：
/// powershell 下面还挂着真正的业务进程，只杀父进程会留孤儿继续跑。
fn kill_process_tree(pid: u32) {
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill").args(["-9", &pid.to_string()]).status();
    }
}

fn run_shell_blocking(command: String, timeout_ms: u64, task_id: Option<String>) -> Result<ShellOutput, String> {
    let started = Instant::now();

    let mut cmd = Command::new("powershell.exe");
    cmd.args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        &command,
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(|e| format!("启动进程失败: {e}"))?;
    let child_pid = child.id();
    if let Some(t) = task_id.as_ref() {
        shell_pids()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(t.clone(), child_pid);
    }

    let mut child_stdout = match child.stdout.take() {
        Some(s) => s,
        None => {
            kill_process_tree(child_pid);
            wait_child_exit(&mut child, 500);
            if let Some(t) = task_id.as_ref() {
                shell_pids().lock().unwrap_or_else(|e| e.into_inner()).remove(t);
            }
            return Err("无法获取 stdout".into());
        }
    };
    let mut child_stderr = match child.stderr.take() {
        Some(s) => s,
        None => {
            kill_process_tree(child_pid);
            wait_child_exit(&mut child, 500);
            if let Some(t) = task_id.as_ref() {
                shell_pids().lock().unwrap_or_else(|e| e.into_inner()).remove(t);
            }
            return Err("无法获取 stderr".into());
        }
    };

    let out_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = child_stdout.read_to_end(&mut buf);
        buf
    });
    let err_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = child_stderr.read_to_end(&mut buf);
        buf
    });

    let deadline = started + Duration::from_millis(timeout_ms);
    let mut timed_out = false;
    let mut killed_by_cancel = false;
    let mut wait_error: Option<String> = None;
    let code: i32 = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code().unwrap_or(-1),
            Ok(None) => {}
            Err(e) => {
                wait_error = Some(format!("等待进程失败: {e}"));
                kill_process_tree(child_pid);
                wait_child_exit(&mut child, 500);
                break -1;
            }
        }
        // 用户点了停止：立刻杀进程树，本步马上返回 canceled，不等 20s 超时
        let cancel_now = task_id
            .as_deref()
            .and_then(cancel_flag)
            .map(|f| f.load(Ordering::SeqCst))
            .unwrap_or(false);
        if cancel_now {
            killed_by_cancel = true;
            kill_process_tree(child_pid);
            wait_child_exit(&mut child, 500);
            break -1;
        }
        if Instant::now() >= deadline {
            timed_out = true;
            // 超时与取消一致：杀整棵进程树（powershell 下的子进程也要清掉），并等收尾
            kill_process_tree(child_pid);
            wait_child_exit(&mut child, 800);
            break -1;
        }
        thread::sleep(Duration::from_millis(30));
    };

    // 进程树已结束，管道写端已关闭；统一 join 两个读线程，不再遗弃悬挂线程
    let stdout_raw = String::from_utf8_lossy(&out_handle.join().unwrap_or_default()).to_string();
    let stderr_raw = String::from_utf8_lossy(&err_handle.join().unwrap_or_default()).to_string();
    let mut stderr_raw = stderr_raw;
    if timed_out {
        if !stderr_raw.is_empty() && !stderr_raw.ends_with('\n') {
            stderr_raw.push('\n');
        }
        stderr_raw.push_str(&format!(
            "[timeout] 命令超过 {}ms 未结束，已终止进程树 (pid={})",
            timeout_ms, child_pid
        ));
    }
    if let Some(e) = wait_error {
        if let Some(t) = task_id.as_ref() {
            shell_pids().lock().unwrap_or_else(|e| e.into_inner()).remove(t);
        }
        return Err(e);
    }

    let (stdout, out_truncated) = truncate_chars(&stdout_raw, MAX_OUTPUT_CHARS);
    let (stderr, err_truncated) = truncate_chars(&stderr_raw, MAX_OUTPUT_CHARS);

    // 取消标志可能由 cancel_task 直接杀进程触发（那时循环里没看到标志）：收尾再判一次
    let flag_canceled = task_id
        .as_deref()
        .and_then(cancel_flag)
        .map(|f| f.load(Ordering::SeqCst))
        .unwrap_or(false);
    let canceled = killed_by_cancel || flag_canceled;
    if canceled {
        timed_out = false;
    }
    if let Some(t) = task_id.as_ref() {
        shell_pids().lock().unwrap_or_else(|e| e.into_inner()).remove(t);
    }

    Ok(ShellOutput {
        stdout,
        stderr,
        code,
        truncated: out_truncated || err_truncated,
        elapsed_ms: started.elapsed().as_millis() as u64,
        timed_out,
        canceled,
    })
}

/// 杀进程树后轮询等待直接子进程退出，最多等 `wait_ms`，避免 wait() 无限期挂住
fn wait_child_exit(child: &mut std::process::Child, wait_ms: u64) {
    let until = Instant::now() + Duration::from_millis(wait_ms);
    while Instant::now() < until {
        match child.try_wait() {
            Ok(Some(_)) => return,
            _ => thread::sleep(Duration::from_millis(10)),
        }
    }
}

/// shell.exec：20 秒硬超时，输出截断到 4000 字符；带 task_id 时支持点停止立即杀进程
#[tauri::command]
async fn run_shell(
    command: String,
    timeout_ms: Option<u64>,
    task_id: Option<String>,
) -> Result<ShellOutput, String> {
    let timeout = timeout_ms.unwrap_or(20_000).min(20_000);
    tauri::async_runtime::spawn_blocking(move || run_shell_blocking(command, timeout, task_id))
        .await
        .map_err(|e| format!("执行线程异常: {e}"))?
}

/// 启动诊断：把 identity 解析过程写进应用数据目录 startup.log（绝不输出 token）
fn write_startup_log(app: &tauri::AppHandle) {
    let Ok(dir) = app.path().app_config_dir() else {
        return;
    };
    let _ = fs::create_dir_all(&dir);
    let log_path = dir.join("startup.log");

    let primary = identity_file(app).ok();
    let mut lines: Vec<String> = Vec::new();
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    lines.push(format!("=== boot unix={ts} pid={} ===", std::process::id()));
    lines.push(format!(
        "app_config_dir={}",
        dir.to_string_lossy()
    ));
    lines.push(format!(
        "exe={}",
        std::env::current_exe()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default()
    ));
    lines.push(format!(
        "env REPACECLAW_DEVICE_JSON={:?}",
        std::env::var("REPACECLAW_DEVICE_JSON").unwrap_or_default()
    ));

    if let Some(p) = &primary {
        lines.push(format!(
            "[primary] {} exists={} parse={}",
            p.to_string_lossy(),
            p.exists(),
            match p.exists().then(|| fs::read_to_string(p).ok()).flatten() {
                Some(raw) if !raw.trim().is_empty() => match parse_identity(&raw, p) {
                    Ok(_) => "ok".to_string(),
                    Err(e) => format!("err({e})"),
                },
                Some(_) => "err(empty)".to_string(),
                None => "err(read)".to_string(),
            }
        ));
    }

    for (i, c) in fallback_identity_files().iter().enumerate() {
        let exists = c.exists();
        let verdict = if !exists {
            "missing".to_string()
        } else {
            match fs::read_to_string(c) {
                Ok(raw) => match parse_identity(&raw, c) {
                    Ok(_) => "ok".to_string(),
                    Err(e) => format!("err({e})"),
                },
                Err(e) => format!("err(read {e})"),
            }
        };
        lines.push(format!("[fallback {i}] {} exists={exists} parse={verdict}", c.to_string_lossy()));
    }

    let resolved = resolve_identity(app)
        .map(|opt| match opt {
            Some(id) => format!("ok device_id={} token_len={}", id.device_id, id.device_token.len()),
            None => "none".to_string(),
        })
        .unwrap_or_else(|e| format!("err({e})"));
    lines.push(format!("[resolved] {resolved}"));
    lines.push("[note] 前端自动连接决策见 App.tsx 的 useEffect + 界面日志".to_string());

    let _ = fs::write(&log_path, lines.join("\n") + "\n");
}

/// browser.* 的返回值：浏览器窗口信息
#[derive(Debug, Serialize)]
pub struct BrowserOpenOut {
    pub url: String,
    pub reused: bool,
    pub label: String,
}

#[derive(Debug, Serialize)]
pub struct BrowserTextOut {
    pub url: String,
    pub text: String,
    pub length: usize,
    pub truncated: bool,
    pub http_status: Option<i64>,
    /// innerText = 页面内真渲染文本；document = 回退到同 URL 取文档
    pub source: String,
}

#[derive(Debug, Serialize)]
pub struct BrowserShotOut {
    pub path: String,
    pub bytes: u64,
    pub url: String,
    pub width: u32,
    pub height: u32,
}

/// 并发 open 的排队闸门：第二个 open 必须等前一次「导航真正完成」后才开始自己的导航。
/// 这样两次 open 不会共用同一次未完成的导航，也不会返回上一个标签页的内容。
static OPEN_GATE: OnceLock<tauri::async_runtime::Mutex<()>> = OnceLock::new();

fn open_gate() -> &'static tauri::async_runtime::Mutex<()> {
    OPEN_GATE.get_or_init(|| tauri::async_runtime::Mutex::new(()))
}

/// open 的单调序号，只用于日志与「本次导航是否被更新的一次 open 顶掉」的判定。
static OPEN_SEQ: AtomicU64 = AtomicU64::new(0);

/// 去掉 URL 的 fragment，用于判断「只有 #hash 变化」的同文档导航。
fn url_without_fragment(u: &str) -> &str {
    match u.find('#') {
        Some(i) => &u[..i],
        None => u,
    }
}

/// 轮询等待本次 open 的导航真正落地。
///
/// 判定依据：`document.readyState === "complete"` **且** `window.__rcNavToken` 已被新文档清掉。
/// 后者是关键——第二次 open 到同一个 URL 时 `w.url()` 会立刻等于目标值，
/// 单看 URL 会把「旧文档还没被替换」误判成「已加载完成」。
fn wait_open_loaded(
    w: &tauri::WebviewWindow,
    target: &str,
    timeout_ms: u64,
) -> Result<String, String> {
    let t0 = Instant::now();
    let deadline = t0 + Duration::from_millis(timeout_ms);
    let mut last_state = String::new();
    loop {
        let cur = w.url().map(|u| u.to_string()).unwrap_or_default();
        let same_doc = url_without_fragment(&cur) == url_without_fragment(target);
        if same_doc && cur == target {
            // 正常情况：新文档 readyState=complete 且标记已被清掉
            if let Ok((ty, value)) = eval_wrapped(
                w,
                "[document.readyState,String(window.__rcNavToken||'')].join('|')",
                1_500,
            ) {
                if ty != "error" {
                    if let Some(s) = value.as_str() {
                        let mut it = s.split('|');
                        let state = it.next().unwrap_or("").trim().to_string();
                        let token = it.next().unwrap_or("").trim().to_string();
                        last_state = format!("{state}/token={token}");
                        if state == "complete" && token.is_empty() {
                            eval_dbg(&format!(
                                "[browser_open] 导航确认完成 耗时={}ms url={cur}",
                                t0.elapsed().as_millis()
                            ));
                            return Ok(cur);
                        }
                    }
                }
            }
        } else if same_doc {
            // 只有 #hash 不同：同文档导航，不该等新文档，readyState 为 complete 即可
            if let Ok((ty, value)) = eval_wrapped(w, "document.readyState", 1_500) {
                if ty != "error" {
                    if let Some(s) = value.as_str() {
                        last_state = format!("{s}/hash-only");
                        if s == "complete" {
                            return Ok(cur);
                        }
                    }
                }
            }
        }
        if Instant::now() >= deadline {
            let cur_now = w.url().map(|u| u.to_string()).unwrap_or_default();
            return Err(format!(
                "browser.open 等待导航完成超时（{timeout_ms}ms）：目标 {target} 当前 {cur_now} 状态 {last_state}"
            ));
        }
        thread::sleep(Duration::from_millis(40));
    }
}

/// 打开（或复用）应用自带的浏览器窗口并导航。
/// 注意：不使用外部 Chrome / Playwright —— 就是 Tauri 自己的 WebView 窗口。
///
/// 语义（本轮修复竞态）：**返回前必须确认目标 URL 已加载完成**；
/// 并发 open 在 `OPEN_GATE` 上串行，绝不共用同一次未完成的导航。
#[tauri::command]
async fn browser_open(app: tauri::AppHandle, url: String) -> Result<BrowserOpenOut, String> {
    let parsed: tauri::Url = url
        .parse()
        .map_err(|e| format!("非法 URL {url}: {e}"))?;
    let target = parsed.to_string();

    // 排队：最多等前一次 open 20 秒，等不到就明确报错，不抢同一次导航
    let gate = open_gate();
    let mut waited = 0u64;
    let _guard = loop {
        match gate.try_lock() {
            Ok(g) => break g,
            Err(_) => {
                if waited >= 20_000 {
                    return Err(
                        "browser.open 排队超时：另一个 open 仍在等待导航完成（20000ms）".to_string(),
                    );
                }
                thread::sleep(Duration::from_millis(50));
                waited += 50;
            }
        }
    };
    let seq = OPEN_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    eval_dbg(&format!("[browser_open] seq={seq} target={target}"));

    let existing = app.get_webview_window("browser");
    let reused = existing.is_some();
    let w = match existing {
        Some(w) => {
            // 先给旧文档打标记：新文档不会继承它，用来区分「旧文档还没换掉」
            let _ = execute_script(
                &w,
                "(()=>{try{window.__rcNavToken='stale';}catch(e){}return 1;})()",
                1_000,
            );
            w.navigate(parsed).map_err(|e| format!("导航失败: {e}"))?;
            let _ = w.set_focus();
            w
        }
        None => tauri::WebviewWindowBuilder::new(
            &app,
            "browser",
            tauri::WebviewUrl::External(parsed),
        )
        .title("RepaceClaw Browser")
        .inner_size(1100.0, 820.0)
        .build()
        .map_err(|e| format!("创建浏览器窗口失败: {e}"))?,
    };

    let final_url = wait_open_loaded(&w, &target, 15_000)?;
    Ok(BrowserOpenOut {
        url: final_url,
        reused,
        label: "browser".to_string(),
    })
}

/// 极简 HTML → 文本：去 script/style，去标签，收敛空白，解几个常见实体。
fn html_to_text(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let lower = html.to_ascii_lowercase(); // 只映射 ASCII，字节长度不变，索引对齐
    let mut i = 0usize;
    while i < html.len() {
        let rest = &lower[i..];
        if rest.starts_with("<script") || rest.starts_with("<style") {
            let close = if rest.starts_with("<script") { "</script>" } else { "</style>" };
            match rest.find(close) {
                Some(p) => {
                    i += p + close.len();
                    continue;
                }
                None => break,
            }
        }
        let ch = html[i..].chars().next().unwrap_or(' ');
        if ch == '<' {
            match rest.find('>') {
                Some(p) => {
                    i += p + 1;
                    out.push(' ');
                    continue;
                }
                None => break,
            }
        }
        out.push(ch);
        i += ch.len_utf8();
    }
    let unescaped = out
        .replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&");
    unescaped
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_string()
}

// 原 wait_for_loaded() 已删除：它要求 URL `starts_with("http")`，`file://` / `data:` 永不满足，
// 会空转满 15 秒。browser_text / browser_screenshot 现在都是「w.url() 直取 + ensure_page_ready() 轻量判定（≤800ms）」。

/// 真正执行 JS 并把返回值带回来：走 WebView2 原生 `ICoreWebView2::ExecuteScript`
/// （等价于 ExecuteScriptAsync，回调里拿 PCWSTR 形式的 JSON 结果）。
///
/// 为什么不用 `tauri::WebviewWindow::eval`：那个 API 只是「投递脚本」，没有返回值通道；
/// 也不走「location.hash 回传」那种绕法（会被 SPA 路由吃掉、会污染 URL、CSP 严格页面还会丢）。
fn execute_script(w: &tauri::WebviewWindow, js: &str, timeout_ms: u64) -> Result<String, String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller;

    let t0 = Instant::now();
    eval_dbg(&format!(
        "[execute_script] 开始 timeout={timeout_ms}ms 脚本={}",
        head_chars(js, 160)
    ));
    let (tx, rx) = mpsc::channel::<Result<String, String>>();
    let script = js.to_string();
    let tx_dispatch = tx.clone();

    // with_webview 会把闭包投到 UI 线程执行；这里只负责「发指令 + 挂回调」，立刻返回
    w.with_webview(move |pw| {
        let controller: ICoreWebView2Controller = pw.controller();
        let core = match unsafe { controller.CoreWebView2() } {
            Ok(c) => c,
            Err(e) => {
                eval_dbg(&format!("[execute_script] 取 CoreWebView2 失败: {e}"));
                let _ = tx_dispatch.send(Err(format!("取 CoreWebView2 失败: {e}")));
                return;
            }
        };
        eval_dbg("[execute_script] 已拿到 CoreWebView2，准备 ExecuteScript");
        let tx_cb = tx_dispatch.clone();
        let handler = ExecuteScriptCompletedHandler::create(Box::new(move |hr, result| {
            // 注意：webview2-com 已把回调的 PCWSTR 转成 String（null → 空串），这里不能再当 PCWSTR 用
            let text = result;
            eval_dbg(&format!(
                "[execute_script] 回调触发 hr_err={:?} len={} 原文={}",
                hr.as_ref().err().map(|e| e.to_string()),
                text.chars().count(),
                head_chars(&text, 200)
            ));
            match hr {
                Err(e) => {
                    let _ = tx_cb.send(Err(format!("ExecuteScript 失败: {e}")));
                }
                Ok(()) => {
                    let _ = tx_cb.send(Ok(text));
                }
            }
            Ok(())
        }));
        match unsafe { core.ExecuteScript(&HSTRING::from(script), &handler) } {
            Ok(()) => eval_dbg("[execute_script] ExecuteScript 调用已受理"),
            Err(e) => {
                eval_dbg(&format!("[execute_script] ExecuteScript 调用失败: {e}"));
                let _ = tx_dispatch.send(Err(format!("调用 ExecuteScript 失败: {e}")));
            }
        }
    })
    .map_err(|e| format!("投递到 UI 线程失败: {e}"))?;

    match rx.recv_timeout(Duration::from_millis(timeout_ms)) {
        Ok(Ok(text)) => {
            eval_dbg(&format!(
                "[execute_script] 取到返回值 耗时={}ms 文本={}",
                t0.elapsed().as_millis(),
                head_chars(&text, 160)
            ));
            Ok(text)
        }
        Ok(Err(e)) => {
            eval_dbg(&format!("[execute_script] 失败: {e} 耗时={}ms", t0.elapsed().as_millis()));
            Err(e)
        }
        Err(_) => {
            eval_dbg(&format!(
                "[execute_script] 等回调超时 {timeout_ms}ms（回调始终未触发）"
            ));
            Err(format!("等待 JS 返回值超时（{timeout_ms}ms）"))
        }
    }
}

/// 把 eval 链路的诊断信息追加到 %APPDATA%\com.repaceclaw.pcapp\logs\eval-debug.log
fn eval_dbg(msg: &str) {
    use std::io::Write;
    let dir = std::env::var("APPDATA")
        .map(|a| PathBuf::from(a).join("com.repaceclaw.pcapp").join("logs"))
        .unwrap_or_else(|_| PathBuf::from("."));
    let _ = fs::create_dir_all(&dir);
    if let Ok(mut f) = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("eval-debug.log"))
    {
        let _ = writeln!(f, "{}", msg);
    }
}

/// 只取前 n 个字符，避免日志里塞整段脚本
fn head_chars(s: &str, n: usize) -> String {
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i >= n {
            out.push('…');
            break;
        }
        out.push(c);
    }
    out.replace('\n', "\\n").replace('\r', "")
}

/// Promise 等待上限：表达式返回 thenable 时最多等这么久（本轮要求 3000ms）
const EVAL_PROMISE_WAIT_MS: u64 = 3_000;

/// eval 的 Promise 槽位序号（同一次调用用一个 id，避免互相踩）
static EVAL_SLOT_SEQ: AtomicU64 = AtomicU64::new(0);

/// 执行一段（可含 `return` 的）JS，拿回 `(type, value)`。
/// type 取值：string / number / boolean / object / array / null / undefined / error
///
/// 本轮扩展：
/// 1. 返回值是 thenable 时，注册到 `window.__rcEvalSlots[id]`，最多 await 3000ms 再取值；
/// 2. 跨域 frame / 不可序列化的返回值给结构化错误（`error_code`），不再静默变成 null / {{}}；
/// 3. 同步值路径不加任何等待，仍是「一次 ExecuteScript 就返回」。
fn eval_wrapped(
    w: &tauri::WebviewWindow,
    js: &str,
    timeout_ms: u64,
) -> Result<(String, serde_json::Value), String> {
    // 关键：不再把用户 JS 直接拼进函数体（拼接版在任何表达式下都返回 undefined，见报告根因），
    // 改成「JSON 字符串 + (0,eval) 间接求值」，源码只作为字符串字面量出现在脚本里。
    let src_literal = serde_json::to_string(js).map_err(|e| format!("JS 转义失败: {e}"))?;
    let slot_id = EVAL_SLOT_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    let wrapped = format!(
        r#"(function(){{
function __type(v){{ if(v===null) return 'null'; if(Array.isArray(v)) return 'array'; return typeof v; }}
function __kind(v){{ if(v===null) return 'null'; if(Array.isArray(v)) return 'array'; return Object.prototype.toString.call(v); }}
function __bad(v){{ if(typeof v==='function') return true; return /^\[object (Window|Document|HTML|Node|Location|Event|MessagePort|Promise)/.test(__kind(v)); }}
var __src={src};
var __r,__err=null,__ename='';
try{{ __r=(0,eval)(__src); }}catch(__e){{ __err=String((__e&&__e.message)||__e); __ename=String((__e&&__e.name)||'Error'); }}
if(__err!==null){{
  var __cross=/^SecurityError$/i.test(__ename)||/cross-origin|Blocked a frame|Sandboxed|Blocked script execution/i.test(__err);
  return JSON.stringify({{ok:false,error_code:(__cross?'cross_origin_denied':'script_error'),name:__ename,value:__err,src:__src}});
}}
if(__r===null && /contentDocument|contentWindow/.test(__src)){{
  return JSON.stringify({{ok:false,error_code:'cross_origin_denied',name:'SecurityError',value:'跨域 frame 的 contentDocument/contentWindow 不可访问（读到的值是 null）',src:__src}});
}}
if(__r && (typeof __r==='object'||typeof __r==='function') && typeof __r.then==='function'){{
  window.__rcEvalSlots=window.__rcEvalSlots||{{}};
  var __slot={{state:'pending',type:null,value:null,error:null}};
  window.__rcEvalSlots[{id}]=__slot;
  Promise.resolve(__r).then(function(v){{ __slot.state='done'; __slot.type=__type(v); __slot.value=v; }},function(e){{ __slot.state='error'; __slot.type='error'; __slot.error=String((e&&e.message)||e); }});
  return JSON.stringify({{ok:true,pending:true,id:{id},type:'promise'}});
}}
if(__bad(__r)){{
  return JSON.stringify({{ok:false,error_code:'not_serializable',name:'TypeError',value:'返回值不可 JSON 序列化：'+__kind(__r)}});
}}
return JSON.stringify({{ok:true,type:__type(__r),value:(typeof __r==='undefined'?null:__r),src:__src}});
}})()"#,
        src = src_literal,
        id = slot_id
    );
    let raw = execute_script(w, &wrapped, timeout_ms)?;
    eval_dbg(&format!(
        "[eval_wrapped] 包装后脚本={} 原始返回={}",
        head_chars(&wrapped, 200),
        head_chars(&raw, 200)
    ));
    let v = parse_eval_payload(&raw)?;

    // thenable：轮询槽位，最多 EVAL_PROMISE_WAIT_MS
    if v.get("pending").and_then(|p| p.as_bool()) == Some(true) {
        return poll_eval_slot(w, slot_id);
    }
    finish_eval(v)
}

fn parse_eval_payload(raw: &str) -> Result<serde_json::Value, String> {
    let v: serde_json::Value = match serde_json::from_str(raw) {
        Ok(v) => v,
        // 解析不了就把原文原样抛出去，绝不静默降级成 undefined
        Err(e) => {
            return Err(format!(
                "ExecuteScript 返回值不是 JSON（{e}）：{}",
                head_chars(raw, 200)
            ))
        }
    };
    if v.get("ok").is_none() {
        // 兼容「返回值被再包一层字符串」的情形：二次 parse
        if let Some(inner) = v.as_str() {
            if let Ok(v2) = serde_json::from_str::<serde_json::Value>(inner) {
                if v2.get("ok").is_some() {
                    return Ok(v2);
                }
            }
        }
        return Err(format!(
            "ExecuteScript 返回值缺少 ok 字段：{}",
            head_chars(raw, 200)
        ));
    }
    Ok(v)
}

/// 解析轮询脚本的返回：ExecuteScript 会把脚本返回值再 JSON 编码一层（字符串里套 JSON），
/// 所以这里要兼容「直接对象」和「被包成字符串」两种形态。
fn parse_poll_payload(raw: &str) -> Option<serde_json::Value> {
    let v: serde_json::Value = serde_json::from_str(raw).ok()?;
    if v.get("state").is_some() {
        return Some(v);
    }
    if let Some(s) = v.as_str() {
        if let Ok(v2) = serde_json::from_str::<serde_json::Value>(s) {
            if v2.get("state").is_some() {
                return Some(v2);
            }
        }
    }
    None
}

/// 轮询 Promise 槽位直到 settled 或超时（≤3000ms）。每轮一次 ExecuteScript，超时 1.5s。
fn poll_eval_slot(
    w: &tauri::WebviewWindow,
    slot_id: u64,
) -> Result<(String, serde_json::Value), String> {
    let t0 = Instant::now();
    let deadline = t0 + Duration::from_millis(EVAL_PROMISE_WAIT_MS);
    let poll_js = format!(
        r#"(function(){{
var S=(window.__rcEvalSlots||{{}})[{id}];
if(!S) return JSON.stringify({{state:'missing'}});
if(S.state==='pending') return JSON.stringify({{state:'pending'}});
var out={{state:S.state,type:S.type,value:S.value,error:S.error}};
try{{ delete window.__rcEvalSlots[{id}]; }}catch(e){{}}
if(S.state==='done'){{
  var v=S.value;
  if(typeof v==='function'||/^\[object (Window|Document|HTML|Node|Location|Event|MessagePort)/.test(Object.prototype.toString.call(v))){{
    return JSON.stringify({{state:'done',type:'error',error:'Promise 的返回值不可 JSON 序列化：'+Object.prototype.toString.call(v)}});
  }}
}}
return JSON.stringify(out);
}})()"#,
        id = slot_id
    );
    loop {
        if Instant::now() >= deadline {
            eval_dbg(&format!(
                "[eval_wrapped] Promise 等待超时 {}ms slot={slot_id}",
                t0.elapsed().as_millis()
            ));
            return Err(format!(
                "browser.eval 失败 code=eval_timeout 等待 Promise 超过 {EVAL_PROMISE_WAIT_MS}ms 仍未完成"
            ));
        }
        let raw = execute_script(w, &poll_js, 1_500)?;
        if let Some(v) = parse_poll_payload(&raw) {
            match v.get("state").and_then(|s| s.as_str()).unwrap_or("") {
                "pending" => {}
                "missing" => {
                    return Err(
                        "browser.eval 失败 code=eval_slot_lost Promise 槽位已不存在（页面可能已导航）"
                            .to_string(),
                    )
                }
                "done" => {
                    let ty = v.get("type").and_then(|t| t.as_str()).unwrap_or("object");
                    if ty == "error" {
                        return Err(format!(
                            "browser.eval 失败 code=not_serializable message={}",
                            v.get("error").and_then(|e| e.as_str()).unwrap_or("")
                        ));
                    }
                    let value = v.get("value").cloned().unwrap_or(serde_json::Value::Null);
                    eval_dbg(&format!(
                        "[eval_wrapped] Promise 已 settle 耗时={}ms type={ty}",
                        t0.elapsed().as_millis()
                    ));
                    return Ok((ty.to_string(), value));
                }
                "error" => {
                    let msg = v
                        .get("error")
                        .and_then(|e| e.as_str())
                        .unwrap_or("Promise rejected")
                        .to_string();
                    return Ok(("error".to_string(), serde_json::Value::String(msg)));
                }
                other => {
                    return Err(format!("browser.eval 失败 code=eval_bad_state state={other}"))
                }
            }
        }
        thread::sleep(Duration::from_millis(40));
    }
}

fn finish_eval(v: serde_json::Value) -> Result<(String, serde_json::Value), String> {
    let ty = v
        .get("type")
        .and_then(|t| t.as_str())
        .unwrap_or("string")
        .to_string();
    if v.get("ok").and_then(|o| o.as_bool()) == Some(false) {
        // 结构化错误：跨域 / 不可序列化 / 脚本异常，一律带 code 返回，不静默降级
        if let Some(code) = v.get("error_code").and_then(|c| c.as_str()) {
            let name = v.get("name").and_then(|x| x.as_str()).unwrap_or("");
            let msg = v
                .get("value")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            return Err(format!(
                "browser.eval 失败 code={code} name={name} message={msg}"
            ));
        }
        return Ok((
            "error".to_string(),
            v.get("value").cloned().unwrap_or(serde_json::Value::Null),
        ));
    }
    let val = v.get("value").cloned().unwrap_or(serde_json::Value::Null);
    Ok((ty, val))
}

#[derive(Debug, Serialize)]
pub struct EvalOut {
    pub value: serde_json::Value,
    pub r#type: String,
    pub raw: String,
    pub url: String,
}

/// browser.eval：在页面里执行 JS 并返回返回值（能 JSON 序列化的结构化返回，否则字符串）
#[tauri::command]
async fn browser_eval(
    app: tauri::AppHandle,
    javascript: String,
    timeout_ms: Option<u64>,
) -> Result<EvalOut, String> {
    let w = app
        .get_webview_window("browser")
        .ok_or("没有浏览器窗口，先调 browser.open")?;
    if javascript.trim().is_empty() {
        return Err("javascript 为空".to_string());
    }
    eval_dbg(&format!(
        "[browser_eval] 收到 javascript={}",
        head_chars(&javascript, 200)
    ));
    // eval 不需要等文档加载：直接在当前页执行，省掉 wait_for_loaded / wait_for_dom（那两处是 15s 满超时的来源）
    let url = w.url().map(|u| u.to_string()).unwrap_or_default();
    let timeout = timeout_ms.unwrap_or(8_000).min(20_000);
    let (ty, value) = eval_wrapped(&w, &javascript, timeout)?;
    if ty == "error" {
        return Err(format!(
            "页面内脚本异常: {}",
            value.as_str().unwrap_or("unknown")
        ));
    }
    let (raw_clipped, _) = truncate_chars(&serde_json::to_string(&value).unwrap_or_default(), MAX_OUTPUT_CHARS);
    Ok(EvalOut {
        value,
        r#type: ty,
        raw: raw_clipped,
        url,
    })
}

#[derive(Debug, Serialize)]
pub struct ClickOut {
    pub found: bool,
    pub tag: Option<String>,
    pub text: Option<String>,
    pub selector: String,
    pub index: usize,
}

/// browser.click：按 CSS selector 找元素后调 click()。禁止坐标/鼠标模拟。
#[tauri::command]
async fn browser_click(
    app: tauri::AppHandle,
    selector: String,
    index: Option<usize>,
) -> Result<ClickOut, String> {
    let w = app
        .get_webview_window("browser")
        .ok_or("没有浏览器窗口，先调 browser.open")?;
    let _ = ensure_page_ready(&w);
    let idx = index.unwrap_or(0);
    let sel = serde_json::to_string(&selector).map_err(|e| e.to_string())?;
    let js = format!(
        "var els=document.querySelectorAll({sel});var el=els[{idx}];\
if(!el){{return {{found:false}};}}\
el.scrollIntoView&&el.scrollIntoView({{block:'center'}});\
el.click();\
return {{found:true,tag:el.tagName.toLowerCase(),text:((el.innerText||el.textContent||'').trim()).slice(0,200)}};"
    );
    let raw = execute_script(
        &w,
        &format!(
            "(function(){{try{{{js}}}catch(__e){{return {{found:false,error:String((__e&&__e.message)||__e)}};}}}})()",
            js = js
        ),
        8_000,
    )
    .map_err(|e| format!("页面内点击失败: {e}"))?;
    let value: serde_json::Value = serde_json::from_str(&raw).unwrap_or(serde_json::Value::Null);
    if let Some(err) = value.get("error").and_then(|v| v.as_str()) {
        return Err(format!("页面内点击失败: {err}"));
    }
    let found = value
        .get("found")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    Ok(ClickOut {
        found,
        tag: value.get("tag").and_then(|v| v.as_str()).map(|s| s.to_string()),
        text: value.get("text").and_then(|v| v.as_str()).map(|s| s.to_string()),
        selector,
        index: idx,
    })
}

#[derive(Debug, Serialize)]
pub struct FillOut {
    pub found: bool,
    pub value: Option<String>,
    pub selector: String,
}

/// browser.fill：设 value 并同时派发 input 与 change（React 类站点只监听 input）。禁止坐标/鼠标模拟。
#[tauri::command]
async fn browser_fill(
    app: tauri::AppHandle,
    selector: String,
    text: String,
) -> Result<FillOut, String> {
    let w = app
        .get_webview_window("browser")
        .ok_or("没有浏览器窗口，先调 browser.open")?;
    let _ = ensure_page_ready(&w);
    let sel = serde_json::to_string(&selector).map_err(|e| e.to_string())?;
    let val = serde_json::to_string(&text).map_err(|e| e.to_string())?;
    let js = format!(
        "var el=document.querySelector({sel});if(!el){{return {{found:false}};}}\
if(el.focus){{el.focus();}}\
el.value={val};\
el.dispatchEvent(new Event('input',{{bubbles:true}}));\
el.dispatchEvent(new Event('change',{{bubbles:true}}));\
return {{found:true,value:String(el.value)}};"
    );
    let raw = execute_script(
        &w,
        &format!(
            "(function(){{try{{{js}}}catch(__e){{return {{found:false,error:String((__e&&__e.message)||__e)}};}}}})()",
            js = js
        ),
        8_000,
    )
    .map_err(|e| format!("页面内填值失败: {e}"))?;
    let value: serde_json::Value = serde_json::from_str(&raw).unwrap_or(serde_json::Value::Null);
    if let Some(err) = value.get("error").and_then(|v| v.as_str()) {
        return Err(format!("页面内填值失败: {err}"));
    }
    let found = value
        .get("found")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    Ok(FillOut {
        found,
        value: value.get("value").and_then(|v| v.as_str()).map(|s| s.to_string()),
        selector,
    })
}

/// 一次就绪探测，返回 (readyState, body 子元素数)。探测失败（窗口没起来 / 脚本异常）返回 None。
///
/// 注意：这里必须是**表达式**、不能写 `return`——eval_wrapped 现在按「程序」语义求值，
/// 顶层 `return` 会直接 SyntaxError（旧 wait_for_dom 就是这么一直判定失败、吃满 10s 兜底的）。
fn probe_ready_state(w: &tauri::WebviewWindow) -> Option<(String, i64)> {
    let (ty, value) = eval_wrapped(
        w,
        "[(document.readyState||''),(document.body?document.body.childElementCount:-1)].join('|')",
        1_500,
    )
    .ok()?;
    if ty == "error" {
        return None;
    }
    let s = value.as_str()?.to_string();
    let mut it = s.split('|');
    let state = it.next().unwrap_or("").trim().to_string();
    let children = it
        .next()
        .and_then(|x| x.trim().parse::<i64>().ok())
        .unwrap_or(-1);
    Some((state, children))
}

/// click / fill 的执行前判定：**等不到就立刻走**。
///
/// 1. 先探一次：`complete`，或 `interactive` 且 body 已有子元素 → 直接返回 true，零等待执行；
/// 2. 只有「明确还在 loading」才做有上限的短等待（≤800ms，100ms 一探）；
/// 3. 超时也返回 false 让调用方继续执行——元素仍按 selector 现场查，找不到就是 element_not_found，
///    不会因为跳过等待而点到错的元素。
fn ensure_page_ready(w: &tauri::WebviewWindow) -> bool {
    let usable = |st: &Option<(String, i64)>| -> Option<bool> {
        match st {
            Some((state, children)) => {
                if state == "complete" {
                    Some(true)
                } else if state == "interactive" && *children > 0 {
                    Some(true)
                } else if state == "loading" {
                    None
                } else {
                    // prerender / 空串之类：不是 loading 就不等
                    Some(true)
                }
            }
            None => None,
        }
    };

    let first = probe_ready_state(w);
    if let Some(ok) = usable(&first) {
        if ok {
            eval_dbg("[ensure_page_ready] 首探即可用，直接执行");
            return true;
        }
    }
    let t0 = Instant::now();
    let deadline = t0 + Duration::from_millis(800);
    while Instant::now() < deadline {
        thread::sleep(Duration::from_millis(100));
        let st = probe_ready_state(w);
        if let Some(ok) = usable(&st) {
            if ok {
                eval_dbg(&format!(
                    "[ensure_page_ready] 短等 {}ms 后就绪",
                    t0.elapsed().as_millis()
                ));
                return true;
            }
        }
    }
    eval_dbg(&format!(
        "[ensure_page_ready] 800ms 内未判定就绪，直接执行（按 selector 现场查）"
    ));
    false
}

/// 读取当前浏览器窗口页面的正文文本。
/// WebView2 的 JavaScript 返回值不经过 Tauri IPC（远程源未开 IPC），所以这里用同一 URL
/// 取回文档内容再做文本提取；对 JSON / 静态页与 innerText 等价，对纯前端渲染页不等价（见报告）。
#[tauri::command]
async fn browser_text(app: tauri::AppHandle) -> Result<BrowserTextOut, String> {
    let w = app
        .get_webview_window("browser")
        .ok_or("没有浏览器窗口，先调 browser.open")?;
    // 不再 wait_for_loaded(15s)：file:// 等非 http 页永远不满足该判定，白等 15 秒。
    // 改成「当前 URL 直接用 + 一次轻量就绪判定（≤800ms，等不到就走）」。
    let _ = ensure_page_ready(&w);
    let url = w.url().map(|u| u.to_string()).unwrap_or_default();
    if url.is_empty() || url == "about:blank" {
        return Err("页面尚未加载完成（窗口仍停在 about:blank）".to_string());
    }

    // 优先走页面内真 innerText（能拿到前端渲染后的文本）。注意这里必须是表达式、不能写 return。
    if let Ok((ty, value)) = eval_wrapped(
        &w,
        "document.body?document.body.innerText:''",
        5_000,
    ) {
        if ty != "error" {
            let text = match value {
                serde_json::Value::String(s) => s,
                other => other.to_string(),
            };
            if !text.trim().is_empty() {
                let (clipped, truncated) = truncate_chars(&text, MAX_OUTPUT_CHARS);
                return Ok(BrowserTextOut {
                    url,
                    length: clipped.chars().count(),
                    text: clipped,
                    truncated,
                    http_status: None,
                    source: "innerText".to_string(),
                });
            }
        }
    }

    // 回退：同 URL 取文档再抽文本（纯静态页兜底）
    let cmd = format!(
        "$ProgressPreference='SilentlyContinue'; $r=Invoke-WebRequest -Uri '{}' -UseBasicParsing -TimeoutSec 20; Write-Output ('__STATUS__' + [int]$r.StatusCode); Write-Output ($r.Content)",
        url.replace('\'', "''")
    );
    let out = run_shell(cmd, Some(25_000), None).await?;
    if out.code != 0 {
        return Err(format!("取页面内容失败 code={} stderr={}", out.code, out.stderr));
    }
    let mut status: Option<i64> = None;
    let mut body = String::new();
    for line in out.stdout.lines() {
        if let Some(rest) = line.strip_prefix("__STATUS__") {
            status = rest.trim().parse().ok();
        } else {
            body.push_str(line);
            body.push('\n');
        }
    }
    let text = if body.trim_start().starts_with('{') || body.trim_start().starts_with('[') {
        body.trim().to_string()
    } else {
        html_to_text(&body)
    };
    let (clipped, truncated) = truncate_chars(&text, MAX_OUTPUT_CHARS);
    Ok(BrowserTextOut {
        url,
        length: clipped.chars().count(),
        text: clipped,
        truncated,
        http_status: status,
        source: "document".to_string(),
    })
}

/// 把浏览器窗口画面截成 PNG，落到应用数据目录，返回绝对路径与字节数。
#[tauri::command]
async fn browser_screenshot(app: tauri::AppHandle) -> Result<BrowserShotOut, String> {
    let w = app
        .get_webview_window("browser")
        .ok_or("没有浏览器窗口，先调 browser.open")?;
    // 与 click / fill 同一套语义：先做一次轻量就绪判定（≤800ms，等不到就走），不再 wait_for_loaded(15s)
    let _ = ensure_page_ready(&w);
    let url = w.url().map(|u| u.to_string()).unwrap_or_default();
    if url.is_empty() || url == "about:blank" {
        return Err("页面尚未加载完成（窗口仍停在 about:blank）".to_string());
    }
    let _ = w.show();
    let _ = w.set_focus();
    let pos = w.outer_position().map_err(|e| format!("取窗口位置失败: {e}"))?;
    let size = w.outer_size().map_err(|e| format!("取窗口尺寸失败: {e}"))?;
    if size.width == 0 || size.height == 0 {
        return Err("浏览器窗口尺寸为 0，无法截图".to_string());
    }

    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("取应用数据目录失败: {e}"))?
        .join("screenshots");
    fs::create_dir_all(&dir).map_err(|e| format!("创建截图目录失败: {e}"))?;
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = dir.join(format!("shot-{ts}.png"));

    // 只给一帧的绘制时间就够（原来固定 600ms，是截图步骤总耗时的大头，会把整步顶到 1.5s 以上）
    thread::sleep(Duration::from_millis(200));
    let script = format!(
        "Add-Type -AssemblyName System.Drawing; $bmp=New-Object System.Drawing.Bitmap({w},{h}); $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen({x},{y},0,0,$bmp.Size); $bmp.Save('{p}',[System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose(); (Get-Item '{p}').Length",
        w = size.width,
        h = size.height,
        x = pos.x,
        y = pos.y,
        p = path.to_string_lossy().replace('\'', "''")
    );
    let out = run_shell(script, Some(20_000), None).await?;
    if out.code != 0 {
        return Err(format!(
            "截图失败 code={} stderr={}",
            out.code,
            out.stderr.chars().take(300).collect::<String>()
        ));
    }
    let meta = fs::metadata(&path).map_err(|e| format!("截图文件不存在: {e}"))?;
    Ok(BrowserShotOut {
        path: path.to_string_lossy().to_string(),
        bytes: meta.len(),
        url,
        width: size.width,
        height: size.height,
    })
}

/* ---------------- 任务级取消（只作用于客户端自己的执行队列） ---------------- */

/// 任务级取消表：task_id -> 取消标志。
/// 前端在一条任务的第一步到达时 `task_begin` 登记，整条任务跑完（队列排空）时 `task_end` 移除。
static CANCEL_TABLE: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();

fn cancel_table() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    CANCEL_TABLE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 取某任务的取消标志（不复制表）。执行线程在 shell 循环里按这个标志判断是否杀进程。
fn cancel_flag(task_id: &str) -> Option<Arc<AtomicBool>> {
    let table = cancel_table().lock().unwrap_or_else(|e| e.into_inner());
    table.get(task_id).cloned()
}

/// 登记一条任务。已存在则不覆盖（避免把已经置位的取消请求清掉），返回是否新建。
#[tauri::command]
fn task_begin(task_id: String) -> bool {
    let mut table = cancel_table().lock().unwrap_or_else(|e| e.into_inner());
    if table.contains_key(&task_id) {
        return false;
    }
    table.insert(task_id, Arc::new(AtomicBool::new(false)));
    true
}

/// 读该任务是否已被要求取消（executor 每一步执行前查这个）。
#[tauri::command]
fn task_canceled(task_id: String) -> bool {
    let table = cancel_table().lock().unwrap_or_else(|e| e.into_inner());
    table
        .get(&task_id)
        .map(|flag| flag.load(Ordering::SeqCst))
        .unwrap_or(false)
}

/// 任务结束，从取消表移除；返回移除前是否处于已取消状态。
#[tauri::command]
fn task_end(task_id: String) -> bool {
    let mut table = cancel_table().lock().unwrap_or_else(|e| e.into_inner());
    table
        .remove(&task_id)
        .map(|flag| flag.load(Ordering::SeqCst))
        .unwrap_or(false)
}

/// 演示账号凭据：从进程环境读 `REPACECLAW_DEMO_USER` / `REPACECLAW_DEMO_PASSWORD`。
/// 返回 (用户名, 口令)，未设置的项是 None，前端据此回落到内置演示口令（口令见服务器 .env）。
#[tauri::command]
fn demo_credentials() -> (Option<String>, Option<String>) {
    let read = |key: &str| {
        std::env::var(key)
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    (
        read("REPACECLAW_DEMO_USER"),
        read("REPACECLAW_DEMO_PASSWORD"),
    )
}

/// 取消一条在途任务：置位取消标志。返回该任务是否还在表里（false = 已结束，没什么可取消的）。
/// 注意：只置标志，正在执行的那一步无法抢占（浏览器调用是同步等待，shell 也是阻塞等进程退出）。
#[tauri::command]
fn cancel_task(task_id: String) -> bool {
    let marked = {
        let table = cancel_table().lock().unwrap_or_else(|e| e.into_inner());
        match table.get(&task_id) {
            Some(flag) => {
                flag.store(true, Ordering::SeqCst);
                true
            }
            None => false,
        }
    };
    if !marked {
        return false;
    }
    // 立刻掐掉在途命令的进程树，别让用户等执行线程下一轮轮询
    let pid = shell_pids()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&task_id)
        .copied();
    if let Some(pid) = pid {
        kill_process_tree(pid);
    }
    true
}

/// WP7 headless Phase 1 CLI entry. Returns Some(exit_code) when `--phase1-cli` is passed;
/// normal desktop launches (no flag) are completely unaffected.
pub fn phase1_cli_entry() -> Option<i32> {
    phase1_runtime::phase1_cli_entry()
}

/// WP7 Tauri command: sanitized phase1 config/status (token never exposed).
#[tauri::command]
fn phase1_config_get(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("resolve app config dir failed: {e}"))?;
    phase1_runtime::sanitized_for_dir(&dir)
}

#[tauri::command]
fn phase1_status() -> serde_json::Value {
    phase1_runtime::status_json()
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .invoke_handler(tauri::generate_handler![
            run_shell,
            host_env,
            browser_open,
            browser_text,
            browser_screenshot,
            browser_eval,
            browser_click,
            browser_fill,
            cdp::cdp_open,
            cdp::cdp_eval,
            cdp::cdp_click,
            cdp::cdp_fill,
            cdp::cdp_text,
            cdp::cdp_screenshot,
            cdp::cdp_tabs,
            cdp::cdp_status,
            cdp::cdp_close,
            host_name,
            load_identity,
            save_identity,
            clear_identity,
            identity_path,
            write_log,
            log_path,
            task_begin,
            task_canceled,
            task_end,
            cancel_task,
            demo_credentials,
            phase1_config_get,
            phase1_status,
            artifact::artifact_stat,
            artifact::artifact_read
        ])
        .setup(|app| {
            write_startup_log(app.handle());
            let show_item = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut tray = TrayIconBuilder::with_id("main-tray").menu(&menu).show_menu_on_left_click(false);
            if let Some(icon) = app.default_window_icon().cloned() {
                tray = tray.icon(icon);
            }
            tray.on_menu_event(|app, event| match event.id().as_ref() {
                "show" => {
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.show();
                        let _ = win.unminimize();
                        let _ = win.set_focus();
                    }
                }
                "quit" => {
                    app.exit(0);
                }
                _ => {}
            })
            .on_tray_icon_event(|tray, event| {
                if let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    let app = tray.app_handle();
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.show();
                        let _ = win.unminimize();
                        let _ = win.set_focus();
                    }
                }
            })
            .build(app)?;

            if let Some(win) = app.get_webview_window("main") {
                let win_close = win.clone();
                win.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        // 关窗即收进托盘，不退出进程，保证长连接不断
                        api.prevent_close();
                        let _ = win_close.hide();
                    }
                });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("启动 Tauri 应用失败");
}

#[cfg(all(test, windows))]
mod p1_tests {
    use super::*;

    /// P1-2：超时必须走 kill_process_tree（连带子进程）并在 stderr 写明超时原因，读线程不悬挂
    #[test]
    fn timeout_kills_process_tree_and_reports_reason() {
        let stamp = std::process::id();
        let pid_file = std::env::temp_dir().join(format!("pc-audit-timeout-{stamp}.pid"));
        let _ = std::fs::remove_file(&pid_file);
        let ps = format!(
            "$p = Start-Process -FilePath powershell.exe -ArgumentList '-NoLogo','-NoProfile','-Command','Start-Sleep -Seconds 60' -PassThru -WindowStyle Hidden; Set-Content -Path '{}' -Value $p.Id; Start-Sleep -Seconds 60",
            pid_file.display()
        );
        let started = Instant::now();
        let out = run_shell_blocking(ps, 1_800, None).expect("run_shell_blocking should return output");
        assert!(out.timed_out, "必须标记 timed_out");
        assert!(!out.canceled, "未取消不应标记 canceled");
        assert!(out.stderr.contains("[timeout]"), "stderr 应写明超时原因，实际: {}", out.stderr);
        assert!(started.elapsed().as_millis() < 8_000, "超时收尾不应拖延过久");

        let child_pid: u32 = std::fs::read_to_string(&pid_file)
            .expect("子进程应已把 pid 写入文件")
            .trim()
            .parse()
            .expect("pid 应为数字");
        thread::sleep(Duration::from_millis(400));
        let status = Command::new("tasklist")
            .args(["/FI", &format!("PID eq {child_pid}"), "/NH"])
            .output()
            .expect("tasklist 应可执行");
        let listing = String::from_utf8_lossy(&status.stdout);
        let still_alive = listing.contains(&child_pid.to_string());
        if still_alive {
            kill_process_tree(child_pid);
        }
        let _ = std::fs::remove_file(&pid_file);
        assert!(!still_alive, "子进程 {child_pid} 应随进程树被杀，实际 tasklist: {listing}");
    }
}
