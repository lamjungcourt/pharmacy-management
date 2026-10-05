import { NextResponse } from "next/server";
import { db } from "@/lib/prisma";

// Public (pre-login) endpoint — exposes nothing except whether the seeded "admin" account still has
// its default password. Used only to decide whether the login page's default-credentials hint should
// still be shown; once the admin has completed first-login setup, the hint disappears automatically.
export async function GET() {
  try {
    const admin = await db.user.findUnique({ where: { username: "admin" }, select: { mustChangePassword: true } });
    return NextResponse.json({ needsSetup: admin?.mustChangePassword ?? false });
  } catch {
    // Fail closed (don't show the hint) rather than leak an error to an unauthenticated caller.
    return NextResponse.json({ needsSetup: false });
  }
}
