import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// 注意：不使用 vite proxy，前端直连 API_BASE（服务端已对 localhost:5173 返回 CORS 头）。
// 详见 README「接口与 CORS」一节。
export default defineConfig({
  base: "/console/",
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true
  },
  preview: {
    port: 4173,
    strictPort: true
  }
});
