import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import bcrypt from "bcryptjs";

export const SESSION_COOKIE = "pms_session";
const alg = "HS256";

// SECURITY: previously fell back silently to a hardcoded secret ("dev-only-insecure-secret-change-me")
// whenever SESSION_SECRET wasn't set. That string is now public (it's in source control), so anyone
// could forge a valid session JWT for ANY user (including an admin) against a deployment that forgot
// to set the env var. Fail loudly instead: refuse to boot in production without a real secret, and
// only allow the insecure fallback in local development, with a visible warning.
const sessionSecretEnv = process.env.SESSION_SECRET;
if (!sessionSecretEnv && process.env.NODE_ENV === "production") {
  throw new Error(
    "SESSION_SECRET environment variable is not set. Refusing to start in production without a real " +
      "session-signing secret (set a long random value, e.g. `openssl rand -base64 32`)."
  );
}
if (!sessionSecretEnv) {
  // eslint-disable-next-line no-console
  console.warn(
    "[auth] SESSION_SECRET is not set — using an INSECURE development-only fallback secret. " +
      "This is only acceptable for local development; set SESSION_SECRET before deploying."
  );
}
const secret = new TextEncoder().encode(sessionSecretEnv ?? "dev-only-insecure-secret-change-me");

export type SessionUser = { id: number; name: string; username: string; role: "ADMIN" | "CASHIER" };

export async function hashPassword(password: string) {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string) {
  return bcrypt.compare(password, hash);
}

export async function createSessionToken(user: SessionUser) {
  return new SignJWT(user)
    .setProtectedHeader({ alg })
    .setIssuedAt()
    .setExpirationTime("12h")
    .sign(secret);
}

export async function verifySessionToken(token: string): Promise<SessionUser | null> {
  try {
    const { payload } = await jwtVerify(token, secret);
    return payload as unknown as SessionUser;
  } catch {
    return null;
  }
}

// Server Components / Route Handlers: read the current logged-in user, if any.
export async function getSession(): Promise<SessionUser | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  return verifySessionToken(token);
}

// Route handlers: throw a 401-style response if not authenticated.
export async function requireSession(): Promise<SessionUser> {
  const session = await getSession();
  if (!session) {
    const err = new Error("Unauthorized") as Error & { status?: number };
    err.status = 401;
    throw err;
  }
  return session;
}

// Deprecated: checks the role embedded in the login JWT, which is frozen for up to 12h and goes
// stale the moment an Admin is promoted/demoted. No route should call this anymore — use
// requireAdminContext() from lib/authz.ts instead, which re-reads the role from the database on
// every call. Kept only so this file's exports don't change shape for anything importing it.
export async function requireAdmin(): Promise<SessionUser> {
  const session = await requireSession();
  if (session.role !== "ADMIN") {
    const err = new Error("Forbidden") as Error & { status?: number };
    err.status = 403;
    throw err;
  }
  return session;
}
