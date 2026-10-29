import { NextResponse } from "next/server";
import { requireSuperAdmin } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { audit } from "@/lib/audit";
import { parseId } from "@/lib/user-admin";
import { PHARMACY_PUBLIC_SELECT, reasonFrom } from "@/lib/platform";
import { loadSubscriptionState, recordStatusEvent } from "@/lib/subscription";

// Suspend a pharmacy (reason required): every business API refuses its users from their next request; they can still sign in to see the Subscription and Support pages. No data is deleted.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const sa = await requireSuperAdmin();
    requireJson(req);
    const id = parseId((await params).id);
    const reason = reasonFrom(await readJson(req));
    const p = await sa.db.$transaction(async (tx) => {
      const cur = await tx.pharmacy.findUnique({ where: { id }, select: { status: true } });
      if (!cur) throw httpError(404, "Pharmacy not found");
      if (cur.status !== "ACTIVE") throw httpError(409, "This pharmacy is already suspended");
      const previous = (await loadSubscriptionState(tx, id)).status;
      const updated = await tx.pharmacy.update({ where: { id }, data: { status: "SUSPENDED", suspendedAt: new Date(), suspendReason: reason }, select: PHARMACY_PUBLIC_SELECT });
      await recordStatusEvent(tx, id, "SUSPENDED", previous, reason, sa);
      await audit(tx, { pharmacyId: id, actor: sa, category: "PLATFORM", action: "PHARMACY_SUSPENDED", entity: "Pharmacy", entityId: id, reason, request: req });
      return updated;
    });
    return NextResponse.json(p);
  } catch (e) {
    return apiError(e);
  }
}
