import { NextResponse } from "next/server";
import { requireSuperAdmin } from "@/lib/tenant";
import { apiError } from "@/lib/api-error";

// Platform audit log: security and platform events of all pharmacies. Business events
// (purchases, payments, stock...) are pharmacy data and are not shown here.
export async function GET(req: Request) {
  try {
    const { db } = await requireSuperAdmin();
    const { searchParams } = new URL(req.url);
    const take = Math.min(500, Math.max(1, Number(searchParams.get("take") ?? 200) || 200));
    const pharmacyId = searchParams.get("pharmacyId");
    const action = searchParams.get("action") || undefined;
    const rows = await db.auditLog.findMany({
      where: {
        category: { in: ["SECURITY", "PLATFORM"] },
        ...(pharmacyId ? { pharmacyId: pharmacyId === "platform" ? null : Number(pharmacyId) } : {}),
        ...(action ? { action } : {}),
      },
      orderBy: { id: "desc" },
      take,
      include: { pharmacy: { select: { code: true, name: true } } },
    });
    return NextResponse.json(rows);
  } catch (e) {
    return apiError(e);
  }
}
