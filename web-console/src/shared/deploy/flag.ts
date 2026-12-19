/**
 * Phase 1 执行控制 feature flag。
 * 默认关闭：只有显式设置 VITE_PHASE1_DEPLOY_ENABLED=1 的构建才会访问真实 Phase1 路由。
 * 关闭时页面只显示“未启用”说明，不发起任何 Phase1 请求，也不展示任何假数据。
 */
export const PHASE1_DEPLOY_FLAG_NAME = "VITE_PHASE1_DEPLOY_ENABLED";

export function isPhase1DeployEnabled(): boolean {
  try {
    return String(import.meta.env.VITE_PHASE1_DEPLOY_ENABLED ?? "").trim() === "1";
  } catch {
    return false;
  }
}