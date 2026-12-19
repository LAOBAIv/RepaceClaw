import type { Session } from "../shared/types";
import { buildSessionGroups } from "../shared/util";
import type { SessionGroups } from "../shared/util";

/**
 * H5 会话分组：与 PC Web / 桌面端共用 shared/util.buildSessionGroups 的同一套归组逻辑。
 * - 置顶 → 进行中 → 已归档；
 * - 未归档子会话若父会话未归档且置顶，跟随父会话归入「置顶」并挂在父节点下缩进；
 * - 其余会话按自身置顶 / 进行中 / 已归档归属，不丢失任何会话。
 */
export function buildH5SessionGroups(sessions: Session[], query = ""): SessionGroups {
  return buildSessionGroups(sessions, query);
}