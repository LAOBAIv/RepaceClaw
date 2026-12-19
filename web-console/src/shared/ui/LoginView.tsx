import { useState, type FormEvent } from "react";
import { useApp } from "../store";

export function LoginView({ title, subtitle }: { title: string; subtitle: string }) {
  const login = useApp((s) => s.login);
  const loggingIn = useApp((s) => s.loggingIn);
  const error = useApp((s) => s.loginError);

  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await login(username, password);
  }

  return (
    <div className="login-wrap">
      <form className="login-card" onSubmit={onSubmit} data-testid="login-form">
        <div className="login-brand">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-name">Repace</span>
        </div>
        <h1 className="login-title">{title}</h1>
        <p className="login-sub">{subtitle}</p>

        <label className="field">
          <span>用户名</span>
          <input
            value={username}
            autoComplete="username"
            onChange={(e) => setUsername(e.target.value)}
            required
          />
        </label>

        <label className="field">
          <span>密码</span>
          <input
            type="password"
            value={password}
            autoComplete="current-password"
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </label>

        {error && (
          <div className="login-error" data-testid="login-error">
            {error}
          </div>
        )}

        <button type="submit" className="btn-primary" disabled={loggingIn}>
          {loggingIn ? "登录中…" : "登录"}
        </button>

        <p className="login-foot">登录态仅保存在本机浏览器，24 小时后需重新登录。</p>
      </form>
    </div>
  );
}
