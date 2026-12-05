import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { requireSuperAdmin } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { audit } from "@/lib/audit";
import { parseId } from "@/lib/user-admin";
import { parsePharmacyProfilePatch, PHARMACY_PUBLIC_SELECT } from "@/lib/platform";
import { loadSubscriptionState, subscriptionHistory, summarize } from "@/lib/subscription";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { db } = await requireSuperAdmin();
    const p = await db.pharmacy.findUnique({ where: { id: parseId((await params).id) }, select: PHARMACY_PUBLIC_SELECT });
    if (!p) throw httpError(404, "Pharmacy not found");
    const [state, history] = await Promise.all([loadSubscriptionState(db, p.id), subscriptionHistory(db, p.id)]);
    return NextResponse.json({ ...p, subscription: summarize(state), subscriptionHistory: history });
  } catch (e) {
    return apiError(e);
  }
}

// Edit pharmacy contact/profile details (code and status are not editable here).
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const sa = await requireSuperAdmin();
    requireJson(req);
    const id = parseId((await params).id);
    const patch = parsePharmacyProfilePatch(await readJson(req));
    const p = await sa.db.$transaction(async (tx) => {
      const before = await tx.pharmacy.findUnique({ where: { id }, select: PHARMACY_PUBLIC_SELECT });
      if (!before) throw httpError(404, "Pharmacy not found");
      const after = await tx.pharmacy.update({ where: { id }, data: patch, select: PHARMACY_PUBLIC_SELECT });
      const changed = Object.fromEntries(Object.keys(patch).filter((k) => (before as any)[k] !== (after as any)[k]).map((k) => [k, { from: (before as any)[k], to: (after as any)[k] }]));
      await audit(tx, { pharmacyId: id, actor: sa, category: "PLATFORM", action: "PHARMACY_UPDATED", entity: "Pharmacy", entityId: id, metadata: changed as Prisma.InputJsonValue, request: req });
      return after;
    });
    return NextResponse.json(p);
  } catch (e) {
    return apiError(e);
  }
}
