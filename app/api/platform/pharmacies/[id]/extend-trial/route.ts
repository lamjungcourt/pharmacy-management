import { NextResponse } from "next/server";
import { requireSuperAdmin } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { parseId } from "@/lib/user-admin";
import { extendTrial, summarize } from "@/lib/subscription";

// Extend a pharmacy's trial (Super Admin only): 1–365 days and a reason. Running trial ->
// added to its end; expired -> counted from now; paid period running -> refused (409).
// The history row, the new end date and the audit entry are saved in one transaction.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const sa = await requireSuperAdmin();
    requireJson(req);
    const pharmacyId = parseId((await params).id);
    const b = await readJson<Record<string, unknown>>(req);
    const result = await sa.db.$transaction(async (tx) => {
      const p = await tx.pharmacy.findUnique({ where: { id: pharmacyId }, select: { id: true } });
      if (!p) throw httpError(404, "Pharmacy not found");
      return extendTrial(tx, { pharmacyId, days: b.days, reason: b.reason, actor: sa, source: "platform", request: req });
    });
    return NextResponse.json({ subscription: summarize(result.state) });
  } catch (e) {
    return apiError(e);
  }
}
