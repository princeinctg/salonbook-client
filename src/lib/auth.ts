import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { jwt } from "better-auth/plugins";
import { verifyPassword } from "better-auth/crypto";
import { APIError } from "better-auth/api";
import { MongoClient, ObjectId } from "mongodb";
import bcrypt from "bcryptjs";

/**
 * Better Auth instance (Phase 2A, feature branch only).
 *
 * Runs in the Next.js app so the session cookie is first-party on the
 * frontend domain and the Google callback is the already-registered
 * /api/auth/callback/google. The Express backend verifies the JWTs this
 * instance issues (jwt plugin + JWKS) and reads role/isBlocked from
 * MongoDB itself — see server/src/middleware/better-auth.middleware.ts.
 *
 * Legacy custom-JWT auth remains in place for rollback until Phase 2B.
 */

const mongoUri = process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/salonbook";

declare global {
  // eslint-disable-next-line no-var
  var _salonbookMongoClient: MongoClient | undefined;
}

// The MongoDB driver connects lazily on first operation; caching the
// client globally lets serverless invocations reuse one connection pool.
if (!global._salonbookMongoClient) {
  global._salonbookMongoClient = new MongoClient(mongoUri);
}
const db = global._salonbookMongoClient.db(process.env.MONGODB_DB_NAME || "salonbook");

export const auth = betterAuth({
  database: mongodbAdapter(db),
  secret: process.env.BETTER_AUTH_SECRET,
  baseURL: process.env.BETTER_AUTH_URL || "http://localhost:3000",
  trustedOrigins: [
    "http://localhost:3000",
    "https://salonbook-client.vercel.app",
    ...(process.env.BETTER_AUTH_TRUSTED_ORIGINS?.split(",").map((s) => s.trim()).filter(Boolean) ?? []),
  ],
  emailAndPassword: {
    enabled: true,
    password: {
      // Migrated users keep their existing bcrypt hashes (cost 10);
      // new passwords are hashed with Better Auth's default scrypt.
      verify: async ({ hash, password }) =>
        hash.startsWith("$2")
          ? bcrypt.compare(password, hash)
          : verifyPassword({ hash, password }),
    },
  },
  socialProviders: {
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID || "",
      clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
    },
  },
  user: {
    additionalFields: {
      // input:false — clients can never set their own role/blocked state
      // at sign-up or profile update. Public registration is always a
      // customer; admin is assigned server-side only.
      role: { type: "string", defaultValue: "customer", input: false },
      isBlocked: { type: "boolean", defaultValue: false, input: false },
      phone: { type: "string", defaultValue: "", required: false },
    },
  },
  databaseHooks: {
    session: {
      create: {
        // Better Auth does not enforce isBlocked itself; reject session
        // creation for blocked users (verified in Phase 1 spike).
        before: async (session) => {
          const user = await db
            .collection("user")
            .findOne({ _id: new ObjectId(session.userId) });
          if (user?.isBlocked) {
            throw new APIError("FORBIDDEN", {
              message: "Your account has been blocked. Please contact the salon.",
            });
          }
          return { data: session };
        },
      },
    },
  },
  plugins: [
    jwt({
      jwt: {
        expirationTime: "1h",
        // Role is included for convenience only; the Express backend
        // re-reads role/isBlocked from MongoDB on every request.
        definePayload: ({ user }) => ({ role: (user as any).role ?? "customer" }),
      },
    }),
  ],
});

export type Auth = typeof auth;
