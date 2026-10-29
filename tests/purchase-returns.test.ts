import { describe, expect, it } from "vitest";
import { testDb as db, PHARMACY_A } from "./db";
import { asAdmin, call, key, makeMedicine, makeSupplier, purchaseRow, supplierRow } from "./helpers";
import { createPurchase } from "./purchase-helpers";
import * as returns from "@/app/api/purchase-returns/route";
import * as payments from "@/app/api/suppliers/[id]/payments/route";
import * as purchaseVoid from "@/app/api/purchases/[id]/void/route";
import { reconcileSuppliers } from "@/lib/supplier-reconcile";

async function purchaseWithLine(o: { paid?: number; discount?: number; vat?: number; free?: number } = {}) {
  const s = await makeSupplier();
  const med = await makeMedicine();
  const r = await createPurchase({
    supplierId: s.id,
    paid: o.paid,
    lines: [{ medicineId: med.id, batchNumber: "RB-1", quantity: 10, freeQuantity: o.free ?? 0, purchaseRate: 100, discount: o.discount ?? 0, vat: o.vat ?? 0 }],
  });
  const batch = await db.medicineBatch.findFirstOrThrow({ where: { batchNumber: "RB-1" } });
  return { s, med, purchase: r.body, batch };
}

const ret = (body: Record<string, unknown>) => call(returns.POST, { body });

describe("purchase returns", () => {
  it("credits the net purchase rate (discount and VAT included) against its purchase", async () => {
    await asAdmin();
    const { s, med, purchase, batch } = await purchaseWithLine({ discount: 100, vat: 117 }); // line = 1000 - 100 + 117 = 1017
    const r = await ret({ purchaseId: purchase.id, reason: "Damaged", items: [{ medicineId: med.id, batchId: batch.id, quantity: 2 }] });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ totalAmount: 203.4, purchaseId: purchase.id, supplierId: s.id, returnNo: `PRN-${String(r.body.id).padStart(6, "0")}` });
    expect(r.body.items[0]).toMatchObject({ unitCredit: 101.7, purchaseRate: 100, amount: 203.4 });
    expect((await purchaseRow(purchase.id)).returnedAmount).toBe(203.4);
    expect((await supplierRow(s.id)).dueAmount).toBe(813.6);
    expect((await db.medicineBatch.findUniqueOrThrow({ where: { id: batch.id } })).quantity).toBe(8);
    const st = await db.stockTransaction.findFirstOrThrow({ where: { type: "PURCHASE_RETURN" } });
    expect(st).toMatchObject({ purchaseId: purchase.id, supplierId: s.id, quantityOut: 2 });
  });

  it("turns a return on a fully paid purchase into supplier advance", async () => {
    await asAdmin();
    const { s, med, purchase, batch } = await purchaseWithLine({ paid: 1_000 });
    await ret({ purchaseId: purchase.id, items: [{ medicineId: med.id, batchId: batch.id, quantity: 3 }] });
    const p = await purchaseRow(purchase.id);
    expect([p.paidAmount, p.returnedAmount]).toEqual([700, 300]);
    expect((await supplierRow(s.id)).dueAmount).toBe(-300);
    expect((await reconcileSuppliers(db)).clean).toBe(true);
  });

  it("does not credit free units beyond the line amount", async () => {
    await asAdmin();
    const { s, med, purchase, batch } = await purchaseWithLine({ free: 2 }); // 10 paid + 2 free, line 1000
    const r = await ret({ purchaseId: purchase.id, items: [{ medicineId: med.id, batchId: batch.id, quantity: 12 }] });
    expect(r.body.totalAmount).toBe(1_000);
    expect((await supplierRow(s.id)).dueAmount).toBe(0);
    const again = await ret({ purchaseId: purchase.id, items: [{ medicineId: med.id, batchId: batch.id, quantity: 1 }] });
    expect(again.status).toBe(400);
  });

  it("limits quantity to what was purchased and is still in stock", async () => {
    await asAdmin();
    const { med, purchase, batch } = await purchaseWithLine();
    expect((await ret({ purchaseId: purchase.id, items: [{ medicineId: med.id, batchId: batch.id, quantity: 11 }] })).status).toBe(400);
    expect((await ret({ purchaseId: purchase.id, items: [{ medicineId: med.id, batchId: batch.id, quantity: 6 }] })).status).toBe(201);
    expect((await ret({ purchaseId: purchase.id, items: [{ medicineId: med.id, batchId: batch.id, quantity: 5 }] })).status).toBe(400);
    expect((await ret({ purchaseId: purchase.id, items: [{ medicineId: med.id, batchId: batch.id, quantity: 0 }] })).status).toBe(400);
  });

  it("forces the purchase's supplier and requires the purchase for app-purchased stock", async () => {
    await asAdmin();
    const { med, purchase, batch } = await purchaseWithLine();
    const other = await makeSupplier();
    expect((await ret({ purchaseId: purchase.id, supplierId: other.id, items: [{ medicineId: med.id, batchId: batch.id, quantity: 1 }] })).status).toBe(400);
    const unlinked = await ret({ items: [{ medicineId: med.id, batchId: batch.id, quantity: 1 }] });
    expect(unlinked.status).toBe(400);
    expect(unlinked.body.error).toContain("select the purchase");
  });

  it("refuses returns against a voided purchase and blocks voiding a purchase with returns", async () => {
    await asAdmin();
    const a = await purchaseWithLine();
    await ret({ purchaseId: a.purchase.id, items: [{ medicineId: a.med.id, batchId: a.batch.id, quantity: 1 }] });
    expect((await call(purchaseVoid.POST, { params: { id: String(a.purchase.id) }, body: { reason: "Mistake" } })).status).toBe(409);

    const med = await makeMedicine();
    const b = await createPurchase({ supplierId: a.s.id, lines: [{ medicineId: med.id, batchNumber: "RV-1", quantity: 5, purchaseRate: 10 }] });
    const batchB = await db.medicineBatch.findFirstOrThrow({ where: { batchNumber: "RV-1" } });
    expect((await call(purchaseVoid.POST, { params: { id: String(b.body.id) }, body: { reason: "Mistake" } })).status).toBe(200);
    await db.medicineBatch.update({ where: { id: batchB.id }, data: { quantity: 5 } }); // stock back for the attempt
    expect((await ret({ purchaseId: b.body.id, items: [{ medicineId: med.id, batchId: batchB.id, quantity: 1 }] })).status).toBe(409);
  });

  it("handles legacy stock that never came through a purchase (batch supplier, batch rate)", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const med = await makeMedicine();
    const batch = await db.medicineBatch.create({
      data: { pharmacyId: PHARMACY_A, medicineId: med.id, batchNumber: "SEED-1", purchaseRate: 25, sellingRate: 30, quantity: 40, expiryDate: new Date("2028-01-01"), supplierId: s.id },
    });
    await call(payments.POST, { params: { id: String(s.id) }, body: { amount: 10, method: "CASH", idempotencyKey: key() } });
    const r = await ret({ items: [{ medicineId: med.id, batchId: batch.id, quantity: 4 }] });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ purchaseId: null, supplierId: s.id, totalAmount: 100 });
    expect((await supplierRow(s.id)).dueAmount).toBe(-110);
  });
});
