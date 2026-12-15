import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";

/**
 * Demo login (Better Auth): the client sends only { role: "customer" |
 * "admin" }. Demo credentials live exclusively in server environment
 * variables and are used here, server-side, through Better Auth's
 * supported sign-in API. The role of the resulting session comes from
 * the demo account's database record — the client cannot escalate it.
 * Demo destructive-action restrictions stay enforced by the Express
 * backend's demo guard (keyed on the demo account emails).
 */
export async function POST(req: NextRequest) {
  if (process.env.ENABLE_DEMO_LOGIN !== "true") {
    return NextResponse.json({ success: false, message: "Not found" }, { status: 404 });
  }

  let role: unknown;
  try {
    ({ role } = await req.json());
  } catch {
    return NextResponse.json({ success: false, message: "Invalid request" }, { status: 400 });
  }
  if (role !== "customer" && role !== "admin") {
    return NextResponse.json({ success: false, message: "Invalid demo role" }, { status: 400 });
  }

  const email =
    role === "admin"
      ? process.env.DEMO_ADMIN_EMAIL || "admin@salonbook.com"
      : process.env.DEMO_CUSTOMER_EMAIL || "customer@salonbook.com";
  const password =
    role === "admin" ? process.env.DEMO_ADMIN_PASSWORD : process.env.DEMO_CUSTOMER_PASSWORD;
  if (!password) {
    return NextResponse.json(
      { success: false, message: "Demo login is not configured" },
      { status: 503 }
    );
  }

  try {
    const response = await auth.api.signInEmail({
      body: { email, password },
      asResponse: true,
    });
    const data = await response.clone().json().catch(() => null);
    if (!response.ok || !data?.user) {
      return NextResponse.json(
        { success: false, message: "Demo login failed" },
        { status: 401 }
      );
    }
    // Guard: the account we signed into must actually hold the demo role.
    if (data.user.role !== role) {
      return NextResponse.json(
        { success: false, message: "Demo account role mismatch" },
        { status: 409 }
      );
    }
    const res = NextResponse.json({ success: true, user: data.user });
    const setCookie = response.headers.get("set-cookie");
    if (setCookie) res.headers.set("set-cookie", setCookie);
    return res;
  } catch {
    return NextResponse.json({ success: false, message: "Demo login failed" }, { status: 500 });
  }
}
