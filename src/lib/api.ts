import { getGoogleAuthUrl, getServerBaseUrls } from "@/lib/config";
import { getBetterAuthToken } from "@/lib/auth-client";

/**
 * API layer: one stable gateway URL on the frontend domain.
 *
 * Browser requests go to /api/gateway/* (same origin). The gateway
 * (src/app/api/gateway/[...path]/route.ts + src/lib/gateway.ts) proxies
 * to the three backends in priority order — Render primary, Render
 * backup, Railway tertiary — with health-aware failover and failback.
 * The frontend never connects to backend URLs directly for API traffic.
 *
 * Authentication works across all backends because they share one
 * MongoDB database and JWT secret. Through the gateway the HttpOnly
 * cookie is first-party on the frontend domain; the Bearer token in
 * localStorage remains the session credential the UI relies on.
 *
 * Google OAuth start is the one exception: it is a top-level navigation
 * to a backend, chosen by health check (resolveGoogleSignInUrl), and
 * Google returns to the stable frontend callback bridge.
 */

/** Gateway request budget: covers a cold primary wake + failover attempts. */
export const GATEWAY_TIMEOUT_MS = 45_000;
/** Kept for backwards compatibility. */
export const DEFAULT_API_TIMEOUT_MS = GATEWAY_TIMEOUT_MS;
export const PRIMARY_API_TIMEOUT_MS = GATEWAY_TIMEOUT_MS;
export const BACKUP_API_TIMEOUT_MS = GATEWAY_TIMEOUT_MS;

export class ApiError extends Error {
  /** HTTP status, or undefined when the request never reached the server. */
  status?: number;
  /** True for DNS/connection/timeout failures (not server responses). */
  isNetworkError: boolean;
  /** Which backend produced this error, e.g. "primary". */
  backend?: string;

  constructor(
    message: string,
    options: { status?: number; isNetworkError?: boolean; backend?: string } = {}
  ) {
    super(message);
    this.name = "ApiError";
    this.status = options.status;
    this.isNetworkError = options.isNetworkError ?? false;
    this.backend = options.backend;
  }
}

/** A 401/403 means the credentials are genuinely invalid/expired. */
export function isAuthError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 401 || error.status === 403)
  );
}

/** The server could not be reached (offline, timeout, cold start...). */
export function isNetworkError(error: unknown): boolean {
  return error instanceof ApiError && error.isNetworkError;
}

/**
 * Authorization header for raw `fetch` calls that cannot use `apiFetch`.
 * Omitted entirely when there is no token — never `Bearer null`, which the
 * API would treat as an invalid token and reject before trying the cookie.
 */
export function authHeaders(token?: string | null): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

let lastServedBy: string | null = null;

/** Which backend served the most recent request (diagnostics/support). */
export function getLastServedBackend(): string | null {
  return lastServedBy;
}

export interface ApiFetchOptions extends RequestInit {
  /** Set false on auth endpoints so a stale stored token is not attached. */
  auth?: boolean;
}

/** POSTs that must not duplicate if retried across backends. */
const IDEMPOTENT_POST_PATHS = ["/appointments", "/payments/create-checkout-session"];

function newIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * fetch() through the gateway. Returns the final Response exactly like
 * fetch (callers keep their own status/body handling); throws ApiError
 * only when the gateway itself could not be reached, or the caller aborted.
 */
export async function apiFetch(
  endpoint: string,
  options: ApiFetchOptions = {},
  token?: string | null
): Promise<Response> {
  const { auth, ...init } = options;
  const method = (init.method || "GET").toUpperCase();
  const path = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;

  const headers = new Headers(init.headers);
  // Only default to JSON when the caller did not provide a body, or provided
  // a plain (non-FormData) body. Setting it on FormData breaks uploads.
  if (!headers.has("Content-Type") && !(init.body instanceof FormData)) {
    headers.set("Content-Type", "application/json");
  }
  if (auth !== false) {
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    } else if (typeof window !== "undefined") {
      const storedToken = localStorage.getItem("salonbook_token");
      if (storedToken) {
        headers.set("Authorization", `Bearer ${storedToken}`);
      } else {
        // Better Auth session: attach its short-lived JWT for the
        // Express backend's JWKS verification path.
        const baToken = await getBetterAuthToken().catch(() => null);
        if (baToken) headers.set("Authorization", `Bearer ${baToken}`);
      }
    }
  }
  if (
    method === "POST" &&
    IDEMPOTENT_POST_PATHS.includes(path) &&
    !headers.has("Idempotency-Key")
  ) {
    headers.set("Idempotency-Key", newIdempotencyKey());
  }

  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, GATEWAY_TIMEOUT_MS);
  const callerSignal = init.signal;
  const forwardAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener("abort", forwardAbort, { once: true });
  }

  const startedAt = Date.now();
  try {
    const response = await fetch(`/api/gateway${path}`, {
      ...init,
      method,
      headers,
      credentials: init.credentials ?? "include",
      signal: controller.signal,
    });
    lastServedBy =
      response.headers.get("x-salonbook-gateway-backend") ?? lastServedBy;
    console.debug(
      `[SalonBook API] ${method} ${path} → gateway (${lastServedBy ?? "?"}) ` +
        `${response.status} in ${Date.now() - startedAt}ms`
    );
    return response;
  } catch (error) {
    if (callerSignal?.aborted && !timedOut) {
      throw new ApiError("Request cancelled", { isNetworkError: true });
    }
    console.error(
      `[SalonBook API] ${method} ${path} → gateway failed ` +
        `(${timedOut ? "timeout" : "network error"}) after ${Date.now() - startedAt}ms`,
      error
    );
    throw new ApiError(
      "Unable to reach the server. Please check your connection and try again.",
      { isNetworkError: true, backend: lastServedBy ?? undefined }
    );
  } finally {
    clearTimeout(timeoutId);
    if (callerSignal) callerSignal.removeEventListener("abort", forwardAbort);
  }
}

function parseBody(text: string): any {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

/**
 * JSON API request through the gateway. Same contract as before: resolves
 * with the parsed body, throws ApiError for HTTP errors and for network
 * failures (isNetworkError true).
 */
export async function apiRequest<T = any>(
  endpoint: string,
  options: ApiFetchOptions = {},
  token?: string | null
): Promise<T> {
  const response = await apiFetch(endpoint, options, token);
  const text = await response.text();
  const data = parseBody(text);

  if (!response.ok) {
    throw new ApiError(
      data?.message || `Request failed with status ${response.status}`,
      { status: response.status, backend: lastServedBy ?? undefined }
    );
  }

  return data as T;
}

// ---------------------------------------------------------------------------
// Google sign-in routing
// ---------------------------------------------------------------------------

/**
 * A top-level navigation (Google OAuth start) cannot fail over mid-flight,
 * so the backend is chosen up front with a short health check. A backend
 * that answers but reports its database disconnected is treated as
 * unavailable for sign-in, since the callback could not complete.
 */
export async function isBackendHealthy(
  serverBaseUrl: string,
  timeoutMs = 2_500
): Promise<boolean> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${serverBaseUrl}/api/health`, {
      credentials: "omit",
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

/**
 * Google sign-in start URL on the highest-priority healthy backend
 * (primary -> backup -> tertiary). A primary that is merely cold-starting
 * fails the short health check but wakes during the OAuth flow, so we only
 * move down the list when a lower backend is actually healthy; if none
 * look healthy, stay on the primary. The whole flow then stays on that
 * one backend host, returning via the stable frontend callback bridge.
 */
export async function resolveGoogleSignInUrl(options: {
  returnTo?: string;
  redirect?: string;
}): Promise<string> {
  const servers = getServerBaseUrls();
  const primary = servers[0];
  if (servers.length === 1) {
    return getGoogleAuthUrl({ ...options, serverBaseUrl: primary });
  }
  const health = await Promise.all(servers.map((s) => isBackendHealthy(s)));
  if (health[0]) {
    return getGoogleAuthUrl({ ...options, serverBaseUrl: primary });
  }
  const firstHealthy = servers.findIndex((_, i) => health[i]);
  if (firstHealthy > 0) {
    console.warn(
      `[SalonBook API] Primary backend unhealthy; starting Google sign-in ` +
        `on backend #${firstHealthy + 1} (${new URL(servers[firstHealthy]).host}).`
    );
    return getGoogleAuthUrl({
      ...options,
      serverBaseUrl: servers[firstHealthy],
    });
  }
  return getGoogleAuthUrl({ ...options, serverBaseUrl: primary });
}
