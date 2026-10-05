import { NextResponse } from "next/server";
import { db } from "@/lib/prisma";
import { requireSession, verifyPassword, hashPassword } from "@/lib/auth";
import { apiError } from "@/lib/api-error";

const MIN_PASSWORD_LENGTH = 6;

// Deliberately uses lib/auth.ts's requireSession() (just "is this a valid session?"), NOT
// lib/authz.ts's requireAuth()/getAuthContext(), because THAT gate blocks every API when
// mustChangePassword is true — and this is the one endpoint that must still work in that state
// so the user can actually clear it. Any authenticated user (admin or cashier) may change their
// own password; no module permission is required or relevant here.
export async function POST(req: Request) {
  try {
    const session = await requireSession();
    const b = await req.json();
    const currentPassword = String(b.currentPassword ?? "");
    const newPassword = String(b.newPassword ?? "");
    const confirmPassword = String(b.confirmPassword ?? "");

    if (!currentPassword || !newPassword || !confirmPassword) {
      const e = new Error("Current password, new password, and confirmation are all required.") as Error & { status?: number };
      e.status = 400;
      throw e;
    }
    if (newPassword !== confirmPassword) {
      const e = new Error("New password and confirmation do not match.") as Error & { status?: number };
      e.status = 400;
      throw e;
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      const e = new Error(`New password must be at least ${MIN_PASSWORD_LENGTH} characters.`) as Error & { status?: number };
      e.status = 400;
      throw e;
    }
    if (newPassword === currentPassword) {
      const e = new Error("New password must be different from your current password.") as Error & { status?: number };
      e.status = 400;
      throw e;
    }

    const user = await db.user.findUnique({ where: { id: session.id } });
    if (!user) {
      const e = new Error("Account not found.") as Error & { status?: number };
      e.status = 401;
      throw e;
    }
    if (!(await verifyPassword(currentPassword, user.passwordHash))) {
      const e = new Error("Current password is incorrect.") as Error & { status?: number };
      e.status = 400;
      throw e;
    }

    await db.user.update({
      where: { id: user.id },
      data: { passwordHash: await hashPassword(newPassword), mustChangePassword: false },
    });

    return NextResponse.json({ ok: true });
  } catch (e) {
    return apiError(e);
  }
}
