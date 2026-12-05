import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { getPharmacyProfile } from "@/lib/pharmacy-profile";
import { apiError, httpError } from "@/lib/api-error";
import { paymentInclude } from "@/lib/supplier-payments";
import { getSupplierLedger, summarizeBalance } from "@/lib/supplier-ledger";
import { toPaisa } from "@/lib/money";

// One supplier payment with its allocations — backs the printable payment receipt.
// `afterPayment` is the supplier balance immediately after this payment, read from
// the canonical ledger's running balance (so it always agrees with the ledger).
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { db, pharmacyId } = await requireTenant({ perm: ["supplierPayments", "view"] });
    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid payment");
    const payment = await db.supplierPayment.findUnique({
      where: { id },
      include: { ...paymentInclude, supplier: true },
    });
    if (!payment) throw httpError(404, "Payment not found");
    const ledger = await getSupplierLedger(db, payment.supplierId);
    const entry = ledger.entries.find((e) => e.type === "PAYMENT" && e.link.kind === "payment" && e.link.id === payment.id);
    const afterPayment = entry ? summarizeBalance(toPaisa(entry.balance)) : null;
    const current = summarizeBalance(toPaisa(ledger.closingBalance));
    // Audit history: what this payment had settled before any release (e.g. on void).
    const releasedAllocations = await db.supplierPaymentAllocation.findMany({
      where: { paymentId: payment.id, releasedAt: { not: null } },
      include: { purchase: { select: { id: true, invoiceNo: true } } },
      orderBy: { id: "asc" },
    });
    const settings = await getPharmacyProfile(db, pharmacyId);
    return NextResponse.json({ payment, afterPayment, current, releasedAllocations, settings });
  } catch (e) {
    return apiError(e);
  }
}
