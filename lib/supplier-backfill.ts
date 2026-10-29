// One-time backfill that brings legacy supplier data into the supplier ledger model.
//
// Dry-run (default) executes exactly the same steps as --apply inside each
// supplier's transaction and then rolls the transaction back, so the report shows
// precisely what applying would do without writing anything.
//
// Per supplier (idempotent — a supplier with legacyDueAmount set is already done):
//   1. snapshot dueAmount -> legacyDueAmount
//   2. payments: assign SPR-numbers, mark purchase-linked ones PURCHASE_UPFRONT,
//      copy createdById from the purchase, createdAt = paidDate
//   3. purchase paid without a payment row (edited purchases) -> BACKFILL payment
//   4. purchase returns: assign PRN-numbers; link to their purchase when every
//      returned batch traces to exactly one non-cancelled purchase of the supplier
//   5. rebuild allocations (targeted first, then FIFO) and recompute caches
//   6. compare the new ledger balance with the legacy dueAmount and explain the gap

import type { PrismaClient } from "@prisma/client";
import { formatDocNo, lockSupplier, purchaseRef, rebalanceSupplier } from "./supplier-ledger";
import { nextDocNumber } from "./doc-sequence";
import { checkSupplier, type ReconcileIssue } from "./supplier-reconcile";
import { fromPaisa, toPaisa } from "./money";

export type BackfillNote = { code: string; amount?: number; message: string };

export type BackfillSupplierRow = {
  supplierId: number;
  name: string;
  isActive: boolean;
  alreadyBackfilled: boolean;
  legacyDueAmount: number;
  newBalance: number;
  payable: number;
  advance: number;
  difference: number;
  explainedDifference: number;
  unexplainedDifference: number;
  backfillPaymentsCreated: number;
  returnsLinked: number;
  notes: BackfillNote[];
  issuesAfter: ReconcileIssue[];
};

export type BackfillReport = {
  mode: "dry-run" | "apply";
  generatedAt: string;
  suppliers: BackfillSupplierRow[];
  totals: {
    suppliers: number;
    suppliersChanged: number;
    legacyDueTotal: number;
    newPayableTotal: number;
    newAdvanceTotal: number;
    newNetBalance: number;
    unexplainedTotal: number;
  };
  blockingIssues: {
    duplicateInvoices: { supplierId: number | null; invoiceNo: string; purchaseIds: number[] }[];
    nonPositivePayments: { paymentId: number; amount: number }[];
    negativeOpeningBalances: { supplierId: number; openingBalance: number }[];
  };
  warnings: {
    supplierlessUnpaidPurchases: { purchaseId: number; reference: string; unpaid: number }[];
    supplierlessReturns: { returnId: number; amount: number }[];
  };
  ok: boolean;
};

class DryRunRollback extends Error {
  constructor(public row: BackfillSupplierRow) {
    super("dry-run rollback");
  }
}

async function backfillOneSupplier(db: PrismaClient, supplierId: number): Promise<BackfillSupplierRow> {
  return db.$transaction(
    async (tx) => {
      await lockSupplier(tx, supplierId);
      const s = await tx.supplier.findUniqueOrThrow({ where: { id: supplierId } });
      const alreadyBackfilled = s.legacyDueAmount !== null;
      const legacyDueAmount = alreadyBackfilled ? (s.legacyDueAmount as number) : s.dueAmount;
      const notes: BackfillNote[] = [];
      let explainedP = 0; // expected (new balance - legacy) in paisa
      let backfillPaymentsCreated = 0;
      let returnsLinked = 0;

      if (!alreadyBackfilled) {
        await tx.supplier.update({ where: { id: supplierId }, data: { legacyDueAmount: s.dueAmount } });
      }

      // 2. payments metadata
      const purchases = await tx.purchase.findMany({ where: { supplierId }, include: { items: true } });
      const purchaseById = new Map(purchases.map((p) => [p.id, p]));
      const payments = await tx.supplierPayment.findMany({ where: { supplierId }, orderBy: { id: "asc" } });
      for (const pay of payments) {
        const data: Record<string, unknown> = {};
        if (!pay.paymentNo) data.paymentNo = formatDocNo("SPR", await nextDocNumber(tx, s.pharmacyId, "SPR"));
        if (!alreadyBackfilled) {
          const linked = pay.purchaseId ? purchaseById.get(pay.purchaseId) : undefined;
          if (linked && pay.source === "MANUAL") data.source = "PURCHASE_UPFRONT";
          if (linked && pay.createdById == null && linked.createdById != null) data.createdById = linked.createdById;
          data.createdAt = pay.paidDate;
        }
        if (Object.keys(data).length) await tx.supplierPayment.update({ where: { id: pay.id }, data });
      }

      // 3. paid-at-purchase gaps
      if (!alreadyBackfilled) {
        for (const p of purchases) {
          const linkedP = payments.filter((x) => x.purchaseId === p.id && x.status === "ACTIVE").reduce((sum, x) => sum + toPaisa(x.amount), 0);
          const paidP = toPaisa(p.paidAmount);
          if (p.status === "CANCELLED") {
            if (linkedP > 0) {
              // Old void only reversed the unpaid part, silently losing what had been paid.
              explainedP -= linkedP;
              notes.push({
                code: "CANCELLED_PURCHASE_PAYMENT_TO_ADVANCE",
                amount: fromPaisa(linkedP),
                message: `${fromPaisa(linkedP).toFixed(2)} paid against voided purchase ${purchaseRef(p)} becomes supplier advance`,
              });
            }
            continue;
          }
          if (paidP > linkedP) {
            const gap = fromPaisa(paidP - linkedP);
            const paymentNo = formatDocNo("SPR", await nextDocNumber(tx, s.pharmacyId, "SPR"));
            const created = await tx.supplierPayment.create({
              data: {
                pharmacyId: s.pharmacyId,
                paymentNo,
                supplierId,
                purchaseId: p.id,
                amount: gap,
                paidDate: p.paidDate ?? p.purchaseDate,
                createdAt: p.paidDate ?? p.purchaseDate,
                source: "BACKFILL",
                createdById: p.createdById,
                notes: `Backfill: amount recorded as paid on ${purchaseRef(p)} without a payment record`,
              },
            });
            backfillPaymentsCreated++;
            notes.push({ code: "BACKFILL_PAYMENT_CREATED", amount: gap, message: `Created ${created.paymentNo} for ${gap.toFixed(2)} paid on ${purchaseRef(p)}` });
          } else if (linkedP > paidP) {
            // An old edit clamped paidAmount below what had actually been paid.
            explainedP -= linkedP - paidP;
            notes.push({
              code: "EXCESS_PAYMENT_TO_ADVANCE",
              amount: fromPaisa(linkedP - paidP),
              message: `${fromPaisa(linkedP - paidP).toFixed(2)} paid on ${purchaseRef(p)} exceeds its recorded paid amount; treated as paid (advance if not needed)`,
            });
          }
        }
      }

      // 4. purchase returns
      const returns = await tx.purchaseReturn.findMany({ where: { supplierId }, include: { items: true }, orderBy: { id: "asc" } });
      for (const r of returns) {
        const data: Record<string, unknown> = {};
        if (!r.returnNo) data.returnNo = formatDocNo("PRN", await nextDocNumber(tx, s.pharmacyId, "PRN"));
        if (!alreadyBackfilled) data.createdAt = r.returnDate;
        if (!alreadyBackfilled && r.purchaseId == null) {
          // Which non-cancelled purchases of this supplier contain each returned batch?
          const lineMatches = r.items.map((it) =>
            purchases.filter((p) => p.status !== "CANCELLED" && p.items.some((pi) => pi.batchId === it.batchId))
          );
          const candidates = new Set(lineMatches.flat().map((p) => p.id));
          const unambiguous = lineMatches.every((m) => m.length === 1) && candidates.size === 1;
          if (unambiguous) {
            const purchase = purchaseById.get([...candidates][0])!;
            data.purchaseId = purchase.id;
            for (const it of r.items) {
              const lines = purchase.items.filter((pi) => pi.batchId === it.batchId);
              if (lines.length === 1) await tx.purchaseReturnItem.update({ where: { id: it.id }, data: { purchaseItemId: lines[0].id } });
            }
            returnsLinked++;
            notes.push({ code: "RETURN_LINKED", amount: r.totalAmount, message: `${String(data.returnNo ?? r.returnNo)} linked to ${purchaseRef(purchase)}` });
          } else {
            notes.push({
              code: "RETURN_UNLINKED",
              amount: r.totalAmount,
              message: `${String(data.returnNo ?? r.returnNo)} could not be traced to a single purchase; kept as general supplier credit`,
            });
          }
        }
        if (Object.keys(data).length) await tx.purchaseReturn.update({ where: { id: r.id }, data });
      }

      // 5. allocations + caches (full rebuild only on the first run)
      const summary = await rebalanceSupplier(tx, supplierId, alreadyBackfilled ? {} : { rebuild: "BACKFILL_REBUILD" });
      const check = await checkSupplier(tx, supplierId);

      const differenceP = toPaisa(summary.balance) - toPaisa(legacyDueAmount);
      const unexplainedP = alreadyBackfilled ? 0 : differenceP - explainedP;
      if (!alreadyBackfilled && unexplainedP !== 0) {
        notes.push({
          code: "UNEXPLAINED_DIFFERENCE",
          amount: fromPaisa(unexplainedP),
          message: `Legacy dueAmount differed from the recorded transactions by ${fromPaisa(unexplainedP).toFixed(2)} (e.g. old purchase-return or edit side effects). The ledger figure is the one supported by records.`,
        });
      }

      const row: BackfillSupplierRow = {
        supplierId,
        name: s.name,
        isActive: s.isActive,
        alreadyBackfilled,
        legacyDueAmount,
        newBalance: summary.balance,
        payable: summary.payable,
        advance: summary.advance,
        difference: fromPaisa(differenceP),
        explainedDifference: fromPaisa(alreadyBackfilled ? 0 : explainedP),
        unexplainedDifference: fromPaisa(unexplainedP),
        backfillPaymentsCreated,
        returnsLinked,
        notes,
        issuesAfter: check.issues,
      };
      return row;
    },
    { timeout: 120_000, maxWait: 30_000 }
  );
}

export async function runSupplierBackfill(db: PrismaClient, opts: { apply?: boolean } = {}): Promise<BackfillReport> {
  const apply = !!opts.apply;
  const suppliers = await db.supplier.findMany({ select: { id: true }, orderBy: { id: "asc" } });
  const rows: BackfillSupplierRow[] = [];
  for (const s of suppliers) {
    if (apply) {
      rows.push(await backfillOneSupplier(db, s.id));
    } else {
      // Run the identical transaction, then roll it back.
      try {
        await db.$transaction(
          async (tx) => {
            const row = await backfillOneSupplierInTx(tx as unknown as PrismaClient, s.id);
            throw new DryRunRollback(row);
          },
          { timeout: 120_000, maxWait: 30_000 }
        );
      } catch (e) {
        if (e instanceof DryRunRollback) rows.push(e.row);
        else throw e;
      }
    }
  }

  // Global checks (read-only).
  const purchases = await db.purchase.findMany({ select: { id: true, supplierId: true, invoiceNo: true, totalAmount: true, paidAmount: true, status: true } });
  const dupMap = new Map<string, number[]>();
  for (const p of purchases) {
    if (!p.invoiceNo || p.supplierId == null) continue; // NULLs never collide in a unique index
    const key = `${p.supplierId}::${p.invoiceNo}`;
    dupMap.set(key, [...(dupMap.get(key) ?? []), p.id]);
  }
  const duplicateInvoices = [...dupMap.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([key, ids]) => {
      const [sid, ...inv] = key.split("::");
      return { supplierId: Number(sid), invoiceNo: inv.join("::"), purchaseIds: ids };
    });
  const nonPositivePayments = (await db.supplierPayment.findMany({ where: { amount: { lte: 0 } }, select: { id: true, amount: true } })).map((p) => ({ paymentId: p.id, amount: p.amount }));
  const negativeOpeningBalances = (await db.supplier.findMany({ where: { openingBalance: { lt: 0 } }, select: { id: true, openingBalance: true } })).map((s) => ({ supplierId: s.id, openingBalance: s.openingBalance }));
  const supplierlessUnpaidPurchases = purchases
    .filter((p) => p.supplierId == null && p.status !== "CANCELLED" && toPaisa(p.totalAmount) > toPaisa(p.paidAmount))
    .map((p) => ({ purchaseId: p.id, reference: purchaseRef(p), unpaid: fromPaisa(toPaisa(p.totalAmount) - toPaisa(p.paidAmount)) }));
  const supplierlessReturns = (await db.purchaseReturn.findMany({ where: { supplierId: null }, select: { id: true, totalAmount: true } })).map((r) => ({ returnId: r.id, amount: r.totalAmount }));

  const sumP = (f: (r: BackfillSupplierRow) => number) => fromPaisa(rows.reduce((s, r) => s + toPaisa(f(r)), 0));
  const report: BackfillReport = {
    mode: apply ? "apply" : "dry-run",
    generatedAt: new Date().toISOString(),
    suppliers: rows,
    totals: {
      suppliers: rows.length,
      suppliersChanged: rows.filter((r) => toPaisa(r.difference) !== 0).length,
      legacyDueTotal: sumP((r) => r.legacyDueAmount),
      newPayableTotal: sumP((r) => r.payable),
      newAdvanceTotal: sumP((r) => r.advance),
      newNetBalance: sumP((r) => r.newBalance),
      unexplainedTotal: sumP((r) => r.unexplainedDifference),
    },
    blockingIssues: { duplicateInvoices, nonPositivePayments, negativeOpeningBalances },
    warnings: { supplierlessUnpaidPurchases, supplierlessReturns },
    ok: false,
  };
  report.ok =
    rows.every((r) => r.issuesAfter.length === 0) &&
    !duplicateInvoices.length &&
    !nonPositivePayments.length &&
    !negativeOpeningBalances.length;
  return report;
}

// The dry-run path needs the per-supplier body to run inside an outer transaction;
// this wrapper gives it a client whose $transaction simply reuses that transaction.
async function backfillOneSupplierInTx(tx: PrismaClient, supplierId: number) {
  const passthrough = new Proxy(tx, {
    get(target, prop, receiver) {
      if (prop === "$transaction") return async (fn: (t: unknown) => unknown) => fn(target);
      return Reflect.get(target, prop, receiver);
    },
  }) as PrismaClient;
  return backfillOneSupplier(passthrough, supplierId);
}

export function backfillReportToCsv(report: BackfillReport): string {
  const esc = (v: unknown) => {
    const s = v == null ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = [
    "supplierId", "name", "active", "legacyDueAmount", "newBalance", "payable", "advance",
    "difference", "explained", "unexplained", "backfillPayments", "returnsLinked", "reasonCodes", "issuesAfter",
  ];
  const lines = [header.join(",")];
  for (const r of report.suppliers) {
    lines.push(
      [
        r.supplierId, r.name, r.isActive, r.legacyDueAmount.toFixed(2), r.newBalance.toFixed(2), r.payable.toFixed(2), r.advance.toFixed(2),
        r.difference.toFixed(2), r.explainedDifference.toFixed(2), r.unexplainedDifference.toFixed(2), r.backfillPaymentsCreated, r.returnsLinked,
        r.notes.map((n) => n.code).join(" | "), r.issuesAfter.map((i) => i.code).join(" | "),
      ].map(esc).join(",")
    );
  }
  return lines.join("\n") + "\n";
}
