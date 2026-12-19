# 中控移动端（Flutter / Android）— M1

管理 PC 端中控服务的移动客户端。只走 REST + SSE，不直连设备 WebSocket。
接口以 `D:\agent-workspace\shared-assets\docs\api-contract.md`（v0.1）为准。

## 1. 本机实际使用的工具链版本

| 组件 | 版本 | 位置 |
|---|---|---|
| Flutter | 3.50.3（stable，2026-12-10） | `C:\flutter\flutter` |
| Dart | 3.14.3 | 随 Flutter SDK |
| JDK | Temurin 17.0.21.1+2 | `C:\Users\admin\jdk17\jdk-17.0.21.1+2` |
| Android SDK | platform-tools、build-tools 36.0.0、platforms;android-36 | `C:\Users\admin\android-sdk` |
| Gradle | 9.5.0（wrapper） | `%USERPROFILE%\.gradle` |
| AGP / Kotlin | 9.3.1 / 2.4.20 | 由 Flutter 3.50.3 模板带入 |
| dio | 5.11.1 | SSE 流式读取 |
| flutter_secure_storage | 11.2.0 | token 首选存储 |
| shared_preferences | 2.5.6 | token 兜底存储 + 服务器地址 |

> 本机通过国内镜像下载依赖：`android/settings.gradle.kts`、`android/build.gradle.kts`
> 已把阿里云 Maven 镜像放在官方源之前，`gradle-wrapper.properties` 的
> `distributionUrl` 指向腾讯云 Gradle 镜像。换到能直连外网的环境时可自行删除。
>
> `android/gradle.properties` 的 JVM 堆被压到 `-Xmx1280m`（本机 8GB 内存 +
> 3.8GB 固定页面文件，模板默认的 `-Xmx8G` 会直接 OOM）。内存充足的机器可调大。

## 2. 构建命令（Windows PowerShell）

每个新终端都要先设环境变量，再执行 Flutter 命令：

```powershell
$env:JAVA_HOME='C:\Users\admin\jdk17\jdk-17.0.21.1+2'
$env:ANDROID_HOME='C:\Users\admin\android-sdk'
$env:ANDROID_SDK_ROOT='C:\Users\admin\android-sdk'
$env:PUB_HOSTED_URL='https://pub.flutter-io.cn'
$env:FLUTTER_STORAGE_BASE_URL='https://storage.flutter-io.cn'
$env:PATH="C:\flutter\flutter\bin;$env:JAVA_HOME\bin;$env:ANDROID_HOME\platform-tools;$env:PATH"

Set-Location 'D:\agent-workspace\mobile-app'
flutter pub get
flutter analyze
flutter test
flutter build apk --debug
```

## 3. APK 产物路径

```
D:\agent-workspace\mobile-app\build\app\outputs\flutter-apk\app-debug.apk
```

安装到设备：`adb install -r build\app\outputs\flutter-apk\app-debug.apk`

## 4. 目录结构

```
lib/
  main.dart                     入口，先读 token 再决定进登录页还是设备页
  app.dart                      根组件，持有 token / baseUrl / ApiClient
  core/
    api_config.dart             默认服务地址、刷新间隔
    api_client.dart             REST + SSE 客户端（dio）
    models.dart                 DeviceInfo / TaskRecord / TaskEvent / LoginResult
    sse_parser.dart             SSE 帧解析（纯 Dart，可单测）
    token_store.dart            flutter_secure_storage + SharedPreferences 兜底
  pages/
    login_page.dart             登录页（可改服务器地址）
    devices_page.dart           设备列表：下拉刷新 + 10 秒自动刷新
    task_create_page.dart       下发任务：文本框 + 设备下拉 + 提交
    task_detail_page.dart       任务详情：订阅 SSE、时间线、取消任务
  widgets/
    event_timeline.dart         plan / tool_call / observation / done 时间线
test/
  sse_parser_test.dart          SSE 解析：keepalive、多事件、id、分片、CRLF、多行 data
  api_client_test.dart          baseUrl 归一化
```

## 5. 与契约的对应

| 契约 | 代码 |
|---|---|
| `POST /api/v1/auth/login` | `ApiClient.login`，token 存 `flutter_secure_storage`（异常时回退 SharedPreferences） |
| `GET /api/v1/devices` | `ApiClient.fetchDevices`，展示名称/系统/在线状态 |
| `POST /api/v1/tasks` | `ApiClient.createTask`，`session_id` 固定 `default`，`device_id` 可选 |
| `GET /api/v1/tasks/{id}/events` | `ApiClient.streamTaskEvents`，dio `ResponseType.stream` + `utf8.decoder` 增量解码 + `SseParser` |
| `POST /api/v1/tasks/{id}/cancel` | `ApiClient.cancelTask`，详情页底部按钮 |

SSE 细节：

- `: keepalive` 注释帧被丢弃，不产生时间线条目；
- 按 `id/event/data` 解析，`data` 是多行时用 `\n` 拼接；
- `\n`、`\r\n`、`\r` 都算换行，分片切在 `\r\n` 中间也能正确还原；
- 收到 `event: done` 后立即结束读取并关闭连接；
- 断线后可用 `lastEventId` 以 `Last-Event-ID` 重新订阅（详情页右上角刷新/重连）。

## 6. 已知限制

- 本机没有已连接的 Android 真机，也没有安装模拟器与系统镜像，所以
  「登录 → 设备列表 → 下发 echo 任务 → 时间线出现 done」这条端到端链路
  **未在真实设备上跑过**，只做到编译产物 + SSE 解析单测通过。
- 登录页默认地址是契约里的 `https://agent.repaceclaw.com`，真机联调时可在
  「服务器地址」里改成局域网地址。
- token 的最终存储后端由运行时决定（`TokenStore.backend`），异常回退时是明文
  SharedPreferences，登录页脚注里也写明了这一点。
