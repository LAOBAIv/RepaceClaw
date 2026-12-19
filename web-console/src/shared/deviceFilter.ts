import type { Device } from "./types";

/**
 * 手机端只是查看端，不能作为电脑执行设备出现在设备选择列表里。
 * 服务端设备表当前可能没有手机，但前端必须按 kind/os/名称统一过滤，避免后续接入后泄漏。
 */
const PHONE_KINDS = new Set(["phone", "mobile", "smartphone", "ios", "android", "harmonyos", "handset", "wap"]);
const PHONE_OS = new Set(["ios", "android", "harmonyos", "ipados"]);
const PHONE_NAME_RE = /(手机|phone|iphone|ipad|android|安卓|移动端|mobile)/i;

export function isPhoneLikeDevice(
  device: Pick<Device, "kind" | "display_name"> & { os?: string | null; platform?: string | null }
): boolean {
  const kind = String(device.kind ?? "").trim().toLowerCase();
  const os = String(device.os ?? "").trim().toLowerCase();
  const platform = String(device.platform ?? "").trim().toLowerCase();
  if (PHONE_KINDS.has(kind) || PHONE_KINDS.has(os) || PHONE_KINDS.has(platform)) return true;
  if (PHONE_OS.has(os) || PHONE_OS.has(platform)) return true;
  return PHONE_NAME_RE.test(String(device.display_name ?? ""));
}

export function selectableDevices(devices: Device[]): Device[] {
  return (devices ?? []).filter((device) => !isPhoneLikeDevice(device));
}