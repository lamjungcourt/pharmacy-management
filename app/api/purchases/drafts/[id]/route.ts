import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { deleteDraft, saveDraft } from "@/lib/purchase-drafts";

const idOf = async (params: Promise<{ id: string }>) => {
  const n = Number((await params).id);
  if (!Number.isInteger(n) || n <= 0) throw httpError(400, "Invalid draft");
  return n;
};
const actorOf = (s: { id: number; username: string; role: "PHARMACY_ADMIN" | "CASHIER" | "SUPER_ADMIN"; pharmacyId: number }) => ({ id: s.id, username: s.username, role: s.role, pharmacyId: s.pharmacyId });

// Resume / Edit Draft: the saved form, its version and status.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { db } = await requireTenant({ perm: ["purchases", "view"] });
    const draft = await db.purchaseDraft.findUnique({ where: { id: await idOf(params) } });
    if (!draft) throw httpError(404, "Draft not found");
    return NextResponse.json(draft);
  } catch (e) {
    return apiError(e);
  }
}

// Save Draft (later saves / autosave). Body: { data, version }.
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireTenant({ perm: ["purchases", "add"] });
    requireJson(req);
    const id = await idOf(params);
    const b = await readJson<{ data?: unknown; version?: unknown }>(req);
    const draft = await session.db.$transaction((tx) => saveDraft(tx, actorOf(session), id, b.data, Number(b.version)));
    return NextResponse.json(draft);
  } catch (e) {
    return apiError(e);
  }
}

// Delete Draft (soft delete, audited). Body (optional): { reason }.
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireTenant({ perm: ["purchases", "add"] });
    const id = await idOf(params);
    let reason: string | null = null;
    if ((req.headers.get("content-type") ?? "").includes("application/json")) {
      const b = await readJson<{ reason?: unknown }>(req).catch(() => ({} as { reason?: unknown }));
      reason = typeof b.reason === "string" && b.reason.trim() ? b.reason.trim().slice(0, 300) : null;
    }
    const draft = await session.db.$transaction((tx) => deleteDraft(tx, actorOf(session), id, reason, req));
    return NextResponse.json({ ok: true, id: draft.id, status: draft.status });
  } catch (e) {
    return apiError(e);
  }
}
