import type { TaskItem } from "../components/types";
import type { SessionRow } from "./api";

/**
 * 会话显示标题唯一选择器：侧栏会话行与中栏顶部标题都必须调用本函数。
 * 真源优先级：服务端会话行 session.title → 任务对象 title（新建会话回包兜底）→ tool → 「新会话」。
 * 不读取 local 旧缓存 / 首条消息 / 置顶分组里的旧标题，避免列表与顶部出现两套标题。
 */
export function sessionTitleOf(
  task: TaskItem | null | undefined,
  row?: Pick<SessionRow, "title"> | null
): string {
  const fromRow = typeof row?.title === "string" ? row.title.trim() : "";
  if (fromRow) return fromRow;
  const fromTask = typeof task?.title === "string" ? task.title.trim() : "";
  if (fromTask) return fromTask;
  const tool = typeof task?.tool === "string" ? task.tool.trim() : "";
  return tool || "新会话";
}