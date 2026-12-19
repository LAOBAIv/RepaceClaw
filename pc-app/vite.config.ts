import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Tauri 期望一个固定端口的 dev server，且不要清屏，便于看 cargo 输出。
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: "127.0.0.1",
    watch: {
      // src-tauri 由 cargo 自己监视，避免 vite 触发重复重建
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    target: "chrome105",
    outDir: "dist",
    emptyOutDir: true,
    minify: false,
    sourcemap: true,
  },
});