// Supplier ledger, FIFO allocation and balance caches — the single source of truth
// for "how much do we owe this supplier".
//
// Model
//   Debits  (increase what we owe):  opening balance, purchases (non-cancelled)
//   Credits (decrease what we owe):  supplier payments (ACTIVE), purchase returns
//   Balance = opening + purchases - payments - returns
//             > 0  payable to the supplier
//             < 0  supplier advance / credit (we paid more than we owe)
//
//   SupplierPaymentAllocation rows record which credit settled which debit. They are
//   maintained only by this module:
//     returns   a purchase return first reduces its OWN purchase (it is a reduction of
//               that purchase, not a payment); only its excess goes on FIFO;
//     payments  ALWAYS strictly FIFO — opening balance first, then the oldest open
//               purchase (by purchase date, then id). No payment can be aimed at a
//               particular purchase, including the amount paid while recording one.
//   Credit left after all dues are settled is the supplier advance; it is applied
//   automatically (FIFO) to the supplier's next purchases.
//   Allocation rows are never deleted: one that stops applying is RELEASED
//   (releasedAt/releaseReason) and kept as audit history. Only active rows count.
//
//   Purchase.paidAmount / Purchase.returnedAmount / Supplier.dueAmount are caches,
//   recomputed by rebalanceSupplier() inside the same transaction as every change.
//
// Every financial mutation for a supplier must run inside a transaction that first
// calls lockSupplier(), which serialises concurrent changes for that supplier.

import type { Prisma } from "@prisma/client";
import { httpError } from "./api-error";
import { fromPaisa, toPaisa } from "./money";

type Tx = Prisma.TransactionClient;

export function formatDocNo(prefix: "SPR" | "PRN" | "PUR", id: number): string {
  return `${prefix}-${String(id).padStart(6, "0")}`;
}

/** Display reference for a purchase: the supplier's invoice number, else PUR-000123. */
export function purchaseRef(p: { id: number; invoiceNo?: string | null }): string {
  return p.invoiceNo || formatDocNo("PUR", p.id);
}

/**
 * Row-lock the supplier for the rest of the transaction (SELECT ... FOR UPDATE).
 * The raw lock cannot be pharmacy-scoped, so the supplier is then read through `tx`:
 * with a pharmacy-scoped client another pharmacy's supplier is "not found" (and the
 * transaction rolls back, releasing the lock).
 */
export async function lockSupplier(tx: Tx, supplierId: number) {
  if (!Number.isInteger(supplierId) || supplierId <= 0) throw httpError(400, "Invalid supplier");
  const rows = await tx.$queryRaw<{ id: number }[]>`SELECT "id" FROM "Supplier" WHERE "id" = ${supplierId} FOR UPDATE`;
  if (!rows.length) throw httpError(404, "Supplier not found");
  const visible = await tx.supplier.findFirst({ where: { id: supplierId }, select: { id: true } });
  if (!visible) throw httpError(404, "Supplier not found");
}

// ---------------------------------------------------------------------------
// Pure FIFO planner (no database access — unit tested directly). Amounts in paisa.
// ---------------------------------------------------------------------------

export type FifoDebit = {
  /** null = the supplier's opening balance */
  purchaseId: number | null;
  date: Date;
  id: number;
  outstanding: number;
};

export type FifoCredit = {
  kind: "payment" | "return";
  id: number;
  date: Date;
  available: number;
  /** Returns only: the purchase this return reduces first. Ignored for payments (always FIFO). */
  targetPurchaseId: number | null;
};

export type FifoAllocation = {
  kind: "payment" | "return";
  creditId: number;
  purchaseId: number | null;
  amount: number;
};

function debitOrder(a: FifoDebit, b: FifoDebit) {
  if (a.purchaseId === null && b.purchaseId !== null) return -1;
  if (b.purchaseId === null && a.purchaseId !== null) return 1;
  return a.date.getTime() - b.date.getTime() || a.id - b.id;
}

function creditOrder(a: FifoCredit, b: FifoCredit) {
  const kindRank = (c: FifoCredit) => (c.kind === "return" ? 0 : 1);
  return a.date.getTime() - b.date.getTime() || kindRank(a) - kindRank(b) || a.id - b.id;
}

export function planAllocations(debits: FifoDebit[], credits: FifoCredit[]): FifoAllocation[] {
  const ds = debits.filter((d) => d.outstanding > 0).map((d) => ({ ...d })).sort(debitOrder);
  const cs = credits.filter((c) => c.available > 0).map((c) => ({ ...c })).sort(creditOrder);
  const merged = new Map<string, FifoAllocation>();

  const take = (c: FifoCredit, d: FifoDebit) => {
    const amount = Math.min(c.available, d.outstanding);
    if (amount <= 0) return;
    c.available -= amount;
    d.outstanding -= amount;
    const key = `${c.kind}:${c.id}:${d.purchaseId ?? "opening"}`;
    const prev = merged.get(key);
    if (prev) prev.amount += amount;
    else merged.set(key, { kind: c.kind, creditId: c.id, purchaseId: d.purchaseId, amount });
  };

  // Pass 1: a purchase return reduces its own purchase first. Payments are never
  // targeted — even if a target is passed in, it is ignored here.
  for (const c of cs) {
    if (c.kind !== "return" || c.targetPurchaseId == null) continue;
    const d = ds.find((x) => x.purchaseId === c.targetPurchaseId);
    if (d) take(c, d);
  }
  // Pass 2: strict FIFO for everything else — opening balance, then oldest purchase.
  for (const c of cs) {
    for (const d of ds) {
      if (c.available <= 0) break;
      take(c, d);
    }
  }
  return [...merged.values()];
}

// ---------------------------------------------------------------------------
// Supplier state (loaded from the database)
// ---------------------------------------------------------------------------

export async function loadSupplierState(tx: Tx, supplierId: number) {
  const supplier = await tx.supplier.findUnique({
    where: { id: supplierId },
    select: { id: true, pharmacyId: true, openingBalance: true, dueAmount: true, isActive: true, name: true },
  });
  if (!supplier) throw httpError(404, "Supplier not found");
  const [purchases, payments, returns, allocations] = await Promise.all([
    tx.purchase.findMany({
      where: { supplierId },
      select: { id: true, purchaseDate: true, totalAmount: true, status: true, paidAmount: true, returnedAmount: true },
    }),
    tx.supplierPayment.findMany({
      where: { supplierId },
      select: { id: true, amount: true, paidDate: true, status: true, purchaseId: true },
    }),
    tx.purchaseReturn.findMany({
      where: { supplierId },
      select: { id: true, totalAmount: true, returnDate: true, purchaseId: true },
    }),
    // Active allocations only — released rows are audit history.
    tx.supplierPaymentAllocation.findMany({
      where: { supplierId, releasedAt: null },
      select: { id: true, amount: true, paymentId: true, purchaseReturnId: true, purchaseId: true },
    }),
  ]);
  return { supplier, purchases, payments, returns, allocations };
}

export type SupplierState = Awaited<ReturnType<typeof loadSupplierState>>;

/** Ledger balance in paisa: opening + non-cancelled purchases - active payments - returns. */
export function balancePaisa(state: SupplierState): number {
  let b = toPaisa(state.supplier.openingBalance);
  for (const p of state.purchases) if (p.status !== "CANCELLED") b += toPaisa(p.totalAmount);
  for (const pay of state.payments) if (pay.status === "ACTIVE") b -= toPaisa(pay.amount);
  for (const r of state.returns) b -= toPaisa(r.totalAmount);
  return b;
}

/** Per-debit and per-credit allocated totals (paisa). */
export function allocationTotals(state: SupplierState) {
  const byPurchase = new Map<number, { paid: number; returned: number }>();
  let opening = 0;
  const byPayment = new Map<number, number>();
  const byReturn = new Map<number, number>();
  for (const a of state.allocations) {
    const amt = toPaisa(a.amount);
    if (a.purchaseId == null) opening += amt;
    else {
      const row = byPurchase.get(a.purchaseId) ?? { paid: 0, returned: 0 };
      if (a.paymentId != null) row.paid += amt;
      else row.returned += amt;
      byPurchase.set(a.purchaseId, row);
    }
    if (a.paymentId != null) byPayment.set(a.paymentId, (byPayment.get(a.paymentId) ?? 0) + amt);
    if (a.purchaseReturnId != null) byReturn.set(a.purchaseReturnId, (byReturn.get(a.purchaseReturnId) ?? 0) + amt);
  }
  return { byPurchase, opening, byPayment, byReturn };
}

// ---------------------------------------------------------------------------
// Mutating helpers — call only inside a transaction that holds lockSupplier().
// ---------------------------------------------------------------------------

export type ReleaseReason = "PAYMENT_VOID" | "PURCHASE_VOID" | "RETURN_PRIORITY" | "RECONCILE_REBUILD" | "BACKFILL_REBUILD";

/** Release (never delete) every active allocation matching `where`. */
async function releaseWhere(tx: Tx, where: Prisma.SupplierPaymentAllocationWhereInput, reason: ReleaseReason) {
  await tx.supplierPaymentAllocation.updateMany({
    where: { ...where, releasedAt: null },
    data: { releasedAt: new Date(), releaseReason: reason },
  });
}

/** Release every active allocation that settles this purchase (purchase void). */
export async function releasePurchaseAllocations(tx: Tx, purchaseId: number) {
  await releaseWhere(tx, { purchaseId }, "PURCHASE_VOID");
}

/** Release every active allocation made by this payment (payment void). */
export async function releasePaymentAllocations(tx: Tx, paymentId: number) {
  await releaseWhere(tx, { paymentId }, "PAYMENT_VOID");
}

/**
 * Free up to `amountPaisa` of *payment* allocations on a purchase, newest first.
 * Used when a purchase return would otherwise over-settle its purchase: the return
 * credit takes priority on its own purchase and the freed payment money moves on
 * (FIFO to other purchases, else supplier advance).
 */
export async function releasePaymentAllocationsNewestFirst(tx: Tx, purchaseId: number, amountPaisa: number) {
  let remaining = amountPaisa;
  if (remaining <= 0) return;
  const allocs = await tx.supplierPaymentAllocation.findMany({
    where: { purchaseId, paymentId: { not: null }, releasedAt: null },
    orderBy: { id: "desc" },
  });
  for (const a of allocs) {
    if (remaining <= 0) break;
    const amt = toPaisa(a.amount);
    // Release the whole row (kept for audit); if only part is freed, the rest stays
    // applied as a new active row with the same payment and purchase.
    await tx.supplierPaymentAllocation.update({ where: { id: a.id }, data: { releasedAt: new Date(), releaseReason: "RETURN_PRIORITY" } });
    if (amt > remaining) {
      await tx.supplierPaymentAllocation.create({
        data: { pharmacyId: a.pharmacyId, supplierId: a.supplierId, paymentId: a.paymentId, purchaseId: a.purchaseId, amount: fromPaisa(amt - remaining) },
      });
      remaining = 0;
    } else {
      remaining -= amt;
    }
  }
}

export type BalanceSummary = {
  balance: number;
  payable: number;
  advance: number;
};

export function summarizeBalance(balancePaisaValue: number): BalanceSummary {
  return {
    balance: fromPaisa(balancePaisaValue),
    payable: fromPaisa(Math.max(0, balancePaisaValue)),
    advance: fromPaisa(Math.max(0, -balancePaisaValue)),
  };
}

/**
 * Bring a supplier's allocations and caches fully up to date:
 *   1. release allocations that can no longer stand (cancelled purchase / voided payment);
 *   2. refuse to continue if any debit or credit is over-allocated (integrity error —
 *      only `rebuild` from reconciliation may fix that);
 *   3. allocate every unallocated credit (returns to their own purchase, all else FIFO);
 *   4. recompute Purchase.paidAmount / returnedAmount and Supplier.dueAmount.
 *
 * `rebuild` releases all of the supplier's active allocations and re-plans from
 * scratch (reconciliation fix and backfill only); the released rows stay as history.
 */
export async function rebalanceSupplier(
  tx: Tx,
  supplierId: number,
  opts: { rebuild?: "RECONCILE_REBUILD" | "BACKFILL_REBUILD" } = {}
): Promise<BalanceSummary> {
  if (opts.rebuild) {
    await releaseWhere(tx, { supplierId }, opts.rebuild);
  } else {
    const cancelledIds = (await tx.purchase.findMany({ where: { supplierId, status: "CANCELLED" }, select: { id: true } })).map((p) => p.id);
    const voidedIds = (await tx.supplierPayment.findMany({ where: { supplierId, status: "VOIDED" }, select: { id: true } })).map((p) => p.id);
    if (cancelledIds.length) await releaseWhere(tx, { supplierId, purchaseId: { in: cancelledIds } }, "PURCHASE_VOID");
    if (voidedIds.length) await releaseWhere(tx, { supplierId, paymentId: { in: voidedIds } }, "PAYMENT_VOID");
  }

  let state = await loadSupplierState(tx, supplierId);
  const totals = allocationTotals(state);

  // Debits with what is still outstanding.
  const debits: FifoDebit[] = [];
  const openingPaisa = toPaisa(state.supplier.openingBalance);
  if (totals.opening > openingPaisa) throw httpError(500, `Supplier #${supplierId}: opening balance is over-allocated`);
  if (openingPaisa > 0) debits.push({ purchaseId: null, date: new Date(0), id: 0, outstanding: openingPaisa - totals.opening });
  for (const p of state.purchases) {
    if (p.status === "CANCELLED") continue;
    const t = totals.byPurchase.get(p.id) ?? { paid: 0, returned: 0 };
    const outstanding = toPaisa(p.totalAmount) - t.paid - t.returned;
    if (outstanding < 0) throw httpError(500, `Supplier #${supplierId}: purchase #${p.id} is over-allocated`);
    debits.push({ purchaseId: p.id, date: p.purchaseDate, id: p.id, outstanding });
  }

  // Credits with what is still unallocated.
  const credits: FifoCredit[] = [];
  for (const pay of state.payments) {
    if (pay.status !== "ACTIVE") continue;
    const available = toPaisa(pay.amount) - (totals.byPayment.get(pay.id) ?? 0);
    if (available < 0) throw httpError(500, `Supplier #${supplierId}: payment #${pay.id} is over-allocated`);
    // Payments are never targeted: strictly FIFO (SupplierPayment.purchaseId is informational).
    credits.push({ kind: "payment", id: pay.id, date: pay.paidDate, available, targetPurchaseId: null });
  }
  for (const r of state.returns) {
    const available = toPaisa(r.totalAmount) - (totals.byReturn.get(r.id) ?? 0);
    if (available < 0) throw httpError(500, `Supplier #${supplierId}: purchase return #${r.id} is over-allocated`);
    credits.push({ kind: "return", id: r.id, date: r.returnDate, available, targetPurchaseId: r.purchaseId });
  }

  const plan = planAllocations(debits, credits);
  if (plan.length) {
    await tx.supplierPaymentAllocation.createMany({
      data: plan.map((a) => ({
        pharmacyId: state.supplier.pharmacyId,
        supplierId,
        amount: fromPaisa(a.amount),
        paymentId: a.kind === "payment" ? a.creditId : null,
        purchaseReturnId: a.kind === "return" ? a.creditId : null,
        purchaseId: a.purchaseId,
      })),
    });
    state = await loadSupplierState(tx, supplierId);
  }

  // Recompute caches.
  const finalTotals = allocationTotals(state);
  for (const p of state.purchases) {
    const t = finalTotals.byPurchase.get(p.id) ?? { paid: 0, returned: 0 };
    const paid = fromPaisa(t.paid);
    const returned = fromPaisa(t.returned);
    if (toPaisa(p.paidAmount) !== t.paid || toPaisa(p.returnedAmount) !== t.returned) {
      await tx.purchase.update({ where: { id: p.id }, data: { paidAmount: paid, returnedAmount: returned } });
    }
  }
  const bal = balancePaisa(state);
  if (toPaisa(state.supplier.dueAmount) !== bal || state.supplier.dueAmount !== fromPaisa(bal)) {
    await tx.supplier.update({ where: { id: supplierId }, data: { dueAmount: fromPaisa(bal) } });
  }
  return summarizeBalance(bal);
}

// ---------------------------------------------------------------------------
// Read side: ledger and summary
// ---------------------------------------------------------------------------

export type LedgerEntryType = "OPENING" | "PURCHASE" | "PURCHASE_RETURN" | "PAYMENT" | "PURCHASE_VOID" | "PAYMENT_VOID";

export type LedgerEntry = {
  date: string;
  type: LedgerEntryType;
  reference: string;
  description: string;
  debit: number;
  credit: number;
  balance: number;
  link: { kind: "purchase" | "payment" | "purchaseReturn" | "supplier"; id: number };
  method?: string | null;
  transactionRef?: string | null;
  recordedBy?: string | null;
};

const TYPE_RANK: Record<LedgerEntryType, number> = {
  OPENING: 0,
  PURCHASE: 1,
  PURCHASE_RETURN: 2,
  PAYMENT: 3,
  PURCHASE_VOID: 4,
  PAYMENT_VOID: 5,
};

/** Parse "YYYY-MM-DD" range bounds the same way the rest of the app does. */
export function parseDateRange(from?: string | null, to?: string | null) {
  const valid = (s?: string | null) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);
  if (from && !valid(from)) throw httpError(400, "from must be a date (YYYY-MM-DD)");
  if (to && !valid(to)) throw httpError(400, "to must be a date (YYYY-MM-DD)");
  return {
    from: from ? new Date(from) : null,
    to: to ? new Date(to + "T23:59:59.999") : null,
  };
}

export async function getSupplierLedger(tx: Tx, supplierId: number, range: { from?: Date | null; to?: Date | null } = {}) {
  const supplier = await tx.supplier.findUnique({ where: { id: supplierId } });
  if (!supplier) throw httpError(404, "Supplier not found");
  const [purchases, payments, returns] = await Promise.all([
    tx.purchase.findMany({ where: { supplierId }, include: { createdBy: { select: { name: true } }, cancelledBy: { select: { name: true } } } }),
    tx.supplierPayment.findMany({ where: { supplierId }, include: { createdBy: { select: { name: true } }, voidedBy: { select: { name: true } } } }),
    tx.purchaseReturn.findMany({ where: { supplierId }, include: { createdBy: { select: { name: true } } } }),
  ]);

  type Raw = Omit<LedgerEntry, "balance" | "date" | "debit" | "credit"> & { at: Date; seq: number; debitP: number; creditP: number };
  const raw: Raw[] = [];
  if (supplier.openingBalance > 0) {
    raw.push({
      at: supplier.createdAt, seq: 0, type: "OPENING", reference: "Opening", description: "Opening balance",
      debitP: toPaisa(supplier.openingBalance), creditP: 0, link: { kind: "supplier", id: supplier.id },
    });
  }
  for (const p of purchases) {
    raw.push({
      at: p.purchaseDate, seq: p.id, type: "PURCHASE", reference: purchaseRef(p),
      description: p.status === "CANCELLED" ? "Purchase (later voided)" : "Purchase",
      debitP: toPaisa(p.totalAmount), creditP: 0, link: { kind: "purchase", id: p.id }, recordedBy: p.createdBy?.name ?? null,
    });
    if (p.status === "CANCELLED") {
      raw.push({
        at: p.cancelledAt ?? p.updatedAt, seq: p.id, type: "PURCHASE_VOID", reference: purchaseRef(p),
        description: `Purchase voided${p.cancelReason ? `: ${p.cancelReason}` : ""}`,
        debitP: 0, creditP: toPaisa(p.totalAmount), link: { kind: "purchase", id: p.id }, recordedBy: p.cancelledBy?.name ?? null,
      });
    }
  }
  for (const pay of payments) {
    const ref = pay.paymentNo ?? formatDocNo("SPR", pay.id);
    raw.push({
      at: pay.paidDate, seq: pay.id, type: "PAYMENT", reference: ref,
      description: pay.notes || (pay.source === "PURCHASE_UPFRONT" ? "Paid at purchase" : "Payment to supplier"),
      debitP: 0, creditP: toPaisa(pay.amount), link: { kind: "payment", id: pay.id },
      method: pay.method, transactionRef: pay.reference, recordedBy: pay.createdBy?.name ?? null,
    });
    if (pay.status === "VOIDED") {
      raw.push({
        at: pay.voidedAt ?? pay.paidDate, seq: pay.id, type: "PAYMENT_VOID", reference: ref,
        description: `Payment voided${pay.voidReason ? `: ${pay.voidReason}` : ""}`,
        debitP: toPaisa(pay.amount), creditP: 0, link: { kind: "payment", id: pay.id }, recordedBy: pay.voidedBy?.name ?? null,
      });
    }
  }
  for (const r of returns) {
    raw.push({
      at: r.returnDate, seq: r.id, type: "PURCHASE_RETURN", reference: r.returnNo ?? formatDocNo("PRN", r.id),
      description: r.reason ? `Purchase return: ${r.reason}` : "Purchase return",
      debitP: 0, creditP: toPaisa(r.totalAmount), link: { kind: "purchaseReturn", id: r.id }, recordedBy: r.createdBy?.name ?? null,
    });
  }

  raw.sort((a, b) => {
    if (a.type === "OPENING") return -1;
    if (b.type === "OPENING") return 1;
    return a.at.getTime() - b.at.getTime() || TYPE_RANK[a.type] - TYPE_RANK[b.type] || a.seq - b.seq;
  });

  const from = range.from ?? null;
  const to = range.to ?? null;
  let running = 0;
  let broughtForward = 0;
  const entries: LedgerEntry[] = [];
  let periodDebit = 0;
  let periodCredit = 0;
  for (const r of raw) {
    // The opening balance is always "before" any period start.
    const before = r.type === "OPENING" ? !!from : !!from && r.at < from;
    const after = !!to && r.type !== "OPENING" && r.at > to;
    running += r.debitP - r.creditP;
    if (before) {
      broughtForward = running;
      continue;
    }
    if (after) continue;
    periodDebit += r.debitP;
    periodCredit += r.creditP;
    const { at, seq, debitP, creditP, ...rest } = r;
    entries.push({ ...rest, date: at.toISOString(), debit: fromPaisa(debitP), credit: fromPaisa(creditP), balance: fromPaisa(running) });
  }
  const closing = broughtForward + periodDebit - periodCredit;
  return {
    supplier: { id: supplier.id, name: supplier.name, company: supplier.company, isActive: supplier.isActive },
    from: from?.toISOString() ?? null,
    to: to?.toISOString() ?? null,
    broughtForward: fromPaisa(broughtForward),
    entries,
    totals: { debit: fromPaisa(periodDebit), credit: fromPaisa(periodCredit) },
    closingBalance: fromPaisa(closing),
    ...summarizeBalance(closing),
  };
}

/** Whole-history totals for a supplier (never affected by list filters). */
export async function getSupplierSummary(tx: Tx, supplierId: number) {
  const state = await loadSupplierState(tx, supplierId);
  let purchases = 0;
  let cancelledPurchases = 0;
  let paid = 0;
  let voided = 0;
  let returned = 0;
  for (const p of state.purchases) {
    if (p.status === "CANCELLED") cancelledPurchases += toPaisa(p.totalAmount);
    else purchases += toPaisa(p.totalAmount);
  }
  for (const pay of state.payments) {
    if (pay.status === "ACTIVE") paid += toPaisa(pay.amount);
    else voided += toPaisa(pay.amount);
  }
  for (const r of state.returns) returned += toPaisa(r.totalAmount);
  const bal = balancePaisa(state);
  return {
    openingBalance: state.supplier.openingBalance,
    totalPurchased: fromPaisa(purchases),
    cancelledPurchases: fromPaisa(cancelledPurchases),
    totalPaid: fromPaisa(paid),
    voidedPayments: fromPaisa(voided),
    totalReturned: fromPaisa(returned),
    ...summarizeBalance(bal),
    // Kept for older callers: totalDue is the payable part of the balance.
    totalDue: fromPaisa(Math.max(0, bal)),
    currentBalance: fromPaisa(bal),
  };
}

/** Does the supplier have any financial history (purchases, payments or returns)? */
export async function supplierHasTransactions(tx: Tx, supplierId: number): Promise<boolean> {
  const [p, pay, r] = await Promise.all([
    tx.purchase.count({ where: { supplierId } }),
    tx.supplierPayment.count({ where: { supplierId } }),
    tx.purchaseReturn.count({ where: { supplierId } }),
  ]);
  return p + pay + r > 0;
}
