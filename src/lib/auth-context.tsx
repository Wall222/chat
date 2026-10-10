"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { api } from "./api";
import type { AuthResponse, User } from "./types";

/**
 * 认证状态的存放方式：放在 localStorage，而不是内存 Context 或 httpOnly Cookie。
 *
 * 为什么是 localStorage？
 * 后端签发的是标准 JWT，通过 `Authorization: Bearer` 传递。localStorage 让
 * 「页面刷新后仍保持登录」这件事变得简单，且前后端无需处理 Cookie 的跨域/CSRF 细节。
 * 需要知道的取舍：localStorage 无法被 httpOnly 保护，XSS 可读取它——
 * 更严格的方案是「Access Token 放内存 + Refresh Token 放 httpOnly Cookie」，
 * 那属于生产级加固，超出当前教学范围。
 */
const TOKEN_KEY = "autix.chat.token";
const USER_KEY = "autix.chat.user";

interface AuthContextValue {
  user: User | null;
  token: string | null;
  /** 是否已完成「从本地存储恢复 + 向后端校验」的启动过程。 */
  ready: boolean;
  login: (username: string, password: string) => Promise<void>;
  register: (username: string, password: string) => Promise<void>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/**
 * AuthProvider —— 全局唯一的认证状态源。
 *
 * 它挂在根布局上，因此任何页面都能通过 useAuth() 拿到 token / user。
 * 这样「谁登录了」不会被多个组件各自 localStorage 读取、各自解析，
 * 从根上避免状态不一致（例如退出登录后某个组件仍以为已登录）。
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  /**
   * 启动时的会话恢复。
   *
   * 流程：读本地 token → 先乐观地用本地缓存的 user 渲染（避免白屏）→
   * 同时请求 /api/auth/me 做一次真实性校验。
   * - 校验通过：用后端返回的最新用户信息覆盖缓存（用户可能改了资料）；
   * - 校验失败（401/过期）：清空本地存储，回到未登录态。
   * 这样即使 token 已失效，UI 也不会停留在「看起来已登录但接口全 401」的假象里。
   *
   * 注意依赖数组为空：这段逻辑只在挂载时跑一次。React 18 的 StrictMode 在开发环境
   * 会重复挂载，导致请求发两次；但这里只是幂等的 GET，重复执行无副作用。
   */
  useEffect(() => {
    const savedToken = localStorage.getItem(TOKEN_KEY);
    const savedUser = localStorage.getItem(USER_KEY);

    if (!savedToken) {
      setReady(true);
      return;
    }

    setToken(savedToken);
    if (savedUser) {
      try {
        setUser(JSON.parse(savedUser) as User);
      } catch {
        // 缓存损坏就忽略，后续会用 /me 的结果覆盖。
      }
    }

    api
      .me(savedToken)
      .then((freshUser) => {
        setUser(freshUser);
        localStorage.setItem(USER_KEY, JSON.stringify(freshUser));
      })
      .catch(() => {
        localStorage.removeItem(TOKEN_KEY);
        localStorage.removeItem(USER_KEY);
        setToken(null);
        setUser(null);
      })
      .finally(() => setReady(true));
  }, []);

  /** 把登录/注册的结果同时写入 localStorage 与内存状态（两处必须同步）。 */
  const persist = useCallback((auth: AuthResponse) => {
    localStorage.setItem(TOKEN_KEY, auth.accessToken);
    localStorage.setItem(USER_KEY, JSON.stringify(auth.user));
    setToken(auth.accessToken);
    setUser(auth.user);
  }, []);

  const login = useCallback(
    async (username: string, password: string) => {
      persist(await api.login(username, password));
    },
    [persist],
  );

  const register = useCallback(
    async (username: string, password: string) => {
      persist(await api.register(username, password));
    },
    [persist],
  );

  /**
   * 退出登录：只清除客户端凭证。
   *
   * 为什么不调后端「注销」接口？JWT 是无状态令牌，服务端不保存签发记录，
   * 没有可注销的会话。真正让 token 立即失效需要服务端维护黑名单，
   * 当前设计下「客户端删除 token」就等于登出。
   */
  const logout = useCallback(() => {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    setToken(null);
    setUser(null);
  }, []);

  // useMemo 让 value 引用稳定：否则每次 Provider 重渲染都会生成新对象，
  // 所有消费 useAuth() 的组件都会跟着无谓地重渲染。
  const value = useMemo<AuthContextValue>(
    () => ({ user, token, ready, login, register, logout }),
    [user, token, ready, login, register, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/** 读取认证状态。必须在 AuthProvider 内部使用。 */
export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);

  if (!context) {
    throw new Error("useAuth 必须在 <AuthProvider> 内部使用");
  }

  return context;
}
