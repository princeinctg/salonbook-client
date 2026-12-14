/**
 * Centralised runtime URL configuration — dual production backends.
 *
 * SalonBook runs two interchangeable Express backends against the same
 * MongoDB Atlas database:
 *
 *   Primary: Render  (NEXT_PUBLIC_API_URL)
 *   Backup:  Railway (NEXT_PUBLIC_BACKUP_API_URL)
 *
 * The API layer (src/lib/api.ts) always tries the primary first and fails
 * over to the backup only when the primary is unreachable, times out, or
 * returns a gateway/server failure. Every URL is resolved here so a missing
 * `NEXT_PUBLIC_*` variable can never make a production deployment fall back
 * to localhost, and local development never silently fails over to a
 * production backend.
 */
const LOCAL_API_URL = "http://localhost:5000/api";
const LOCAL_SERVER_URL = "http://localhost:5000";

/** Production fallbacks, used only when the matching env var is unset. */
export const PRODUCTION_PRIMARY_API_URL =
  "https://salonbook-server-kniz.onrender.com/api";
export const PRODUCTION_PRIMARY_SERVER_URL =
  "https://salonbook-server-kniz.onrender.com";
export const PRODUCTION_BACKUP_API_URL =
  "https://salonbook-server-production.up.railway.app/api";
export const PRODUCTION_BACKUP_SERVER_URL =
  "https://salonbook-server-production.up.railway.app";
export const PRODUCTION_CLIENT_URL = "https://salonbook-client.vercel.app";

/** Backwards-compatible aliases (the primary backend). */
export const PRODUCTION_API_URL = PRODUCTION_PRIMARY_API_URL;
export const PRODUCTION_SERVER_URL = PRODUCTION_PRIMARY_SERVER_URL;

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, "");
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

function isLoopbackUrl(value: string): boolean {
  try {
    return isLoopbackHost(new URL(value).hostname);
  } catch {
    return false;
  }
}

/**
 * True when the current page is being served from localhost (or when running a
 * non-production build on the server). On Vercel/preview hosts this is false.
 */
function isLocalRuntime(): boolean {
  if (typeof window !== "undefined") {
    return isLoopbackHost(window.location.hostname);
  }
  return process.env.NODE_ENV !== "production";
}

function resolveUrl(
  configured: string | undefined,
  productionFallback: string,
  localFallback: string
): string {
  const value = configured?.trim();
  // Ignore a localhost value when the app itself is running on a deployed host.
  if (value && !(isLoopbackUrl(value) && !isLocalRuntime())) {
    return trimTrailingSlashes(value);
  }
  return isLocalRuntime() ? localFallback : productionFallback;
}

/** The `/api` suffix is part of the contract: every call site appends a path. */
function withApiSuffix(url: string): string {
  return url.endsWith("/api") ? url : `${url}/api`;
}

function withoutApiSuffix(url: string): string {
  return trimTrailingSlashes(url.replace(/\/api\/?$/, ""));
}

/** Primary (Render) API base URL, always including the `/api` suffix. */
export function getPrimaryApiBaseUrl(): string {
  return withApiSuffix(
    resolveUrl(
      process.env.NEXT_PUBLIC_API_URL,
      PRODUCTION_PRIMARY_API_URL,
      LOCAL_API_URL
    )
  );
}

/**
 * Backup (Railway) API base URL, or null when no backup should be used.
 * In production the Railway fallback applies when the variable is unset.
 * In local development there is deliberately no implicit backup: failing
 * over from a stopped local server to the production database would be a
 * dangerous surprise. Set NEXT_PUBLIC_BACKUP_API_URL explicitly to test
 * failover locally (e.g. a second local server instance).
 */
export function getBackupApiBaseUrl(): string | null {
  const configured = process.env.NEXT_PUBLIC_BACKUP_API_URL?.trim();
  if (configured && !(isLoopbackUrl(configured) && !isLocalRuntime())) {
    return withApiSuffix(trimTrailingSlashes(configured));
  }
  if (isLocalRuntime()) return null;
  return PRODUCTION_BACKUP_API_URL;
}

/** Ordered API base URLs: primary first, backup second (when configured). */
export function getApiBaseUrls(): string[] {
  const primary = getPrimaryApiBaseUrl();
  const backup = getBackupApiBaseUrl();
  return backup && backup !== primary ? [primary, backup] : [primary];
}

/** Primary API base URL. Kept for existing call sites; prefer apiFetch. */
export function getApiBaseUrl(): string {
  return getPrimaryApiBaseUrl();
}

/** Primary (Render) server origin (no `/api` suffix). */
export function getPrimaryServerBaseUrl(): string {
  // NEXT_PUBLIC_BETTER_AUTH_URL is the historical name for the primary
  // server origin (Better Auth itself is not used; auth is custom JWT).
  const explicit = process.env.NEXT_PUBLIC_BETTER_AUTH_URL?.trim();
  if (explicit && !(isLoopbackUrl(explicit) && !isLocalRuntime())) {
    return trimTrailingSlashes(explicit);
  }
  return withoutApiSuffix(getPrimaryApiBaseUrl()) || PRODUCTION_PRIMARY_SERVER_URL;
}

/** Backup (Railway) server origin, or null when no backup is configured. */
export function getBackupServerBaseUrl(): string | null {
  const explicit = process.env.NEXT_PUBLIC_BACKUP_SERVER_URL?.trim();
  if (explicit && !(isLoopbackUrl(explicit) && !isLocalRuntime())) {
    return trimTrailingSlashes(explicit);
  }
  const backupApi = getBackupApiBaseUrl();
  return backupApi ? withoutApiSuffix(backupApi) : null;
}

/** Primary server origin. Kept for existing call sites. */
export function getServerBaseUrl(): string {
  return getPrimaryServerBaseUrl();
}

/** Human-readable backend identity for logs: `primary (host)` / `backup (host)`. */
export function describeBackend(apiBaseUrl: string): string {
  const role = apiBaseUrl === getPrimaryApiBaseUrl() ? "primary" : "backup";
  try {
    return `${role} (${new URL(apiBaseUrl).host})`;
  } catch {
    return role;
  }
}

/**
 * Builds the backend Google OAuth start URL. The backend then redirects to
 * Google and Google returns to the Next.js callback bridge on the client.
 * Pass `serverBaseUrl` to start the flow on the backup backend when the
 * primary is unreachable (see resolveGoogleSignInUrl in src/lib/api.ts).
 */
export function getGoogleAuthUrl(
  options: {
    returnTo?: string;
    redirect?: string;
    serverBaseUrl?: string;
  } = {}
): string {
  const base = options.serverBaseUrl || getPrimaryServerBaseUrl();
  const url = new URL(`${base}/api/auth/google`);
  url.searchParams.set(
    "returnTo",
    options.returnTo ||
      (typeof window !== "undefined" ? window.location.origin : PRODUCTION_CLIENT_URL)
  );
  if (options.redirect) url.searchParams.set("redirect", options.redirect);
  return url.toString();
}
