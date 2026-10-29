// M2 correction: stock adjustment is OFF by default for cashiers and can be granted
// explicitly. When allowed: reason required, atomic, audited, never negative, isolated.
import { describe, expect, it } from "vitest";
import { testDb as db, PHARMACY_A, makePharmacy } from "./db";
import { call, loginAs, makeMedicine, makeUser } from "./helpers";
import { DEFAULT_CASHIER_PERMISSIONS, resolvePermissions } from "@/lib/permissions";
import * as stock from "@/app/api/stock/adjust/route";
import * as userDetail from "@/app/api/users/[id]/route";

async function batch(qty: number, pharmacyId = PHARMACY_A) {
  const m = await makeMedicine("Amoxicillin", pharmacyId);
  return db.medicineBatch.create({ data: { pharmacyId, medicineId: m.id, batchNumber: `ADJ-${m.id}`, purchaseRate: 10, sellingRate: 12, quantity: qty, expiryDate: new Date("2028-12-31") } });
}
const state = async (batchId: number) => ({
  qty: (await db.medicineBatch.findUniqueOrThrow({ where: { id: batchId } })).quantity,
  tx: await db.stockTransaction.count({ where: { batchId } }),
  audit: await db.auditLog.count({ where: { action: "STOCK_ADJUSTED", entityId: String(batchId) } }),
});

describe("stock adjustment permission", () => {
  it("is not in the default cashier permissions; stock view is", () => {
    expect(DEFAULT_CASHIER_PERMISSIONS.stock).toEqual(["view"]);
    expect(resolvePermissions("CASHIER", null).stock).toEqual(["view"]);
    expect(resolvePermissions("PHARMACY_ADMIN", null).stock).toEqual(["view", "edit"]);
  });

  it("a default cashier is refused and nothing changes", async () => {
    const b = await batch(20);
    await loginAs(await makeUser("CASHIER"));
    const r = await call(stock.POST, { body: { batchId: b.id, delta: -2, reason: "damaged box" } });
    expect(r.status).toBe(403);
    expect(await state(b.id)).toEqual({ qty: 20, tx: 0, audit: 0 });
  });

  it("the Pharmacy Admin can grant it; the cashier can then adjust (with reason, audited)", async () => {
    const b = await batch(20);
    const cashier = await makeUser("CASHIER");
    const admin = await makeUser("ADMIN");
    await loginAs(admin);
    const g = await call(userDetail.PUT, { method: "PUT", params: { id: String(cashier.id) }, body: { permissions: { ...DEFAULT_CASHIER_PERMISSIONS, stock: ["view", "edit"] } } });
    expect(g.status).toBe(200);
    expect(await db.auditLog.count({ where: { action: "USER_PERMISSIONS_CHANGED", entityId: String(cashier.id) } })).toBe(1);
    await loginAs(cashier);
    const r = await call(stock.POST, { body: { batchId: b.id, delta: -3, type: "DAMAGED", reason: "Broken strip" } });
    expect(r.status).toBe(200);
    expect(await state(b.id)).toEqual({ qty: 17, tx: 1, audit: 1 });
    const row = await db.auditLog.findFirstOrThrow({ where: { action: "STOCK_ADJUSTED" } });
    expect(row).toMatchObject({ pharmacyId: PHARMACY_A, category: "BUSINESS", actorUserId: cashier.id, actorRole: "CASHIER", entity: "MedicineBatch", reason: "Broken strip" });
    expect(row.metadata).toMatchObject({ delta: -3, before: 20, after: 17, type: "DAMAGED" });
    const st = await db.stockTransaction.findFirstOrThrow({ where: { batchId: b.id } });
    expect(st).toMatchObject({ type: "DAMAGED", quantityOut: 3, balanceAfter: 17, reference: "Broken strip", userId: cashier.id });
  });

  it("a reason is mandatory, the change must be a whole non-zero number", async () => {
    const b = await batch(20);
    await loginAs(await makeUser("ADMIN"));
    for (const body of [
      { batchId: b.id, delta: 5 },
      { batchId: b.id, delta: 5, reason: "  " },
      { batchId: b.id, delta: 5, reason: "x" },
      { batchId: b.id, delta: 0, reason: "counted" },
      { batchId: b.id, delta: 1.5, reason: "counted" },
    ]) {
      const r = await call(stock.POST, { body });
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(await state(b.id)).toEqual({ qty: 20, tx: 0, audit: 0 });
  });

  it("stock can never go negative, even with simultaneous adjustments", async () => {
    const b = await batch(5);
    await loginAs(await makeUser("ADMIN"));
    const bad = await call(stock.POST, { body: { batchId: b.id, delta: -6, reason: "too much" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/negative/);
    // Three parallel -2 requests on 5 units: at most two can succeed.
    const rs = await Promise.all([1, 2, 3].map(() => call(stock.POST, { body: { batchId: b.id, delta: -2, reason: "parallel" } })));
    const ok = rs.filter((r) => r.status === 200).length;
    const s = await state(b.id);
    expect(ok).toBe(2);
    expect(s).toEqual({ qty: 1, tx: 2, audit: 2 });
    expect(s.qty).toBeGreaterThanOrEqual(0);
  });

  it("is atomic: if the audit write fails, the stock change is rolled back", async () => {
    const b = await batch(20);
    await loginAs(await makeUser("ADMIN"));
    // Make the audit insert fail inside the transaction (temporary test-only trigger).
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_fail_audit() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(`CREATE TRIGGER test_fail_audit BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION test_fail_audit()`);
    try {
      const r = await call(stock.POST, { body: { batchId: b.id, delta: 4, reason: "recount" } });
      expect(r.status).toBeGreaterThanOrEqual(400); // refused, not saved
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER test_fail_audit ON "AuditLog"`);
      await db.$executeRawUnsafe(`DROP FUNCTION test_fail_audit()`);
    }
    expect(await state(b.id)).toEqual({ qty: 20, tx: 0, audit: 0 });
  });

  it("Pharmacy A/B isolation: a granted cashier of A cannot adjust B's batch", async () => {
    const pb = await makePharmacy("PH-B");
    const bBatch = await batch(30, pb.id);
    await loginAs(await makeUser("CASHIER", PHARMACY_A, { permissions: { ...DEFAULT_CASHIER_PERMISSIONS, stock: ["view", "edit"] } }));
    const r = await call(stock.POST, { body: { batchId: bBatch.id, delta: -5, reason: "cross pharmacy" } });
    expect(r.status).toBe(404);
    expect(await state(bBatch.id)).toEqual({ qty: 30, tx: 0, audit: 0 });
  });
});
