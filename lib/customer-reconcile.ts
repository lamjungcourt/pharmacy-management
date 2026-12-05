// Customer balance review (consolidated release).
//
// For every customer: compare the balance stored on the customer record with the
// balance derived from the records (customer ledger), and look at payments recorded
// before allocations were stored ("legacy" payments).
//   * Reconciled customer + legacy payments -> the FIFO split is unambiguous; with
//     apply: true it is written as allocation rows (payments themselves never change).
//   * Not reconciled -> AMBIGUOUS: reported for a person to review (e.g. returns or
//     overpayments recorded by the old version); nothing is written.
// It never edits sales, payments, returns or balances.
import type { PrismaClient } from "@prisma/client";
import { getCustomerLedger } from "./customer-ledger";
import { fromPaisa } from "./money";

export type CustomerReviewRow = {
  pharmacyId: number; customerId: number; name: string; recorded: number; fromRecords: number;
  legacyPayments: number; status: "OK" | "BACKFILLED" | "BACKFILL_READY" | "AMBIGUOUS"; note?: string;
};

export async function reviewCustomerBalances(db: PrismaClient, opts: { apply?: boolean } = {}) {
  const customers = await db.customer.findMany({ select: { id: true, name: true, pharmacyId: true }, orderBy: { id: "asc" } });
  const rows: CustomerReviewRow[] = [];
  for (const c of customers) {
    const row = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${c.id} FOR UPDATE`;
      const ledger = await getCustomerLedger(tx, c.id);
      const legacy = await tx.customerPayment.findMany({ where: { customerId: c.id, allocations: { none: {} } }, select: { id: true } });
      const base = { pharmacyId: c.pharmacyId, customerId: c.id, name: c.name, recorded: ledger.recordedBalance, fromRecords: ledger.currentBalance, legacyPayments: legacy.length };
      if (!ledger.reconciled) {
        return { ...base, status: "AMBIGUOUS" as const, note: `stored balance ${ledger.recordedBalance.toFixed(2)} differs from the records ${ledger.currentBalance.toFixed(2)} — review before any allocation` };
      }
      const creditNote = ledger.currentBalance < 0 ? `customer holds Rs. ${(-ledger.currentBalance).toFixed(2)} credit (older overpayment / advance) — it is used by their next credit sales` : undefined;
      if (!legacy.length) return { ...base, status: "OK" as const, note: creditNote };
      if (!opts.apply) return { ...base, status: "BACKFILL_READY" as const, note: creditNote };
      for (const p of legacy) {
        const split = (ledger.fifoByPayment.get(p.id) ?? []).filter((x) => x.kind !== "ADJUSTMENT_DEBIT" && x.amountP > 0);
        if (!split.length) continue;
        await tx.customerPaymentAllocation.createMany({ data: split.map((x) => ({ pharmacyId: c.pharmacyId, paymentId: p.id, saleId: x.saleId, amount: fromPaisa(x.amountP) })) });
      }
      return { ...base, status: "BACKFILLED" as const, note: creditNote };
    });
    rows.push(row);
  }
  return {
    rows,
    customers: rows.length,
    ambiguous: rows.filter((r) => r.status === "AMBIGUOUS").length,
    backfilled: rows.filter((r) => r.status === "BACKFILLED").length,
    ready: rows.filter((r) => r.status === "BACKFILL_READY").length,
  };
}
