import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { requireSuperAdmin } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { audit } from "@/lib/audit";
import { parseId } from "@/lib/user-admin";
import { parsePlanPatch } from "@/lib/plans";
import { planJson } from "@/lib/subscription";

// Edit a plan (name, description, months, price, active, order). Paid periods keep their
// own snapshot, so editing a plan never changes history. Plans are never deleted.
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const sa = await requireSuperAdmin();
    requireJson(req);
    const id = parseId((await params).id);
    const v = parsePlanPatch(await readJson(req));
    const plan = await sa.db.$transaction(async (tx) => {
      const before = await tx.subscriptionPlan.findUnique({ where: { id } });
      if (!before) throw httpError(404, "Plan not found");
      const { price, ...rest } = v;
      const after = await tx.subscriptionPlan.update({
        where: { id },
        data: { ...rest, ...(price !== undefined ? { price: price == null ? null : new Prisma.Decimal(price) } : {}) },
      });
      const b = planJson(before), a = planJson(after);
      const changed = Object.fromEntries(Object.keys(a).filter((k) => (b as any)[k] !== (a as any)[k]).map((k) => [k, { from: (b as any)[k], to: (a as any)[k] }]));
      await audit(tx, { pharmacyId: null, actor: sa, category: "PLATFORM", action: "PLAN_UPDATED", entity: "SubscriptionPlan", entityId: id, metadata: changed as Prisma.InputJsonValue, request: req });
      return after;
    });
    return NextResponse.json(planJson(plan));
  } catch (e) {
    return apiError(e);
  }
}
