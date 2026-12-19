import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

// Web 端：ai.repaceclaw.com/ ，产物 dist-web（base "/"）
const root = fileURLToPath(new URL("./src/web", import.meta.url));
const outDir = fileURLToPath(new URL("./dist-web", import.meta.url));
// 图标等静态资源放仓库根 public，随构建复制到产物根
const publicDir = fileURLToPath(new URL("./public", import.meta.url));

export default defineConfig({
  root,
  base: "/",
  publicDir,
  plugins: [react()],
  build: {
    outDir,
    emptyOutDir: true
  },
  server: {
    port: 5174,
    strictPort: true
  },
  preview: {
    port: 4174,
    strictPort: true
  }
});
