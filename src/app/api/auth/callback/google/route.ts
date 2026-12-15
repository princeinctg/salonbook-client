import { auth } from "@/lib/auth";
import { toNextJsHandler } from "better-auth/next-js";

// Better Auth Google callback (registered redirect URI).
export const { GET, POST } = toNextJsHandler(auth);
