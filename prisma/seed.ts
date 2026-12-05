import { db } from "../lib/prisma";
import bcrypt from "bcryptjs";
import { startTrial } from "../lib/subscription";
import { ensureSuperAdmin } from "../lib/superadmin";
import { initialAdminPassword } from "../lib/initial-admin";

// Fresh install: creates the first pharmacy (PH-0001) with its 14-day trial, its protected
// Pharmacy Admin (admin / admin123, or ADMIN_INITIAL_PASSWORD — required in production,
// see lib/initial-admin.ts) and the platform Super Admin (superadmin /
// superadmin123, or SUPER_ADMIN_USERNAME / SUPER_ADMIN_PASSWORD). Both must choose their
// own password at first sign-in.
// Safe to run again: existing data is never overwritten — an existing pharmacy profile,
// trial, "admin" password and Super Admin are all left as they are.
async function main() {
  const existing = await db.user.findUnique({ where: { username: "admin" } });
  // Checked BEFORE anything is created: in production without a strong
  // ADMIN_INITIAL_PASSWORD nothing is set up at all.
  let initial: { password: string; usedDefault: boolean } | null = null;
  if (!existing) {
    try {
      initial = initialAdminPassword();
    } catch (e) {
      console.error(`Setup NOT started — ${(e as Error).message}. Nothing was created.`);
      process.exitCode = 1;
      return;
    }
  }
  const pharmacy = await db.pharmacy.upsert({
    where: { code: "PH-0001" },
    create: {
      code: "PH-0001",
      name: "Himalayan Care Pharmacy",
      address: "Besishahar, Lamjung, Nepal",
      phone: "9800000000",
      panVat: "600123456",
      vatRate: 13,
    },
    update: {},
  });
  // A new pharmacy gets its 14-day trial (database clock). An existing one keeps its own.
  if (!(await db.subscription.findUnique({ where: { pharmacyId: pharmacy.id } }))) {
    await db.$transaction((tx) => startTrial(tx, pharmacy.id, null));
  }
  const lines: string[] = [];
  if (existing) {
    await db.user.update({ where: { id: existing.id }, data: { isProtected: true } });
    lines.push(`  Pharmacy Admin : ${existing.username} (already existed — password unchanged)`);
  } else if (initial) {
    const adminHash = await bcrypt.hash(initial.password, 10);
    await db.user.create({
      data: { pharmacyId: pharmacy.id, name: "Administrator", username: "admin", passwordHash: adminHash, role: "PHARMACY_ADMIN", isProtected: true, mustChangePassword: true },
    });
    lines.push(`  Pharmacy Admin : admin / ${initial.usedDefault ? initial.password : "(the ADMIN_INITIAL_PASSWORD you set)"}  (must choose a new password at first sign-in)`);
  }
  // Platform Super Admin (no pharmacy). Without one, subscription enforcement stays paused.
  try {
    const sa = await ensureSuperAdmin(db, { onlyIfNone: true, via: "seed" });
    lines.push(
      sa.outcome === "exists"
        ? `  Super Admin    : ${sa.username} (already existed — password unchanged)`
        : `  Super Admin    : ${sa.username} / ${sa.usedDefault ? sa.password : "(the SUPER_ADMIN_PASSWORD you set)"}  (must choose a new password at first sign-in)`
    );
  } catch (e) {
    // e.g. production without a strong SUPER_ADMIN_PASSWORD: everything else is ready.
    lines.push(`  Super Admin    : NOT created — ${(e as Error).message}. Then run: npm run platform:create-superadmin`);
  }
  console.log(`Pharmacy ${pharmacy.code} "${pharmacy.name}" is ready. Sign-in accounts:\n${lines.join("\n")}`);
  // No demo medicines are seeded — the admin account can add real stock from the Medicines page
  // (there's also a "🎲 Fill Sample Medicine" button there if you just want to try the app out).
}
main().then(() => db.$disconnect());
