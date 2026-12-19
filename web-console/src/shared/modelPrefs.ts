/** 模型选择按会话记忆（Web/H5 共用同一份 localStorage：JSON 里 sessionId → modelId）
 *  - __last：无会话时上次选择的模型
 *  - __default：设置 → 通用 → 新对话默认模型，真正作为新会话未单独选择时的默认值
 */
export const MODEL_KEY = "repace_model_v1";
export const LAST_MODEL_KEY = "__last";
export const DEFAULT_MODEL_KEY = "__default";
export const MODEL_PREF_EVENT = "repace-model-prefs-changed";

export function readModelMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(MODEL_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed ?? {})) {
      if (typeof value === "string" && value) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeModelMap(map: Record<string, string>): void {
  try {
    localStorage.setItem(MODEL_KEY, JSON.stringify(map));
  } catch {
    /* 隐私模式下写不进去时忽略，不影响本次使用 */
  }
}

export function emitModelPrefs(map: Record<string, string>): void {
  try {
    window.dispatchEvent(new CustomEvent(MODEL_PREF_EVENT, { detail: map }));
  } catch {
    /* 老浏览器不支持 CustomEvent 构造时忽略 */
  }
}

export function setDefaultModel(id: string): Record<string, string> {
  const next: Record<string, string> = { ...readModelMap(), [DEFAULT_MODEL_KEY]: id };
  delete next[LAST_MODEL_KEY];
  writeModelMap(next);
  emitModelPrefs(next);
  return next;
}