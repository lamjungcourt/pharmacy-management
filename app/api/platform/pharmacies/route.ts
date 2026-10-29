import { NextResponse } from "next/server";
import { requireSuperAdmin } from "@/lib/tenant";
import { apiError, readJson, requireJson } from "@/lib/api-error";
import { audit } from "@/lib/audit";
import { createUserAccount } from "@/lib/user-admin";
import { nextPharmacyCode, parsePharmacyProfile, PHARMACY_PUBLIC_SELECT } from "@/lib/platform";
import { loadAllSubscriptionStates, startTrial, summarize } from "@/lib/subscription";

export async function GET() {
  try {
    const { db } = await requireSuperAdmin();
    const rows = await db.pharmacy.findMany({ select: { ...PHARMACY_PUBLIC_SELECT, _count: { select: { users: true } } }, orderBy: { id: "asc" } });
    const states = await loadAllSubscriptionStates(db);
    return NextResponse.json(rows.map(({ _count, ...p }) => ({ ...p, userCount: _count.users, subscription: summarize(states.get(p.id)!) })));
  } catch (e) {
    return apiError(e);
  }
}

// Create a pharmacy together with its first (protected) Pharmacy Admin and its 14-day
// trial (database clock), in one transaction. The admin must choose their own password at first sign-in.
export async function POST(req: Request) {
  try {
    const sa = await requireSuperAdmin();
    requireJson(req);
    const b = await readJson<Record<string, any>>(req);
    const prof = parsePharmacyProfile(b);
    const admin = b.admin ?? {};
    const result = await sa.db.$transaction(async (tx) => {
      const pharmacy = await tx.pharmacy.create({ data: { ...prof, code: await nextPharmacyCode(tx) }, select: PHARMACY_PUBLIC_SELECT });
      await audit(tx, { pharmacyId: pharmacy.id, actor: sa, category: "PLATFORM", action: "PHARMACY_CREATED", entity: "Pharmacy", entityId: pharmacy.id, metadata: { code: pharmacy.code, name: pharmacy.name }, request: req });
      await startTrial(tx, pharmacy.id, sa, req);
      const created = await createUserAccount(
        tx, sa,
        { pharmacyId: pharmacy.id, name: admin.name, username: admin.username, password: admin.password, role: "PHARMACY_ADMIN", isProtected: true },
        req
      );
      return { pharmacy, admin: created.user, temporaryPassword: created.temporaryPassword };
    });
    return NextResponse.json(result, { status: 201 });
  } catch (e) {
    return apiError(e);
  }
}
