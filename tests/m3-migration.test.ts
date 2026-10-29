// M3 migration proof (Pharmacy #1 rules R2-R5): an M2 database with realistic data gets
// the M3 migration. Business data IDENTICAL; Pharmacy #1 gets exactly one 14-day trial
// counted from the migration's own database time; re-running never restarts it; an
// empty database gets no subscription; the trial and history are protected by the DB.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareSnapshots, integritySnapshot, type IntegritySnapshot } from "@/lib/integrity";

const MIGRATIONS = join(__dirname, "..", "prisma", "migrations");
const M3 = "20261009000000_m3_subscriptions";
const M3_SQL = readFileSync(join(MIGRATIONS, M3, "migration.sql"), "utf8");
const all = readdirSync(MIGRATIONS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
const dbUrl = (name: string) => {
  const u = new URL(process.env.TEST_DATABASE_URL!);
  u.pathname = "/" + name;
  return u.toString();
};
async function freshDb(name: string) {
  const admin = new Client({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
  const c = new Client({ connectionString: dbUrl(name) });
  await c.connect();
  return c;
}
const HOURS_336 = 336 * 3_600_000;

describe("M3 migration on an M2 database with data (Pharmacy #1)", () => {
  let c: Client;
  let before: IntegritySnapshot;
  let after: IntegritySnapshot;
  let t1: Date;
  let t2: Date;

  beforeAll(async () => {
    c = await freshDb("pharmacy_test_m3_migration");
    const run = (m: string) => c.query(readFileSync(join(MIGRATIONS, m, "migration.sql"), "utf8"));
    for (const m of all.filter((m) => m < "20261008000000")) await run(m);
    await c.query(readFileSync(join(__dirname, "fixtures", "legacy-single-shop.sql"), "utf8"));
    for (const m of all.filter((m) => m >= "20261008000000" && m < M3)) await run(m); // M1 + M2
    before = await integritySnapshot(async (sql) => (await c.query(sql)).rows);
    t1 = (await c.query("SELECT clock_timestamp() AS t")).rows[0].t;
    await c.query(M3_SQL);
    t2 = (await c.query("SELECT clock_timestamp() AS t")).rows[0].t;
    after = await integritySnapshot(async (sql) => (await c.query(sql)).rows);
  });
  afterAll(async () => {
    await c?.end();
  });

  it("changes no supplier balance, allocation, purchase total, stock level, number or money total", () => {
    expect(compareSnapshots(before, after)).toEqual([]);
  });

  it("Pharmacy #1 gets exactly one trial: start = migration time, end = start + exactly 336 hours", async () => {
    const subs = (await c.query(`SELECT "pharmacyId", "trialStartsAt", "originalTrialEndsAt", "trialEndsAt" FROM "Subscription"`)).rows;
    expect(subs).toHaveLength(1);
    const s = subs[0];
    expect(s.pharmacyId).toBe(1);
    // Stored as UTC timestamps (like every Prisma timestamp): read them back as UTC.
    const utc = (await c.query(`SELECT "trialStartsAt" AT TIME ZONE 'UTC' AS s, "trialEndsAt" AT TIME ZONE 'UTC' AS e, "originalTrialEndsAt" AT TIME ZONE 'UTC' AS o FROM "Subscription"`)).rows[0];
    expect(new Date(utc.s).getTime()).toBeGreaterThanOrEqual(t1.getTime() - 1);
    expect(new Date(utc.s).getTime()).toBeLessThanOrEqual(t2.getTime());
    expect(new Date(utc.e).getTime() - new Date(utc.s).getTime()).toBe(HOURS_336);
    expect(new Date(utc.o).getTime()).toBe(new Date(utc.e).getTime());
  });

  it("writes one TRIAL_STARTED history row and one audit entry, marked as the migration", async () => {
    const ev = (await c.query(`SELECT "type"::text, "source", "days" FROM "SubscriptionEvent"`)).rows;
    expect(ev).toEqual([{ type: "TRIAL_STARTED", source: "migration", days: 14 }]);
    const au = (await c.query(`SELECT "action", "category"::text, "pharmacyId", "metadata"->>'source' AS source FROM "AuditLog" WHERE "action" LIKE 'SUBSCRIPTION%'`)).rows;
    expect(au).toEqual([{ action: "SUBSCRIPTION_TRIAL_STARTED", category: "PLATFORM", pharmacyId: 1, source: "migration" }]);
  });

  it("re-running the trial step never restarts or extends the trial", async () => {
    const snap = async () => (await c.query(`SELECT * FROM "Subscription"`)).rows;
    const s1 = await snap();
    const dataPart = M3_SQL.slice(M3_SQL.indexOf("-- Existing pharmacies"), M3_SQL.lastIndexOf("COMMIT;"));
    await c.query(dataPart);
    expect(await snap()).toEqual(s1);
    expect(Number((await c.query(`SELECT count(*) FROM "SubscriptionEvent"`)).rows[0].count)).toBe(1);
    expect(Number((await c.query(`SELECT count(*) FROM "AuditLog" WHERE "action" = 'SUBSCRIPTION_TRIAL_STARTED'`)).rows[0].count)).toBe(1);
  });

  it("seeds four plans with no price (not for sale until the Super Admin sets one)", async () => {
    const plans = (await c.query(`SELECT "code", "months", "price", "isActive" FROM "SubscriptionPlan" ORDER BY "sortOrder"`)).rows;
    expect(plans).toEqual([
      { code: "MONTHLY", months: 1, price: null, isActive: true },
      { code: "QUARTERLY", months: 3, price: null, isActive: true },
      { code: "HALF_YEARLY", months: 6, price: null, isActive: true },
      { code: "YEARLY", months: 12, price: null, isActive: true },
    ]);
  });

  it("the database protects the original trial and the history", async () => {
    const err = async (sql: string) => (await c.query(sql).then(() => "OK", (e) => e.message)) as string;
    expect(await err(`UPDATE "Subscription" SET "trialStartsAt" = "trialStartsAt" - interval '1 day'`)).toMatch(/original trial/);
    expect(await err(`UPDATE "Subscription" SET "originalTrialEndsAt" = "originalTrialEndsAt" + interval '1 day'`)).toMatch(/original trial/);
    expect(await err(`UPDATE "Subscription" SET "trialEndsAt" = "trialEndsAt" + interval '30 days'`)).toMatch(/recorded trial extension/);
    expect(await err(`UPDATE "Subscription" SET "trialEndsAt" = "trialEndsAt" - interval '1 day'`)).toMatch(/moved forward/);
    expect(await err(`DELETE FROM "Subscription"`)).toMatch(/cannot be deleted/);
    expect(await err(`UPDATE "SubscriptionEvent" SET "reason" = 'x'`)).toMatch(/append-only/);
    expect(await err(`DELETE FROM "SubscriptionEvent"`)).toMatch(/append-only/);
    // A properly recorded extension is accepted.
    await c.query("BEGIN");
    await c.query(`INSERT INTO "SubscriptionEvent" ("pharmacyId","type","source","days","reason","previousTrialEndsAt","newTrialEndsAt") SELECT 1,'TRIAL_EXTENDED','platform',2,'test',"trialEndsAt","trialEndsAt"+interval '2 days' FROM "Subscription"`);
    expect(await err(`UPDATE "Subscription" SET "trialEndsAt" = "trialEndsAt" + interval '2 days'`)).toBe("OK");
    await c.query("ROLLBACK");
  });
});

describe("M3 migration on an empty database (fresh install)", () => {
  it("creates no pharmacy and no subscription; plans are seeded", async () => {
    const c = await freshDb("pharmacy_test_m3_empty");
    try {
      for (const m of all) await c.query(readFileSync(join(MIGRATIONS, m, "migration.sql"), "utf8"));
      const q = async (sql: string) => Number((await c.query(sql)).rows[0].count);
      expect(await q(`SELECT count(*) FROM "Pharmacy"`)).toBe(0);
      expect(await q(`SELECT count(*) FROM "Subscription"`)).toBe(0);
      expect(await q(`SELECT count(*) FROM "SubscriptionEvent"`)).toBe(0);
      expect(await q(`SELECT count(*) FROM "SubscriptionPlan"`)).toBe(4);
    } finally {
      await c.end();
    }
  });
});
