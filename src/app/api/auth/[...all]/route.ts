import { auth } from "@/lib/auth";
import { toNextJsHandler } from "better-auth/next-js";

// Better Auth catch-all handler: /api/auth/* including
// /api/auth/callback/google (the already-registered Google redirect URI).
export const { GET, POST } = toNextJsHandler(auth);
