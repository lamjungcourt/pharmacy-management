import { NextResponse } from "next/server";
import { db } from "@/lib/prisma";
import { loadCurrentUser } from "@/lib/tenant";
import { enforcementState, loadSubscriptionState, summarize } from "@/lib/subscription";

// Who am I: role, pharmacy, whether a password change is required, and the resolved
// permissions and subscription summary (used by the menu, banner and pages; every API
// still checks for itself).
export async function GET() {
  const user = await loadCurrentUser();
  if (!user) return NextResponse.json(null, { status: 401 });
  const pharmacy = user.pharmacyId ? await db.pharmacy.findUnique({ where: { id: user.pharmacyId }, select: { code: true, name: true, status: true } }) : null;
  // Subscription summary for the banner and dashboard card (own pharmacy only).
  const subscription = user.pharmacyId ? summarize(await loadSubscriptionState(db, user.pharmacyId)) : null;
  const enforcement = user.pharmacyId ? await enforcementState(db) : null;
  return NextResponse.json({
    id: user.id,
    name: user.name,
    username: user.username,
    role: user.role,
    pharmacyId: user.pharmacyId,
    pharmacy,
    mustChangePassword: user.mustChangePassword,
    permissions: user.permissions,
    subscription,
    enforcement,
  });
}
