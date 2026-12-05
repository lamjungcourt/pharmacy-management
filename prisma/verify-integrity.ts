// Read-only financial & stock integrity check for migrations.
//
//   npm run platform:verify-integrity -- --save before.json      (before migrating)
//   npm run platform:verify-integrity -- --compare before.json   (after migrating)
//
// --compare exits with code 1 if ANYTHING differs (supplier balances/advances,
// allocations, purchase totals, stock, document numbers, row counts, money totals).
import { readFileSync, writeFileSync } from "node:fs";
import { db } from "../lib/prisma";
import { compareSnapshots, integritySnapshot, summarizeSnapshot, type IntegritySnapshot } from "../lib/integrity";

async function main() {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const snap = await integritySnapshot((sql) => db.$queryRawUnsafe(sql));
  console.log(JSON.stringify(summarizeSnapshot(snap), null, 2));
  const save = arg("--save");
  if (save) {
    writeFileSync(save, JSON.stringify(snap, null, 2));
    console.log(`Saved snapshot to ${save}`);
  }
  const compare = arg("--compare");
  if (compare) {
    const before = JSON.parse(readFileSync(compare, "utf8")) as IntegritySnapshot;
    const diffs = compareSnapshots(before, snap);
    if (diffs.length) {
      console.log(`RESULT: ${diffs.length} DIFFERENCE(S) — STOP`);
      for (const d of diffs.slice(0, 200)) console.log("  " + d);
      process.exitCode = 1;
    } else {
      console.log("RESULT: IDENTICAL (supplier balances, advances, allocations, purchase totals, stock, numbers, row counts, money totals)");
    }
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 2;
  })
  .finally(() => db.$disconnect());
