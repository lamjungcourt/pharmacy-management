import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { finalizeDraft } from "@/lib/purchase-drafts";
import { purchaseResult } from "@/lib/purchase-create";

// Finalize Purchase: records the purchase from the draft (stock + supplier ledger) exactly
// once. Body (optional): { version } — refuse if the draft changed since it was shown.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireTenant({ perm: ["purchases", "add"] });
    requireJson(req);
    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid draft");
    const b = await readJson<{ version?: unknown }>(req).catch(() => ({} as { version?: unknown }));
    const version = b.version === undefined || b.version === null ? null : Number(b.version);
    const r = await session.db.$transaction(
      (tx) => finalizeDraft(tx, { id: session.id, username: session.username, role: session.role, pharmacyId: session.pharmacyId }, id, version, req),
      { timeout: 30_000 }
    );
    return NextResponse.json({ ...(await purchaseResult(session.db, r.purchaseId, r.replayed)), draftId: id }, { status: r.replayed ? 200 : 201 });
  } catch (e) {
    return apiError(e);
  }
}
