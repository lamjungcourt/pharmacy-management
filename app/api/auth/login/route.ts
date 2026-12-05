import { NextResponse } from "next/server";
import { db } from "@/lib/prisma";
import { hashPassword, verifyPassword } from "@/lib/auth";
import { setSessionCookie } from "@/lib/session-cookie";
import { audit } from "@/lib/audit";
import { trustedClientIp } from "@/lib/client-ip";
import { clearAccountFailures, lockedSeconds, lockoutMessage, recordLoginFailure, throttleCounters } from "@/lib/login-throttle";

const FAIL = "Invalid username or password";

// A real bcrypt hash to compare against when the username does not exist, so an unknown
// username takes as long as a wrong password (no username discovery by timing).
let dummyHash: Promise<string> | null = null;
const getDummyHash = () => (dummyHash ??= hashPassword("not-a-real-account-password"));

export async function POST(req: Request) {
  const { username, password } = await req.json().catch(() => ({}));
  if (!username || !password) {
    return NextResponse.json({ error: "Username and password are required" }, { status: 400 });
  }
  const uname = String(username).trim().toLowerCase();
  const counters = throttleCounters(uname, trustedClientIp(req));

  // Login-attempt protection: while locked, the password is not checked at all. The
  // answer is the same whether the username exists or not.
  const wait = await lockedSeconds(db, counters);
  if (wait > 0) {
    return NextResponse.json({ error: lockoutMessage(wait) }, { status: 429, headers: { "Retry-After": String(wait) } });
  }

  const user = await db.user.findUnique({ where: { username: uname }, include: { pharmacy: { select: { status: true } } } });
  const ok = user ? await verifyPassword(String(password), user.passwordHash) : (await verifyPassword(String(password), await getDummyHash()), false);
  if (!user || !ok) {
    // Same message whether the username exists or not.
    const newlyLocked = await recordLoginFailure(db, counters);
    await audit(db, {
      pharmacyId: user?.pharmacyId ?? null, actor: null, category: "SECURITY", action: "LOGIN_FAILED", entity: "User",
      entityId: user?.id ?? null, metadata: { username: uname.slice(0, 100) }, request: req,
    });
    if (newlyLocked.length) {
      await audit(db, {
        pharmacyId: user?.pharmacyId ?? null, actor: null, category: "SECURITY", action: "LOGIN_LOCKED", entity: "User",
        entityId: user?.id ?? null, metadata: { username: uname.slice(0, 100), scopes: newlyLocked }, request: req,
      });
      // JSON.stringify escapes quotes and line breaks: a typed username cannot forge log lines.
      console.warn(`[security] sign-in temporarily locked (${newlyLocked.join(", ")}) after repeated failures for username ${JSON.stringify(uname.slice(0, 100))}`);
    }
    return NextResponse.json({ error: FAIL }, { status: 401 });
  }
  const actor = { id: user.id, username: user.username, role: user.role };
  if (!user.isActive) {
    await audit(db, { pharmacyId: user.pharmacyId, actor, category: "SECURITY", action: "LOGIN_REFUSED", entity: "User", entityId: user.id, reason: "Account deactivated", request: req });
    return NextResponse.json({ error: "This account has been deactivated. Please contact your administrator." }, { status: 403 });
  }
  // M3: users of a suspended pharmacy may sign in, but only reach the Subscription,
  // Support and Change Password pages (every business API refuses them).
  const suspended = user.role !== "SUPER_ADMIN" && user.pharmacy?.status !== "ACTIVE";
  await db.$transaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    await clearAccountFailures(tx, counters);
    await audit(tx, {
      pharmacyId: user.pharmacyId, actor, category: "SECURITY", action: "LOGIN", entity: "User", entityId: user.id,
      metadata: suspended ? { pharmacySuspended: true } : undefined, request: req,
    });
  });
  const res = NextResponse.json({
    ok: true,
    user: { id: user.id, name: user.name, role: user.role, mustChangePassword: user.mustChangePassword, pharmacySuspended: suspended },
  });
  await setSessionCookie(res, { id: user.id, name: user.name, username: user.username, role: user.role, tv: user.tokenVersion });
  return res;
}
