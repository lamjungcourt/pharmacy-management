// M1 migration proof: a single-pharmacy database (pre-M1 schema, realistic data) is
// migrated with the three tenant migrations, and the financial / stock integrity
// snapshot must be IDENTICAL before and after. Runs on its own disposable database.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareSnapshots, integritySnapshot, type IntegritySnapshot } from "@/lib/integrity";
import { reconcileSuppliers } from "@/lib/supplier-reconcile";
import { newTestClient } from "./db";

const ROOT = join(__dirname, "..");
const MIGRATIONS = join(ROOT, "prisma", "migrations");
const M1 = ["20261008000000_tenant_expand", "20261008000100_tenant_backfill", "20261008000200_tenant_contract"];

function dbUrl(name: string) {
  const u = new URL(process.env.TEST_DATABASE_URL!);
  u.pathname = "/" + name;
  return u.toString();
}

async function recreate(name: string) {
  const admin = new Client({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
  const c = new Client({ connectionString: dbUrl(name) });
  await c.connect();
  return c;
}

const allMigrations = () =>
  readdirSync(MIGRATIONS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
const run = (c: Client, m: string) => c.query(readFileSync(join(MIGRATIONS, m, "migration.sql"), "utf8"));
const snap = (c: Client) => integritySnapshot(async (sql) => (await c.query(sql)).rows);

describe("M1 tenant migration on an existing single-pharmacy database", () => {
  const NAME = "pharmacy_test_m1_migration";
  let c: Client;
  let before: IntegritySnapshot;
  let after: IntegritySnapshot;

  beforeAll(async () => {
    c = await recreate(NAME);
    for (const m of allMigrations().filter((m) => m < M1[0])) await run(c, m);
    await c.query(readFileSync(join(__dirname, "fixtures", "legacy-single-shop.sql"), "utf8"));
    before = await snap(c);
    for (const m of M1) await run(c, m);
    after = await snap(c);
  });
  afterAll(async () => {
    await c?.end();
  });

  it("changes no supplier balance, advance, allocation, purchase total, stock level, number or money total", () => {
    expect(before.suppliers.map((s) => [s.id, s.payable, s.advance])).toEqual([
      [1, "3500.00", "0.00"],
      [2, "0.00", "3000.00"],
      [3, "0.00", "0.00"],
    ]);
    expect(before.medicineStock).toEqual([{ medicineId: 1, quantity: 98 }, { medicineId: 2, quantity: 40 }]);
    expect(compareSnapshots(before, after)).toEqual([]);
  });

  it("the comparison really detects a changed balance, stock level or number", () => {
    const tampered = JSON.parse(JSON.stringify(after)) as IntegritySnapshot;
    tampered.suppliers[0].payable = "3499.99";
    tampered.batches[0].quantity -= 1;
    tampered.numbers["Sale.invoiceNo"].sha256 = "x";
    expect(compareSnapshots(before, tampered)).toHaveLength(3);
  });

  it("creates Pharmacy #1 from the old shop settings and assigns every row to it", async () => {
    const ph = (await c.query(`SELECT "id", "code", "name", "panVat", "regNo", "email", "address", "phone", "vatRate", "status" FROM "Pharmacy"`)).rows;
    expect(ph).toEqual([
      { id: 1, code: "PH-0001", name: "Lamjung Care Pharmacy", panVat: "600999111", regNo: "REG-77", email: "care@example.np", address: "Besishahar, Lamjung", phone: "9800000001", vatRate: 13, status: "ACTIVE" },
    ]);
    for (const t of Object.keys(after.rowCounts)) {
      const r = (await c.query(`SELECT COUNT(*)::int AS n FROM "${t}" WHERE "pharmacyId" IS DISTINCT FROM 1`)).rows[0];
      expect(r.n, t).toBe(0);
    }
  });

  it("continues each document series after the highest existing number", async () => {
    const seq = (await c.query(`SELECT "type", "next" FROM "DocumentSequence" WHERE "pharmacyId" = 1 ORDER BY "type"`)).rows;
    expect(seq).toEqual([
      { type: "INV", next: 2 },
      { type: "MED", next: 3 },
      { type: "PRN", next: 2 },
      { type: "SPR", next: 4 },
    ]);
  });

  it("reconciliation is CLEAN after the migration (app code on the migrated database)", async () => {
    const client = newTestClient(dbUrl(NAME));
    try {
      const r = await reconcileSuppliers(client);
      expect(r.clean).toBe(true);
    } finally {
      await client.$disconnect();
    }
  });

  it("the database now rejects cross-pharmacy links and pharmacy changes", async () => {
    await c.query(`INSERT INTO "Pharmacy" ("code", "name", "updatedAt") VALUES ('PH-0002', 'Other', now())`);
    await expect(
      c.query(`INSERT INTO "Supplier" ("pharmacyId", "name") VALUES (2, 'B supplier'); INSERT INTO "Purchase" ("pharmacyId", "supplierId", "totalAmount", "updatedAt") VALUES (1, currval(pg_get_serial_sequence('"Supplier"','id')), 1, now())`)
    ).rejects.toThrow(/Cross-pharmacy reference rejected/);
    await expect(c.query(`UPDATE "Medicine" SET "pharmacyId" = 2 WHERE "id" = 1`)).rejects.toThrow(/cannot be changed/);
  });

  it("is safe on a brand-new empty database: no pharmacy is invented", async () => {
    const e = await recreate("pharmacy_test_m1_empty");
    try {
      for (const m of allMigrations()) await run(e, m);
      expect((await e.query(`SELECT COUNT(*)::int AS n FROM "Pharmacy"`)).rows[0].n).toBe(0);
    } finally {
      await e.end();
    }
  });

  it("refuses (and rolls back) the contract step if a row has no pharmacy", async () => {
    const d = await recreate("pharmacy_test_m1_refuse");
    try {
      for (const m of allMigrations().filter((m) => m < M1[0])) await d.query(readFileSync(join(MIGRATIONS, m, "migration.sql"), "utf8"));
      await d.query(readFileSync(join(MIGRATIONS, M1[0], "migration.sql"), "utf8"));
      // Data that appears after step 2 ran (no pharmacy assigned yet):
      await d.query(`INSERT INTO "Supplier" ("name") VALUES ('Late supplier')`);
      await expect(d.query(readFileSync(join(MIGRATIONS, M1[2], "migration.sql"), "utf8"))).rejects.toThrow();
      await d.query("ROLLBACK").catch(() => {});
      // Nothing of step 3 was applied.
      const idx = (await d.query(`SELECT COUNT(*)::int AS n FROM pg_indexes WHERE indexname = 'Medicine_pharmacyId_sku_key'`)).rows[0].n;
      expect(idx).toBe(0);
    } finally {
      await d.end();
    }
  });
});
