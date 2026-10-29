import { NextResponse } from "next/server";
import { requireSuperAdmin } from "@/lib/tenant";
import { apiError } from "@/lib/api-error";
import { loadAllSubscriptionStates } from "@/lib/subscription";

// Platform dashboard counts (no business data).
export async function GET() {
  try {
    const { db } = await requireSuperAdmin();
    const [pharmacies, pharmacyUsers, superAdmins, states] = await Promise.all([
      db.pharmacy.count(),
      db.user.count({ where: { pharmacyId: { not: null } } }),
      db.user.count({ where: { role: "SUPER_ADMIN" } }),
      loadAllSubscriptionStates(db),
    ]);
    const all = [...states.values()];
    const count = (s: string) => all.filter((x) => x.status === s).length;
    return NextResponse.json({
      pharmacies,
      // "active" / "suspended" = pharmacy account status (kept from M2)
      active: pharmacies - count("SUSPENDED"),
      suspended: count("SUSPENDED"),
      pharmacyUsers,
      superAdmins,
      subscriptions: {
        trial: count("TRIAL"),
        active: count("ACTIVE"),
        expired: count("EXPIRED"),
        suspended: count("SUSPENDED"),
        trialEndingIn7Days: all.filter((x) => x.status === "TRIAL" && x.daysLeft <= 7).length,
      },
    });
  } catch (e) {
    return apiError(e);
  }
}
