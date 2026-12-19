import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

// H5 端：ai.repaceclaw.com/h5/ ，产物 dist-h5（base "/h5/"）
const root = fileURLToPath(new URL("./src/h5", import.meta.url));
const outDir = fileURLToPath(new URL("./dist-h5", import.meta.url));
// 图标等静态资源放仓库根 public，随构建复制到产物根（访问路径 /h5/favicon.svg）
const publicDir = fileURLToPath(new URL("./public", import.meta.url));

export default defineConfig({
  root,
  base: "/h5/",
  publicDir,
  plugins: [react()],
  build: {
    outDir,
    emptyOutDir: true
  },
  server: {
    port: 5175,
    strictPort: true
  },
  preview: {
    port: 4175,
    strictPort: true
  }
});
