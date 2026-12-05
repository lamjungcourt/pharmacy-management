import { NextResponse } from "next/server";
import { requireSuperAdmin } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { createUserAccount, parseId } from "@/lib/user-admin";

// Accounts of one pharmacy (account details only).
const ACCOUNT = { id: true, name: true, username: true, role: true, isProtected: true, isActive: true, mustChangePassword: true, lastLoginAt: true, createdAt: true } as const;

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { db } = await requireSuperAdmin();
    const pharmacyId = parseId((await params).id);
    if (!(await db.pharmacy.findUnique({ where: { id: pharmacyId }, select: { id: true } }))) throw httpError(404, "Pharmacy not found");
    return NextResponse.json(await db.user.findMany({ where: { pharmacyId }, select: ACCOUNT, orderBy: { id: "asc" } }));
  } catch (e) {
    return apiError(e);
  }
}

// Create another Pharmacy Admin for this pharmacy (must change password at first sign-in).
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const sa = await requireSuperAdmin();
    requireJson(req);
    const pharmacyId = parseId((await params).id);
    const b = await readJson<Record<string, unknown>>(req);
    const r = await sa.db.$transaction(async (tx) => {
      if (!(await tx.pharmacy.findUnique({ where: { id: pharmacyId }, select: { id: true } }))) throw httpError(404, "Pharmacy not found");
      return createUserAccount(tx, sa, { pharmacyId, name: b.name, username: b.username, password: b.password, role: "PHARMACY_ADMIN" }, req);
    });
    return NextResponse.json({ ...r.user, temporaryPassword: r.temporaryPassword }, { status: 201 });
  } catch (e) {
    return apiError(e);
  }
}
