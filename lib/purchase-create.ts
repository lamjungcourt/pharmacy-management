// One way to record a purchase, shared by the Purchases page and the Medicines page
// ("add medicine with stock"): Purchase -> PurchaseItem -> Batch stock ->
// StockTransaction -> up-front SupplierPayment -> FIFO allocations -> supplier balance.
import type { Prisma, PrismaClient } from "@prisma/client";
import { httpError } from "./api-error";
import { parseBusinessDate } from "./validation/common";
import type { purchaseCreateInput } from "./validation/purchase";
import { applyPurchaseStock, computePurchaseTotals } from "./purchase-service";
import { lockSupplier, purchaseRef, rebalanceSupplier } from "./supplier-ledger";
import { recordSupplierPayment } from "./supplier-payments";
import { fromPaisa, toPaisa } from "./money";
import { assertPurchaseDateOpen } from "./period-lock";
import type { z } from "zod";

type Tx = Prisma.TransactionClient;
export type PurchaseCreateInput = z.output<typeof purchaseCreateInput>;

/** Invoice-level discount / rounding from the request. */
export const termsOf = (b: { discountPercent?: number | null; discountAmount?: number | null; roundOff?: boolean; landedCharges?: number | null }) => ({
  discountPercent: b.discountPercent ?? null,
  discountAmount: b.discountAmount ?? null,
  roundOff: !!b.roundOff,
  landedCharges: b.landedCharges ?? 0,
});

/** Validate the money rules before any write. Returns the parsed dates and totals. */
export function checkPurchaseInput(b: PurchaseCreateInput) {
  const purchaseDate = parseBusinessDate(b.purchaseDate, "purchaseDate");
  const totals = computePurchaseTotals(b.items, termsOf(b));
  const total = totals.totalAmount;
  if (toPaisa(b.paidAmount) > toPaisa(total)) throw httpError(400, "Paid amount cannot be more than the purchase total");
  if (b.paymentType === "CASH" && toPaisa(b.paidAmount) !== toPaisa(total)) {
    throw httpError(400, "A cash purchase must be paid in full — choose Credit for an unpaid or part-paid purchase");
  }
  if (b.supplierId == null && toPaisa(b.paidAmount) !== toPaisa(total)) {
    throw httpError(400, "Select the supplier for a credit or part-paid purchase so the amount owed is tracked");
  }
  if (b.paidAmount > 0 && b.supplierId != null && !b.paymentMethod) {
    throw httpError(400, "paymentMethod is required when an amount is paid");
  }
  const paidDate = b.paidAmount > 0 ? parseBusinessDate(b.paidDate ?? b.purchaseDate, "paidDate") : null;
  return { purchaseDate, paidDate, totals };
}

/** Record the purchase inside an existing transaction. Call checkPurchaseInput first. */
export async function createPurchaseInTx(
  tx: Tx,
  userId: number,
  pharmacyId: number,
  b: PurchaseCreateInput,
  checked: ReturnType<typeof checkPurchaseInput>
): Promise<{ purchaseId: number; replayed: boolean }> {
  const { purchaseDate, paidDate, totals } = checked;
  const supplierId = b.supplierId;
  if (supplierId != null) {
    await lockSupplier(tx, supplierId);
    const supplier = await tx.supplier.findUnique({ where: { id: supplierId } });
    if (!supplier) throw httpError(404, "Supplier not found");
    if (!supplier.isActive) throw httpError(409, "This supplier is archived and cannot receive new purchases");
  }

  const replay = await tx.purchase.findFirst({ where: { pharmacyId, idempotencyKey: b.idempotencyKey } });
  if (replay) return { purchaseId: replay.id, replayed: true };
  // RC3.2 VAT period lock: nothing may be recorded (or back-dated) into a locked VAT period.
  // Every way of creating a purchase — Purchases page, draft finalisation, "add medicine with
  // stock" and imports — goes through this function.
  await assertPurchaseDateOpen(tx, pharmacyId, purchaseDate, "Recording a purchase");

  if (b.invoiceNo && supplierId != null) {
    const dup = await tx.purchase.findFirst({ where: { pharmacyId, supplierId, invoiceNo: b.invoiceNo } });
    if (dup) throw httpError(409, `Invoice ${b.invoiceNo} already recorded for this supplier`);
  }

  const { prepared } = await applyPurchaseStock(tx, b.items, supplierId, pharmacyId, termsOf(b));
  const purchase = await tx.purchase.create({
    data: {
      pharmacyId,
      supplierId,
      invoiceNo: b.invoiceNo,
      purchaseDate,
      subtotal: totals.subtotal,
      discountAmount: totals.discountAmount,
      invoiceDiscount: totals.invoiceDiscount,
      discountPercent: totals.discountPercent,
      roundOff: totals.roundOff,
      roundingAmount: totals.roundingAmount,
      vatAmount: totals.vatAmount,
      landedCharges: totals.landedCharges,
      totalAmount: totals.totalAmount,
      // With a supplier, paidAmount is maintained from allocations by the ledger.
      paidAmount: supplierId == null ? b.paidAmount : 0,
      paymentType: b.paymentType,
      paidDate,
      creditDueDate: b.paymentType === "CREDIT" && b.creditDueDate ? new Date(b.creditDueDate) : null,
      invoiceFileUrl: b.invoiceFileUrl,
      invoiceFileName: b.invoiceFileName,
      notes: b.notes,
      createdById: userId,
      idempotencyKey: b.idempotencyKey,
      items: { create: prepared.map(({ batchQuantityAfter, ...item }) => ({ ...item, pharmacyId })) },
    },
  });

  // One StockTransaction per line, fully attributed and carrying the batch balance.
  for (const line of prepared) {
    const qtyIn = line.quantity + line.freeQuantity;
    await tx.stockTransaction.create({
      data: {
        pharmacyId,
        medicineId: line.medicineId,
        batchId: line.batchId,
        type: "PURCHASE",
        quantity: qtyIn,
        quantityIn: qtyIn,
        balanceAfter: line.batchQuantityAfter,
        reference: purchaseRef(purchase),
        supplierId: supplierId ?? undefined,
        purchaseId: purchase.id,
        userId,
      },
    });
  }

  if (supplierId != null) {
    if (b.paidAmount > 0) {
      await recordSupplierPayment(tx, {
        supplierId,
        amount: b.paidAmount,
        paidDate: paidDate ?? purchaseDate,
        method: b.paymentMethod,
        reference: b.paymentReference,
        notes: `Paid at purchase ${purchaseRef(purchase)}`,
        purchaseId: purchase.id,
        userId,
        source: "PURCHASE_UPFRONT",
      });
    } else {
      await rebalanceSupplier(tx, supplierId);
    }
  }
  return { purchaseId: purchase.id, replayed: false };
}

/** The purchase as returned to the UI, including where the money went (strict FIFO). */
export async function purchaseResult(client: PrismaClient, purchaseId: number, replayed: boolean) {
  const purchase = await client.purchase.findUniqueOrThrow({
    where: { id: purchaseId },
    include: {
      items: { include: { medicine: true, batch: true } },
      supplier: true,
      allocations: {
        where: { releasedAt: null },
        include: { payment: { select: { id: true, paymentNo: true, source: true, method: true, paidDate: true } } },
      },
    },
  });
  const upfront = await client.supplierPayment.findFirst({
    where: { purchaseId: purchase.id, source: "PURCHASE_UPFRONT" },
    include: { allocations: { where: { releasedAt: null } } },
  });
  const sumP = (xs: { amount: number }[]) => xs.reduce((s, a) => s + toPaisa(a.amount), 0);
  const paidNowToThisP = upfront ? sumP(upfront.allocations.filter((a) => a.purchaseId === purchase.id)) : 0;
  const paidNowToOlderP = upfront ? sumP(upfront.allocations.filter((a) => a.purchaseId !== purchase.id)) : 0;
  const paidNowAdvanceP = upfront ? toPaisa(upfront.amount) - sumP(upfront.allocations) : 0;
  // Existing supplier advance (earlier payments) consumed by this purchase.
  const advanceAppliedP = sumP(purchase.allocations.filter((a) => a.paymentId != null && a.paymentId !== upfront?.id));
  return {
    ...purchase,
    replayed,
    upfrontPayment: upfront ? { id: upfront.id, paymentNo: upfront.paymentNo, amount: upfront.amount, method: upfront.method } : null,
    advanceApplied: replayed ? null : fromPaisa(advanceAppliedP),
    paidNowAppliedToThisPurchase: fromPaisa(paidNowToThisP),
    paidNowAppliedToOlderDues: fromPaisa(paidNowToOlderP),
    paidNowKeptAsAdvance: fromPaisa(paidNowAdvanceP),
    dueAmount: fromPaisa(Math.max(0, toPaisa(purchase.totalAmount) - toPaisa(purchase.paidAmount) - toPaisa(purchase.returnedAmount))),
    supplierBalance: purchase.supplier?.dueAmount ?? null,
  };
}
