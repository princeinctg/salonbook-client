import { NextRequest, NextResponse } from "next/server";
import {
  orderedBackends,
  recordSuccess,
  recordFailure,
  isFailoverStatus,
  gatewayStatus,
  probeBackends,
  Backend,
} from "@/lib/gateway";

/**
 * API gateway proxy: /api/gateway/<path> -> <backend>/api/<path>
 *
 * The frontend talks only to this stable same-origin URL. The gateway
 * tries backends in priority order (Render primary, Render backup,
 * Railway tertiary), failing over on network error, timeout, or gateway
 * statuses, and logs which backend served each request. Response status
 * and body are preserved exactly. Set-Cookie is rewritten to first-party
 * (no Domain, SameSite=Lax) since the cookie now belongs to the frontend
 * domain; HttpOnly/Secure are preserved.
 *
 * GET /api/gateway/health returns gateway + backend readiness.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const FORWARD_REQUEST_HEADERS = [
  "authorization",
  "cookie",
  "content-type",
  "accept",
  "idempotency-key",
];

function rewriteSetCookie(cookie: string): string {
  return cookie
    .split(";")
    .map((part) => part.trim())
    .filter((part) => !/^domain=/i.test(part))
    .map((part) =>
      /^samesite=/i.test(part) ? "SameSite=Lax" : part
    )
    .join("; ");
}

async function proxy(req: NextRequest, pathSegments: string[]) {
  const path = pathSegments.join("/");

  if (path === "health" && req.method === "GET") {
    const probes = await probeBackends();
    return NextResponse.json({
      gateway: "ok",
      backends: probes,
      state: gatewayStatus(),
    });
  }

  const search = req.nextUrl.search || "";
  const body =
    req.method === "GET" || req.method === "HEAD"
      ? undefined
      : await req.arrayBuffer();

  const headers = new Headers();
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = req.headers.get(name);
    if (value) headers.set(name, value);
  }

  const backends = orderedBackends();
  let lastError: unknown = null;

  for (let i = 0; i < backends.length; i++) {
    const backend: Backend = backends[i];
    const isLast = i === backends.length - 1;
    const started = Date.now();
    try {
      const upstream = await fetch(`${backend.origin}/api/${path}${search}`, {
        method: req.method,
        headers,
        body: body && body.byteLength > 0 ? body : undefined,
        signal: AbortSignal.timeout(backend.timeoutMs),
        cache: "no-store",
        redirect: "manual",
      });

      if (isFailoverStatus(upstream.status, req.method) && !isLast) {
        recordFailure(backend);
        console.warn(
          `[SalonBook Gateway] ${req.method} /${path} -> ${backend.role} ` +
            `HTTP ${upstream.status} in ${Date.now() - started}ms; failing over`
        );
        await upstream.arrayBuffer().catch(() => undefined);
        continue;
      }

      if (isFailoverStatus(upstream.status, req.method)) {
        recordFailure(backend);
      } else {
        recordSuccess(backend);
      }
      console.log(
        `[SalonBook Gateway] ${req.method} /${path} -> ${backend.role} ` +
          `(${new URL(backend.origin).host}) HTTP ${upstream.status} ` +
          `in ${Date.now() - started}ms`
      );

      const responseHeaders = new Headers();
      const contentType = upstream.headers.get("content-type");
      if (contentType) responseHeaders.set("content-type", contentType);
      const upstreamBackend = upstream.headers.get("x-salonbook-backend");
      if (upstreamBackend) {
        responseHeaders.set("x-salonbook-backend", upstreamBackend);
      }
      responseHeaders.set("x-salonbook-gateway-backend", backend.role);
      const setCookies =
        typeof upstream.headers.getSetCookie === "function"
          ? upstream.headers.getSetCookie()
          : [];
      for (const cookie of setCookies) {
        responseHeaders.append("set-cookie", rewriteSetCookie(cookie));
      }
      const location = upstream.headers.get("location");
      if (location) responseHeaders.set("location", location);

      return new NextResponse(await upstream.arrayBuffer(), {
        status: upstream.status,
        headers: responseHeaders,
      });
    } catch (error) {
      lastError = error;
      recordFailure(backend);
      console.warn(
        `[SalonBook Gateway] ${req.method} /${path} -> ${backend.role} ` +
          `failed (${error instanceof Error ? error.name : "error"}) ` +
          `in ${Date.now() - started}ms${isLast ? "" : "; failing over"}`
      );
    }
  }

  console.error(
    `[SalonBook Gateway] ${req.method} /${path} -> all backends unavailable`,
    lastError instanceof Error ? lastError.message : lastError
  );
  return NextResponse.json(
    {
      success: false,
      message: "All backend servers are currently unavailable. Please try again shortly.",
    },
    { status: 503 }
  );
}

type RouteContext = { params: Promise<{ path: string[] }> };

export async function GET(req: NextRequest, ctx: RouteContext) {
  return proxy(req, (await ctx.params).path);
}
export async function POST(req: NextRequest, ctx: RouteContext) {
  return proxy(req, (await ctx.params).path);
}
export async function PUT(req: NextRequest, ctx: RouteContext) {
  return proxy(req, (await ctx.params).path);
}
export async function PATCH(req: NextRequest, ctx: RouteContext) {
  return proxy(req, (await ctx.params).path);
}
export async function DELETE(req: NextRequest, ctx: RouteContext) {
  return proxy(req, (await ctx.params).path);
}
