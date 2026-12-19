import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./h5.css";
import { applyPrefs, readLocalPrefs } from "../shared/prefs";

/* 首屏就按缓存把主题 / 字号 / 密度落到 html 上 */
applyPrefs(readLocalPrefs());

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
