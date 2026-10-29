import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { db as rawDb } from "@/lib/prisma";
import { apiError } from "@/lib/api-error";
import { enforcementState, loadSubscriptionState, planJson, subscriptionHistory, summarize } from "@/lib/subscription";

// The signed-in pharmacy's OWN subscription. The only business-area route that stays
// open while EXPIRED or SUSPENDED (subscriptionExempt), and it only reads.
// Pharmacy Admin: status, full history and the plan list. Cashier: status only.
export async function GET() {
  try {
    const ctx = await requireTenant({ access: "read", subscriptionExempt: true });
    const state = await loadSubscriptionState(rawDb, ctx.pharmacyId);
    const base = { subscription: summarize(state), enforcement: await enforcementState(rawDb), role: ctx.role };
    if (ctx.role !== "PHARMACY_ADMIN") return NextResponse.json(base);
    const [history, plans] = await Promise.all([
      subscriptionHistory(rawDb, ctx.pharmacyId),
      rawDb.subscriptionPlan.findMany({ where: { isActive: true }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }] }),
    ]);
    return NextResponse.json({ ...base, history, plans: plans.map(planJson) });
  } catch (e) {
    return apiError(e);
  }
}
