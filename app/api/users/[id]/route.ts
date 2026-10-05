import { NextResponse } from "next/server";
import { db } from "@/lib/prisma";
import { hashPassword } from "@/lib/auth";
import { requireAdminContext } from "@/lib/authz";
import { apiError } from "@/lib/api-error";
import type { Prisma } from "@prisma/client";
import { resolvePermissions, sanitizePermissions } from "@/lib/permissions";

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    // DB-fresh admin check (not the stale login-JWT role) — see middleware.ts's comment.
    const ctx = await requireAdminContext();
    const { id } = await params;
    const userId = Number(id);
    const b = await req.json();
    const data: Record<string, unknown> = {};
    if (b.name) data.name = b.name;
    if (b.role === "ADMIN" || b.role === "CASHIER") {
      const target = await db.user.findUnique({ where: { id: userId }, select: { role: true } });
      // Admin -> Cashier and Cashier -> Admin are both allowed (an authorized Admin requested this
      // explicitly). Two safety rules only: an Admin can't demote themselves (avoids accidentally
      // locking yourself out mid-session), and the system can never end up with zero Admins.
      if (b.role === "CASHIER" && target?.role === "ADMIN") {
        if (ctx.user.id === userId) {
          const e = new Error("You cannot demote your own account while signed in.") as Error & { status?: number };
          e.status = 400;
          throw e;
        }
        // The admin-count check and the demotion itself must be atomic: two concurrent requests
        // demoting two DIFFERENT admins (when exactly 2 remain) could otherwise both read
        // adminCount === 2, both pass the "> 1" check, and both commit — leaving zero Admins.
        // A Serializable transaction makes Postgres abort one of the two with a conflict instead.
        try {
          await db.$transaction(
            async (tx: Prisma.TransactionClient) => {
              const adminCount = await tx.user.count({ where: { role: "ADMIN" } });
              if (adminCount <= 1) {
                const e = new Error("At least one Admin must remain — this is the last Admin account.") as Error & {
                  status?: number;
                };
                e.status = 400;
                throw e;
              }
              await tx.user.update({ where: { id: userId }, data: { role: "CASHIER" } });
            },
            { isolationLevel: "Serializable" }
          );
        } catch (e) {
          const err = e as Error & { status?: number; code?: string };
          if (err.status) throw err; // our own business-rule error — pass through as-is
          // A genuine Postgres serialization conflict from the race above (or any other transaction
          // failure) — ask the admin to retry rather than returning a confusing 500.
          const conflict = new Error(
            "This change conflicted with another update happening at the same time. Please try again."
          ) as Error & { status?: number };
          conflict.status = 409;
          throw conflict;
        }
        // Role is already applied inside the transaction above — don't set it again below.
      } else {
        data.role = b.role;
      }
    }
    if (b.password) {
      data.passwordHash = await hashPassword(b.password);
      // An admin-driven password reset sets a password the admin (not the user) knows, so treat it
      // the same as a brand-new account: force the user to set their own password on next login.
      data.mustChangePassword = true;
    }
    // Admin can set exactly what this user may access. Input is sanitised (unknown modules/actions dropped,
    // add/edit/delete imply view). Admin accounts always have full access, so nothing is stored for them.
    if (b.permissions !== undefined) {
      const target = await db.user.findUnique({ where: { id: userId }, select: { role: true } });
      if (target?.role === "ADMIN") {
        const e = new Error("Admin accounts always have full access — permissions can't be restricted.") as Error & { status?: number };
        e.status = 400;
        throw e;
      }
      // `Prisma.InputJsonObject` isn't used here because the Prisma namespace's exact shape depends
      // on the generated client (unavailable in some environments) — `any` is always valid for a
      // plain JSON object being written to a Json column either way.
      data.permissions = sanitizePermissions(b.permissions) as any;
    }
    const user = await db.user.update({
      where: { id: Number(id) },
      data,
      select: { id: true, name: true, username: true, role: true, permissions: true },
    });
    return NextResponse.json({ ...user, permissions: resolvePermissions(user.role, user.permissions) });
  } catch (e) {
    return apiError(e);
  }
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    // DB-fresh admin check (not the stale login-JWT role) — see middleware.ts's comment.
    const ctx = await requireAdminContext();
    const { id } = await params;
    const userId = Number(id);
    if (ctx.user.id === userId) {
      const e = new Error("You cannot delete your own account while signed in.") as Error & { status?: number };
      e.status = 400;
      throw e;
    }
    const target = await db.user.findUnique({ where: { id: userId }, select: { role: true } });
    if (target?.role === "ADMIN") {
      const e = new Error("Admin accounts are permanent and cannot be deleted.") as Error & { status?: number };
      e.status = 400;
      throw e;
    }
    await db.user.delete({ where: { id: userId } });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return apiError(e);
  }
}
