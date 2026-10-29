import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError } from "@/lib/api-error";

// Audit log of the caller's own pharmacy (Pharmacy Admin only). Newest first.
export async function GET(req: Request) {
  try {
    const { db, pharmacyId } = await requireTenant({ admin: true, access: "read" });
    const { searchParams } = new URL(req.url);
    const take = Math.min(500, Math.max(1, Number(searchParams.get("take") ?? 200) || 200));
    const action = searchParams.get("action") || undefined;
    const rows = await db.auditLog.findMany({ where: { pharmacyId, ...(action ? { action } : {}) }, orderBy: { id: "desc" }, take });
    return NextResponse.json(rows);
  } catch (e) {
    return apiError(e);
  }
}
