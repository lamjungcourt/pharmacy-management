import { NextResponse } from "next/server";
import { db } from "@/lib/prisma";
import { loadCurrentUser } from "@/lib/tenant";
import { clearSessionCookie } from "@/lib/session-cookie";
import { audit } from "@/lib/audit";

export async function POST(req: Request) {
  const user = await loadCurrentUser().catch(() => null);
  if (user) {
    await audit(db, { pharmacyId: user.pharmacyId, actor: user, category: "SECURITY", action: "LOGOUT", entity: "User", entityId: user.id, request: req }).catch(() => {});
  }
  const res = NextResponse.json({ ok: true });
  clearSessionCookie(res);
  return res;
}
