// Recovery tool (approved rule R8.5): extend a pharmacy's free trial from the server
// when nobody can sign in as Super Admin.
//
//   npm run platform:extend-trial -- --pharmacy 1 --days 7 --reason "Waiting for payment"
//
// Same rules as the Super Admin screen: 1–365 days, reason required, refused while a
// paid period runs; a running trial is extended from its end, an ended trial from now.
// The history row, the new end date and the audit entry are saved in one transaction.
import { db } from "../lib/prisma";
import { extendTrial, summarize } from "../lib/subscription";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const pharmacyId = Number(arg("--pharmacy"));
  if (!Number.isInteger(pharmacyId) || pharmacyId <= 0) throw new Error('Usage: npm run platform:extend-trial -- --pharmacy <id> --days <1-365> --reason "<why>"');
  const pharmacy = await db.pharmacy.findUnique({ where: { id: pharmacyId }, select: { code: true, name: true } });
  if (!pharmacy) throw new Error(`Pharmacy ${pharmacyId} not found`);
  const result = await db.$transaction((tx) =>
    extendTrial(tx, { pharmacyId, days: arg("--days"), reason: arg("--reason"), actor: null, source: "recovery-cli" })
  );
  const s = summarize(result.state);
  console.log(`${pharmacy.code} ${pharmacy.name}: trial now ends ${s.trialEndsAt} (status ${s.status}, ${s.daysLeft} day(s) left).`);
}

main()
  .catch((e) => {
    console.error(e.message ?? e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
