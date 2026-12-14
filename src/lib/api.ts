import {
  describeBackend,
  getApiBaseUrls,
  getBackupServerBaseUrl,
  getGoogleAuthUrl,
  getPrimaryServerBaseUrl,
} from "@/lib/config";

/**
 * Dual-backend API layer: Render primary, Railway backup.
 *
 * Every request tries the primary first. It fails over to the backup exactly
 * once — never in a loop — only when the primary is genuinely unavailable:
 *
 *   - network failure (DNS, connection refused, CORS, offline)
 *   - request timeout
 *   - 502 / 503 / 504 from the primary (gateway/server failure, any method)
 *   - 500 from the primary for idempotent GET/HEAD requests only
 *
 * It deliberately does NOT fail over on 4xx responses (400/401/403/404/429):
 * those are answers from a working server, and retrying them on the backup
 * would either repeat the same answer or bypass rate limiting. A 500 on a
 * POST/PUT/DELETE is not retried either, because the primary may already
 * have processed it (e.g. created the booking) before failing.
 *
 * A lightweight circuit breaker remembers a primary outage for 60 seconds so
 * consecutive requests go straight to the backup instead of each paying the
 * primary timeout; the primary is retried automatically after the cooldown
 * (and as a last resort if the backup also fails).
 *
 * Authentication works across both backends because both verify the same
 * JWT (shared JWT_SECRET) and share one MongoDB database. The Bearer token
 * is therefore the cross-server session credential. The HttpOnly cookie is
 * scoped to whichever backend hostname issued it and is NOT sent to the
 * other backend — it is a same-host convenience, never the failover path.
 */

/** Primary attempt budget. Warm Render answers in well under a second; a
 * cold start or outage fails over instead of blocking the UI. */
export const PRIMARY_API_TIMEOUT_MS = 12_000;
/** Backup attempt budget (last resort, so more patient). */
export const BACKUP_API_TIMEOUT_MS = 20_000;
/** Kept for backwards compatibility. */
export const DEFAULT_API_TIMEOUT_MS = 15_000;

const PRIMARY_BREAKER_COOLDOWN_MS = 60_000;

export class ApiError extends Error {
  /** HTTP status, or undefined when the request never reached the server. */
  status?: number;
  /** True for DNS/connection/CORS/timeout failures (not server responses). */
  isNetworkError: boolean;
  /** Which backend produced this error, e.g. "primary (…onrender.com)". */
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

/** The server could not be reached (offline, CORS, timeout, cold start...). */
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

// ---------------------------------------------------------------------------
// Circuit breaker + diagnostics
// ---------------------------------------------------------------------------

let primaryDownUntil = 0;
let lastServedBy: string | null = null;

/** Which backend served the most recent request (diagnostics/support). */
export function getLastServedBackend(): string | null {
  return lastServedBy;
}

function markPrimaryDown(reason: string): void {
  const wasDown = Date.now() < primaryDownUntil;
  primaryDownUntil = Date.now() + PRIMARY_BREAKER_COOLDOWN_MS;
  if (!wasDown) {
    console.warn(
      `[SalonBook API] Primary backend unavailable (${reason}); ` +
        `using backup for the next ${PRIMARY_BREAKER_COOLDOWN_MS / 1000}s.`
    );
  }
}

function markPrimaryUp(): void {
  if (primaryDownUntil !== 0) {
    primaryDownUntil = 0;
    console.info("[SalonBook API] Primary backend is reachable again.");
  }
}

// ---------------------------------------------------------------------------
// Failover fetch
// ---------------------------------------------------------------------------

export interface ApiFetchOptions extends RequestInit {
  /** Set false on auth endpoints so a stale stored token is not attached. */
  auth?: boolean;
}

function isFailoverStatus(status: number, method: string): boolean {
  if (status === 502 || status === 503 || status === 504) return true;
  // A 500 may mean the request was processed before failing; only retry
  // idempotent reads on the backup.
  if (status === 500 && (method === "GET" || method === "HEAD")) return true;
  return false;
}

interface AttemptOutcome {
  response?: Response;
  error?: unknown;
  timedOut?: boolean;
  callerAborted?: boolean;
}

async function attemptFetch(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  callerSignal?: AbortSignal | null
): Promise<AttemptOutcome> {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const forwardAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener("abort", forwardAbort, { once: true });
  }

  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    return { response };
  } catch (error) {
    return {
      error,
      timedOut,
      callerAborted: Boolean(callerSignal?.aborted) && !timedOut,
    };
  } finally {
    clearTimeout(timeoutId);
    if (callerSignal) callerSignal.removeEventListener("abort", forwardAbort);
  }
}

/**
 * fetch() with primary→backup failover. Returns the final Response exactly
 * like fetch (callers keep their own status/body handling); throws ApiError
 * only when no backend could be reached at all, or the caller aborted.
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
      if (storedToken) headers.set("Authorization", `Bearer ${storedToken}`);
    }
  }

  const requestInit: RequestInit = {
    ...init,
    method,
    headers,
    credentials: init.credentials ?? "include",
  };

  const bases = getApiBaseUrls();
  const [primaryBase, backupBase] = bases;
  // A streaming body can be sent only once, so it cannot fail over.
  const bodyReusable = !(init.body instanceof ReadableStream);

  // Attempt order: primary first, unless the breaker is open — then backup
  // first and primary only as a last resort.
  const breakerOpen = backupBase !== undefined && Date.now() < primaryDownUntil;
  const order =
    backupBase === undefined || !bodyReusable
      ? [primaryBase]
      : breakerOpen
        ? [backupBase, primaryBase]
        : [primaryBase, backupBase];

  let lastError: unknown = null;
  let lastBackend = describeBackend(primaryBase);

  for (let i = 0; i < order.length; i++) {
    const base = order[i];
    const isPrimary = base === primaryBase;
    const backend = describeBackend(base);
    const isLastAttempt = i === order.length - 1;
    const startedAt = Date.now();

    const outcome = await attemptFetch(
      `${base}${path}`,
      requestInit,
      isPrimary ? PRIMARY_API_TIMEOUT_MS : BACKUP_API_TIMEOUT_MS,
      init.signal
    );
    const durationMs = Date.now() - startedAt;

    if (outcome.callerAborted) {
      // The caller cancelled (navigation/unmount): never fail over.
      throw new ApiError("Request cancelled", { isNetworkError: true, backend });
    }

    if (outcome.response) {
      const { response } = outcome;
      if (!isLastAttempt && isFailoverStatus(response.status, method)) {
        console.warn(
          `[SalonBook API] ${method} ${path} → ${backend} returned ` +
            `${response.status} in ${durationMs}ms; failing over.`
        );
        if (isPrimary) markPrimaryDown(`HTTP ${response.status}`);
        // Discard the failed response body before retrying.
        response.body?.cancel().catch(() => {});
        lastBackend = backend;
        continue;
      }
      if (isPrimary) markPrimaryUp();
      lastServedBy = backend;
      console.debug(
        `[SalonBook API] ${method} ${path} → ${backend} ${response.status} in ${durationMs}ms`
      );
      return response;
    }

    // Network failure or timeout on this backend.
    lastError = outcome.error;
    lastBackend = backend;
    const reason = outcome.timedOut ? "timeout" : "network error";
    if (isPrimary) markPrimaryDown(reason);
    if (!isLastAttempt) {
      console.warn(
        `[SalonBook API] ${method} ${path} → ${backend} failed (${reason}) ` +
          `after ${durationMs}ms; failing over.`
      );
      continue;
    }
    console.error(
      `[SalonBook API] ${method} ${path} → ${backend} failed (${reason}) ` +
        `after ${durationMs}ms; no backend available.`,
      outcome.error
    );
  }

  const message =
    lastError instanceof Error && lastError.message === "Failed to fetch"
      ? "Unable to reach the server. Please check your connection and try again."
      : "Unable to reach the server. Please check your connection and try again.";
  throw new ApiError(message, { isNetworkError: true, backend: lastBackend });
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
 * JSON API request with primary→backup failover. Same contract as before:
 * resolves with the parsed body, throws ApiError for HTTP errors and for
 * network failures (isNetworkError true).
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
async function isBackendHealthy(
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
 * Google sign-in start URL on the primary backend, or on the backup when
 * the primary is unhealthy AND the backup is healthy. A primary that is
 * merely cold-starting (Render free tier can take ~30s to wake) fails the
 * short health check but will wake during the OAuth flow, so failing over
 * to an equally unhealthy backup would break sign-in that would otherwise
 * have worked. When both look unhealthy, stay on the primary.
 */
export async function resolveGoogleSignInUrl(options: {
  returnTo?: string;
  redirect?: string;
}): Promise<string> {
  const primary = getPrimaryServerBaseUrl();
  const backup = getBackupServerBaseUrl();
  if (!backup || backup === primary) {
    return getGoogleAuthUrl({ ...options, serverBaseUrl: primary });
  }
  const [primaryHealthy, backupHealthy] = await Promise.all([
    isBackendHealthy(primary),
    isBackendHealthy(backup),
  ]);
  if (!primaryHealthy && backupHealthy) {
    console.warn(
      "[SalonBook API] Primary backend unhealthy, backup healthy; " +
        "starting Google sign-in on the backup backend."
    );
    return getGoogleAuthUrl({ ...options, serverBaseUrl: backup });
  }
  return getGoogleAuthUrl({ ...options, serverBaseUrl: primary });
}
