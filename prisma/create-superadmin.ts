// Create the first Super Admin (platform administrator), or recover access to one.
//
//   npm run platform:create-superadmin                 create if it does not exist
//   npm run platform:create-superadmin -- --reset      reset that Super Admin's password
//                                                      (lock-out recovery) and re-activate it
//
// Reads SUPER_ADMIN_USERNAME and SUPER_ADMIN_PASSWORD from the environment (defaults
// superadmin / superadmin123 outside production). In production it refuses weak or
// default passwords. The account must change its password at first sign-in. Every
// action is written to the audit log. (`npm run db:seed` also creates it on a new install.)
import { db } from "../lib/prisma";
import { ensureSuperAdmin } from "../lib/superadmin";

async function main() {
  const r = await ensureSuperAdmin(db, { reset: process.argv.includes("--reset") });
  if (r.outcome === "exists") console.log(`Super Admin "${r.username}" already exists — nothing changed (use --reset to recover access).`);
  else if (r.outcome === "recovered") console.log(`Super Admin "${r.username}" password reset and account re-activated. Sign in and choose a new password.`);
  else console.log(`Super Admin "${r.username}" created. Sign in and choose a new password.`);
}

main()
  .catch((e) => {
    console.error(e.message ?? e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
