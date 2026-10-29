import { describe, expect, it } from "vitest";
import { testDb as db, PHARMACY_A } from "./db";
import { lockSupplier, rebalanceSupplier } from "@/lib/supplier-ledger";
import { reconcileSuppliers } from "@/lib/supplier-reconcile";

async function supplierWithHistory() {
  const s = await db.supplier.create({ data: { pharmacyId: PHARMACY_A, name: "Recon Co" } });
  const p = await db.purchase.create({ data: { pharmacyId: PHARMACY_A, supplierId: s.id, totalAmount: 1000, subtotal: 1000 } });
  await db.supplierPayment.create({ data: { pharmacyId: PHARMACY_A, supplierId: s.id, amount: 400, purchaseId: p.id } });
  await db.$transaction(async (tx) => {
    await lockSupplier(tx, s.id);
    await rebalanceSupplier(tx, s.id);
  });
  return { s, p };
}

describe("reconciliation", () => {
  it("is clean after normal operations", async () => {
    await supplierWithHistory();
    const r = await reconcileSuppliers(db);
    expect(r.clean).toBe(true);
    expect(r.totalPayable).toBe(600);
  });

  it("detects a tampered cached balance and --fix restores it", async () => {
    const { s } = await supplierWithHistory();
    await db.supplier.update({ where: { id: s.id }, data: { dueAmount: 99 } });
    const r = await reconcileSuppliers(db);
    expect(r.clean).toBe(false);
    expect(r.rows[0].issues.map((i) => i.code)).toContain("I1_SUPPLIER_BALANCE");
    const fixed = await reconcileSuppliers(db, { fix: true });
    expect(fixed.rows[0].fixed).toBe(true);
    expect((await db.supplier.findUniqueOrThrow({ where: { id: s.id } })).dueAmount).toBe(600);
  });

  it("detects over-allocation and incomplete FIFO; --fix rebuilds allocations", async () => {
    const { s, p } = await supplierWithHistory();
    const pay2 = await db.supplierPayment.create({ data: { pharmacyId: PHARMACY_A, supplierId: s.id, amount: 300 } });
    // stray allocation that over-settles the purchase, plus an unapplied credit
    await db.supplierPaymentAllocation.create({ data: { pharmacyId: PHARMACY_A, supplierId: s.id, paymentId: pay2.id, purchaseId: p.id, amount: 300 } });
    await db.supplierPaymentAllocation.create({ data: { pharmacyId: PHARMACY_A, supplierId: s.id, paymentId: pay2.id, purchaseId: p.id, amount: 300 } });
    const r = await reconcileSuppliers(db);
    const codes = r.rows[0].issues.map((i) => i.code);
    expect(codes).toContain("I4_PAYMENT_OVER_ALLOCATED");
    const fixed = await reconcileSuppliers(db, { fix: true });
    expect(fixed.rows[0].fixed).toBe(true);
    const purchase = await db.purchase.findUniqueOrThrow({ where: { id: p.id } });
    expect(purchase.paidAmount).toBe(700);
    expect((await db.supplier.findUniqueOrThrow({ where: { id: s.id } })).dueAmount).toBe(300);
  });

  it("flags allocations left on a voided payment", async () => {
    const { s } = await supplierWithHistory();
    await db.supplierPayment.updateMany({ where: { supplierId: s.id }, data: { status: "VOIDED" } });
    const r = await reconcileSuppliers(db);
    expect(r.rows[0].issues.map((i) => i.code)).toContain("I3_VOIDED_PAYMENT_ALLOCATED");
    const fixed = await reconcileSuppliers(db, { fix: true });
    expect(fixed.rows[0].fixed).toBe(true);
    expect((await db.supplier.findUniqueOrThrow({ where: { id: s.id } })).dueAmount).toBe(1000);
  });
});
