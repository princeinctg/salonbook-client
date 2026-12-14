import {
  getPrimaryServerBaseUrl,
  getBackupServerBaseUrl,
  getTertiaryServerBaseUrl,
} from "@/lib/config";

/**
 * Server-side API gateway: one stable URL on the frontend domain
 * (/api/gateway/*) in front of three interchangeable backends.
 *
 * Priority: 1 Render primary, 2 Render backup, 3 Railway tertiary.
 * A backend is skipped while in cooldown (2 consecutive failures -> 30s),
 * and automatically returns to its priority slot after cooldown, which is
 * how failback to the primary happens. Failover triggers mirror the old
 * client-side layer: network error, timeout, 502/503/504 for any method,
 * 500 only for GET/HEAD. Normal HTTP errors (400/401/403/404/429) are
 * returned as-is — they are answers, not outages.
 *
 * Backend URLs come from server-only env vars when set
 * (BACKEND_PRIMARY_URL / BACKEND_BACKUP_URL / BACKEND_TERTIARY_URL),
 * otherwise from the NEXT_PUBLIC_* configuration in src/lib/config.ts.
 * No secrets are involved; these are public service origins.
 */

export type BackendRole = "primary" | "backup" | "tertiary";

export interface Backend {
  role: BackendRole;
  origin: string;
  timeoutMs: number;
}

interface BackendState {
  consecutiveFailures: number;
  cooldownUntil: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
}

const FAILURE_THRESHOLD = 2;
const COOLDOWN_MS = 30_000;

// Module scope: persists across requests on a warm serverless instance.
// Cold instances start fresh, which only means one extra probe.
const state = new Map<string, BackendState>();

function backendState(origin: string): BackendState {
  let s = state.get(origin);
  if (!s) {
    s = {
      consecutiveFailures: 0,
      cooldownUntil: 0,
      lastSuccessAt: null,
      lastFailureAt: null,
    };
    state.set(origin, s);
  }
  return s;
}

export function getBackends(): Backend[] {
  const primary =
    process.env.BACKEND_PRIMARY_URL?.trim() || getPrimaryServerBaseUrl();
  const backup =
    process.env.BACKEND_BACKUP_URL?.trim() || getBackupServerBaseUrl();
  const tertiary =
    process.env.BACKEND_TERTIARY_URL?.trim() || getTertiaryServerBaseUrl();

  const backends: Backend[] = [
    // Primary gets a longer timeout: Render free tier cold-starts can
    // take ~30s, and waking the primary beats failing over unnecessarily.
    { role: "primary", origin: primary.replace(/\/+$/, ""), timeoutMs: 25_000 },
  ];
  if (backup) {
    backends.push({
      role: "backup",
      origin: backup.replace(/\/+$/, ""),
      timeoutMs: 12_000,
    });
  }
  if (tertiary) {
    backends.push({
      role: "tertiary",
      origin: tertiary.replace(/\/+$/, ""),
      timeoutMs: 12_000,
    });
  }
  // De-duplicate by origin, keeping highest priority.
  const seen = new Set<string>();
  return backends.filter((b) => {
    if (seen.has(b.origin)) return false;
    seen.add(b.origin);
    return true;
  });
}

/** Backends in the order they should be attempted for this request. */
export function orderedBackends(now = Date.now()): Backend[] {
  const all = getBackends();
  const available = all.filter(
    (b) => backendState(b.origin).cooldownUntil <= now
  );
  // If everything is in cooldown, still try in priority order rather
  // than failing without attempting — a backend may have recovered.
  return available.length > 0 ? available : all;
}

export function recordSuccess(backend: Backend): void {
  const s = backendState(backend.origin);
  s.consecutiveFailures = 0;
  s.cooldownUntil = 0;
  s.lastSuccessAt = Date.now();
}

export function recordFailure(backend: Backend): void {
  const s = backendState(backend.origin);
  s.consecutiveFailures += 1;
  s.lastFailureAt = Date.now();
  if (s.consecutiveFailures >= FAILURE_THRESHOLD) {
    s.cooldownUntil = Date.now() + COOLDOWN_MS;
    console.warn(
      `[SalonBook Gateway] ${backend.role} (${new URL(backend.origin).host}) ` +
        `in cooldown for ${COOLDOWN_MS / 1000}s after ${s.consecutiveFailures} failures`
    );
  }
}

export function isFailoverStatus(status: number, method: string): boolean {
  if (status === 502 || status === 503 || status === 504) return true;
  if (status === 500 && (method === "GET" || method === "HEAD")) return true;
  return false;
}

export function gatewayStatus() {
  const now = Date.now();
  return getBackends().map((b) => {
    const s = backendState(b.origin);
    return {
      role: b.role,
      host: new URL(b.origin).host,
      inCooldown: s.cooldownUntil > now,
      consecutiveFailures: s.consecutiveFailures,
      lastSuccessAt: s.lastSuccessAt
        ? new Date(s.lastSuccessAt).toISOString()
        : null,
      lastFailureAt: s.lastFailureAt
        ? new Date(s.lastFailureAt).toISOString()
        : null,
    };
  });
}

/** Probe each backend's /ready endpoint (short timeout, parallel). */
export async function probeBackends() {
  return Promise.all(
    getBackends().map(async (b) => {
      const started = Date.now();
      try {
        const res = await fetch(`${b.origin}/api/ready`, {
          signal: AbortSignal.timeout(4_000),
          cache: "no-store",
        });
        const body = await res.json().catch(() => null);
        return {
          role: b.role,
          host: new URL(b.origin).host,
          ready: res.ok && body?.database === "connected",
          httpStatus: res.status,
          database: body?.database ?? null,
          instance: body?.instance ?? null,
          responseMs: Date.now() - started,
        };
      } catch {
        return {
          role: b.role,
          host: new URL(b.origin).host,
          ready: false,
          httpStatus: null,
          database: null,
          instance: null,
          responseMs: Date.now() - started,
        };
      }
    })
  );
}
