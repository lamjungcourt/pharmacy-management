import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { requireSuperAdmin } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { audit } from "@/lib/audit";
import { parsePlan } from "@/lib/plans";
import { planJson } from "@/lib/subscription";

export async function GET() {
  try {
    const { db } = await requireSuperAdmin();
    const plans = await db.subscriptionPlan.findMany({ orderBy: [{ sortOrder: "asc" }, { id: "asc" }] });
    return NextResponse.json(plans.map(planJson));
  } catch (e) {
    return apiError(e);
  }
}

export async function POST(req: Request) {
  try {
    const sa = await requireSuperAdmin();
    requireJson(req);
    const v = parsePlan(await readJson(req));
    const plan = await sa.db.$transaction(async (tx) => {
      if (await tx.subscriptionPlan.findUnique({ where: { code: v.code } })) throw httpError(409, "A plan with this code already exists");
      const p = await tx.subscriptionPlan.create({
        data: { code: v.code, name: v.name, description: v.description, months: v.months, price: v.price == null ? null : new Prisma.Decimal(v.price), isActive: v.isActive ?? true, sortOrder: v.sortOrder ?? 0 },
      });
      await audit(tx, { pharmacyId: null, actor: sa, category: "PLATFORM", action: "PLAN_CREATED", entity: "SubscriptionPlan", entityId: p.id, metadata: planJson(p), request: req });
      return p;
    });
    return NextResponse.json(planJson(plan), { status: 201 });
  } catch (e) {
    return apiError(e);
  }
}
