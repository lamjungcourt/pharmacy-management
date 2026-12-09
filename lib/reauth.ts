// Password re-authentication for sensitive actions (supplier-less cash purchase amendments,
// reopening / clearing the VAT lock). The password is read from the request body, compared
// with bcrypt and then dropped: it is never stored, logged or put in audit metadata.
//
// Guessing is throttled with the same database counters as sign-in but under their own keys
// ("reauth:<username>"), so a re-auth lockout never locks the person out of signing in, and
// while a counter is locked the password is not even compared.
import type { PrismaClient } from "@prisma/client";
import { verifyPassword, hashPassword } from "./auth";
import { httpError } from "./api-error";
import { audit } from "./audit";
import { clearAccountFailures, lockedSeconds, lockoutMessage, recordLoginFailure, throttleCounters } from "./login-throttle";
import { trustedClientIp } from "./client-ip";

let dummyHash: Promise<string> | undefined;
const getDummyHash = () => (dummyHash ??= hashPassword("not-a-real-account-password"));

export const REAUTH_FAILED_CODE = "REAUTH_FAILED";

/**
 * Verify the CURRENT signed-in user's password. Throws 403 (REAUTH_FAILED) when it is wrong,
 * 429 when too many wrong attempts, 400 when none was supplied. Call before the transaction
 * (a failed attempt is recorded even though the request is refused). `client` is the caller's
 * tenant-scoped client (session.db): library code never imports the unscoped client.
 */
export async function requireReauth(
  client: PrismaClient,
  user: { id: number; username: string; pharmacyId: number | null; role: "SUPER_ADMIN" | "PHARMACY_ADMIN" | "CASHIER" },
  password: unknown,
  req: Request | null,
  purpose: string
): Promise<void> {
  if (typeof password !== "string" || password.length === 0) throw httpError(400, "Enter your password to confirm this action", { code: "REAUTH_REQUIRED" });
  if (password.length > 200) throw httpError(403, "Password is not correct", { code: REAUTH_FAILED_CODE });
  const counters = throttleCounters(`reauth:${user.username}`, req ? trustedClientIp(req) : null);
  const wait = await lockedSeconds(client, counters);
  if (wait > 0) throw httpError(429, lockoutMessage(wait).replace("sign-in", "password"), { code: "REAUTH_LOCKED" });

  const row = await client.user.findUnique({ where: { id: user.id }, select: { passwordHash: true, isActive: true } });
  const ok = row && row.isActive ? await verifyPassword(password, row.passwordHash) : (await verifyPassword(password, await getDummyHash()), false);
  if (!ok) {
    const locked = await recordLoginFailure(client, counters);
    // The audit row names the purpose only — never the password or any part of it.
    await audit(client, {
      pharmacyId: user.pharmacyId,
      actor: { id: user.id, username: user.username, role: user.role },
      category: "SECURITY",
      action: locked.length ? "REAUTH_LOCKED" : "REAUTH_FAILED",
      entity: "User",
      entityId: user.id,
      reason: purpose,
      request: req,
    });
    throw httpError(403, "Password is not correct", { code: REAUTH_FAILED_CODE });
  }
  await clearAccountFailures(client, counters);
}
