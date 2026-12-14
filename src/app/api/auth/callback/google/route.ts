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
export const dynamic = "force-dynamic";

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

  return NextResponse.redirect(target, 302);
}
