import { NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { parseOrThrow } from "@/lib/validation/common";
import { voidSale } from "@/lib/sales-money";

const input = z.object({
  reason: z.string({ required_error: "A reason is required" }).trim().min(3, "Give a reason (at least 3 characters)").max(500),
});

// Void (cancel) a sale: Pharmacy Admin only, reason required, audited reversal — stock
// comes back, the unpaid part leaves the customer's balance, the counter payment is
// recorded as refunded. The original sale and its history are kept (marked voided).
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireTenant({ admin: true });
    requireJson(req);
    const saleId = Number((await params).id);
    if (!Number.isInteger(saleId) || saleId <= 0) throw httpError(400, "Invalid sale");
    const b = parseOrThrow(input, await readJson(req));
    const sale = await session.db.$transaction((tx) =>
      voidSale(tx, { id: session.id, username: session.username, role: session.role, pharmacyId: session.pharmacyId }, saleId, b.reason, req)
    );
    return NextResponse.json({ ok: true, sale: { id: sale.id, invoiceNo: sale.invoiceNo, cancelled: sale.cancelled, cancelledAt: sale.cancelledAt, cancelReason: sale.cancelReason, voidRefund: sale.voidRefund } });
  } catch (e) {
    return apiError(e);
  }
}
