// M2 migration proof: an M1 database with realistic data gets the two M2 migrations.
// Money/stock integrity must be IDENTICAL; existing admins become PHARMACY_ADMIN with the
// same password; nobody is forced to change password or signed out by the upgrade.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareSnapshots, integritySnapshot, type IntegritySnapshot } from "@/lib/integrity";

const MIGRATIONS = join(__dirname, "..", "prisma", "migrations");
const M2 = ["20261008100000_m2_roles", "20261008100100_m2_platform"];
const dbUrl = (name: string) => {
  const u = new URL(process.env.TEST_DATABASE_URL!);
  u.pathname = "/" + name;
  return u.toString();
};

describe("M2 migration on an M1 database", () => {
  const NAME = "pharmacy_test_m2_migration";
  let c: Client;
  let before: IntegritySnapshot;
  let after: IntegritySnapshot;
  let usersBefore: any[];

  beforeAll(async () => {
    const admin = new Client({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "${NAME}"`);
    await admin.query(`CREATE DATABASE "${NAME}"`);
    await admin.end();
    c = new Client({ connectionString: dbUrl(NAME) });
    await c.connect();
    const all = readdirSync(MIGRATIONS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    const run = (m: string) => c.query(readFileSync(join(MIGRATIONS, m, "migration.sql"), "utf8"));
    for (const m of all.filter((m) => m < "20261008000000")) await run(m);
    await c.query(readFileSync(join(__dirname, "fixtures", "legacy-single-shop.sql"), "utf8"));
    for (const m of all.filter((m) => m >= "20261008000000" && m < M2[0])) await run(m); // M1
    before = await integritySnapshot(async (sql) => (await c.query(sql)).rows);
    usersBefore = (await c.query(`SELECT "id", "username", "passwordHash", "role"::text, "pharmacyId", "isProtected" FROM "User" ORDER BY "id"`)).rows;
    for (const m of M2) await run(m);
    after = await integritySnapshot(async (sql) => (await c.query(sql)).rows);
  });
  afterAll(async () => {
    await c?.end();
  });

  it("changes no supplier balance, allocation, purchase total, stock level, number or money total", () => {
    expect(compareSnapshots(before, after)).toEqual([]);
  });

  it("keeps every account: ADMIN becomes PHARMACY_ADMIN, same password, active, no forced change, same session version", async () => {
    expect(usersBefore.map((u) => u.role)).toEqual(["ADMIN", "CASHIER"]);
    const now = (await c.query(`SELECT "id", "username", "passwordHash", "role"::text, "pharmacyId", "isProtected", "isActive", "mustChangePassword", "tokenVersion", "permissions" FROM "User" ORDER BY "id"`)).rows;
    expect(now.map((u) => [u.id, u.username, u.passwordHash, u.role, u.pharmacyId, u.isProtected])).toEqual(
      usersBefore.map((u) => [u.id, u.username, u.passwordHash, u.role === "ADMIN" ? "PHARMACY_ADMIN" : u.role, u.pharmacyId, u.isProtected])
    );
    for (const u of now) expect([u.isActive, u.mustChangePassword, u.tokenVersion, u.permissions]).toEqual([true, false, 0, null]);
  });

  it("the database enforces: Super Admin has no pharmacy, pharmacy users always have one", async () => {
    await expect(c.query(`INSERT INTO "User" ("pharmacyId", "name", "username", "passwordHash", "role") VALUES (1, 'x', 'sa-with-pharmacy', 'x', 'SUPER_ADMIN')`)).rejects.toThrow(/User_platform_role_has_no_pharmacy/);
    await expect(c.query(`INSERT INTO "User" ("pharmacyId", "name", "username", "passwordHash", "role") VALUES (NULL, 'x', 'cashier-no-pharmacy', 'x', 'CASHIER')`)).rejects.toThrow(/User_platform_role_has_no_pharmacy/);
    await c.query(`INSERT INTO "User" ("pharmacyId", "name", "username", "passwordHash", "role") VALUES (NULL, 'Super', 'superadmin', 'x', 'SUPER_ADMIN')`);
  });

  it("audit records are append-only in the database", async () => {
    await c.query(`INSERT INTO "AuditLog" ("category", "action", "entity") VALUES ('SECURITY', 'LOGIN', 'User')`);
    await expect(c.query(`UPDATE "AuditLog" SET "action" = 'X'`)).rejects.toThrow(/append-only/);
    await expect(c.query(`DELETE FROM "AuditLog"`)).rejects.toThrow(/append-only/);
    expect((await c.query(`SELECT COUNT(*)::int AS n FROM "AuditLog"`)).rows[0].n).toBe(1);
  });
});
