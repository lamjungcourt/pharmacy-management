import { NextResponse } from "next/server";
import { db } from "@/lib/prisma";
import { hashPassword, verifyPassword } from "@/lib/auth";
import { requireUser } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { assertNewPassword } from "@/lib/password";
import { setSessionCookie } from "@/lib/session-cookie";
import { audit } from "@/lib/audit";

// Change your own password (also the way out of "must change password"). Ends every
// other session of this account and issues a fresh cookie for this browser.
export async function POST(req: Request) {
  try {
    const me = await requireUser({ allowPasswordChange: true });
    requireJson(req);
    const b = await readJson<{ currentPassword?: string; newPassword?: string; confirmPassword?: string }>(req);
    const current = String(b.currentPassword ?? "");
    const user = await db.user.findUniqueOrThrow({ where: { id: me.id } });
    if (!current || !(await verifyPassword(current, user.passwordHash))) throw httpError(400, "Current password is not correct");
    const next = assertNewPassword(b.newPassword, { current });
    if (b.confirmPassword !== undefined && b.confirmPassword !== next) throw httpError(400, "The new password and its confirmation do not match");
    const updated = await db.$transaction(async (tx) => {
      const u = await tx.user.update({
        where: { id: me.id },
        data: { passwordHash: await hashPassword(next), mustChangePassword: false, passwordChangedAt: new Date(), tokenVersion: { increment: 1 } },
      });
      await audit(tx, { pharmacyId: me.pharmacyId, actor: me, category: "SECURITY", action: "PASSWORD_CHANGED", entity: "User", entityId: me.id, request: req });
      return u;
    });
    const res = NextResponse.json({ ok: true });
    await setSessionCookie(res, { id: updated.id, name: updated.name, username: updated.username, role: updated.role, tv: updated.tokenVersion });
    return res;
  } catch (e) {
    return apiError(e);
  }
}
