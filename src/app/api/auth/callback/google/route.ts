import { NextRequest, NextResponse } from "next/server";
import {
  getBackupServerBaseUrl,
  getPrimaryServerBaseUrl,
} from "@/lib/config";

// Google redirects here because this exact URL is the Authorized redirect URI
// registered for the OAuth client in Google Cloud Console. The authorization
// code is then handed to the Express API, which performs the token exchange.
//
// Dual-backend routing: the code is handed to the primary (Render) backend,
// or to the backup (Railway) when a short health check shows the primary is
// unreachable or its database is disconnected. The health check does not
// consume the single-use authorization code, and both backends verify the
// OAuth state with the same shared secret, so either can complete the flow.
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

  const primary = getPrimaryServerBaseUrl();
  const backup = getBackupServerBaseUrl();
  let serverBase = primary;
  if (backup && backup !== primary) {
    // Fail over only when the backup is actually healthy. A cold-starting
    // primary fails the short health check but wakes during the flow;
    // handing the code to an equally unhealthy backup would break a
    // sign-in that would otherwise have worked. The whole flow stays on
    // one backend host either way.
    const [primaryHealthy, backupHealthy] = await Promise.all([
      isBackendHealthy(primary),
      isBackendHealthy(backup),
    ]);
    if (!primaryHealthy && backupHealthy) {
      console.warn(
        "[SalonBook] Primary backend unhealthy, backup healthy in Google " +
          "callback; handing the authorization code to the backup backend."
      );
      serverBase = backup;
    }
  }

  const target = new URL(`${serverBase}/api/auth/google/callback`);
  target.searchParams.set("code", code);
  if (state) target.searchParams.set("state", state);

  return NextResponse.redirect(target, 302);
}
