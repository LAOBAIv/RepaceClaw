/**
 * 运行 Web/H5 bug 修复验证：用本地 esbuild 把 TS 测试打成临时 CJS 后交给 Node 执行。
 * 不依赖远端服务、不改生产数据。
 */
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = await mkdtemp(path.join(tmpdir(), "web-bughunt-fixes-"));
const outfile = path.join(dir, "test.cjs");
let exitCode = 1;
try {
  await build({
    entryPoints: [path.join(root, "scripts/web-bughunt-fixes.test.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent"
  });
  const res = spawnSync(process.execPath, [outfile], { stdio: "inherit", cwd: root });
  exitCode = typeof res.status === "number" ? res.status : 1;
} catch (err) {
  console.error(`WEB_BUGHUNT_FIXES_BUILD_FAILED: ${err instanceof Error ? err.message : String(err)}`);
  exitCode = 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}
process.exit(exitCode);