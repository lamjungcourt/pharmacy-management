import { cookies } from "next/headers";
import bcrypt from "bcryptjs";
import { SESSION_COOKIE, verifySessionToken, type SessionUser } from "./session";

// Token helpers live in ./session (edge-safe, used by middleware); re-exported here
// so existing imports from "@/lib/auth" keep working.
export { SESSION_COOKIE, createSessionToken, verifySessionToken } from "./session";
export type { SessionUser } from "./session";

export async function hashPassword(password: string) {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string) {
  return bcrypt.compare(password, hash);
}

// Server Components / Route Handlers: read the current logged-in user, if any.
export async function getSession(): Promise<SessionUser | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  return verifySessionToken(token);
}

// Route handlers do NOT use the session directly: every pharmacy business API calls
// requireTenant() from ./tenant, which re-reads the user (role + pharmacy) from the
// database and returns a pharmacy-scoped database client.
