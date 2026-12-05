// Recording and voiding supplier payments. Every function here expects to run
// inside a transaction (pass the transaction client) and takes the supplier lock.
import type { Prisma, SupplierPaymentMethod, SupplierPaymentSource } from "@prisma/client";
import { httpError } from "./api-error";
import { fromPaisa, toPaisa } from "./money";
import { formatDocNo, lockSupplier, rebalanceSupplier, releasePaymentAllocations } from "./supplier-ledger";
import { nextDocNumber } from "./doc-sequence";

type Tx = Prisma.TransactionClient;

export type RecordPaymentInput = {
  supplierId: number;
  amount: number;
  paidDate: Date;
  method: SupplierPaymentMethod | null;
  reference?: string | null;
  notes?: string | null;
  /** PURCHASE_UPFRONT only: the purchase this payment was recorded with (informational —
   * allocation is always FIFO, oldest dues first). */
  purchaseId?: number | null;
  idempotencyKey?: string | null;
  userId: number;
  source?: SupplierPaymentSource;
};

const paymentInclude = {
  // Active allocations only; released ones are history (see the receipt route).
  allocations: { where: { releasedAt: null }, include: { purchase: { select: { id: true, invoiceNo: true, purchaseDate: true } } } },
  createdBy: { select: { id: true, name: true } },
  voidedBy: { select: { id: true, name: true } },
} satisfies Prisma.SupplierPaymentInclude;

export async function recordSupplierPayment(tx: Tx, input: RecordPaymentInput) {
  await lockSupplier(tx, input.supplierId);
  const { pharmacyId } = await tx.supplier.findUniqueOrThrow({ where: { id: input.supplierId }, select: { pharmacyId: true } });

  if (input.idempotencyKey) {
    const existing = await tx.supplierPayment.findFirst({ where: { pharmacyId, idempotencyKey: input.idempotencyKey }, include: paymentInclude });
    if (existing) {
      if (existing.supplierId !== input.supplierId || toPaisa(existing.amount) !== toPaisa(input.amount)) {
        throw httpError(409, "This payment key was already used for a different payment");
      }
      const supplier = await tx.supplier.findUniqueOrThrow({ where: { id: input.supplierId } });
      return { payment: existing, replayed: true, ...paymentOutcome(existing, supplier.dueAmount) };
    }
  }

  if (input.purchaseId != null && input.source !== "PURCHASE_UPFRONT") {
    throw httpError(400, "Payments are applied automatically to the oldest dues first (FIFO)");
  }
  if (input.purchaseId != null) {
    const p = await tx.purchase.findUnique({ where: { id: input.purchaseId }, select: { supplierId: true, status: true } });
    if (!p || p.supplierId !== input.supplierId) throw httpError(400, "That purchase does not belong to this supplier");
    if (p.status === "CANCELLED") throw httpError(400, "That purchase was voided");
  }

  // Receipt number from this pharmacy's own SPR series (never reused).
  const paymentNo = formatDocNo("SPR", await nextDocNumber(tx, pharmacyId, "SPR"));
  const created = await tx.supplierPayment.create({
    data: {
      pharmacyId,
      paymentNo,
      supplierId: input.supplierId,
      amount: input.amount,
      paidDate: input.paidDate,
      method: input.method,
      reference: input.reference ?? null,
      notes: input.notes ?? null,
      purchaseId: input.purchaseId ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      createdById: input.userId,
      source: input.source ?? "MANUAL",
    },
  });
  const balance = await rebalanceSupplier(tx, input.supplierId);
  const payment = await tx.supplierPayment.findUniqueOrThrow({ where: { id: created.id }, include: paymentInclude });
  return { payment, replayed: false, ...paymentOutcome(payment, balance.balance) };
}

function paymentOutcome(payment: { amount: number; allocations: { amount: number }[] }, balance: number) {
  const appliedP = payment.allocations.reduce((s, a) => s + toPaisa(a.amount), 0);
  return {
    appliedToDues: fromPaisa(appliedP),
    // Part of this payment not needed for current dues = supplier advance created.
    advanceFromThisPayment: fromPaisa(toPaisa(payment.amount) - appliedP),
    balance,
    payable: Math.max(0, balance),
    advance: Math.max(0, -balance),
  };
}

export async function voidSupplierPayment(tx: Tx, input: { paymentId: number; reason: string; userId: number }) {
  const found = await tx.supplierPayment.findUnique({ where: { id: input.paymentId }, select: { supplierId: true } });
  if (!found) throw httpError(404, "Payment not found");
  await lockSupplier(tx, found.supplierId);
  const payment = await tx.supplierPayment.findUniqueOrThrow({ where: { id: input.paymentId } });
  if (payment.status === "VOIDED") throw httpError(409, "This payment is already voided");
  await tx.supplierPayment.update({
    where: { id: payment.id },
    data: { status: "VOIDED", voidedAt: new Date(), voidedById: input.userId, voidReason: input.reason },
  });
  await releasePaymentAllocations(tx, payment.id);
  const balance = await rebalanceSupplier(tx, payment.supplierId);
  const updated = await tx.supplierPayment.findUniqueOrThrow({ where: { id: payment.id }, include: paymentInclude });
  return { payment: updated, ...balance };
}

export { paymentInclude };
