// Edge-safe session token helpers (imported by middleware.ts, which runs on the
// Edge runtime and therefore must not import Prisma).
import { SignJWT, jwtVerify } from "jose";

export const SESSION_COOKIE = "pms_session";
const alg = "HS256";
const DEV_ONLY_SECRET = "dev-only-insecure-secret-change-me";

export type UserRole = "SUPER_ADMIN" | "PHARMACY_ADMIN" | "CASHIER";

/**
 * Contents of the signed login cookie. `tv` is the user's tokenVersion at sign-in:
 * the server compares it with the database on every request, so raising tokenVersion
 * (password reset/change, role/permission change, deactivation) ends the session.
 * Role here is only a routing hint for middleware; authorization always re-reads it
 * from the database.
 */
export type SessionUser = { id: number; name: string; username: string; role: UserRole; tv: number };

function secretKey(): Uint8Array {
  const secret = process.env.SESSION_SECRET;
  if (!secret) {
    // Never fall back to the public development secret in production: anyone could
    // forge an ADMIN session with it. (Not enforced during `next build`.)
    if (process.env.NODE_ENV === "production" && process.env.NEXT_PHASE !== "phase-production-build") {
      throw new Error("SESSION_SECRET must be set in production");
    }
    return new TextEncoder().encode(DEV_ONLY_SECRET);
  }
  return new TextEncoder().encode(secret);
}

export async function createSessionToken(user: SessionUser) {
  return new SignJWT(user).setProtectedHeader({ alg }).setIssuedAt().setExpirationTime("12h").sign(secretKey());
}

export async function verifySessionToken(token: string): Promise<SessionUser | null> {
  try {
    const { payload } = await jwtVerify(token, secretKey());
    // Tokens issued before M2 carry no token version: they are no longer accepted.
    if (typeof payload.tv !== "number" || typeof payload.id !== "number") return null;
    return payload as unknown as SessionUser;
  } catch {
    return null;
  }
}
