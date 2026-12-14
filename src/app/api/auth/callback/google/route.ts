import { NextRequest, NextResponse } from "next/server";
import { getServerBaseUrls } from "@/lib/config";

// Google redirects here because this exact URL is the Authorized redirect URI
// registered for the OAuth client in Google Cloud Console. The authorization
// code is then handed to the Express API, which performs the token exchange.
//
// Three-backend routing: the code is handed to the highest-priority healthy
// backend (Render primary -> Render backup -> Railway tertiary). The health
// check does not consume the single-use authorization code, and all
// backends verify the OAuth state with the same shared secret, so any of
// them can complete the flow. This bridge URL is the stable OAuth callback
// regardless of which backend is active.
//
// The backend callback is called server-side instead of redirecting the
// browser to it. The backend sets the session cookie on its own host
// (e.g. *.onrender.com); a browser redirect there would scope the cookie
// to that host, and the same-origin gateway on this domain would never
// receive it, so the post-login profile check 401s with no token/cookie.
// Fetching here lets us re-issue the cookie first-party on this domain,
// exactly like the gateway does for API responses.
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function rewriteSetCookie(cookie: string): string {
  return cookie
    .split(";")
    .map((part) => part.trim())
    .filter((part) => !/^domain=/i.test(part))
    .map((part) => (/^samesite=/i.test(part) ? "SameSite=Lax" : part))
    .join("; ");
}

async function isBackendHealthy(
  serverBaseUrl: string,
  timeoutMs = 2_500
): Promise<boolean> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${serverBaseUrl}/api/health`, {
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) return false;
    const data = await response.json().catch(() => null);
    return data?.database !== "disconnected";
  } catch {
    return false;
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const clientOrigin = request.nextUrl.origin;

  const googleError = params.get("error");
  if (googleError) {
    const message = params.get("error_description") || googleError;
    return NextResponse.redirect(
      new URL(`/sign-in?error=${encodeURIComponent(message)}`, clientOrigin),
      302
    );
  }

  const code = params.get("code");
  const state = params.get("state");

  if (!code) {
    return NextResponse.redirect(
      new URL(
        `/sign-in?error=${encodeURIComponent("Google authorization code missing")}`,
        clientOrigin
      ),
      302
    );
  }

  const servers = getServerBaseUrls();
  let serverBase = servers[0];
  if (servers.length > 1) {
    // Move down the priority list only to a backend that is actually
    // healthy. A cold-starting primary fails the short health check but
    // wakes during the flow; handing the code to an equally unhealthy
    // backend would break a sign-in that would otherwise have worked.
    // The whole flow stays on one backend host either way.
    const health = await Promise.all(servers.map((s) => isBackendHealthy(s)));
    if (!health[0]) {
      const firstHealthy = servers.findIndex((_, i) => health[i]);
      if (firstHealthy > 0) {
        console.warn(
          `[SalonBook] Primary backend unhealthy in Google callback; ` +
            `handing the authorization code to backend #${firstHealthy + 1} ` +
            `(${new URL(servers[firstHealthy]).host}).`
        );
        serverBase = servers[firstHealthy];
      }
    }
  }

  const target = new URL(`${serverBase}/api/auth/google/callback`);
  target.searchParams.set("code", code);
  if (state) target.searchParams.set("state", state);

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(45_000),
    });
  } catch (error) {
    // Backend unreachable before answering: fall back to the browser
    // redirect so a cold-starting backend can still complete the flow.
    console.warn(
      `[SalonBook] Google callback fetch failed (${new URL(serverBase).host}); ` +
        `falling back to browser redirect.`,
      error instanceof Error ? error.name : error
    );
    return NextResponse.redirect(target, 302);
  }

  // The backend answers with a redirect to this frontend (success or
  // error). Only follow it onto our own origin; anything else is treated
  // as a failed sign-in rather than an open redirect.
  const location = upstream.headers.get("location");
  let destination: URL | null = null;
  if (location) {
    try {
      const parsed = new URL(location, clientOrigin);
      if (parsed.origin === clientOrigin) destination = parsed;
    } catch {
      destination = null;
    }
  }
  if (!destination) {
    console.error(
      `[SalonBook] Google callback returned HTTP ${upstream.status} ` +
        `without a same-origin redirect.`
    );
    return NextResponse.redirect(
      new URL(
        `/sign-in?error=${encodeURIComponent("Google authentication failed")}`,
        clientOrigin
      ),
      302
    );
  }

  const response = NextResponse.redirect(destination, 302);
  const setCookies =
    typeof upstream.headers.getSetCookie === "function"
      ? upstream.headers.getSetCookie()
      : [];
  for (const cookie of setCookies) {
    response.headers.append("set-cookie", rewriteSetCookie(cookie));
  }
  return response;
}
