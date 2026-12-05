import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { audit } from "@/lib/audit";
import { parseId, resetUserPassword, setUserActive, USER_PUBLIC_SELECT } from "@/lib/user-admin";
import { sanitizePermissions } from "@/lib/permissions";

// Edit a user of the caller's own pharmacy: name, role, permissions, active.
// Role, permission and active changes end that user's sessions immediately.
// (A `password` here is treated as an admin password reset, for older clients.)
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireTenant({ admin: true, allowWhenExpired: true });
    requireJson(req);
    const userId = parseId((await params).id);
    const b = await readJson<Record<string, unknown>>(req);
    const user = await ctx.db.$transaction(async (tx) => {
      const target = await tx.user.findUnique({ where: { id: userId }, select: USER_PUBLIC_SELECT });
      if (!target) throw httpError(404, "User not found");
      const data: Prisma.UserUpdateInput = {};
      const changes: Record<string, unknown> = {};
      let endSessions = false;
      if (typeof b.name === "string" && b.name.trim() && b.name.trim() !== target.name) {
        data.name = b.name.trim();
        changes.name = data.name;
      }
      if (b.role !== undefined && b.role !== target.role) {
        if (b.role !== "PHARMACY_ADMIN" && b.role !== "CASHIER") throw httpError(400, "Role must be Pharmacy Admin or Cashier");
        if (target.isProtected) throw httpError(400, "This is the pharmacy's protected main admin and can never be demoted");
        if (target.id === ctx.id) throw httpError(400, "You cannot change your own role");
        data.role = b.role;
        changes.role = { from: target.role, to: b.role };
        endSessions = true;
      }
      if (b.permissions !== undefined) {
        const role = (data.role as string | undefined) ?? target.role;
        if (role !== "CASHIER") throw httpError(400, "Only cashiers have adjustable permissions — a Pharmacy Admin always has full access");
        const perms = b.permissions === null ? null : sanitizePermissions(b.permissions);
        data.permissions = perms === null ? (null as unknown as Prisma.InputJsonValue) : (perms as Prisma.InputJsonValue);
        changes.permissions = perms ?? "default";
        endSessions = true;
      }
      let updated = target;
      if (Object.keys(data).length) {
        if (endSessions) data.tokenVersion = { increment: 1 };
        updated = await tx.user.update({ where: { id: userId }, data, select: USER_PUBLIC_SELECT });
        await audit(tx, {
          pharmacyId: ctx.pharmacyId, actor: ctx, category: "SECURITY",
          action: changes.role ? "USER_ROLE_CHANGED" : changes.permissions ? "USER_PERMISSIONS_CHANGED" : "USER_UPDATED",
          entity: "User", entityId: userId, metadata: changes as Prisma.InputJsonValue, request: req,
        });
      }
      if (typeof b.isActive === "boolean" && b.isActive !== target.isActive) {
        updated = await setUserActive(tx, ctx, userId, b.isActive, typeof b.reason === "string" ? b.reason : null, req);
      }
      if (typeof b.password === "string" && b.password) {
        updated = (await resetUserPassword(tx, ctx, userId, { password: b.password }, req)).user;
      }
      return updated;
    });
    return NextResponse.json(user);
  } catch (e) {
    return apiError(e);
  }
}

// Delete a user of the caller's own pharmacy (never yourself or the protected admin;
// users with sales history cannot be deleted — deactivate them instead).
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireTenant({ admin: true, allowWhenExpired: true });
    const userId = parseId((await params).id);
    if (ctx.id === userId) throw httpError(400, "You cannot delete your own account while signed in.");
    await ctx.db.$transaction(async (tx) => {
      const target = await tx.user.findUnique({ where: { id: userId }, select: { isProtected: true, username: true } });
      if (!target) throw httpError(404, "User not found");
      if (target.isProtected) throw httpError(400, "This is the pharmacy's protected main admin and can never be deleted.");
      await tx.user.delete({ where: { id: userId } });
      await audit(tx, { pharmacyId: ctx.pharmacyId, actor: ctx, category: "SECURITY", action: "USER_DELETED", entity: "User", entityId: userId, metadata: { username: target.username }, request: req });
    });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return apiError(e);
  }
}
