import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { createUserAccount, USER_PUBLIC_SELECT } from "@/lib/user-admin";
import { resolvePermissions } from "@/lib/permissions";

// Users of the caller's own pharmacy only (pharmacy-scoped client).
export async function GET() {
  try {
    const { db } = await requireTenant({ admin: true, access: "read" });
    const users = await db.user.findMany({ select: USER_PUBLIC_SELECT, orderBy: { id: "asc" } });
    return NextResponse.json(
      users.map((u) => ({ ...u, customPermissions: u.role === "CASHIER" && u.permissions != null, permissions: resolvePermissions(u.role, u.permissions) }))
    );
  } catch (e) {
    return apiError(e);
  }
}

// Create a Pharmacy Admin or Cashier in the caller's own pharmacy. The new user must
// choose their own password at first sign-in.
export async function POST(req: Request) {
  try {
    const ctx = await requireTenant({ admin: true, allowWhenExpired: true });
    requireJson(req);
    const b = await readJson<Record<string, unknown>>(req);
    if (b.role !== undefined && b.role !== "PHARMACY_ADMIN" && b.role !== "CASHIER") throw httpError(400, "Role must be Pharmacy Admin or Cashier");
    const role = b.role === "PHARMACY_ADMIN" ? "PHARMACY_ADMIN" : "CASHIER";
    const result = await ctx.db.$transaction((tx) =>
      createUserAccount(tx, ctx, { pharmacyId: ctx.pharmacyId, name: b.name, username: b.username, password: b.password, role, permissions: b.permissions }, req)
    );
    return NextResponse.json({ ...result.user, temporaryPassword: result.temporaryPassword }, { status: 201 });
  } catch (e) {
    return apiError(e);
  }
}
