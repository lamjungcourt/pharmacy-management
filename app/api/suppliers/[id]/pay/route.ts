import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { parseAmount } from "@/lib/money";
import { recordSupplierPayment } from "@/lib/supplier-payments";

// DEPRECATED compatibility endpoint (old "Pay" button: { amount, note }). Records a
// CASH payment through the same ledger logic as POST /api/suppliers/[id]/payments.
// Remove once no client calls it.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireTenant({ perm: ["supplierPayments", "add"] });
    const db = session.db;
    requireJson(req);
    const supplierId = Number((await params).id);
    if (!Number.isInteger(supplierId) || supplierId <= 0) throw httpError(400, "Invalid supplier");
    const b = await readJson<{ amount?: unknown; note?: unknown; idempotencyKey?: unknown }>(req);
    const amount = parseAmount(b.amount, "amount");
    const result = await db.$transaction((tx) =>
      recordSupplierPayment(tx, {
        supplierId,
        amount,
        paidDate: new Date(),
        method: "CASH",
        notes: typeof b.note === "string" && b.note.trim() ? b.note.trim().slice(0, 500) : "Cash paid to supplier",
        idempotencyKey: typeof b.idempotencyKey === "string" && b.idempotencyKey.length >= 8 ? b.idempotencyKey.slice(0, 100) : null,
        userId: session.id,
      })
    );
    return NextResponse.json(result, { status: result.replayed ? 200 : 201 });
  } catch (e) {
    return apiError(e);
  }
}
