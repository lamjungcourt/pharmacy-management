// One-time, safe backfill for the mandatory-first-login-password-change feature.
//
// `User.mustChangePassword` defaults to `true` at the schema level, which Postgres applies to EVERY
// existing row the moment the column is added (via `npm run db:push`) — including real users who
// already picked their own password long ago and have nothing to "first-login" change. Locking all
// of them out on their next login would be a disruptive, unintended side effect, not a security fix.
//
// This script runs ONCE right after `db:push` and corrects that: every existing user is set back to
// `mustChangePassword = false` (they keep using the password they already have), EXCEPT the seeded
// "admin" account, which is intentionally left at `true` so the well-known default admin/admin123
// credential is forced to change on its next login. Any user created AFTER this point (via the Users
// page) still gets `true` from the schema default, as intended. Safe to run multiple times.
//
// Run with:  npx tsx prisma/migrate-password-flag.ts
import { db } from "../lib/prisma";

async function main() {
  const result = await db.user.updateMany({
    where: { username: { not: "admin" } },
    data: { mustChangePassword: false },
  });
  console.log(`Backfilled ${result.count} existing non-admin user(s) to mustChangePassword = false.`);
  console.log(`The "admin" account (if present) was left at mustChangePassword = true, as intended.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
