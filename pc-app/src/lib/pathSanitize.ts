/**
 * 正文/消息体本地绝对路径脱敏。
 *
 * 口径：PC 端正文只允许出现文件名、来源设备名、大小、时间；任何本机绝对路径
 * （Windows 盘符路径、UNC 路径、常见 Unix 用户目录路径）在展示、复制、工具结果回显前
 * 一律替换为文件名本身，绝不把 `C:\Users\...` 之类的路径写进消息正文。
 */

const PATH_END = /[\s\r\n"'<>|`，。；;！？!?()（）[\]{}]/;
const WIN_START = /^[A-Za-z]:[\\/]/;
const UNC_START = /^\\\\[^\\/\s]+\\/;
const UNIX_ROOTS = ["/Users/", "/home/", "/tmp/", "/var/", "/private/", "/opt/", "/Volumes/", "/root/", "/mnt/"];

function baseName(raw: string): string {
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || "本地文件";
}

export function stripLocalPaths(input: string): string {
  if (!input) return input;
  let text = input;
  // 1) file:/// 前缀先摘掉协议，后面按路径处理
  text = text.replace(/file:\/\/\/?/gi, "");
  let out = "";
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    const prev = i > 0 ? text[i - 1] : "";
    let isPath = false;
    // 盘符路径必须是独立起点（前一个字符不是字母/数字），避免把 https:// 里的 “s:/” 误当盘符
    if (WIN_START.test(rest) && (!prev || !/[A-Za-z0-9]/.test(prev))) {
      isPath = true;
    } else if (UNC_START.test(rest)) {
      isPath = true;
    } else if (text[i] === "/") {
      if (!prev || !/[A-Za-z0-9._:/]/.test(prev)) {
        for (const root of UNIX_ROOTS) {
          if (rest.startsWith(root)) {
            isPath = true;
            break;
          }
        }
      }
    }
    if (!isPath) {
      out += text[i];
      i += 1;
      continue;
    }
    let j = i;
    while (j < text.length && !PATH_END.test(text[j])) j += 1;
    const raw = text.slice(i, j).replace(/[.,;:]+$/, "");
    out += baseName(raw);
    i += raw.length;
  }
  return out;
}

/** 供测试/断言：正文是否仍含可识别的本机绝对路径 */
export function containsLocalPath(input: string): boolean {
  if (!input) return false;
  if (/[A-Za-z]:[\\/]/.test(input)) return true;
  if (/\\\\[^\\/\s]+\\/.test(input)) return true;
  for (const root of UNIX_ROOTS) {
    if (input.includes(root)) return true;
  }
  return false;
}