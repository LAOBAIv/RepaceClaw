# 中控 Web 控制台（M1）

中控平台的 Web 管理界面，覆盖 M1 范围内的登录、设备列表、任务下发与任务事件时间线。

技术栈：Vite 5 + React 18 + TypeScript 5 + Tailwind CSS 3，状态管理用 zustand（仅登录态），路由用 react-router-dom。
未引入任何 UI 组件库，样式全部手写。

## 环境要求

| 项 | 要求 | 本机实测 |
|---|---|---|
| Node.js | ≥ 18（Vite 5 要求） | v20.20.2 |
| npm | ≥ 9 | 10.8.2 |
| 操作系统 | 任意现代桌面系统（本项目在 Windows 上开发验证） | Windows / DESKTOP-I64L1VM |
| 浏览器 | 支持 `ReadableStream` 的现代浏览器（Chrome/Edge 90+） | Edge 159 |
| 网络 | 能访问 `https://agent.repaceclaw.com` | 已连通 |

## 启动

```powershell
cd D:\agent-workspace\web-console
npm install
npm run dev
```

打开 <http://localhost:5173>，用演示账号 `admin` / `admin` 登录。

> Windows 上如果在 PowerShell 里执行 `npm install` 报 `StackOverflowException`，是 npm 的 ps1 shim 问题，
> 改用 `npm.cmd install` / `npm.cmd run dev` 即可（见交付报告里的排查记录）。

其他脚本：

```powershell
npm run build     # tsc --noEmit 类型检查 + vite build，产物输出到 dist/
npm run preview   # 预览 dist/，默认 http://localhost:4173
npm run typecheck # 只做类型检查
```

## 配置

接口基址通过环境变量覆盖，默认值已指向演示服务器：

```powershell
# .env.local（可选）
VITE_API_BASE=https://agent.repaceclaw.com
```

`.env.example` 是模板，`.env*` 已在 `.gitignore` 中忽略。

服务端对 `http://localhost:5173` 已返回 CORS 头（`access-control-allow-origin` 回显请求 Origin、
允许 `authorization,content-type` 请求头），因此前端直连后端，**没有配 Vite proxy**。

## 目录结构

```
web-console/
├─ index.html
├─ package.json
├─ postcss.config.js
├─ tailwind.config.js
├─ vite.config.ts
├─ tsconfig.json
├─ src/
│  ├─ main.tsx                 # 入口 + Router + StrictMode
│  ├─ App.tsx                  # 路由表 + 登录守卫
│  ├─ index.css                # Tailwind 入口与全局底色
│  ├─ api/
│  │  ├─ client.ts             # fetch 封装、Bearer 注入、401 统一登出
│  │  └─ types.ts              # 严格对齐 api-contract.md 的类型
│  ├─ sse/sseClient.ts         # fetch + ReadableStream 的 SSE 解析器
│  ├─ hooks/useTaskEvents.ts   # 事件流生命周期、去重、断线重连
│  ├─ store/auth.ts            # zustand 登录态（token 存 localStorage）
│  ├─ components/
│  │  ├─ Layout.tsx            # 顶栏 + 导航
│  │  └─ Timeline.tsx          # plan / tool_call / observation / done 时间线
│  └─ pages/
│     ├─ LoginPage.tsx
│     ├─ DevicesPage.tsx
│     ├─ NewTaskPage.tsx
│     └─ TaskDetailPage.tsx
└─ _verify/                    # 本地验收脚本与截图，不是交付代码（已 gitignore）
```

## 关键实现说明

### 1. 登录与鉴权

`POST /api/v1/auth/login` 拿到 `token` 后写入 `localStorage`（键 `wc_token`，另存 `wc_user_id`），
之后所有请求由 `api/client.ts` 自动加 `Authorization: Bearer <token>`。
任何接口返回 401 时统一清空登录态并跳回登录页（token 24 小时过期的场景）。

### 2. 设备页 10 秒轮询

`DevicesPage` 首次进入立即拉一次，之后 `setInterval` 每 10 秒刷新；页面显示「上次刷新」时间与倒计时，
并提供「立即刷新」。用 `inFlight` 标志避免请求堆积，组件卸载时清理定时器。

### 3. 任务事件流：为什么不用原生 EventSource

契约要求 `GET /api/v1/tasks/{id}/events` 带 `Authorization: Bearer`，而浏览器原生 `EventSource`：

- **不能设置自定义请求头**，只能把 token 塞进 URL（`?token=`）。契约并未定义这种鉴权方式，
  把 JWT 放进 URL 会进入浏览器历史、代理/网关访问日志和 Referer，安全上不可接受。
- 不支持「用我自己记下的 seq 显式重连」。`EventSource` 的自动重连由浏览器内部驱动，
  我们无法指定 `Last-Event-ID` 的值。

因此改用 **fetch + ReadableStream** 读取 `text/event-stream`，在 `src/sse/sseClient.ts` 里按
W3C EventSource 规范手写解析：空行分发、`:` 开头视作注释（服务端 15 秒一次的 `: keepalive`）、
多行 `data` 以 `\n` 拼接、`id:` 记录最后一条 seq。请求带 `Authorization`，重连时额外带
`Last-Event-ID: <seq>` 请求头。

### 4. 断线处理

`useTaskEvents` 的行为：

- 连接成功后进入 `open`；收到 `done` 事件立即 `AbortController.abort()` 关闭连接，状态置为 `ended`。
- 流被异常关闭或请求失败时，按 1s → 2s → 4s 自动重试 3 次，重试请求都带 `Last-Event-ID`。
- 重试计数不会因为「HTTP 200 连上」就清零——否则服务端「连上就关」会让页面无限重试、
  永远出不来「重连」按钮；只有连接稳定存活 ≥ 10 秒（服务端 keepalive 是 15 秒一次）才清零重新计数。
- 自动重试耗尽后进入 `disconnected`，页面显示黄色提示条和「重连」按钮，并明确写出
  「重连将携带 `Last-Event-ID: N`」；点击按钮立即用当前 seq 重连。
- 401/403 视为鉴权失败（`fatal`），不重试，提示重新登录。
- 重连补发的重复帧按 `seq + event` 去重，不会在时间线里出现重复卡片。
- 开发环境 `React.StrictMode` 会「挂载→卸载→再挂载」，连接延后一拍（`setTimeout 0`）发起，
  第一次挂载的 cleanup 会先清掉定时器，避免双连接和首帧丢失；手动重连时会清掉待触发的自动重连定时器。

### 5. 时间线渲染

| event | 渲染 |
|---|---|
| `plan` | 设备 ID、总步数、步骤列表（tool + args） |
| `tool_call` | step、tool、args JSON、attempt |
| `observation` | step、ok/error、耗时、data JSON |
| `retry` | 第 n/max 次重试 |
| `error` | 错误文本 |
| `status` | 任务状态文本 |
| `done` | 终态、步骤统计、result JSON，并标注「已收到 done 事件，客户端主动关闭事件流」 |

## M1 范围之外（未实现）

- 任务列表页（`GET /api/v1/tasks`）、审批（`POST /approve`）、会话运行设备管理（`/sessions/{id}/runtime`）。
- 多会话切换：M1 固定 `session_id = "default"`。
- 刷新后的事件流回放：只保留本次页面内收到的事件，刷新后仅显示任务状态与最终 result。
  （服务端支持 `Last-Event-ID`，但页面刷新后我们没有持久化 seq。）

## 验收辅助脚本

`_verify/` 下是开发期用 Edge + playwright-core 写的自动化检查（登录、设备列表、下发任务、时间线渲染、
断线重连、取消按钮）与截图，不属于交付代码，也不参与构建。运行方式见该目录内的 `.mjs` 文件头注释。
