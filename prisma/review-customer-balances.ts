// Customer balance review / legacy payment allocation.
//
//   npm run db:review-customers               # report only (read-only)
//   npm run db:review-customers -- --apply    # write FIFO allocations for UNAMBIGUOUS
//                                             # older payments (reconciled customers only)
//
// Never edits sales, payments, returns or balances. Customers whose stored balance
// differs from their records are listed as AMBIGUOUS for a person to review.
import { db } from "../lib/prisma";
import { reviewCustomerBalances } from "../lib/customer-reconcile";

async function main() {
  const apply = process.argv.includes("--apply");
  const r = await reviewCustomerBalances(db, { apply });
  console.log(`Checked ${r.customers} customers: ${r.ambiguous} need review, ${apply ? `${r.backfilled} older-payment allocations written` : `${r.ready} ready for allocation backfill`}`);
  for (const row of r.rows.filter((x) => x.status !== "OK" || x.note)) {
    console.log(`  pharmacy ${row.pharmacyId} customer #${row.customerId} ${row.name}: ${row.status}${row.note ? ` — ${row.note}` : ""}${row.legacyPayments ? ` (${row.legacyPayments} older payment(s))` : ""}`);
  }
  console.log(r.ambiguous ? "RESULT: REVIEW NEEDED" : "RESULT: CLEAN");
  if (r.ambiguous) process.exitCode = 2;
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => db.$disconnect());
