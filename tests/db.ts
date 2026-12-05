// Test database client: the generated test-only Prisma client (see global-setup.ts)
// connected through the pg driver adapter. Typed as the app's PrismaClient so the
// application code under test gets the exact same API.
import { createRequire } from "node:module";
import { join } from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import type { PrismaClient } from "@prisma/client";

const requireFromHere = createRequire(__filename);
const { PrismaClient: TestPrismaClient } = requireFromHere(
  join(__dirname, "..", "node_modules", ".cache", "pms-test", "client")
) as { PrismaClient: new (opts: unknown) => PrismaClient };

/** A test Prisma client for another (disposable) test database, e.g. a migration copy. */
export function newTestClient(connectionString: string): PrismaClient {
  return new TestPrismaClient({ adapter: new PrismaPg({ connectionString }) });
}

const g = globalThis as unknown as { __pmsTestDb?: PrismaClient };
export const testDb: PrismaClient =
  g.__pmsTestDb ?? new TestPrismaClient({ adapter: new PrismaPg({ connectionString: process.env.TEST_DATABASE_URL! }) });
g.__pmsTestDb = testDb;

// TRUNCATE is used only by tests: it does not fire the AuditLog append-only row triggers.
const TABLES = [
  "AuditLog", "LoginThrottle", "SaleRevision", "PurchaseDraft",
  "ImportJob", "CustomerAdjustment", "CustomerPaymentAllocation",
  "SubscriptionEvent", "SubscriptionPeriod", "Subscription", "SubscriptionPlan",
  "DocumentSequence",
  "SupplierPaymentAllocation", "StockTransaction", "ReturnItem", "Return", "PurchaseReturnItem", "PurchaseReturn",
  "SaleItem", "Sale", "PurchaseItem", "SupplierPayment", "CustomerPayment", "Purchase",
  "MedicineBatch", "Medicine", "Supplier", "Customer", "ShopSettings", "User", "Pharmacy",
];

/** Pharmacy that test fixtures and helpers use by default ("Pharmacy A", id 1). */
export const PHARMACY_A = 1;
export const testPharmacy = { id: PHARMACY_A };

/**
 * Give a test pharmacy a running 14-day trial starting at `start` (default: the current
 * clock), so the existing business tests run as an ordinary trial pharmacy.
 */
export async function giveTrial(pharmacyId: number, start: Date = currentNow()) {
  const end = new Date(start.getTime() + 336 * 3_600_000);
  await testDb.subscription.create({ data: { pharmacyId, trialStartsAt: start, originalTrialEndsAt: end, trialEndsAt: end } });
  await testDb.subscriptionEvent.create({ data: { pharmacyId, type: "TRIAL_STARTED", source: "platform", days: 14, newTrialEndsAt: end, createdAt: start } });
}
function currentNow(): Date {
  const fake = (globalThis as unknown as { __pmsFakeClock?: number | null }).__pmsFakeClock;
  return fake != null ? new Date(fake) : new Date();
}

/** Create another pharmacy (e.g. "Pharmacy B" for isolation tests), with a running trial. */
export async function makePharmacy(code: string, name = `Pharmacy ${code}`) {
  const p = await testDb.pharmacy.create({ data: { code, name } });
  await giveTrial(p.id);
  return p;
}

/** The plans the M3 migration seeds (re-created after each TRUNCATE). */
export const SEED_PLANS = [
  { code: "MONTHLY", name: "Monthly", description: "1 month", months: 1, sortOrder: 10 },
  { code: "QUARTERLY", name: "Quarterly", description: "3 months", months: 3, sortOrder: 20 },
  { code: "HALF_YEARLY", name: "Half-yearly", description: "6 months", months: 6, sortOrder: 30 },
  { code: "YEARLY", name: "Yearly", description: "12 months", months: 12, sortOrder: 40 },
];

export async function resetDatabase() {
  await testDb.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.map((t) => `"${t}"`).join(", ")} RESTART IDENTITY CASCADE;`);
  await testDb.pharmacy.create({ data: { id: PHARMACY_A, code: "PH-A", name: "Pharmacy A" } });
  await testDb.$executeRawUnsafe(`SELECT setval(pg_get_serial_sequence('"Pharmacy"', 'id'), 1)`);
  testPharmacy.id = PHARMACY_A;
  (globalThis as unknown as { __pmsFakeClock?: number | null }).__pmsFakeClock = null;
  await giveTrial(PHARMACY_A);
  await testDb.subscriptionPlan.createMany({ data: SEED_PLANS });
}
