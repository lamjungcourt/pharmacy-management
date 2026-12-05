import { NextResponse } from "next/server";
import { requireSuperAdmin } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { parseId, setUserActive } from "@/lib/user-admin";

// Activate / deactivate an account { isActive, reason }. Super Admins can never be
// deleted; you cannot deactivate yourself or the last active Super Admin.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const sa = await requireSuperAdmin();
    requireJson(req);
    const id = parseId((await params).id);
    const b = await readJson<{ isActive?: unknown; reason?: unknown }>(req);
    if (typeof b.isActive !== "boolean") throw httpError(400, "isActive (true/false) is required");
    const reason = typeof b.reason === "string" ? b.reason.trim().slice(0, 500) : "";
    if (!b.isActive && reason.length < 3) throw httpError(400, "A reason is required");
    return NextResponse.json({ user: await sa.db.$transaction((tx) => setUserActive(tx, sa, id, b.isActive as boolean, reason || null, req)) });
  } catch (e) {
    return apiError(e);
  }
}
