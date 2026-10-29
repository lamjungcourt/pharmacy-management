import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { parseOrThrow } from "@/lib/validation/common";
import { voidInput } from "@/lib/validation/supplier";
import { voidSupplierPayment } from "@/lib/supplier-payments";

// Void (never delete) a supplier payment. The payment stays in the ledger with a
// reversing PAYMENT_VOID entry; the purchases it had settled are reopened and any
// other available supplier credit is re-applied FIFO.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireTenant({ admin: true });
    const db = session.db;
    requireJson(req);
    const paymentId = Number((await params).id);
    if (!Number.isInteger(paymentId) || paymentId <= 0) throw httpError(400, "Invalid payment");
    const { reason } = parseOrThrow(voidInput, await readJson(req));
    const result = await db.$transaction((tx) => voidSupplierPayment(tx, { paymentId, reason, userId: session.id }));
    return NextResponse.json(result);
  } catch (e) {
    return apiError(e);
  }
}
