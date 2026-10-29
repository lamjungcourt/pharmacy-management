import { NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { optionalText, parseBusinessDate, parseOrThrow } from "@/lib/validation/common";
import { parseAmount } from "@/lib/money";
import { recordCustomerPayment } from "@/lib/sales-money";

const input = z.object({
  amount: z.unknown().transform((v) => parseAmount(v, "amount")),
  method: z.union([z.enum(["CASH", "CARD", "BANK", "WALLET"]), z.undefined(), z.literal("")]).transform((v) => (v ? v : "CASH" as const)),
  reference: optionalText(100),
  note: optionalText(500),
  paidDate: z.unknown().optional(),
  idempotencyKey: z.union([z.string().trim().min(8).max(100), z.null(), z.undefined()]).transform((v) => v ?? null),
});

// Payment received from a customer: never more than the customer owes, allocated to
// the oldest dues first (stored), receipt number CPR-xxxxx, audited, idempotent.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireTenant({ perm: ["customers", "edit"] });
    requireJson(req);
    const customerId = Number((await params).id);
    if (!Number.isInteger(customerId) || customerId <= 0) throw httpError(400, "Invalid customer");
    const b = parseOrThrow(input, await readJson(req));
    const paidDate = b.paidDate ? parseBusinessDate(b.paidDate, "paidDate") : undefined;
    const out = await session.db.$transaction((tx) =>
      recordCustomerPayment(
        tx,
        { id: session.id, username: session.username, role: session.role, pharmacyId: session.pharmacyId },
        { customerId, amount: b.amount, method: b.method, reference: b.reference, note: b.note, paidDate, idempotencyKey: b.idempotencyKey, request: req }
      )
    );
    const customer = await session.db.customer.findUniqueOrThrow({ where: { id: customerId } });
    return NextResponse.json({ customer, payment: out.payment, replayed: out.replayed }, { status: out.replayed ? 200 : 201 });
  } catch (e) {
    return apiError(e);
  }
}
