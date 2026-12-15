import { NextRequest, NextResponse } from "next/server";

/**
 * Server-side guard for dashboard routes.
 *
 * The real session cookie (`salonbook_token`) is HttpOnly and scoped to the
 * backend hostname that issued it — Render or Railway — so it is never sent
 * to this frontend domain and middleware cannot check it here. Instead the
 * client sets a credential-free `salonbook_session` hint cookie on the
 * frontend domain after login/session restore (see AuthContext). This guard
 * only keeps signed-out visitors out of protected pages before they render;
 * it is not a security boundary — the API validates the JWT on every
 * request and DashboardLayout handles 401/403.
 */
export function middleware(request: NextRequest) {
  const hasSessionHint = request.cookies.get("salonbook_session")?.value === "1";
  // Same-host deployments (local dev) may also present the real cookie.
  const hasTokenCookie = Boolean(request.cookies.get("salonbook_token")?.value);
  // Better Auth session cookie is first-party on this domain.
  const hasBetterAuthSession = Boolean(
    request.cookies.get("better-auth.session_token")?.value ||
      request.cookies.get("__Secure-better-auth.session_token")?.value
  );
  if (!hasSessionHint && !hasTokenCookie && !hasBetterAuthSession) {
    const signIn = new URL("/sign-in", request.url);
    signIn.searchParams.set("redirect", request.nextUrl.pathname);
    return NextResponse.redirect(signIn);
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/dashboard/:path*"],
};
