import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError } from "@/lib/api-error";
import { forcePasswordChange, parseId } from "@/lib/user-admin";

// Make a user of the caller's own pharmacy choose a new password (sessions end now).
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireTenant({ admin: true, allowWhenExpired: true });
    const userId = parseId((await params).id);
    const user = await ctx.db.$transaction((tx) => forcePasswordChange(tx, ctx, userId, req));
    return NextResponse.json({ user });
  } catch (e) {
    return apiError(e);
  }
}
