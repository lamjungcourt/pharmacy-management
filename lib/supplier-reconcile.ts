// Supplier balance reconciliation: verifies that the cached figures every screen
// shows (Supplier.dueAmount, Purchase.paidAmount/returnedAmount) agree with the
// source records, and that the FIFO allocations are valid and complete.
//
// `fix` only ever recomputes derived data (allocations + caches). It never edits
// purchases, payments or returns.

import type { Prisma, PrismaClient } from "@prisma/client";
import { allocationTotals, balancePaisa, loadSupplierState, lockSupplier, rebalanceSupplier } from "./supplier-ledger";
import { fromPaisa, toPaisa } from "./money";

type Tx = Prisma.TransactionClient;

export type ReconcileIssue = { code: string; message: string; allocationLevel: boolean };

export async function checkSupplier(tx: Tx, supplierId: number): Promise<{ issues: ReconcileIssue[]; balance: number; cachedBalance: number }> {
  const state = await loadSupplierState(tx, supplierId);
  const t = allocationTotals(state);
  const issues: ReconcileIssue[] = [];
  const add = (code: string, message: string, allocationLevel = false) => issues.push({ code, message, allocationLevel });

  const bal = balancePaisa(state);
  // I1 cached supplier balance = ledger balance
  if (toPaisa(state.supplier.dueAmount) !== bal) {
    add("I1_SUPPLIER_BALANCE", `dueAmount ${state.supplier.dueAmount.toFixed(2)} ≠ ledger balance ${fromPaisa(bal).toFixed(2)}`);
  }

  const purchaseById = new Map(state.purchases.map((p) => [p.id, p]));
  const paymentById = new Map(state.payments.map((p) => [p.id, p]));
  const returnById = new Map(state.returns.map((r) => [r.id, r]));

  // I5 every allocation points at records of this supplier
  for (const a of state.allocations) {
    if (a.purchaseId != null && !purchaseById.has(a.purchaseId)) add("I5_FOREIGN_PURCHASE", `allocation #${a.id} settles purchase #${a.purchaseId} of another supplier`, true);
    if (a.paymentId != null && !paymentById.has(a.paymentId)) add("I5_FOREIGN_PAYMENT", `allocation #${a.id} uses payment #${a.paymentId} of another supplier`, true);
    if (a.purchaseReturnId != null && !returnById.has(a.purchaseReturnId)) add("I5_FOREIGN_RETURN", `allocation #${a.id} uses return #${a.purchaseReturnId} of another supplier`, true);
  }

  let openDebits = 0;
  // I2/I3 purchases
  for (const p of state.purchases) {
    const at = t.byPurchase.get(p.id) ?? { paid: 0, returned: 0 };
    if (toPaisa(p.paidAmount) !== at.paid) add("I2_PURCHASE_PAID_CACHE", `purchase #${p.id} paidAmount ${p.paidAmount.toFixed(2)} ≠ allocated ${fromPaisa(at.paid).toFixed(2)}`);
    if (toPaisa(p.returnedAmount) !== at.returned) add("I2_PURCHASE_RETURNED_CACHE", `purchase #${p.id} returnedAmount ${p.returnedAmount.toFixed(2)} ≠ allocated ${fromPaisa(at.returned).toFixed(2)}`);
    if (p.status === "CANCELLED") {
      if (at.paid + at.returned > 0) add("I3_CANCELLED_PURCHASE_ALLOCATED", `cancelled purchase #${p.id} still has active allocations`, true);
      continue;
    }
    const outstanding = toPaisa(p.totalAmount) - at.paid - at.returned;
    if (outstanding < 0) add("I2_PURCHASE_OVER_ALLOCATED", `purchase #${p.id} settled beyond its total by ${fromPaisa(-outstanding).toFixed(2)}`, true);
    else openDebits += outstanding;
  }
  // I4 opening balance
  const opening = toPaisa(state.supplier.openingBalance);
  if (t.opening > opening) add("I4_OPENING_OVER_ALLOCATED", `opening balance settled beyond ${state.supplier.openingBalance.toFixed(2)}`, true);
  else openDebits += opening - t.opening;

  let unallocatedCredits = 0;
  // I3/I4 payments
  for (const pay of state.payments) {
    const used = t.byPayment.get(pay.id) ?? 0;
    if (pay.status === "VOIDED") {
      if (used > 0) add("I3_VOIDED_PAYMENT_ALLOCATED", `voided payment #${pay.id} still has active allocations`, true);
      continue;
    }
    if (used > toPaisa(pay.amount)) add("I4_PAYMENT_OVER_ALLOCATED", `payment #${pay.id} allocated beyond its amount`, true);
    else unallocatedCredits += toPaisa(pay.amount) - used;
  }
  for (const r of state.returns) {
    const used = t.byReturn.get(r.id) ?? 0;
    if (used > toPaisa(r.totalAmount)) add("I4_RETURN_OVER_ALLOCATED", `purchase return #${r.id} allocated beyond its amount`, true);
    else unallocatedCredits += toPaisa(r.totalAmount) - used;
  }

  // I6 FIFO completeness: credit left over while something is still owed
  if (unallocatedCredits > 0 && openDebits > 0) {
    add("I6_FIFO_INCOMPLETE", `${fromPaisa(Math.min(unallocatedCredits, openDebits)).toFixed(2)} of credit is unapplied while purchases are still open`, true);
  }
  // I7 balance identity
  if (!issues.some((i) => i.allocationLevel) && openDebits - unallocatedCredits !== bal) {
    add("I7_BALANCE_IDENTITY", `open debits - unapplied credit (${fromPaisa(openDebits - unallocatedCredits).toFixed(2)}) ≠ balance ${fromPaisa(bal).toFixed(2)}`, true);
  }

  return { issues, balance: fromPaisa(bal), cachedBalance: state.supplier.dueAmount };
}

export type ReconcileRow = {
  supplierId: number;
  name: string;
  isActive: boolean;
  balance: number;
  cachedBalance: number;
  issues: ReconcileIssue[];
  fixed?: boolean;
  issuesAfterFix?: ReconcileIssue[];
};

export async function reconcileSuppliers(db: PrismaClient, opts: { fix?: boolean; supplierIds?: number[] } = {}) {
  const suppliers = await db.supplier.findMany({
    where: opts.supplierIds ? { id: { in: opts.supplierIds } } : undefined,
    select: { id: true, name: true, isActive: true },
    orderBy: { id: "asc" },
  });
  const rows: ReconcileRow[] = [];
  for (const s of suppliers) {
    const result = await checkSupplier(db, s.id);
    const row: ReconcileRow = { supplierId: s.id, name: s.name, isActive: s.isActive, balance: result.balance, cachedBalance: result.cachedBalance, issues: result.issues };
    if (opts.fix && result.issues.length) {
      const rebuild = result.issues.some((i) => i.allocationLevel);
      await db.$transaction(
        async (tx) => {
          await lockSupplier(tx, s.id);
          await rebalanceSupplier(tx, s.id, rebuild ? { rebuild: "RECONCILE_REBUILD" } : {});
        },
        { timeout: 60_000 }
      );
      const after = await checkSupplier(db, s.id);
      row.fixed = after.issues.length === 0;
      row.issuesAfterFix = after.issues;
      row.cachedBalance = after.cachedBalance;
    }
    rows.push(row);
  }
  const withIssues = rows.filter((r) => r.issues.length);
  return {
    checkedAt: new Date().toISOString(),
    suppliersChecked: rows.length,
    suppliersWithIssues: withIssues.length,
    clean: opts.fix ? rows.every((r) => !r.issues.length || r.fixed) : withIssues.length === 0,
    totalPayable: fromPaisa(rows.reduce((s, r) => s + Math.max(0, toPaisa(r.balance)), 0)),
    totalAdvance: fromPaisa(rows.reduce((s, r) => s + Math.max(0, -toPaisa(r.balance)), 0)),
    rows,
  };
}
