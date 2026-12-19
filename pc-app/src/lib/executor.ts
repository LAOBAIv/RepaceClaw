import { invoke } from "@tauri-apps/api/core";
import { SHELL_TIMEOUT_MS } from "./config";

export type ToolStatus = "ok" | "error" | "canceled";

export interface ToolResult {
  status: ToolStatus;
  data: Record<string, unknown>;
  elapsed_ms: number;
}

interface ShellOutput {
  stdout: string;
  stderr: string;
  code: number;
  truncated: boolean;
  elapsed_ms: number;
  timed_out?: boolean;
  /** 点停止时 Rust 侧杀掉了进程树，本步按「已取消」返回 */
  canceled?: boolean;
}

function now() {
  return performance.now();
}

function cdpErrorData(err: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const message = String(err);
  let code = "cdp_error";
  if (message.includes("browser_not_found")) code = "browser_not_found";
  else if (message.includes("element_not_found")) code = "element_not_found";
  else if (message.includes("javascript_exception")) code = "javascript_exception";
  else if (message.includes("invalid_selector")) code = "invalid_selector";
  else if (message.includes("invalid_action")) code = "invalid_action";
  else if (message.includes("invalid_target")) code = "invalid_target";
  else if (message.includes("timeout")) code = "timeout";
  else if (message.includes("navigation_failed")) code = "navigation_failed";
  else if (message.includes("browser_start_failed")) code = "browser_start_failed";
  return { error: code, message, ...extra };
}

/**
 * 本地执行器。真实执行走 Rust 命令；不做任何"假装成功"的兜底。
 * browser.* 在 M1 明确返回 not_implemented。
 */
export async function executeTool(
  tool: string,
  args: Record<string, unknown> | undefined,
  taskId?: string
): Promise<ToolResult> {
  const started = now();
  const elapsed = () => Math.round(now() - started);

  switch (tool) {
    case "echo": {
      const text = typeof args?.text === "string" ? args.text : "";
      return { status: "ok", data: { echo: text }, elapsed_ms: elapsed() };
    }

    case "shell.exec": {
      const command = typeof args?.command === "string" ? args.command : "";
      if (!command.trim()) {
        return {
          status: "error",
          data: { error: "empty_command", stdout: "", stderr: "", code: -1 },
          elapsed_ms: elapsed(),
        };
      }
      try {
        const out = await invoke<ShellOutput>("run_shell", {
          command,
          timeoutMs: SHELL_TIMEOUT_MS,
          taskId: taskId ?? null,
        });
        // 点停止后 Rust 侧已把进程树杀掉：本步直接落「已取消」，不再冒充超时失败
        if (out.canceled === true) {
          return {
            status: "canceled",
            data: {
              canceled: true,
              reason: "task_canceled",
              killed: true,
              code: out.code,
              elapsed_ms: out.elapsed_ms,
            },
            elapsed_ms: out.elapsed_ms,
          };
        }
        // 超时必须显式暴露，否则调用方只能靠 elapsed_ms 猜，看不出是被 20s 掐断的
        const timedOut = out.timed_out === true;
        return {
          status: out.code === 0 && !timedOut ? "ok" : "error",
          data: {
            stdout: out.stdout,
            stderr: out.stderr,
            code: out.code,
            truncated: out.truncated,
            timed_out: timedOut,
            ...(timedOut ? { error: "timeout_20s" } : {}),
          },
          elapsed_ms: out.elapsed_ms,
        };
      } catch (err) {
        return {
          status: "error",
          data: { error: String(err), stdout: "", stderr: "", code: -1 },
          elapsed_ms: elapsed(),
        };
      }
    }

    case "browser.open": {
      const url = typeof args?.url === "string" ? args.url : "";
      if (!url.trim()) {
        return { status: "error", data: { error: "empty_url" }, elapsed_ms: elapsed() };
      }
      try {
        const out = await invoke<{ url: string; reused: boolean; label: string }>("browser_open", { url });
        return { status: "ok", data: { ...out }, elapsed_ms: elapsed() };
      } catch (err) {
        return { status: "error", data: { error: String(err), url }, elapsed_ms: elapsed() };
      }
    }

    case "browser.text": {
      try {
        const out = await invoke<Record<string, unknown>>("browser_text");
        return { status: "ok", data: { ...out }, elapsed_ms: elapsed() };
      } catch (err) {
        return { status: "error", data: { error: String(err) }, elapsed_ms: elapsed() };
      }
    }

    case "browser.screenshot": {
      try {
        const out = await invoke<{ path: string; bytes: number }>("browser_screenshot");
        return { status: "ok", data: { ...out }, elapsed_ms: elapsed() };
      } catch (err) {
        return { status: "error", data: { error: String(err) }, elapsed_ms: elapsed() };
      }
    }

    case "browser.eval": {
      const javascript = typeof args?.javascript === "string" ? args.javascript : "";
      if (!javascript.trim()) {
        return { status: "error", data: { error: "empty_javascript" }, elapsed_ms: elapsed() };
      }
      try {
        const out = await invoke<Record<string, unknown>>("browser_eval", {
          javascript,
          timeoutMs: typeof args?.timeout_ms === "number" ? args.timeout_ms : undefined,
        });
        return { status: "ok", data: { ...out }, elapsed_ms: elapsed() };
      } catch (err) {
        return { status: "error", data: { error: String(err) }, elapsed_ms: elapsed() };
      }
    }

    case "browser.click": {
      const selector = typeof args?.selector === "string" ? args.selector : "";
      if (!selector.trim()) {
        return { status: "error", data: { error: "empty_selector" }, elapsed_ms: elapsed() };
      }
      try {
        const out = await invoke<{ found: boolean } & Record<string, unknown>>("browser_click", {
          selector,
          index: typeof args?.index === "number" ? args.index : undefined,
        });
        if (!out.found) {
          // 找不到元素是业务性结果，不把任务打成异常
          return {
            status: "error",
            data: { error: "element_not_found", selector },
            elapsed_ms: elapsed(),
          };
        }
        return { status: "ok", data: { ...out }, elapsed_ms: elapsed() };
      } catch (err) {
        return { status: "error", data: { error: String(err) }, elapsed_ms: elapsed() };
      }
    }

    case "browser.fill": {
      const selector = typeof args?.selector === "string" ? args.selector : "";
      // planner 下发的填值字段可能是 text，也可能是 value，两者都收（不改已有语义）
      const text =
        typeof args?.text === "string"
          ? args.text
          : typeof (args as Record<string, unknown> | undefined)?.value === "string"
            ? ((args as Record<string, unknown>).value as string)
            : "";
      if (!selector.trim()) {
        return { status: "error", data: { error: "empty_selector" }, elapsed_ms: elapsed() };
      }
      try {
        const out = await invoke<{ found: boolean } & Record<string, unknown>>("browser_fill", {
          selector,
          text,
        });
        if (!out.found) {
          return {
            status: "error",
            data: { error: "element_not_found", selector },
            elapsed_ms: elapsed(),
          };
        }
        return { status: "ok", data: { ...out }, elapsed_ms: elapsed() };
      } catch (err) {
        return { status: "error", data: { error: String(err) }, elapsed_ms: elapsed() };
      }
    }

    case "cdp.open": {
      const url = typeof args?.url === "string" ? args.url : "";
      if (!url.trim()) {
        return { status: "error", data: { error: "empty_url" }, elapsed_ms: elapsed() };
      }
      try {
        const out = await invoke<Record<string, unknown>>("cdp_open", { url });
        return { status: "ok", data: { ...out }, elapsed_ms: elapsed() };
      } catch (err) {
        return { status: "error", data: cdpErrorData(err, { url }), elapsed_ms: elapsed() };
      }
    }

    case "cdp.eval": {
      const javascript = typeof args?.javascript === "string" ? args.javascript : "";
      if (!javascript.trim()) {
        return { status: "error", data: { error: "empty_javascript" }, elapsed_ms: elapsed() };
      }
      try {
        const timeoutMs = typeof args?.timeout_ms === "number" ? args.timeout_ms : undefined;
        const out = await invoke<Record<string, unknown>>("cdp_eval", {
          javascript,
          timeoutMs,
        });
        return { status: "ok", data: { ...out }, elapsed_ms: elapsed() };
      } catch (err) {
        return { status: "error", data: cdpErrorData(err), elapsed_ms: elapsed() };
      }
    }

    case "cdp.click": {
      const selector = typeof args?.selector === "string" ? args.selector : "";
      if (!selector.trim()) {
        return { status: "error", data: { error: "empty_selector" }, elapsed_ms: elapsed() };
      }
      const index = typeof args?.index === "number" ? args.index : undefined;
      try {
        const out = await invoke<{ found?: boolean } & Record<string, unknown>>("cdp_click", {
          selector,
          index,
        });
        if (out.found === false) {
          return {
            status: "error",
            data: { error: "element_not_found", selector, ...(index !== undefined ? { index } : {}), count: out.count ?? 0 },
            elapsed_ms: elapsed(),
          };
        }
        return { status: "ok", data: { ...out }, elapsed_ms: elapsed() };
      } catch (err) {
        return { status: "error", data: cdpErrorData(err, { selector }), elapsed_ms: elapsed() };
      }
    }

    case "cdp.fill": {
      const selector = typeof args?.selector === "string" ? args.selector : "";
      const text =
        typeof args?.text === "string"
          ? args.text
          : typeof args?.value === "string"
            ? (args.value as string)
            : "";
      if (!selector.trim()) {
        return { status: "error", data: { error: "empty_selector" }, elapsed_ms: elapsed() };
      }
      try {
        const out = await invoke<{ found?: boolean } & Record<string, unknown>>("cdp_fill", {
          selector,
          text,
        });
        if (out.found === false) {
          return {
            status: "error",
            data: { error: "element_not_found", selector },
            elapsed_ms: elapsed(),
          };
        }
        return { status: "ok", data: { ...out }, elapsed_ms: elapsed() };
      } catch (err) {
        return { status: "error", data: cdpErrorData(err, { selector }), elapsed_ms: elapsed() };
      }
    }

    case "cdp.text": {
      const selector = typeof args?.selector === "string" && args.selector.trim() ? args.selector : "body";
      try {
        const out = await invoke<{ found?: boolean } & Record<string, unknown>>("cdp_text", { selector });
        if (out.found === false) {
          return {
            status: "error",
            data: { error: "element_not_found", selector },
            elapsed_ms: elapsed(),
          };
        }
        return { status: "ok", data: { ...out }, elapsed_ms: elapsed() };
      } catch (err) {
        return { status: "error", data: cdpErrorData(err, { selector }), elapsed_ms: elapsed() };
      }
    }

    case "cdp.screenshot": {
      const path = typeof args?.path === "string" && args.path.trim() ? args.path : undefined;
      try {
        const out = await invoke<Record<string, unknown>>("cdp_screenshot", { path });
        return { status: "ok", data: { ...out }, elapsed_ms: elapsed() };
      } catch (err) {
        return { status: "error", data: cdpErrorData(err), elapsed_ms: elapsed() };
      }
    }

    case "cdp.tabs": {
      const action = typeof args?.action === "string" ? args.action : "";
      if (!action.trim()) {
        return { status: "error", data: { error: "invalid_action", message: "tabs 需要 action" }, elapsed_ms: elapsed() };
      }
      const url = typeof args?.url === "string" ? args.url : undefined;
      const id = typeof args?.id === "string" ? args.id : undefined;
      const index = typeof args?.index === "number" ? args.index : undefined;
      try {
        const out = await invoke<Record<string, unknown>>("cdp_tabs", { action, url, id, index });
        return { status: "ok", data: { ...out }, elapsed_ms: elapsed() };
      } catch (err) {
        return { status: "error", data: cdpErrorData(err, { action }), elapsed_ms: elapsed() };
      }
    }

    case "cdp.status": {
      try {
        const out = await invoke<Record<string, unknown>>("cdp_status");
        return { status: "ok", data: { ...out }, elapsed_ms: elapsed() };
      } catch (err) {
        return { status: "error", data: cdpErrorData(err), elapsed_ms: elapsed() };
      }
    }

    case "cdp.close": {
      try {
        const out = await invoke<Record<string, unknown>>("cdp_close");
        return { status: "ok", data: { ...out }, elapsed_ms: elapsed() };
      } catch (err) {
        return { status: "error", data: cdpErrorData(err), elapsed_ms: elapsed() };
      }
    }

    default: {
      if (tool.startsWith("browser.")) {
        return {
          status: "error",
          data: { error: "not_implemented", tool },
          elapsed_ms: elapsed(),
        };
      }
      return {
        status: "error",
        data: { error: "unsupported_tool", tool },
        elapsed_ms: elapsed(),
      };
    }
  }
}
