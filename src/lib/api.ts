import { getApiBaseUrl } from "@/lib/config";

const API_BASE = getApiBaseUrl();

/**
 * Background requests (session restoration, profile checks) must never hang the
 * UI or fail silently forever. 15s is long enough for a cold backend, short
 * enough that an unavailable API does not block the application.
 */
export const DEFAULT_API_TIMEOUT_MS = 15_000;

export class ApiError extends Error {
  /** HTTP status, or undefined when the request never reached the server. */
  status?: number;
  /** True for DNS/connection/CORS/timeout failures (not server responses). */
  isNetworkError: boolean;

  constructor(
    message: string,
    options: { status?: number; isNetworkError?: boolean } = {}
  ) {
    super(message);
    this.name = "ApiError";
    this.status = options.status;
    this.isNetworkError = options.isNetworkError ?? false;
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

function parseBody(text: string): any {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

export async function apiRequest<T = any>(
  endpoint: string,
  options: RequestInit = {},
  token?: string | null
): Promise<T> {
  const headers = new Headers(options.headers);

  // Only default to JSON when the caller did not provide a body, or provided a
  // plain (non-FormData) body. Setting it on FormData breaks multipart uploads.
  if (!headers.has("Content-Type") && !(options.body instanceof FormData)) {
    headers.set("Content-Type", "application/json");
  }

  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  } else if (typeof window !== "undefined") {
    const storedToken = localStorage.getItem("salonbook_token");
    if (storedToken) headers.set("Authorization", `Bearer ${storedToken}`);
  }

  const url = `${API_BASE}${endpoint.startsWith("/") ? endpoint : `/${endpoint}`}`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), DEFAULT_API_TIMEOUT_MS);

  const externalSignal = options.signal;
  const forwardAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", forwardAbort, { once: true });
  }

  try {
    const response = await fetch(url, {
      ...options,
      credentials: options.credentials ?? "include",
      headers,
      signal: controller.signal,
    });

    const text = await response.text();
    const data = parseBody(text);

    if (!response.ok) {
      throw new ApiError(
        data?.message || `Request failed with status ${response.status}`,
        { status: response.status }
      );
    }

    return data as T;
  } catch (error: any) {
    if (error instanceof ApiError) throw error;

    if (error?.name === "AbortError") {
      throw new ApiError("The server took too long to respond. Please try again.", {
        isNetworkError: true,
      });
    }

    // Native fetch failures are TypeError("Failed to fetch") across browsers.
    throw new ApiError(
      error?.message === "Failed to fetch"
        ? "Unable to reach the server. Please check your connection and try again."
        : error?.message || "Network request failed",
      { isNetworkError: true }
    );
  } finally {
    clearTimeout(timeoutId);
    if (externalSignal) externalSignal.removeEventListener("abort", forwardAbort);
  }
}
