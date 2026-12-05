// Sales invoice editing (RC3).
//
// Rules:
//  * Pharmacy Admin only, reason required, one transaction, fully audited.
//  * Refused for voided sales, sales with returns, and sales that customer payments have
//    already been applied to (same rule as void — those must be undone explicitly).
//  * Refused for sales recorded before RC3 (no VAT snapshot): void and re-bill instead,
//    so an old bill is never silently re-calculated with today's VAT rules.
//  * The invoice keeps its number and date. The bill as it was is stored permanently in
//    SaleRevision (append-only) before anything changes.
//  * Stock: the old lines are put back (ADJUSTMENT "Edit of INV…") and the new lines
//    taken out (SALE "INV… (edited)") — history is never deleted.
//  * Prices: lines already on the invoice keep the rate and VAT status they were sold at;
//    only newly added lines use the batch's current price (MRP ceiling applies to them).
//  * VAT: recalculated with the bill's OWN stored rate and mode.
//  * Money: the customer's balance changes by exactly the change in the unpaid part. If
//    the new total is below what was paid, the difference is recorded as refunded at the
//    counter; a walk-in bill must stay fully paid (send the new `paid` amount).
import type { Prisma } from "@prisma/client";
import { httpError } from "./api-error";
import { audit } from "./audit";
import { fromPaisa, toPaisa } from "./money";
import { getCustomerLedger } from "./customer-ledger";
import { lockCustomerRow, lockSaleRow, type Actor } from "./sales-money";
import { billOf, priceBillItems, saleItemRows, type BillItemInput } from "./sale-bill";
import { saleVatFields } from "./vat";

type Tx = Prisma.TransactionClient;

export type EditSaleInput = {
  items: BillItemInput[];
  discount: number;
  paid?: number | null;
  reason: string;
  request?: Request | null;
};

export async function editSale(tx: Tx, actor: Actor, saleId: number, input: EditSaleInput) {
  const pharmacyId = actor.pharmacyId;
  const head = await tx.sale.findFirst({ where: { id: saleId }, select: { customerId: true } });
  if (!head) throw httpError(404, "Sale not found");
  if (head.customerId != null) await lockCustomerRow(tx, head.customerId, pharmacyId);
  await lockSaleRow(tx, saleId, pharmacyId);
  const sale = await tx.sale.findUniqueOrThrow({ where: { id: saleId }, include: { items: true, returns: true, paymentAllocations: true } });

  if (sale.cancelled) throw httpError(409, "This sale was voided and cannot be edited");
  if (sale.returns.length) throw httpError(409, "This sale has returns — it can no longer be edited; record another return instead");
  if (sale.paymentAllocations.length) throw httpError(409, "Customer payments have been applied to this invoice — it can no longer be edited");
  if (sale.vatRate == null || sale.vatMode == null) {
    throw httpError(409, "This bill was recorded before RC3 and cannot be edited (its VAT would be recalculated) — void it and make a new bill instead");
  }
  if (!input.items?.length) throw httpError(400, "An invoice needs at least one item — void the sale instead of removing every item");
  if (input.items.length > 500) throw httpError(400, "Too many lines on one bill");

  const oldTotalP = toPaisa(sale.total);
  const oldPaidP = Math.min(toPaisa(sale.paid), oldTotalP);
  const oldUnpaidP = oldTotalP - oldPaidP;
  if (sale.customerId != null && oldUnpaidP > 0) {
    // Older payments (before allocations were stored) may have settled this invoice through FIFO.
    const ledger = await getCustomerLedger(tx, sale.customerId);
    const row = ledger.invoices.find((i) => i.saleId === sale.id);
    if (row && toPaisa(row.paidLater) > 0) throw httpError(409, "Customer payments have been applied to this invoice — it can no longer be edited");
  }

  const pharm = await tx.pharmacy.findUniqueOrThrow({ where: { id: pharmacyId }, select: { allowExpiredSales: true, enforceMrpCeiling: true, unclassifiedVatRule: true } });
  const settings = { ...pharm, vatApplies: sale.vatRate > 0 };
  const keepRates = new Map(sale.items.map((it) => [it.batchId, { sellingRate: it.sellingRate, purchaseRate: it.purchaseRate, vatExempt: it.vatExempt }]));
  // Price first with the old quantities counted as available (nothing moves until every check passed).
  const availableExtra = new Map<number, number>();
  for (const it of sale.items) availableExtra.set(it.batchId, (availableExtra.get(it.batchId) ?? 0) + it.quantity);
  const priced = await priceBillItems(tx, input.items, settings, { keepRates, availableExtra });
  const bill = billOf(priced, { discount: input.discount, vatRate: sale.vatRate, mode: sale.vatMode, applyVat: sale.vatRate > 0 });

  const newTotalP = bill.totalP;
  let newPaidP: number;
  if (input.paid != null) {
    newPaidP = toPaisa(input.paid);
    if (newPaidP > newTotalP) throw httpError(400, `Amount paid (${fromPaisa(newPaidP).toFixed(2)}) cannot be more than the new total (${fromPaisa(newTotalP).toFixed(2)})`);
  } else {
    newPaidP = Math.min(oldPaidP, newTotalP);
  }
  const newUnpaidP = newTotalP - newPaidP;
  if (sale.customerId == null && newUnpaidP > 0) {
    throw httpError(400, `A walk-in bill must be fully paid — the new total is Rs. ${fromPaisa(newTotalP).toFixed(2)}; enter the amount paid`);
  }
  const refundP = Math.max(0, oldPaidP - newPaidP);
  const collectedP = Math.max(0, newPaidP - oldPaidP);

  // ---- permanent copy of the bill as it was
  const revisionNo = sale.editCount + 1;
  await tx.saleRevision.create({
    data: {
      pharmacyId,
      saleId: sale.id,
      revisionNo,
      reason: input.reason,
      editedById: actor.id,
      snapshot: JSON.parse(JSON.stringify({
        invoiceNo: sale.invoiceNo, saleDate: sale.saleDate, customerId: sale.customerId,
        subtotal: sale.subtotal, discount: sale.discount, tax: sale.tax, total: sale.total, paid: sale.paid, change: sale.change,
        vatRate: sale.vatRate, vatMode: sale.vatMode, taxableAmount: sale.taxableAmount, exemptAmount: sale.exemptAmount,
        items: sale.items.map((i) => ({ medicineId: i.medicineId, batchId: i.batchId, quantity: i.quantity, sellingRate: i.sellingRate, amount: i.amount, discount: i.discount, vatAmount: i.vatAmount, vatExempt: i.vatExempt })),
      })),
    },
  });

  // ---- stock: old lines back, new lines out
  for (const it of sale.items) {
    const batch = await tx.medicineBatch.update({ where: { id: it.batchId }, data: { quantity: { increment: it.quantity } } });
    await tx.stockTransaction.create({
      data: {
        pharmacyId, medicineId: it.medicineId, batchId: it.batchId, type: "ADJUSTMENT", quantity: it.quantity, quantityIn: it.quantity,
        balanceAfter: batch.quantity, reference: `Edit of ${sale.invoiceNo} (old lines reversed)`, customerId: sale.customerId ?? undefined, saleId: sale.id, userId: actor.id,
      },
    });
  }
  for (const l of priced) {
    const batch = await tx.medicineBatch.update({ where: { id: l.batchId }, data: { quantity: { decrement: l.quantity } } });
    if (batch.quantity < 0) throw httpError(400, `Insufficient stock for ${l.medicineName}`);
    await tx.stockTransaction.create({
      data: {
        pharmacyId, medicineId: l.medicineId, batchId: l.batchId, type: "SALE", quantity: -l.quantity, quantityOut: l.quantity,
        balanceAfter: batch.quantity, reference: `${sale.invoiceNo} (edited)`, customerId: sale.customerId ?? undefined, saleId: sale.id, userId: actor.id,
      },
    });
  }

  // ---- customer balance: exactly the change in the unpaid part
  const dueDeltaP = newUnpaidP - oldUnpaidP;
  if (sale.customerId != null && dueDeltaP !== 0) {
    await tx.customer.update({ where: { id: sale.customerId }, data: { dueAmount: { increment: fromPaisa(dueDeltaP) } } });
    const c = await tx.customer.findUniqueOrThrow({ where: { id: sale.customerId }, select: { dueAmount: true } });
    const tidy = fromPaisa(toPaisa(c.dueAmount));
    if (tidy !== c.dueAmount) await tx.customer.update({ where: { id: sale.customerId }, data: { dueAmount: tidy } });
  }

  await tx.saleItem.deleteMany({ where: { saleId: sale.id } });
  const updated = await tx.sale.update({
    where: { id: sale.id },
    data: {
      ...saleVatFields(bill),
      paid: fromPaisa(newPaidP),
      change: newPaidP === oldPaidP ? sale.change : 0,
      editedAt: new Date(),
      editCount: revisionNo,
      items: { create: saleItemRows(pharmacyId, priced, bill).map(({ pharmacyId: _p, ...row }) => ({ ...row, pharmacyId })) },
    },
    include: { items: { include: { medicine: true, batch: true } }, cashier: { select: { id: true, name: true } }, customer: true },
  });

  await audit(tx, {
    pharmacyId, actor: { id: actor.id, username: actor.username, role: actor.role }, category: "BUSINESS", action: "SALE_EDITED", entity: "Sale", entityId: sale.id, reason: input.reason,
    metadata: {
      invoiceNo: sale.invoiceNo, revisionNo,
      before: { total: sale.total, tax: sale.tax, discount: sale.discount, paid: sale.paid, units: sale.items.reduce((s, i) => s + i.quantity, 0) },
      after: { total: fromPaisa(newTotalP), tax: fromPaisa(bill.vatP), discount: fromPaisa(bill.discountP), paid: fromPaisa(newPaidP), units: priced.reduce((s, l) => s + l.quantity, 0) },
      customerBalanceChange: fromPaisa(dueDeltaP), refundedAtCounter: fromPaisa(refundP), collectedAtCounter: fromPaisa(collectedP),
    },
    request: input.request ?? null,
  });
  return { sale: updated, revisionNo, refund: fromPaisa(refundP), collected: fromPaisa(collectedP), customerBalanceChange: fromPaisa(dueDeltaP) };
}
