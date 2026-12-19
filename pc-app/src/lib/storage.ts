import { invoke } from "@tauri-apps/api/core";

/** 与 Rust 侧 DeviceIdentity 对应 */
export interface DeviceIdentity {
  device_id: string;
  device_token: string;
  display_name: string;
  server_base: string;
  registered_at: string;
}

/**
 * 身份数据落在应用数据目录（由 Rust 侧用 app_config_dir 解析），
 * 前端只通过命令读写，不落 localStorage，也不硬编码 token。
 */
export async function loadIdentity(): Promise<DeviceIdentity | null> {
  return await invoke<DeviceIdentity | null>("load_identity");
}

export async function saveIdentity(identity: DeviceIdentity): Promise<void> {
  await invoke("save_identity", { identity });
}

export async function clearIdentity(): Promise<void> {
  await invoke("clear_identity");
}

/** 身份文件所在路径，界面上展示给运维看 */
export async function identityPath(): Promise<string> {
  return await invoke<string>("identity_path");
}

export async function hostName(): Promise<string> {
  return await invoke<string>("host_name");
}
