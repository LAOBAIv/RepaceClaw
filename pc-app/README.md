# RepaceClaw PC 桌面端（M1）

Windows 桌面客户端，Tauri 2 + React 18 + TypeScript。Rust 侧只负责窗口、托盘、开机自启和命令执行；注册、WebSocket 通道、执行器调度等业务逻辑都在前端 TS 里。

## 目录结构

```
pc-app/
├── index.html
├── package.json
├── vite.config.ts
├── tsconfig.json
├── app-icon.png              # 图标源图（1024×1024）
├── src/                      # 前端（业务逻辑主体）
│   ├── main.tsx
│   ├── App.tsx               # 界面：状态灯 / 设备 ID / 最近指令 / 日志 / 自启开关
│   ├── styles.css
│   └── lib/
│       ├── config.ts         # 服务端地址、心跳间隔、重连退避、执行超时
│       ├── api.ts            # 登录 / 注册设备 / 设备列表
│       ├── storage.ts        # 身份文件读写（走 Rust 命令）
│       ├── executor.ts       # echo / shell.exec / browser.*（未实现）
│       └── channel.ts        # WebSocket：心跳、tool_call 执行、退避重连、4401
└── src-tauri/
    ├── Cargo.toml
    ├── tauri.conf.json
    ├── capabilities/default.json
    ├── icons/
    └── src/
        ├── main.rs
        └── lib.rs            # 窗口/托盘/自启插件 + run_shell + 身份文件 + 日志落盘
```

## 依赖

| 依赖 | 版本要求 | 说明 |
|---|---|---|
| Node.js | ≥ 18（实测 v20.20.2） | 前端构建 |
| Rust | stable（实测 1.100.1） | `rustup` 安装，host `x86_64-pc-windows-msvc` |
| MSVC Build Tools | VS 2022 Build Tools + Windows 11 SDK | Tauri 在 Windows 编译必需，需管理员安装 |
| WebView2 Runtime | 任意较新版本 | Win10/11 一般已内置（本机 159.0.4402.55） |

安装 Rust（无需管理员）：

```powershell
Invoke-WebRequest https://win.rustup.rs/x86_64 -OutFile "$env:TEMP\rustup-init.exe"
& "$env:TEMP\rustup-init.exe" -y --default-host x86_64-pc-windows-msvc --default-toolchain stable --profile minimal
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
```

安装 MSVC 工具链（需要管理员/UAC 确认）：

```powershell
winget install --id Microsoft.VisualStudio.2022.BuildTools -e `
  --accept-package-agreements --accept-source-agreements `
  --override "--wait --quiet --norestart --nocache --add Microsoft.VisualStudio.Workload.VCTools --add Microsoft.VisualStudio.Component.VC.Tools.x86.x64 --add Microsoft.VisualStudio.Component.Windows11SDK.22621 --includeRecommended"
```

## 构建与运行

```powershell
cd D:\agent-workspace\pc-app
npm install
npm run build          # tsc --noEmit + vite build
npm run tauri dev      # 开发模式，自动起 vite(1420) 并编译 Rust
npm run tauri build    # 出包，产物在 src-tauri\target\release\bundle\nsis
```

`npm run tauri build` 首次会编译约 400 个 crate，需要几分钟。

## 首次注册流程

1. 启动应用。若应用数据目录下没有 `device.json`，界面右侧显示账号框（默认 `admin` / `admin`）。
2. 点「登录并注册本机」：
   - `POST https://agent.repaceclaw.com/api/v1/auth/login` 拿用户 Bearer token；
   - 用该 token 调 `POST /api/v1/devices/register`，`display_name` 取 `$env:COMPUTERNAME`、`kind=local`、`os=windows`、`capabilities=["shell","browser"]`、`agent_version=0.1.0`；
   - 返回的 `device_token` 写入身份文件，界面上显示 device_id。
3. 点顶部「连接」建立 `wss://agent.repaceclaw.com/agent-channel?token=<device_token>`。收到 `registered` 后状态灯变绿，显示"已注册 device_id"。
4. 之后每次启动直接读到本地 `device_token`，不再重复注册。token 失效（关闭码 4401）时界面提示并停止重连，点「清除身份」后重新走第 2 步。

## 数据与日志位置

均在应用数据目录（Tauri `app_config_dir`）：

```
C:\Users\<user>\AppData\Roaming\com.repaceclaw.pcapp\
├── device.json            # {"device_id","device_token","display_name","server_base","registered_at"}
└── logs\pc-app.log        # 前端逐条日志落盘，验收取证用
```

## 通道行为（对照契约第 5 节）

- 连接成功后每 15 秒上行 `{"type":"heartbeat","ts":<unix秒>}`。
- 收到 `tool_call` 后按 `tool` 分发，执行完上行 `tool_result`，`msg_id` 原样带回，`status` 只取 `ok`/`error`。
- 断线重连退避 2s → 5s → 10s → 30s 封顶；收到 `registered` 后退避计数清零。
- 关闭码 4401 → 停止重连，界面提示 token 失效，需重新注册。

## 本地执行器能力

| tool | 实现 | 返回 data |
|---|---|---|
| `echo` | 前端直接返回 | `{"echo":<text>}` |
| `shell.exec` | Rust `run_shell`，走 `powershell.exe -NoProfile -NonInteractive`，20 秒硬超时，stdout/stderr 各截断 4000 字符 | `{"stdout","stderr","code","truncated"}` |
| `browser.*` | M1 未实现 | `{"error":"not_implemented"}`（`status=error`，不假装成功） |

其它未知 tool 返回 `{"error":"unsupported_tool"}`。

## 已知限制

- `browser.*` 未实现（M1 范围外）。
- `shell.exec` 固定用 PowerShell 执行，命令语义按 PowerShell 解析。
- 关闭窗口是收进托盘而非退出，长连接保持；退出请用托盘菜单「退出」。
