/**
 * 输入区上下文（技能 / 插件）文本拼装规则。
 * 顺序固定：技能行 → 插件行 → 原文。
 * 文件不再用「请参考文件：…」文本提示，改为随请求传 file_ids，由服务端读取内容注入上下文。
 * 纯函数，供 App 的 chat 与 /run 任务两条发送路径共用，也便于独立校验。
 */
export function composeComposerContent(
  raw: string,
  selection: {
    skillNames: string[];
    pluginNames: string[];
  }
): string {
  const skillNames = selection.skillNames.map((s) => s.trim()).filter(Boolean);
  const pluginNames = selection.pluginNames.map((s) => s.trim()).filter(Boolean);
  let prefix = "";
  if (skillNames.length > 0) prefix += `[使用技能：${skillNames.join("、")}]\n`;
  if (pluginNames.length > 0) prefix += `[使用插件：${pluginNames.join("、")}]\n`;
  return prefix + raw;
}