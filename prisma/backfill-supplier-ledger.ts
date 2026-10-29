// Supplier-ledger backfill for existing data.
//
//   npm run db:backfill-supplier-ledger              # DRY-RUN (default): writes nothing
//   npm run db:backfill-supplier-ledger -- --apply   # apply (only after reviewing the dry-run)
//   ... -- --out ./reports                           # where to write the JSON + CSV report
//
// Prerequisites: a verified PostgreSQL backup, and migration
// 20261007000000_supplier_ledger applied. Safe to re-run: suppliers already
// backfilled (legacyDueAmount set) only get their caches re-verified.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { db } from "../lib/prisma";
import { backfillReportToCsv, runSupplierBackfill } from "../lib/supplier-backfill";

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const outIdx = args.indexOf("--out");
  const outDir = outIdx >= 0 ? args[outIdx + 1] : "./backfill-reports";

  console.log(apply ? "Supplier ledger backfill — APPLY" : "Supplier ledger backfill — DRY-RUN (nothing will be written)");
  const report = await runSupplierBackfill(db, { apply });

  mkdirSync(outDir, { recursive: true });
  const stamp = report.generatedAt.replace(/[:.]/g, "-");
  const base = join(outDir, `supplier-backfill-${report.mode}-${stamp}`);
  writeFileSync(`${base}.json`, JSON.stringify(report, null, 2));
  writeFileSync(`${base}.csv`, backfillReportToCsv(report));

  const t = report.totals;
  console.log(`Suppliers: ${t.suppliers}   changed balance: ${t.suppliersChanged}`);
  console.log(`Legacy total due:  ${t.legacyDueTotal.toFixed(2)}`);
  console.log(`New payable total: ${t.newPayableTotal.toFixed(2)}   new advance total: ${t.newAdvanceTotal.toFixed(2)}   net: ${t.newNetBalance.toFixed(2)}`);
  console.log(`Unexplained difference total: ${t.unexplainedTotal.toFixed(2)}`);
  for (const r of report.suppliers.filter((x) => x.difference !== 0 || x.notes.length || x.issuesAfter.length)) {
    console.log(`  #${r.supplierId} ${r.name}: legacy ${r.legacyDueAmount.toFixed(2)} -> ${r.newBalance.toFixed(2)} [${r.notes.map((n) => n.code).join(", ")}]${r.issuesAfter.length ? "  ISSUES: " + r.issuesAfter.map((i) => i.code).join(", ") : ""}`);
  }
  const b = report.blockingIssues;
  console.log(`Blocking for the constraints migration: duplicate invoices ${b.duplicateInvoices.length}, non-positive payments ${b.nonPositivePayments.length}, negative opening balances ${b.negativeOpeningBalances.length}`);
  console.log(`Warnings: supplier-less unpaid purchases ${report.warnings.supplierlessUnpaidPurchases.length}, supplier-less returns ${report.warnings.supplierlessReturns.length}`);
  console.log(`Report: ${base}.json / .csv`);
  console.log(report.ok ? "RESULT: OK" : "RESULT: NEEDS REVIEW (see report)");
  if (!report.ok) process.exitCode = 2;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
