import { NextResponse } from "next/server";
import { requireSuperAdmin } from "@/lib/tenant";
import { apiError, readJson, requireJson } from "@/lib/api-error";
import { parseId, resetUserPassword } from "@/lib/user-admin";

// Super Admin resets any account's password (Pharmacy Admin, Cashier or another Super
// Admin). Returns the temporary password once; the user must change it at next sign-in.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const sa = await requireSuperAdmin();
    requireJson(req);
    const id = parseId((await params).id);
    const b = await readJson<{ password?: string }>(req);
    const r = await sa.db.$transaction((tx) => resetUserPassword(tx, sa, id, { password: b.password }, req));
    return NextResponse.json({ user: r.user, temporaryPassword: r.temporaryPassword });
  } catch (e) {
    return apiError(e);
  }
}
