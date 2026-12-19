// Windows 下不弹控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Some(code) = repaceclaw_pc_lib::phase1_cli_entry() {
        std::process::exit(code);
    }
    repaceclaw_pc_lib::run()
}
