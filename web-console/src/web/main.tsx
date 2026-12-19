import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./web.css";
import { applyPrefs, readLocalPrefs } from "../shared/prefs";
import { enableActiveSessionPersistence } from "../shared/activeSession";

/* 首屏就按缓存把主题 / 字号 / 密度落到 html 上，打开设置前也不会闪一下默认外观 */
applyPrefs(readLocalPrefs());
/* 仅 Web 启用当前选中会话的本地持久化（按登录用户命名空间）；H5 入口不启用，保持既有行为 */
enableActiveSessionPersistence();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
