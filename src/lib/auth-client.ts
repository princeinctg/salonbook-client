import { createAuthClient } from "better-auth/react";
import { jwtClient } from "better-auth/client/plugins";

/**
 * Better Auth browser client. Talks to /api/auth/* on the same origin;
 * the session cookie is first-party. getToken() fetches a short-lived
 * JWT from the jwt plugin for Express API calls (Bearer).
 */
export const authClient = createAuthClient({
  plugins: [jwtClient()],
});

export const { useSession, signIn, signUp, signOut, getSession } = authClient;

let cachedToken: { token: string; expiresAt: number } | null = null;

/** Short-lived Better Auth JWT for backend API calls, cached until near expiry. */
export async function getBetterAuthToken(): Promise<string | null> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 30_000) {
    return cachedToken.token;
  }
  try {
    const { data } = await authClient.token();
    if (!data?.token) return null;
    let expiresAt = Date.now() + 50 * 60 * 1000;
    try {
      const payload = JSON.parse(atob(data.token.split(".")[1]));
      if (payload.exp) expiresAt = payload.exp * 1000;
    } catch {
      // keep default cache window
    }
    cachedToken = { token: data.token, expiresAt };
    return data.token;
  } catch {
    return null;
  }
}

export function clearBetterAuthTokenCache(): void {
  cachedToken = null;
}
