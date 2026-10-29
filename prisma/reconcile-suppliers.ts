// Supplier balance reconciliation.
//
//   npm run db:reconcile-suppliers            # check only (read-only)
//   npm run db:reconcile-suppliers -- --fix   # recompute allocations + cached balances
//
// --fix never edits purchases, payments or returns — only the derived allocation
// rows and the cached Supplier.dueAmount / Purchase.paidAmount / returnedAmount.
import { db } from "../lib/prisma";
import { reconcileSuppliers } from "../lib/supplier-reconcile";

async function main() {
  const fix = process.argv.includes("--fix");
  const report = await reconcileSuppliers(db, { fix });
  console.log(`Checked ${report.suppliersChecked} suppliers; with issues: ${report.suppliersWithIssues}`);
  console.log(`Total payable: ${report.totalPayable.toFixed(2)}   total advance: ${report.totalAdvance.toFixed(2)}`);
  for (const r of report.rows.filter((x) => x.issues.length)) {
    console.log(`  #${r.supplierId} ${r.name}: ${r.issues.map((i) => `${i.code} (${i.message})`).join("; ")}${fix ? (r.fixed ? "  -> FIXED" : "  -> STILL FAILING") : ""}`);
  }
  console.log(report.clean ? "RESULT: CLEAN" : "RESULT: ISSUES FOUND");
  if (!report.clean) process.exitCode = 2;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
