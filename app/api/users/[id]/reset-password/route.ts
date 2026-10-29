import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, readJson, requireJson } from "@/lib/api-error";
import { parseId, resetUserPassword } from "@/lib/user-admin";

// Pharmacy Admin resets the password of a user in their own pharmacy. Returns the
// temporary password once (when none was given). The user must change it at next
// sign-in; all their sessions end now.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireTenant({ admin: true, allowWhenExpired: true });
    requireJson(req);
    const userId = parseId((await params).id);
    const b = await readJson<{ password?: string }>(req);
    const r = await ctx.db.$transaction((tx) => resetUserPassword(tx, ctx, userId, { password: b.password }, req));
    return NextResponse.json({ user: r.user, temporaryPassword: r.temporaryPassword });
  } catch (e) {
    return apiError(e);
  }
}
