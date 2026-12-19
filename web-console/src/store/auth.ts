import { create } from "zustand";
import { api, getToken, onUnauthorized, TOKEN_KEY, USER_KEY } from "../api/client";

interface AuthState {
  token: string | null;
  userId: string | null;
  login: (username: string, password: string) => Promise<void>;
  logout: () => void;
}

export const useAuth = create<AuthState>((set) => ({
  token: getToken(),
  userId: localStorage.getItem(USER_KEY),
  async login(username, password) {
    const res = await api.login(username, password);
    if (!res?.token) throw new Error("登录响应缺少 token");
    localStorage.setItem(TOKEN_KEY, res.token);
    localStorage.setItem(USER_KEY, res.user_id ?? "");
    set({ token: res.token, userId: res.user_id ?? null });
  },
  logout() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    set({ token: null, userId: null });
  }
}));

// 任何接口返回 401 时统一清空登录态（过期 24 小时场景）
onUnauthorized(() => useAuth.getState().logout());
