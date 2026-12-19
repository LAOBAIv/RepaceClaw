/**
 * Web/H5 缺陷修复可复现验证（纯函数 + 关键接线静态断言）。
 * 运行：npm run test:web-bughunt（esbuild 临时打包后由 Node 执行）
 */
import { readFileSync } from "node:fs";
import {
  resolveEditedNickname,
  resolveStaleMeResponse,
  validateAvatarFile,
  validateNickname,
  validatePasswordChange
} from "../src/shared/profile";
import {
  approvalViewerEligibility,
  chooseInitialDeviceId,
  deviceSelectable,
  dispatchDeviceGate,
  taskStatusLabel
} from "../src/shared/deploy/model";
import {
  LEGACY_RECENT_TASK_IDS_KEY,
  RECENT_TASK_IDS_KEY_PREFIX,
  deployErrorInfo,
  legacyTaskPhase,
  loadRecentTaskIds,
  mapDevice,
  mapProvider,
  mapTask,
  saveRecentTaskIds,
  shouldRefreshAfterApprovalError
} from "../src/shared/deploy/runtime";
import { DeployApiError, parseEnvelopeError, sanitizePayload } from "../src/shared/deploy/api";
import type { DeployApproval, DeployControlState, DeployDevice, DeployProvider } from "../src/shared/deploy/types";
import type { MeResponse } from "../src/shared/types";

let passed = 0;
function assert(cond: unknown, message: string): void {
  if (!cond) throw new Error(`ASSERT_FAILED: ${message}`);
  passed += 1;
}
function includes(file: string, needle: string, label: string): void {
  const text = readFileSync(file, "utf8");
  assert(text.includes(needle), `${label}: ${file} 应包含 ${needle}`);
}
function rejects(file: string, needle: string, label: string): void {
  const text = readFileSync(file, "utf8");
  assert(!text.includes(needle), `${label}: ${file} 不应包含 ${needle}`);
}

/* ---------------- P1-01 资料编辑昵称竞态 ---------------- */
{
  const untouched = resolveEditedNickname("Old-Draft", false, "New-Server");
  assert(untouched.value === "New-Server" && untouched.changed === false && untouched.error === null, "P1-01 未编辑草稿必须采用服务端权威昵称且不提交");
  const edited = resolveEditedNickname(" My Name ", true, "New-Server");
  assert(edited.value === "My Name" && edited.changed === true && edited.error === null, "P1-01 手动编辑昵称应 trim 并判定有改动");
  const same = resolveEditedNickname("New-Server", true, "New-Server");
  assert(same.changed === false && same.error === null, "P1-01 改回服务端昵称不应提交");
  const blank = resolveEditedNickname("   ", true, "New-Server");
  assert(blank.error === "昵称不能为空" && blank.changed === false, "P1-01 空昵称应拦截");
  includes("src/web/SettingsModal.tsx", "resolveEditedNickname(nickname, nicknameDirtyRef.current, profileName)", "P1-01 Web 接线");
  includes("src/web/SettingsModal.tsx", "nicknameDirtyRef.current = true", "P1-01 Web dirty 标记");
  includes("src/h5/SettingsPage.tsx", "resolveEditedNickname(nickname, nicknameDirtyRef.current, accountName)", "P1-01 H5 接线");
  includes("src/h5/SettingsPage.tsx", "nicknameDirtyRef.current = true", "P1-01 H5 dirty 标记");
}

/* ---------------- P1-02 自审批策略冲突 ---------------- */
{
  const now = 1_800_000_000_000;
  const state = { viewer_id: "u1", viewer_role: "other_approver" } as DeployControlState;
  const selfApproval: DeployApproval = {
    approval_id: "ap_self", task_id: "task_1", step_id: "s1", action: "click", target: "btn",
    action_digest: "sha256:x", summary: "x", risk_level: "low", status: "pending",
    expires_at_ms: now + 60_000, initiated_by: "u1", initiated_by_name: "u1"
  };
  const eligibility = approvalViewerEligibility(state, selfApproval, now);
  assert(eligibility.ok === true, "P1-02 发起人前端不再硬拦截 pending 审批，交由服务端策略校验");
  assert((eligibility as { code?: string }).code !== "self_approval_forbidden", "P1-02 不再合成 self_approval_forbidden 错误码");
  includes("src/shared/deploy/DeployReference.tsx", "approval_self_not_allowed", "P1-02 UI 说明服务端错误码");
  includes("src/shared/deploy/DeployReference.tsx", "服务端策略校验", "P1-02 UI 展示服务端策略提示");
  rejects("src/shared/deploy/DeployReference.tsx", "self_approval_forbidden", "P1-02 DeployReference 移除前端自批硬禁用分支");
}

/* ---------------- P1-03 approval_already_decided 映射与刷新 ---------------- */
{
  const info = deployErrorInfo(new DeployApiError(409, "approval_already_decided", "approval already decided"));
  assert(info.http === 409 && info.code === "approval_already_decided" && info.message.includes("审批已被处理"), "P1-03 错误码应映射中文提示");
  assert(shouldRefreshAfterApprovalError("approval_already_decided") === true, "P1-03 应触发审批刷新");
  assert(shouldRefreshAfterApprovalError("approval_expired") === true, "P1-03 应保留 approval_expired 刷新");
  assert(shouldRefreshAfterApprovalError("approval_not_pending") === true, "P1-03 应保留 approval_not_pending 刷新");
  assert(shouldRefreshAfterApprovalError("forbidden") === false, "P1-03 无关错误不刷新");
  includes("src/shared/deploy/useDeployRuntime.ts", "shouldRefreshAfterApprovalError(err.code)", "P1-03 hook 刷新接线");
  includes("src/shared/deploy/useDeployRuntime.ts", "dto.already_decided === true", "P1-03 处理同决定幂等重放");
  includes("src/shared/deploy/useDeployRuntime.ts", "ui.approval_replayed", "P1-03 幂等重放日志不伪装新审批");
}

/* ---------------- P1-04 设备硬禁用提交门禁 ---------------- */
{
  const now = 1_800_000_000_000;
  const localProvider: DeployProvider = mapProvider({ provider: "device_local", implemented: true, enabled: true, available: true, selectable: true });
  const reservedProvider: DeployProvider = mapProvider({ provider: "server_reserved", display_name: "reserved" });
  const providers = [reservedProvider, localProvider];
  const baseDev = (id: string, patch: Partial<DeployDevice>): DeployDevice => ({
    device_id: id, display_name: id, provider: "device_local", mode: "local", os: "win", status: "online",
    approved: true, busy: false, last_seen_at: "刚刚", capabilities: [], runtime_version: "1", owner_scope: "personal", ...patch
  });
  const reservedDev = baseDev("d_reserved", { provider: "server_reserved", mode: "server_reserved" });
  const offlineDev = baseDev("d_offline", { status: "offline" });
  const busyDev = baseDev("d_busy", { busy: true });
  const goodDev = baseDev("d_good", {});
  const mkState = (runtimeEnabled: boolean, devices: DeployDevice[]): DeployControlState => ({
    runtime_enabled: runtimeEnabled, providers, devices, tasks: [], selected_device_id: "", selected_task_id: "",
    viewer_role: "other_approver", evidence_forced_unavailable: false, logs: []
  });
  const runtimeOn = mkState(true, [reservedDev, offlineDev, busyDev, goodDev]);
  assert(chooseInitialDeviceId([reservedDev, offlineDev, busyDev, goodDev], providers, true, "") === "d_good", "P1-04 runtime 开启时只自动选中可用设备");
  assert(chooseInitialDeviceId([reservedDev, offlineDev, busyDev, goodDev], providers, true, "d_reserved") === "d_good", "P1-04 当前选中不可选时应切换到可用设备");
  assert(chooseInitialDeviceId([reservedDev, offlineDev], providers, true, "d_offline") === "", "P1-04 没有可选设备时不自动选中任何设备");
  assert(chooseInitialDeviceId([reservedDev, offlineDev], providers, false, "") === "d_offline", "P1-04 runtime 关闭时保留合法 device_local 以触发真实 409 预览");
  assert(chooseInitialDeviceId([reservedDev], providers, false, "") === "", "P1-04 永不自动选中 server_reserved");
  assert(dispatchDeviceGate(runtimeOn, reservedDev).selectable === false, "P1-04 提交门禁拒绝 server_reserved");
  assert(dispatchDeviceGate(runtimeOn, offlineDev).reason === "device_offline", "P1-04 提交门禁拒绝离线设备");
  assert(dispatchDeviceGate(runtimeOn, busyDev).reason === "device_busy", "P1-04 提交门禁拒绝忙碌设备");
  assert(dispatchDeviceGate(runtimeOn, goodDev).selectable === true, "P1-04 提交门禁放行可用设备");
  const runtimeOff = mkState(false, [offlineDev]);
  assert(dispatchDeviceGate(runtimeOff, offlineDev).selectable === true, "P1-04 runtime 关闭时合法本地设备放行到服务端以得到真实 409");
  assert(dispatchDeviceGate(runtimeOff, reservedDev).selectable === false, "P1-04 runtime 关闭时仍硬禁用 server_reserved");
  assert(dispatchDeviceGate(runtimeOn, null).reason === "device_required", "P1-04 未选择设备时门禁返回 device_required");
  includes("src/shared/deploy/useDeployRuntime.ts", "dispatchDeviceGate(controlState, selectedDevice)", "P1-04 派发提交门禁接线");
  includes("src/shared/deploy/useDeployRuntime.ts", "chooseInitialDeviceId(mappedDevices, mappedProviders, nextRuntimeEnabled, cur)", "P1-04 初始设备选择接线");
  includes("src/shared/deploy/DeployReference.tsx", "dispatchBlocked", "P1-04 派发按钮禁用接线");
  void now;
}

/* ---------------- P1-05 旧 native 状态误标 ---------------- */
{
  const now = 1_800_000_000_000;
  const running = mapTask({ task_id: "legacy_running", runtime: "native", status: "running" }, now, "PC Web");
  const queued = mapTask({ task_id: "legacy_queued", runtime: "native", status: "queued" }, now, "PC Web");
  const completed = mapTask({ task_id: "legacy_done", runtime: "native", status: "completed" }, now, "PC Web");
  const failed = mapTask({ task_id: "legacy_failed", runtime: "native", status: "failed" }, now, "PC Web");
  const unknown = mapTask({ task_id: "legacy_unknown", runtime: "native", status: "paused_unknown" }, now, "PC Web");
  assert(running.phase === "lease_active" && taskStatusLabel(running, now).includes("执行中"), "P1-05 native running 不得显示已完成");
  assert(queued.phase === "queued" && taskStatusLabel(queued, now).includes("排队中"), "P1-05 native queued 不得显示已完成");
  assert(completed.phase === "completed" && taskStatusLabel(completed, now) === "已完成（旧 native）", "P1-05 native completed 保持已完成");
  assert(failed.phase === "failed" && taskStatusLabel(failed, now).includes("失败"), "P1-05 native failed 保持失败");
  assert(unknown.phase === "unknown" && taskStatusLabel(unknown, now).includes("状态未知"), "P1-05 未知 native 状态标记状态未知");
  assert(legacyTaskPhase("cancelled") === "canceled" && legacyTaskPhase("") === "unknown", "P1-05 legacyTaskPhase 映射");
  includes("src/shared/deploy/DeployReference.tsx", "phaseTitle(phase)", "P1-05 任务列表不再硬编码 completed");
}

/* ---------------- P1-06 密码校验契约 ---------------- */
{
  assert(validatePasswordChange("", "abcd1234", "abcd1234") === "请输入原密码", "P1-06 原密码必填");
  assert(validatePasswordChange("old12345", "abc123", "abc123")?.includes("8-64"), "P1-06 6 位密码以服务端 8-64 位规则拒绝");
  assert(validatePasswordChange("old12345", "abcdefgh", "abcdefgh")?.includes("字母和数字"), "P1-06 纯字母密码拒绝");
  assert(validatePasswordChange("old12345", "12345678", "12345678")?.includes("字母和数字"), "P1-06 纯数字密码拒绝");
  assert(validatePasswordChange("old12345", "abcd1234", "abcd12345") === "两次输入的新密码不一致", "P1-06 两次不一致拒绝");
  assert(validatePasswordChange("abcd1234", "abcd1234", "abcd1234") === "新密码不能与原密码相同", "P1-06 新旧密码相同拒绝");
  assert(validatePasswordChange("old12345", "abcd1234", "abcd1234") === null, "P1-06 符合服务端规则通过");
  assert(validatePasswordChange("old12345", "a".repeat(64) + "1", "a".repeat(64) + "1")?.includes("8-64"), "P1-06 超过 64 位拒绝");
  includes("src/web/SettingsModal.tsx", "validatePasswordChange(pwd.old, pwd.next, pwd.confirm)", "P1-06 Web 校验接线");
  includes("src/web/SettingsModal.tsx", "新密码需为 8-64 位", "P1-06 Web 文案同步");
  includes("src/h5/SettingsPage.tsx", "validatePasswordChange(oldPwd, newPwd, confirmPwd)", "P1-06 H5 校验接线");
  includes("src/h5/SettingsPage.tsx", "新密码需为 8-64 位", "P1-06 H5 文案同步");
}

/* ---------------- P2-01 未知 provider fail-closed ---------------- */
{
  const now = 1_800_000_000_000;
  const unknownDev = mapDevice({ device_id: "d_unknown", provider: "gpu_cluster", approved: 1, runtime_enabled: 1, last_seen: now } as never, now);
  assert(unknownDev.provider === "server_reserved" && unknownDev.mode === "server_reserved", "P2-01 未知 provider 映射为 server_reserved");
  const reservedProvider = mapProvider({ provider: "gpu_cluster", implemented: true, enabled: true, selectable: true });
  assert(reservedProvider.id === "server_reserved" && reservedProvider.hard_disabled === true && reservedProvider.selectable === false && reservedProvider.implemented === false, "P2-01 未知 provider 配置硬禁用");
  const localDev = mapDevice({ device_id: "d_local", provider: "device_local", mode: "local", approved: 1, runtime_enabled: 1, last_seen: now } as never, now);
  assert(localDev.provider === "device_local" && localDev.mode === "local", "P2-01 明确 device_local 保持本地");
  const localProvider = mapProvider({ provider: "device_local", implemented: true, enabled: true, selectable: true });
  const state = {
    runtime_enabled: true, providers: [localProvider], devices: [unknownDev], tasks: [], selected_device_id: "", selected_task_id: "",
    viewer_role: "other_approver", evidence_forced_unavailable: false, logs: []
  } as DeployControlState;
  assert(deviceSelectable(state, unknownDev).selectable === false, "P2-01 未知 provider 设备不可选");
  void localDev;
  void now;
}

/* ---------------- P2-04 avatarSync 过期响应 ---------------- */
{
  const lastMe = { user_id: "u1", display_name: "A", avatar_url: "/api/v1/auth/avatars/new.png" } as MeResponse;
  const fallback = resolveStaleMeResponse("u1", "u1", lastMe);
  assert(fallback === lastMe, "P2-04 同一账号有 lastMe 时回退本端权威状态（新头像）");
  assert(resolveStaleMeResponse("u1", "u1", null) === null, "P2-04 无 lastMe 时返回 null，调用方保留当前状态");
  assert(resolveStaleMeResponse("u1", "u2", lastMe) === null, "P2-04 账号已切换时返回 null，防止串号");
  assert(resolveStaleMeResponse("u1", null, lastMe) === null, "P2-04 已登出时返回 null");
  includes("src/shared/avatarSync.ts", "resolveStaleMeResponse(uid, activeUserId, lastMe)", "P2-04 avatarSync 使用安全回退");
  const avatarSrc = readFileSync("src/shared/avatarSync.ts", "utf8");
  assert(/if \(revAtStart !== dataRevision\) \{[\s\S]{0,220}resolveStaleMeResponse\(uid, activeUserId, lastMe\)/.test(avatarSrc), "P2-04 过期分支不再返回携带旧头像的 next");
}

/* ---------------- P2-05 昵称长度 ---------------- */
{
  assert(validateNickname("") === "昵称不能为空" && validateNickname("   ") === "昵称不能为空", "P2-05 空昵称拒绝");
  assert(validateNickname("a".repeat(24)) === null, "P2-05 24 字符允许");
  assert(validateNickname("a".repeat(25))?.includes("24"), "P2-05 超过 24 字符拒绝");
  includes("src/web/SettingsModal.tsx", "maxLength={24}", "P2-05 Web 输入限制");
  includes("src/h5/SettingsPage.tsx", "maxLength={24}", "P2-05 H5 输入限制");
}

/* ---------------- P2-06 头像 MIME 校验 ---------------- */
{
  const fakeFile = (name: string, type: string, size = 128): File => ({ name, type, size } as unknown as File);
  assert(validateAvatarFile(fakeFile("evil.jpg", "text/html")) !== null, "P2-06 MIME 伪装扩展名必须拒绝");
  assert(validateAvatarFile(fakeFile("evil.html", "image/png")) !== null, "P2-06 合法 MIME 配非法扩展名拒绝");
  assert(validateAvatarFile(fakeFile("photo.png", "image/png")) === null, "P2-06 合法 PNG 通过");
  assert(validateAvatarFile(fakeFile("photo.JPG", "")) === null, "P2-06 MIME 为空时允许合法扩展名");
  assert(validateAvatarFile(fakeFile("avatar", "image/webp")) === null, "P2-06 无扩展名但 MIME 合法通过");
  assert(validateAvatarFile(fakeFile("evil.txt", "")) !== null, "P2-06 无 MIME 非图片扩展名拒绝");
  assert(validateAvatarFile(fakeFile("empty.png", "image/png", 0)) !== null, "P2-06 空文件拒绝");
  assert(validateAvatarFile(fakeFile("big.png", "image/png", 2 * 1024 * 1024 + 1)) !== null, "P2-06 超过 2MB 拒绝");
}

/* ---------------- P2-07 敏感字段清洗与 422 解析 ---------------- */
{
  const input = {
    task_id: "t1",
    accessToken: "A", authToken: "B", authorization: "Bearer C", token: "DROP", approval_token: "DROP",
    nested: { refreshToken: "D", device_token: "DROP", grantToken: "DROP", client_secret: "DROP", action_digest: "sha256:x" }
  };
  const cleaned = sanitizePayload(input);
  const json = JSON.stringify(cleaned);
  assert(!json.includes('"A"') && !json.includes('"B"') && !json.includes("Bearer C") && !json.includes("DROP") && !json.includes('"D"'), "P2-07 camelCase/authorization/嵌套敏感字段全部移除");
  assert(cleaned.task_id === "t1" && cleaned.nested.action_digest === "sha256:x", "P2-07 保留非敏感字段");
  assert(input.accessToken === "A" && input.nested.refreshToken === "D", "P2-07 不修改原始对象");

  const envelope = parseEnvelopeError(409, JSON.stringify({ ok: false, data: null, error: { code: "runtime_disabled", message: "runtime is disabled" } }));
  assert(envelope.code === "runtime_disabled" && envelope.message === "runtime is disabled" && envelope.routeMissing === false, "P2-07 解析统一 envelope");
  const detailStr = parseEnvelopeError(404, JSON.stringify({ detail: "Not Found" }));
  assert(detailStr.message === "Not Found" && detailStr.routeMissing === true, "P2-07 解析 detail 字符串与 404 路由缺失");
  const detailObj = parseEnvelopeError(400, JSON.stringify({ detail: { message: "bad field" } }));
  assert(detailObj.message === "bad field", "P2-07 解析 detail 对象 message");
  const validation = parseEnvelopeError(422, JSON.stringify({ detail: [{ loc: ["body", "instruction"], msg: "Field required", type: "missing" }] }));
  assert(validation.code === "validation_error" && validation.message.includes("body.instruction") && validation.message.includes("Field required"), "P2-07 解析 FastAPI 422 校验数组");
  const plain = parseEnvelopeError(500, "upstream exploded");
  assert(plain.message === "upstream exploded" && plain.code === "http_error", "P2-07 非 JSON 错误保留文本");
}

/* ---------------- P2-08 recent task ID 按用户隔离 ---------------- */
{
  const mem = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => (mem.has(k) ? mem.get(k)! : null),
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
    clear: () => mem.clear(),
    key: () => null,
    get length() { return mem.size; }
  } as Storage;

  mem.set(LEGACY_RECENT_TASK_IDS_KEY, JSON.stringify(["legacy_task"]));
  saveRecentTaskIds("userA", ["task_a1", "task_a2", "bad id!"]);
  assert(loadRecentTaskIds("userA").join(",") === "task_a1,task_a2", "P2-08 userA 仅读取自己的最近任务");
  assert(loadRecentTaskIds("userB").length === 0, "P2-08 userB 不能读取 userA 的最近任务");
  assert(mem.has(LEGACY_RECENT_TASK_IDS_KEY) === false, "P2-08 清理旧全局 key");
  assert(mem.has(`${RECENT_TASK_IDS_KEY_PREFIX}userA`), "P2-08 使用按用户命名空间的 key");
  saveRecentTaskIds("userB", ["task_b1"]);
  assert(loadRecentTaskIds("userA").join(",") === "task_a1,task_a2", "P2-08 保存 userB 不影响 userA");
  assert(loadRecentTaskIds("userB").join(",") === "task_b1", "P2-08 userB 独立保存");
  saveRecentTaskIds(null, ["orphan"]);
  assert(loadRecentTaskIds(null).length === 0 && loadRecentTaskIds("").length === 0, "P2-08 无 user_id 不持久化/读取");
  saveRecentTaskIds("userC", Array.from({ length: 25 }, (_, i) => `t${i}`));
  assert(loadRecentTaskIds("userC").length === 20, "P2-08 最多保留 20 条");
  includes("src/shared/deploy/useDeployRuntime.ts", "loadRecentTaskIds(viewerId)", "P2-08 loadTasks 按 viewerId 隔离");
  includes("src/shared/deploy/useDeployRuntime.ts", "saveRecentTaskIds(viewerId, [mapped.task_id, ...loadRecentTaskIds(viewerId)])", "P2-08 新建任务保存到当前用户命名空间");
  includes("src/shared/deploy/useDeployRuntime.ts", "[flagEnabled, viewerId, loadAll, loadTasks]", "P2-08 账号切换重新加载并清空旧快照");
}

console.log(`WEB_BUGHUNT_FIXES_PASS passed=${passed}`);