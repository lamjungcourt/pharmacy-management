import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { parseOrThrow } from "@/lib/validation/common";
import { purchaseAmendInput } from "@/lib/validation/purchase-amend";
import { executeAmendment, getAmendPreflight, previewAmendment, withAmendRetry, type AmendCtx } from "@/lib/purchase-amend";
import { requireReauth } from "@/lib/reauth";

// RC3.2 purchase invoice amendment (add / edit / remove medicine lines on an existing purchase).
//
//   GET  preflight: eligibility, blockers, current revision, lines, cash/advance/VAT-lock facts.
//   POST { dryRun: true,  revision, ... }                      -> impact preview + impactToken (nothing is written)
//   POST { dryRun: false, revision, impactToken, reason,
//          idempotencyKey, acknowledgements?, cash? ... }      -> executes, all or nothing
//
// Pharmacy Admin only (a cashier is refused whatever other purchase permissions they hold);
// writes need an active subscription. The older PUT /api/purchases/[id] is unchanged.

const purchaseIdFrom = (raw: string) => {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid purchase id");
  return id;
};

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireTenant({ admin: true, access: "read" });
    const id = purchaseIdFrom((await params).id);
    const ctx: AmendCtx = { pharmacyId: session.pharmacyId, actor: { id: session.id, username: session.username, role: session.role }, req: null, reauthenticated: false };
    const out = await session.db.$transaction((tx) => getAmendPreflight(tx, ctx, id));
    return NextResponse.json(out, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return apiError(e);
  }
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireTenant({ admin: true });
    const db = session.db;
    requireJson(req);
    const id = purchaseIdFrom((await params).id);
    const body = parseOrThrow(purchaseAmendInput, await readJson(req));
    const ctx: AmendCtx = { pharmacyId: session.pharmacyId, actor: { id: session.id, username: session.username, role: session.role }, req, reauthenticated: false };

    if (body.dryRun) {
      const out = await db.$transaction((tx) => previewAmendment(tx, ctx, id, body), { timeout: 30_000, maxWait: 10_000 });
      return NextResponse.json(out, { headers: { "Cache-Control": "no-store" } });
    }

    // Supplier-less (cash) purchase: exact cash confirmation + the admin's password, verified BEFORE
    // the transaction. The password is read, compared and dropped — it is not kept anywhere.
    const head = await db.purchase.findUnique({ where: { id }, select: { supplierId: true } });
    if (!head) throw httpError(404, "Purchase not found");
    if (head.supplierId == null) {
      if (!body.cash) throw httpError(400, "Confirm the exact cash difference and enter your password to amend a cash purchase", { code: "CASH_CONFIRMATION_REQUIRED" });
      await requireReauth(db, session, body.cash.password, req, "Cash purchase amendment");
      ctx.reauthenticated = true;
    } else if (body.cash) {
      throw httpError(400, "Cash confirmation applies only to purchases without a supplier", { code: "CASH_NOT_APPLICABLE" });
    }

    const out = await withAmendRetry(() => db.$transaction((tx) => executeAmendment(tx, ctx, id, body), { timeout: 30_000, maxWait: 10_000 }));
    return NextResponse.json({ ok: true, ...out }, { status: 200 });
  } catch (e) {
    return apiError(e);
  }
}
