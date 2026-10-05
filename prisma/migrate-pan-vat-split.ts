// One-time, safe backfill for the Supplier PAN/VAT schema change.
//
// `Supplier.panVat` (one combined free-text field) is being superseded by two separate fields,
// `panNumber` and `vatNumber`, so the UI can show/collect them distinctly. This script does NOT
// delete or touch `panVat` — it only COPIES its existing value into `panNumber` wherever a supplier
// has old `panVat` data but nothing yet in `panNumber`, so existing PAN/VAT information is preserved
// and visible in the new fields. It cannot know whether a given supplier's old value was a PAN or a
// VAT number (that distinction didn't exist before), so it copies into `panNumber` and leaves
// `vatNumber` empty for staff to fill in correctly if needed. Safe to run multiple times (idempotent —
// it only ever fills a field that's still empty, never overwrites).
//
// Run with:  npx tsx prisma/migrate-pan-vat-split.ts
import { db } from "../lib/prisma";

async function main() {
  const suppliers = await db.supplier.findMany({
    where: { panVat: { not: null }, panNumber: null },
    select: { id: true, name: true, panVat: true },
  });

  for (const s of suppliers) {
    if (!s.panVat || !s.panVat.trim()) continue;
    await db.supplier.update({ where: { id: s.id }, data: { panNumber: s.panVat.trim() } });
    console.log(`Copied existing PAN/VAT for "${s.name}" into panNumber: ${s.panVat.trim()}`);
  }

  console.log(`\nDone. Backfilled ${suppliers.length} supplier(s). The original panVat field was left untouched.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
