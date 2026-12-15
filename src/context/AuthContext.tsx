"use client";

import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { apiFetch, apiRequest, isAuthError, isNetworkError } from "@/lib/api";
import { authClient, getBetterAuthToken, clearBetterAuthTokenCache } from "@/lib/auth-client";

export interface User {
  id: string;
  name: string;
  email: string;
  image?: string;
  phone?: string;
  role: "customer" | "admin";
  isBlocked: boolean;
}

interface LoginOptions {
  /**
   * Navigate to the role dashboard immediately (default). OAuth callbacks that
   * already perform their own navigation pass `false` to avoid double routing.
   */
  redirect?: boolean;
}

interface AuthContextType {
  user: User | null;
  token: string | null;
  isLoading: boolean;
  login: (token: string, user: User, options?: LoginOptions) => void;
  logout: () => Promise<void>;
  updateUser: (user: Partial<User>) => void;
  /**
   * Re-establishes the session from the stored token or the HttpOnly cookie,
   * verifying against GET /auth/profile. Used after OAuth redirects, where
   * the session may exist only as a cookie. Returns the verified user or null.
   */
  refreshSession: () => Promise<User | null>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const TOKEN_KEY = "salonbook_token";
const USER_KEY = "salonbook_user";

type StoredSession = { token: string; user: User | null };

type VerificationResult =
  | { status: "valid"; token: string; user: User }
  | { status: "invalid"; token: string }
  | { status: "unavailable"; token: string };

function loadStoredSession(): StoredSession | null {
  if (typeof window === "undefined") return null;

  try {
    const token = localStorage.getItem(TOKEN_KEY);
    if (!token) {
      localStorage.removeItem(USER_KEY);
      return null;
    }

    const rawUser = localStorage.getItem(USER_KEY);
    let user: User | null = null;

    if (rawUser) {
      try {
        user = JSON.parse(rawUser) as User;
      } catch (error) {
        console.error("Failed to parse stored SalonBook user", error);
        localStorage.removeItem(USER_KEY);
        user = null;
      }
    }

    return { token, user };
  } catch (error) {
    console.error("Failed to load auth from localStorage", error);
    return null;
  }
}

/**
 * Session-hint cookie on the FRONTEND domain. The real session cookie is
 * HttpOnly and scoped to whichever backend hostname issued it (Render or
 * Railway), so Next.js middleware on the frontend domain can never see it.
 * This hint carries no credential — just "a session probably exists" — so
 * middleware can route signed-out visitors to sign-in. The API still
 * validates the actual JWT on every request.
 */
const SESSION_HINT_COOKIE = "salonbook_session";
const SESSION_HINT_MAX_AGE = 30 * 24 * 60 * 60; // 30 days, matches JWT life

function setSessionHint(): void {
  if (typeof document === "undefined") return;
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie =
    `${SESSION_HINT_COOKIE}=1; Path=/; Max-Age=${SESSION_HINT_MAX_AGE}; SameSite=Lax${secure}`;
}

function clearSessionHint(): void {
  if (typeof document === "undefined") return;
  document.cookie = `${SESSION_HINT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
}

function clearStoredSession(): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  } catch (error) {
    console.error("Failed to clear stored auth", error);
  }
  clearSessionHint();
}

function persistUser(user: User): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(USER_KEY, JSON.stringify(user));
  } catch (error) {
    console.error("Failed to persist auth user", error);
  }
}

/**
 * Validates a restored token against the API.
 *
 * - 401/403 => the token is genuinely invalid, the caller may sign the user out.
 * - Network/timeout/5xx => temporary backend unavailability; keep the cached
 *   session instead of logging the user out or redirecting.
 */
async function verifySession(token: string): Promise<VerificationResult> {
  try {
    const data = await apiRequest<{ user?: User }>(
      "/auth/profile",
      { method: "GET", cache: "no-store" },
      token
    );

    if (!data?.user) {
      return { status: "invalid", token };
    }

    return { status: "valid", token, user: data.user };
  } catch (error) {
    if (isAuthError(error)) {
      return { status: "invalid", token };
    }

    // Network errors, aborts/timeouts and 5xx responses are all treated as
    // temporary. Never surface a global "Failed to fetch" toast for this
    // background check.
    if (!isNetworkError(error)) {
      console.warn("SalonBook session check failed; keeping cached session", error);
    }
    return { status: "unavailable", token };
  }
}

/**
 * Restores a session from the HttpOnly cookie alone (no stored token). The
 * cookie is sent because apiRequest defaults to `credentials: "include"`.
 * Returns the verified user, or null when there is no cookie session (401)
 * or the backend cannot be reached. The user always comes from the API, so a
 * cookie-only session is as trustworthy as a token session.
 */
async function restoreFromCookie(): Promise<User | null> {
  try {
    const data = await apiRequest<{ user?: User }>("/auth/profile", {
      method: "GET",
      cache: "no-store",
    });
    return data?.user ?? null;
  } catch (error) {
    if (isAuthError(error)) return null;
    // Network/5xx: unknown, not invalid — the caller keeps whatever it has.
    if (!isNetworkError(error)) {
      console.warn("SalonBook cookie session check failed", error);
    }
    return null;
  }
}

/**
 * Better Auth session restore (Phase 2A): the BA session cookie is
 * first-party; when present it is the session source and a short-lived
 * BA JWT becomes the API token. Returns null when there is no BA
 * session, letting the legacy flow below run unchanged (rollback).
 */
async function restoreBetterAuthSession(): Promise<{ token: string; user: User } | null> {
  try {
    const { data } = await authClient.getSession();
    if (!data?.user) return null;
    const token = await getBetterAuthToken();
    if (!token) return null;
    const u: any = data.user;
    return {
      token,
      user: {
        id: u.id,
        name: u.name,
        email: u.email,
        image: u.image || "",
        phone: u.phone || "",
        role: u.role === "admin" ? "admin" : "customer",
        isBlocked: Boolean(u.isBlocked),
      },
    };
  } catch {
    return null;
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const router = useRouter();

  // One verification request per page load, even under React Strict Mode /
  // repeated effect invocations.
  const verificationRef = useRef<Promise<VerificationResult> | null>(null);

  useEffect(() => {
    let cancelled = false;
    // Better Auth first; legacy stored-token flow remains as fallback.
    restoreBetterAuthSession().then((ba) => {
      if (cancelled || !ba) return;
      setToken(ba.token);
      setUser(ba.user);
      persistUser(ba.user);
      setSessionHint();
      setIsLoading(false);
    });
    const stored = loadStoredSession();

    if (!stored) {
      // No stored token: the HttpOnly cookie alone may still hold a session
      // (e.g. after Google sign-in, or if localStorage was cleared). Try it
      // before concluding the visitor is signed out.
      restoreFromCookie()
        .then((cookieUser) => {
          if (cancelled) return;
          if (cookieUser) {
            setUser(cookieUser);
            persistUser(cookieUser);
            setSessionHint();
          }
          setIsLoading(false);
        })
        .catch(() => {
          if (!cancelled) setIsLoading(false);
        });
      return;
    }

    setToken(stored.token);

    if (stored.user) {
      setUser(stored.user);
      // Show the cached session immediately; verification happens in the
      // background so a slow/unavailable API cannot block the UI.
      setIsLoading(false);
    }

    if (!verificationRef.current) {
      verificationRef.current = verifySession(stored.token);
    }

    verificationRef.current
      .then((result) => {
        if (cancelled) return;

        // The user may have logged in or out while the check was in flight.
        // Only apply a result that still belongs to the current session.
        const currentToken =
          typeof window !== "undefined" ? localStorage.getItem(TOKEN_KEY) : null;
        if (currentToken !== result.token) {
          setIsLoading(false);
          return;
        }

        if (result.status === "valid") {
          setToken(result.token);
          setUser(result.user);
          persistUser(result.user);
          setSessionHint();
        } else if (result.status === "invalid") {
          setToken(null);
          setUser(null);
          clearStoredSession();
        }
        // "unavailable": keep the cached identity, no toast, no redirect.

        setIsLoading(false);
      })
      .catch((error) => {
        // Defensive: verifySession should not reject, but never leave the UI
        // stuck on the loading state if it does.
        console.error("Unexpected session verification error", error);
        if (!cancelled) setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const login = useCallback(
    (newToken: string, newUser: User, options: LoginOptions = {}) => {
      setToken(newToken);
      setUser(newUser);

      try {
        localStorage.setItem(TOKEN_KEY, newToken);
      } catch (error) {
        console.error("Failed to persist auth token", error);
      }
      persistUser(newUser);
      setSessionHint();

      // A token returned by sign-in/sign-up has just been issued, so there is no
      // need to re-check it. This also prevents an older in-flight check from
      // overwriting the freshly authenticated session.
      verificationRef.current = Promise.resolve({
        status: "valid",
        token: newToken,
        user: newUser,
      });

      if (options.redirect !== false) {
        router.push(newUser.role === "admin" ? "/dashboard/admin" : "/dashboard/customer");
      }
    },
    [router]
  );

  const refreshSession = useCallback(async (): Promise<User | null> => {
    const ba = await restoreBetterAuthSession();
    if (ba) {
      setToken(ba.token);
      setUser(ba.user);
      persistUser(ba.user);
      setSessionHint();
      return ba.user;
    }
    const stored = loadStoredSession();
    try {
      if (stored) {
        const result = await verifySession(stored.token);
        if (result.status === "valid") {
          setToken(result.token);
          setUser(result.user);
          persistUser(result.user);
          setSessionHint();
          return result.user;
        }
        if (result.status === "invalid") {
          setToken(null);
          setUser(null);
          clearStoredSession();
          // A stale stored token must not block a fresh cookie session
          // (e.g. the one Google sign-in just established).
          const cookieUser = await restoreFromCookie();
          if (cookieUser) {
            setUser(cookieUser);
            persistUser(cookieUser);
            setSessionHint();
            return cookieUser;
          }
          return null;
        }
        // "unavailable": keep the cached identity.
        return stored.user;
      }
      const cookieUser = await restoreFromCookie();
      if (cookieUser) {
        setUser(cookieUser);
        persistUser(cookieUser);
        setSessionHint();
        return cookieUser;
      }
      return null;
    } catch (error) {
      console.error("SalonBook session refresh failed", error);
      return stored?.user ?? null;
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      // Send the Bearer token (not just the cookie): the cookie is scoped to
      // whichever backend issued it, while the token lets either backend
      // revoke the session in the shared database. apiFetch fails over, so
      // sign-out still reaches a backend when the primary is down.
      const stored = loadStoredSession();
      await authClient.signOut().catch(() => {});
      clearBetterAuthTokenCache();
      await apiFetch("/auth/signout", { method: "POST" }, stored?.token).catch(
        () => {}
      );
    } catch (error) {
      // Ignore network errors on logout; local session must still be cleared.
    }

    verificationRef.current = null;
    setToken(null);
    setUser(null);
    clearStoredSession();
    router.push("/");
  }, [router]);

  const updateUser = useCallback(
    (updatedFields: Partial<User>) => {
      if (!user) return;
      const updated = { ...user, ...updatedFields };
      setUser(updated);
      persistUser(updated);
    },
    [user]
  );

  return (
    <AuthContext.Provider
      value={{ user, token, isLoading, login, logout, updateUser, refreshSession }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
