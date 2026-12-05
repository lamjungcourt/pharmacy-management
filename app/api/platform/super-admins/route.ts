import { NextResponse } from "next/server";
import { requireSuperAdmin } from "@/lib/tenant";
import { apiError, readJson, requireJson } from "@/lib/api-error";
import { createUserAccount } from "@/lib/user-admin";

const ACCOUNT = { id: true, name: true, username: true, role: true, isActive: true, mustChangePassword: true, lastLoginAt: true, createdAt: true } as const;

export async function GET() {
  try {
    const { db } = await requireSuperAdmin();
    return NextResponse.json(await db.user.findMany({ where: { role: "SUPER_ADMIN" }, select: ACCOUNT, orderBy: { id: "asc" } }));
  } catch (e) {
    return apiError(e);
  }
}

// Only a Super Admin can create another Super Admin (no pharmacy; must change password at first sign-in).
export async function POST(req: Request) {
  try {
    const sa = await requireSuperAdmin();
    requireJson(req);
    const b = await readJson<Record<string, unknown>>(req);
    const r = await sa.db.$transaction((tx) => createUserAccount(tx, sa, { pharmacyId: null, name: b.name, username: b.username, password: b.password, role: "SUPER_ADMIN" }, req));
    return NextResponse.json({ ...r.user, temporaryPassword: r.temporaryPassword }, { status: 201 });
  } catch (e) {
    return apiError(e);
  }
}
