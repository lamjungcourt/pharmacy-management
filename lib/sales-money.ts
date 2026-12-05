// Money side of sales after the bill: returns (cash refund / credit), void (cancellation)
// and customer payments (FIFO allocation). Every function runs INSIDE a transaction and
// first row-locks what it changes (sale and/or customer), so two counters doing the same
// thing at the same moment are serialised and cannot over-return or double-pay.
//
// Approved business rules:
//  * A return is valued at the bill's net rate: qty x selling rate x (bill total / bill
//    subtotal) — i.e. the line's share of the bill discount and of the VAT — and never
//    more than was sold, counting all earlier returns of that line.
//  * Credit sale: the return first reduces what THAT invoice still owes (customer
//    balance); anything beyond that is refunded. Cash sale / walk-in: refunded in full.
//    Every refund is recorded on the return (amount + method) and audited.
//  * Void: an audited reversal (Pharmacy Admin, reason). Stock comes back, the unpaid
//    part leaves the customer's balance and the counter payment is recorded as refunded.
//    Refused when the sale already has returns or later customer payments applied to it
//    (those must be undone explicitly), and a second void is refused.
//  * Customer payment: never more than the customer owes (no silent advance); allocated
//    to the oldest dues first (opening balance, then invoices) and the allocation is
//    stored; receipt number, method and reference recorded; idempotent.
import type { PaymentMethod, Prisma } from "@prisma/client";
import { httpError } from "@/lib/api-error";
import { audit, type AuditActor } from "@/lib/audit";
import { fromPaisa, toPaisa } from "@/lib/money";
import { formatCustomerReceiptNo, formatReturnNo, nextDocNumber } from "@/lib/doc-sequence";
import { getCustomerLedger } from "@/lib/customer-ledger";
import { returnValueOfLine } from "@/lib/vat";

type Tx = Prisma.TransactionClient;
export type Actor = { id: number; username: string; role: "PHARMACY_ADMIN" | "CASHIER" | "SUPER_ADMIN"; pharmacyId: number };
const actorOf = (a: Actor): AuditActor => ({ id: a.id, username: a.username, role: a.role });

export async function lockSaleRow(tx: Tx, saleId: number, pharmacyId: number) {
  // NO KEY UPDATE: serialises returns/voids of this sale but does not block foreign-key
  // checks (e.g. a payment allocation row pointing at this sale) -> no deadlock.
  const rows = await tx.$queryRaw<{ id: number }[]>`SELECT "id" FROM "Sale" WHERE "id" = ${saleId} AND "pharmacyId" = ${pharmacyId} FOR NO KEY UPDATE`;
  if (rows.length === 0) throw httpError(404, "Sale not found");
}
export async function lockCustomerRow(tx: Tx, customerId: number, pharmacyId: number) {
  const rows = await tx.$queryRaw<{ id: number }[]>`SELECT "id" FROM "Customer" WHERE "id" = ${customerId} AND "pharmacyId" = ${pharmacyId} FOR UPDATE`;
  if (rows.length === 0) throw httpError(404, "Customer not found");
}

/** Keep the stored balance tidy to the paisa after an increment/decrement. */
async function tidyCustomerDue(tx: Tx, customerId: number) {
  const c = await tx.customer.findUniqueOrThrow({ where: { id: customerId }, select: { dueAmount: true } });
  const tidy = fromPaisa(toPaisa(c.dueAmount));
  if (tidy !== c.dueAmount) await tx.customer.update({ where: { id: customerId }, data: { dueAmount: tidy } });
}

/** Time of the customer's most recent ledger event (opening balance excluded). */
export function latestEventAt(ledger: { entries: { date: string; type: string }[] }): Date | null {
  let t = 0;
  for (const e of ledger.entries) if (e.type !== "OPENING") t = Math.max(t, Date.parse(e.date));
  return t ? new Date(t) : null;
}

// ------------------------------------------------------------------ returns
export type ReturnLineInput = { saleItemId: number; quantity: number };
export type RecordReturnInput = {
  invoiceNo: string;
  items: ReturnLineInput[];
  reason?: string | null;
  refundMethod?: PaymentMethod | null;
  idempotencyKey?: string | null;
  request?: Request | null;
};

export async function recordSaleReturn(tx: Tx, actor: Actor, input: RecordReturnInput) {
  const pharmacyId = actor.pharmacyId;
  const found = await tx.sale.findFirst({ where: { invoiceNo: input.invoiceNo }, select: { id: true, customerId: true } });
  if (!found) throw httpError(404, "Invoice not found");
  // Lock order everywhere: customer first, then sale (a sale's customer never changes).
  if (found.customerId != null) await lockCustomerRow(tx, found.customerId, pharmacyId);
  await lockSaleRow(tx, found.id, pharmacyId);

  if (input.idempotencyKey) {
    const replay = await tx.return.findFirst({ where: { idempotencyKey: input.idempotencyKey } });
    if (replay) {
      if (replay.saleId !== found.id) throw httpError(409, "This return key was already used for a different return");
      return { ret: replay, replayed: true };
    }
  }

  const sale = await tx.sale.findUniqueOrThrow({
    where: { id: found.id },
    include: { items: true, returns: { include: { items: true } } },
  });
  if (sale.cancelled) throw httpError(409, "This sale was voided — nothing can be returned");
  if (!input.items?.length) throw httpError(400, "Add at least one item to return");

  const subtotalP = toPaisa(sale.subtotal);
  const totalP = toPaisa(sale.total);
  const netOf = (saleItemId: number, qty: number) => {
    const it = sale.items.find((i) => i.id === saleItemId);
    return it && subtotalP > 0 ? Math.round((qty * toPaisa(it.sellingRate) * totalP) / subtotalP) : 0;
  };
  // Earlier returns: recorded ones by their stored value; older ones (saved before this
  // release at full price) re-valued at the net rate exactly as the customer ledger does.
  const returnedQty = new Map<number, number>();
  let returnedValueP = 0;
  for (const r of [...sale.returns].sort((x, y) => x.returnDate.getTime() - y.returnDate.getTime() || x.id - y.id)) {
    let v = 0;
    for (const it of r.items) {
      const item = sale.items.find((i) => i.id === it.saleItemId);
      const already = returnedQty.get(it.saleItemId) ?? 0;
      const allowed = item ? Math.max(0, Math.min(it.quantity, item.quantity - already)) : 0;
      returnedQty.set(it.saleItemId, already + allowed);
      if (!r.settled) v += netOf(it.saleItemId, allowed);
    }
    returnedValueP += r.settled ? toPaisa(r.totalAmount) : Math.min(v, Math.max(0, totalP - returnedValueP));
  }
  const seen = new Set<number>();
  const lines: { saleItemId: number; quantity: number; amountP: number; vatP: number; medicineId: number; batchId: number }[] = [];
  // RC3 sales carry a VAT snapshot: each line is refunded at exactly its own net value
  // (its share of the bill discount, plus its own VAT — exempt items carry none).
  const snapshot = sale.vatRate != null;
  const lineTotals = (it: (typeof sale.items)[number]) => {
    const netP = toPaisa(it.amount) - toPaisa(it.discount);
    const vatP = toPaisa(it.vatAmount ?? 0);
    return { quantity: it.quantity, totalP: sale.vatMode === "INCLUSIVE" ? netP : netP + vatP, vatP };
  };
  for (const raw of input.items) {
    const saleItemId = Number(raw.saleItemId);
    const qty = Number(raw.quantity);
    const item = sale.items.find((i) => i.id === saleItemId);
    if (!item) throw httpError(400, "That item is not on this invoice");
    if (seen.has(saleItemId)) throw httpError(400, "Each invoice line can appear only once in a return");
    seen.add(saleItemId);
    if (!Number.isInteger(qty) || qty <= 0) throw httpError(400, "Return quantity must be a whole number greater than zero");
    const left = item.quantity - (returnedQty.get(item.id) ?? 0);
    if (qty > left) {
      throw httpError(409, left > 0 ? `Only ${left} unit(s) of this line can still be returned (${item.quantity} sold, ${item.quantity - left} already returned)` : "Everything on this line was already returned");
    }
    let amountP: number;
    let vatP: number;
    if (snapshot) {
      ({ valueP: amountP, vatP } = returnValueOfLine(lineTotals(item), returnedQty.get(item.id) ?? 0, qty));
    } else {
      // Pre-RC3 sale: unchanged rule (bill net rate); VAT share in proportion (RC2 applied one VAT rate to every line).
      amountP = netOf(item.id, qty);
      vatP = totalP > 0 ? Math.round((amountP * toPaisa(sale.tax)) / totalP) : 0;
    }
    lines.push({ saleItemId, quantity: qty, amountP, vatP, medicineId: item.medicineId, batchId: item.batchId });
  }
  let valueP = lines.reduce((s, l) => s + l.amountP, 0);
  // Rounding guard: never return more value than the bill.
  if (returnedValueP + valueP > totalP) valueP = Math.max(0, totalP - returnedValueP);
  const returnVatP = Math.min(lines.reduce((s, l) => s + l.vatP, 0), valueP);
  // Keep the per-medicine VAT consistent with the (possibly capped) return VAT.
  let vatExcessP = lines.reduce((s, l) => s + l.vatP, 0) - returnVatP;
  for (let k = lines.length - 1; vatExcessP > 0 && k >= 0; k--) {
    const cut = Math.min(vatExcessP, lines[k].vatP);
    lines[k].vatP -= cut;
    vatExcessP -= cut;
  }

  // Credit first (credit sale), the rest refunded.
  let creditP = 0;
  if (sale.customerId != null) {
    // What this invoice REALLY still owes after payments, earlier returns and credit
    // adjustments (FIFO replay) — the same figure the ledger credits.
    const ledger = await getCustomerLedger(tx, sale.customerId);
    const debt = ledger.openDebts.find((d) => d.saleId === sale.id);
    creditP = Math.min(valueP, Math.max(0, debt ? toPaisa(debt.remaining) : 0));
  }
  const refundP = valueP - creditP;
  const refundMethod: PaymentMethod | null = refundP > 0 ? input.refundMethod ?? "CASH" : null;

  for (const l of lines) {
    const batch = await tx.medicineBatch.update({ where: { id: l.batchId }, data: { quantity: { increment: l.quantity } } });
    await tx.stockTransaction.create({
      data: {
        pharmacyId, medicineId: l.medicineId, batchId: l.batchId, type: "RETURN", quantity: l.quantity, quantityIn: l.quantity,
        balanceAfter: batch.quantity, reference: sale.invoiceNo, customerId: sale.customerId ?? undefined, saleId: sale.id, userId: actor.id,
      },
    });
  }
  if (creditP > 0 && sale.customerId != null) {
    await tx.customer.update({ where: { id: sale.customerId }, data: { dueAmount: { decrement: fromPaisa(creditP) } } });
    await tidyCustomerDue(tx, sale.customerId);
  }
  // Spread the (possibly capped) value over the lines for the line amounts.
  const sumLinesP = lines.reduce((s, l) => s + l.amountP, 0);
  if (sumLinesP !== valueP && lines.length) lines[lines.length - 1].amountP -= sumLinesP - valueP;

  const returnNo = formatReturnNo(await nextDocNumber(tx, pharmacyId, "RET"));
  const ret = await tx.return.create({
    data: {
      pharmacyId, saleId: sale.id, reason: input.reason || null, returnNo, settled: true,
      totalAmount: fromPaisa(valueP), creditAmount: fromPaisa(creditP), refundAmount: fromPaisa(refundP), refundMethod, vatAmount: fromPaisa(returnVatP),
      createdById: actor.id, idempotencyKey: input.idempotencyKey ?? null,
      items: { create: lines.map((l) => ({ pharmacyId, saleItemId: l.saleItemId, quantity: l.quantity, amount: fromPaisa(Math.max(0, l.amountP)), vatAmount: fromPaisa(l.vatP) })) },
    },
  });
  await audit(tx, {
    pharmacyId, actor: actorOf(actor), category: "BUSINESS", action: "SALE_RETURN", entity: "Sale", entityId: sale.id, reason: input.reason || null,
    metadata: { returnId: ret.id, returnNo, invoiceNo: sale.invoiceNo, value: fromPaisa(valueP), vat: fromPaisa(returnVatP), credit: fromPaisa(creditP), refund: fromPaisa(refundP), refundMethod, lines: lines.map((l) => ({ saleItemId: l.saleItemId, quantity: l.quantity })) },
    request: input.request ?? null,
  });
  return { ret, replayed: false };
}

// ------------------------------------------------------------------ void
export async function voidSale(tx: Tx, actor: Actor, saleId: number, reason: string, request?: Request | null) {
  const pharmacyId = actor.pharmacyId;
  const head = await tx.sale.findFirst({ where: { id: saleId }, select: { customerId: true } });
  if (!head) throw httpError(404, "Sale not found");
  if (head.customerId != null) await lockCustomerRow(tx, head.customerId, pharmacyId);
  await lockSaleRow(tx, saleId, pharmacyId);
  const sale = await tx.sale.findUniqueOrThrow({ where: { id: saleId }, include: { items: true, returns: true, paymentAllocations: true } });
  if (sale.cancelled) throw httpError(409, "This sale is already voided");
  if (sale.returns.length) throw httpError(409, "This sale has returns — return the remaining items instead of voiding it");
  if (sale.paymentAllocations.length) throw httpError(409, "Customer payments have been applied to this invoice — it can no longer be voided; record a return instead");

  const totalP = toPaisa(sale.total);
  const paidP = Math.min(toPaisa(sale.paid), totalP);
  let creditP = totalP - paidP;
  if (sale.customerId != null) {
    if (creditP > 0) {
      // Older payments (before allocations were stored) may have settled this invoice
      // through FIFO; refuse rather than guess.
      const ledger = await getCustomerLedger(tx, sale.customerId);
      const row = ledger.invoices.find((i) => i.saleId === sale.id);
      if (row && toPaisa(row.paidLater) > 0) throw httpError(409, "Customer payments have been applied to this invoice — it can no longer be voided; record a return instead");
      creditP = row ? toPaisa(row.outstanding) : creditP;
    }
  }
  for (const it of sale.items) {
    const batch = await tx.medicineBatch.update({ where: { id: it.batchId }, data: { quantity: { increment: it.quantity } } });
    await tx.stockTransaction.create({
      data: {
        pharmacyId, medicineId: it.medicineId, batchId: it.batchId, type: "ADJUSTMENT", quantity: it.quantity, quantityIn: it.quantity,
        balanceAfter: batch.quantity, reference: `Void of ${sale.invoiceNo}`, customerId: sale.customerId ?? undefined, saleId: sale.id, userId: actor.id,
      },
    });
  }
  if (sale.customerId != null && creditP > 0) {
    await tx.customer.update({ where: { id: sale.customerId }, data: { dueAmount: { decrement: fromPaisa(creditP) } } });
    await tidyCustomerDue(tx, sale.customerId);
  }
  const updated = await tx.sale.update({
    where: { id: sale.id },
    data: { cancelled: true, cancelledAt: new Date(), cancelledById: actor.id, cancelReason: reason, voidRefund: fromPaisa(paidP) },
  });
  await audit(tx, {
    pharmacyId, actor: actorOf(actor), category: "BUSINESS", action: "SALE_VOIDED", entity: "Sale", entityId: sale.id, reason,
    metadata: { invoiceNo: sale.invoiceNo, total: sale.total, refundedAtCounter: fromPaisa(paidP), customerBalanceReduced: fromPaisa(creditP), units: sale.items.reduce((s, i) => s + i.quantity, 0) },
    request: request ?? null,
  });
  return updated;
}

// ------------------------------------------------------------------ customer payments
export type RecordCustomerPaymentInput = {
  customerId: number;
  amount: number;
  method: PaymentMethod;
  reference?: string | null;
  note?: string | null;
  paidDate?: Date;
  idempotencyKey?: string | null;
  request?: Request | null;
};

export async function recordCustomerPayment(tx: Tx, actor: Actor, input: RecordCustomerPaymentInput) {
  const pharmacyId = actor.pharmacyId;
  await lockCustomerRow(tx, input.customerId, pharmacyId);
  if (input.idempotencyKey) {
    const replay = await tx.customerPayment.findFirst({ where: { idempotencyKey: input.idempotencyKey }, include: { allocations: true } });
    if (replay) {
      if (replay.customerId !== input.customerId || toPaisa(replay.amount) !== toPaisa(input.amount)) {
        throw httpError(409, "This payment key was already used for a different payment");
      }
      return { payment: replay, replayed: true };
    }
  }
  const amountP = toPaisa(input.amount);
  if (amountP <= 0) throw httpError(400, "Enter a payment amount greater than zero");
  if (input.method !== "CASH" && !input.reference?.trim()) throw httpError(400, "Enter the bank / card / wallet reference for this payment");
  const ledger = await getCustomerLedger(tx, input.customerId);
  // A payment dated before the customer's latest transaction would be replayed in a
  // different order than it was allocated: refuse it (keeps ledger == stored balance).
  if (input.paidDate) {
    const latest = latestEventAt(ledger);
    if (latest && input.paidDate < latest) throw httpError(409, `The payment date cannot be earlier than the customer's last transaction (${latest.toISOString().slice(0, 10)})`);
  }
  const owedP = Math.max(0, toPaisa(ledger.currentBalance));
  if (owedP === 0) throw httpError(409, "This customer owes nothing — no payment is due");
  if (amountP > owedP) throw httpError(409, `The payment (Rs. ${fromPaisa(amountP).toFixed(2)}) is more than the customer owes (Rs. ${fromPaisa(owedP).toFixed(2)})`);

  // FIFO over what is still owed (opening balance first, then the oldest invoices).
  let left = amountP;
  const allocations: { saleId: number | null; amountP: number }[] = [];
  for (const d of ledger.openDebts) {
    if (left <= 0) break;
    const take = Math.min(left, toPaisa(d.remaining));
    if (take <= 0) continue;
    if (d.kind === "ADJUSTMENT_DEBIT") { left -= take; continue; } // settles a debit adjustment (no invoice)
    allocations.push({ saleId: d.saleId, amountP: take });
    left -= take;
  }

  const paymentNo = formatCustomerReceiptNo(await nextDocNumber(tx, pharmacyId, "CPR"));
  const payment = await tx.customerPayment.create({
    data: {
      pharmacyId, customerId: input.customerId, amount: fromPaisa(amountP), paidDate: input.paidDate ?? new Date(),
      note: input.note || null, paymentNo, method: input.method, reference: input.reference?.trim() || null,
      idempotencyKey: input.idempotencyKey ?? null, createdById: actor.id,
      allocations: { create: allocations.map((a) => ({ pharmacyId, saleId: a.saleId, amount: fromPaisa(a.amountP) })) },
    },
    include: { allocations: { include: { sale: { select: { invoiceNo: true } } } } },
  });
  await tx.customer.update({ where: { id: input.customerId }, data: { dueAmount: { decrement: fromPaisa(amountP) } } });
  await tidyCustomerDue(tx, input.customerId);
  await audit(tx, {
    pharmacyId, actor: actorOf(actor), category: "BUSINESS", action: "CUSTOMER_PAYMENT", entity: "Customer", entityId: input.customerId,
    metadata: { paymentId: payment.id, paymentNo, amount: fromPaisa(amountP), method: input.method, reference: input.reference ?? null, allocations: allocations.map((a) => ({ saleId: a.saleId, amount: fromPaisa(a.amountP) })) },
    request: input.request ?? null,
  });
  return { payment, replayed: false };
}
