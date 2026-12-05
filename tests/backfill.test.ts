import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetDatabase, testDb as db } from "./db";

// The backfill runs between migration 20261007000000_supplier_ledger and
// 20261007000100_supplier_constraints, so legacy data may still contain duplicate
// invoice numbers. Put the test schema into that intermediate state for these tests.
beforeEach(async () => {
  await db.$executeRawUnsafe(`DROP INDEX IF EXISTS "Purchase_pharmacyId_supplierId_invoiceNo_key"`);
  await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Purchase_supplierId_invoiceNo_idx" ON "Purchase"("supplierId", "invoiceNo")`);
});
afterEach(async () => {
  await resetDatabase();
  await db.$executeRawUnsafe(`DROP INDEX IF EXISTS "Purchase_supplierId_invoiceNo_idx"`);
  await db.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "Purchase_pharmacyId_supplierId_invoiceNo_key" ON "Purchase"("pharmacyId", "supplierId", "invoiceNo")`);
});
import { seedLegacyScenario } from "./legacy-fixture";
import { runSupplierBackfill } from "@/lib/supplier-backfill";
import { reconcileSuppliers } from "@/lib/supplier-reconcile";
import { getSupplierLedger } from "@/lib/supplier-ledger";

const snapshot = async () => ({
  suppliers: await db.supplier.findMany({ orderBy: { id: "asc" } }),
  payments: await db.supplierPayment.findMany({ orderBy: { id: "asc" } }),
  purchases: await db.purchase.findMany({ orderBy: { id: "asc" } }),
  returns: await db.purchaseReturn.findMany({ orderBy: { id: "asc" } }),
  allocations: await db.supplierPaymentAllocation.count(),
});

describe("supplier ledger backfill", () => {
  it("dry-run reports the outcome and writes nothing", async () => {
    const sc = await seedLegacyScenario(db);
    const before = await snapshot();
    const report = await runSupplierBackfill(db, { apply: false });
    expect(await snapshot()).toEqual(before);

    expect(report.mode).toBe("dry-run");
    const row = (k: string) => report.suppliers.find((r) => r.supplierId === sc.ids[k as keyof typeof sc.ids])!;
    for (const [k, v] of Object.entries(sc.expected)) expect(row(k).newBalance, k).toBe(v);
    expect(row("s3").notes.map((n) => n.code)).toContain("CANCELLED_PURCHASE_PAYMENT_TO_ADVANCE");
    expect(row("s3").unexplainedDifference).toBe(0);
    expect(row("s4").backfillPaymentsCreated).toBe(1);
    expect(row("s5").notes.map((n) => n.code)).toContain("EXCESS_PAYMENT_TO_ADVANCE");
    expect(row("s5").unexplainedDifference).toBe(0);
    expect(row("s7").returnsLinked).toBe(1);
    expect(row("s8").notes.map((n) => n.code)).toContain("RETURN_UNLINKED");
    expect(row("s9").unexplainedDifference).toBe(-123.45);
    expect(row("s1").difference).toBe(0);
    expect(report.blockingIssues.duplicateInvoices).toHaveLength(1);
    expect(report.warnings.supplierlessUnpaidPurchases).toEqual([
      { purchaseId: sc.orphanPurchaseId, reference: expect.any(String), unpaid: 2000 },
    ]);
    expect(report.ok).toBe(false); // duplicate invoice blocks the constraints migration
    expect(report.suppliers.every((r) => r.issuesAfter.length === 0)).toBe(true);
  });

  it("apply produces the dry-run figures, reconciles clean, and is idempotent", async () => {
    const sc = await seedLegacyScenario(db);
    const dry = await runSupplierBackfill(db, { apply: false });
    const applied = await runSupplierBackfill(db, { apply: true });
    expect(applied.suppliers.map((r) => [r.supplierId, r.newBalance])).toEqual(dry.suppliers.map((r) => [r.supplierId, r.newBalance]));

    const s1 = await db.supplier.findUniqueOrThrow({ where: { id: sc.ids.s1 } });
    expect(s1.dueAmount).toBe(50_000);
    expect(s1.legacyDueAmount).toBe(50_000);
    const p1 = await db.purchase.findUniqueOrThrow({ where: { id: sc.s1PurchaseId } });
    expect(p1.paidAmount).toBe(50_000); // 30,000 up front + 20,000 later payment allocated FIFO

    const payments = await db.supplierPayment.findMany({ where: { supplierId: sc.ids.s1 }, orderBy: { id: "asc" } });
    expect(payments.map((p) => p.paymentNo)).toEqual(payments.map((p) => `SPR-${String(p.id).padStart(6, "0")}`));
    expect(payments[0].source).toBe("PURCHASE_UPFRONT");
    expect(payments[0].createdById).toBe(sc.adminId);

    const r7 = await db.purchaseReturn.findUniqueOrThrow({ where: { id: sc.s7ReturnId }, include: { items: true } });
    expect(r7.purchaseId).toBe(sc.s7PurchaseId);
    expect(r7.items[0].purchaseItemId).not.toBeNull();
    expect((await db.purchase.findUniqueOrThrow({ where: { id: sc.s7PurchaseId } })).returnedAmount).toBe(200);

    const s6Alloc = await db.supplierPaymentAllocation.findMany({ where: { supplierId: sc.ids.s6 } });
    expect(s6Alloc).toEqual([expect.objectContaining({ purchaseId: null, amount: 10_000 })]);

    const ledger = await getSupplierLedger(db, sc.ids.s1);
    expect(ledger.entries.map((e) => [e.type, e.debit, e.credit, e.balance])).toEqual([
      ["PURCHASE", 100_000, 0, 100_000],
      ["PAYMENT", 0, 30_000, 70_000],
      ["PAYMENT", 0, 20_000, 50_000],
    ]);

    const rec = await reconcileSuppliers(db);
    expect(rec.rows.filter((r) => r.issues.length)).toEqual([]);

    const before = await snapshot();
    const again = await runSupplierBackfill(db, { apply: true });
    expect(again.suppliers.every((r) => r.alreadyBackfilled)).toBe(true);
    expect(await snapshot()).toEqual(before);
  });
});
