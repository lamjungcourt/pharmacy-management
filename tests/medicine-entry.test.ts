// Adding a medicine with stock records a real purchase linked to the vendor, through
// the same path as the Purchases page — nothing has to be entered twice.
import { describe, expect, it } from "vitest";
import { testDb as db } from "./db";
import { asAdmin, asCashier, call, key, makeSupplier, supplierRow } from "./helpers";
import { createPurchase } from "./purchase-helpers";
import * as medicines from "@/app/api/medicines/route";
import * as medicineDetail from "@/app/api/medicines/[id]/route";
import * as purchases from "@/app/api/purchases/route";
import * as payments from "@/app/api/suppliers/[id]/payments/route";
import { getSupplierLedger } from "@/lib/supplier-ledger";
import { reconcileSuppliers } from "@/lib/supplier-reconcile";

const stock = { batchNumber: "B-100", quantity: 100, freeQuantity: 10, purchaseRate: 5, sellingRate: 8, expiryDate: "2028-06-30" };
const addMedicine = (body: Record<string, unknown>) =>
  call(medicines.POST, { body: { name: "Paracetamol", genericName: "Acetaminophen", strength: "500mg", ...body } });

describe("medicine entry linked to purchase and vendor", () => {
  it("creates the medicine, batch, purchase, stock movement and vendor due in one step", async () => {
    await asAdmin();
    const s = await makeSupplier({ name: "Himal Pharma" });
    const r = await addMedicine({ ...stock, supplierId: s.id, invoiceNo: "INV-77", purchaseDate: "2026-10-03", paymentType: "CREDIT", idempotencyKey: key() });
    expect(r.status).toBe(201);
    expect(r.body.sku).toMatch(/^MED-\d{5}$/);
    expect(r.body.purchase).toMatchObject({ invoiceNo: "INV-77", supplierId: s.id, totalAmount: 500, dueAmount: 500 });

    const batch = await db.medicineBatch.findFirstOrThrow({ where: { medicineId: r.body.id } });
    expect(batch).toMatchObject({ batchNumber: "B-100", quantity: 110, purchaseRate: 5, sellingRate: 8, supplierId: s.id });
    const item = await db.purchaseItem.findFirstOrThrow({ where: { medicineId: r.body.id } });
    expect(item).toMatchObject({ purchaseId: r.body.purchase.id, batchId: batch.id, quantity: 100, freeQuantity: 10, amount: 500 });
    const txn = await db.stockTransaction.findFirstOrThrow({ where: { medicineId: r.body.id } });
    expect(txn).toMatchObject({ type: "PURCHASE", quantityIn: 110, purchaseId: r.body.purchase.id, supplierId: s.id, balanceAfter: 110 });

    expect((await supplierRow(s.id)).dueAmount).toBe(500);
    const ledger = await getSupplierLedger(db, s.id);
    expect(ledger.entries.map((e) => [e.type, e.reference, e.debit])).toEqual([["PURCHASE", "INV-77", 500]]);

    // The same purchase appears in Purchases and in the medicine's own history.
    const list = await call(purchases.GET, { url: "/api/purchases" });
    expect(list.body.map((p: any) => p.id)).toContain(r.body.purchase.id);
    const detail = await call(medicineDetail.GET, { params: { id: String(r.body.id) } });
    expect(detail.body.purchaseHistory).toEqual([expect.objectContaining({ purchaseId: r.body.purchase.id, supplier: { id: s.id, name: "Himal Pharma" } })]);
    expect((await reconcileSuppliers(db)).clean).toBe(true);
  });

  it("paid in full with a vendor gives a payment receipt and no due", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const r = await addMedicine({ ...stock, supplierId: s.id, paymentType: "CASH", paymentMethod: "CASH", idempotencyKey: key() });
    expect(r.status).toBe(201);
    expect(r.body.purchase).toMatchObject({ paymentType: "CASH", paidAmount: 500, dueAmount: 0 });
    expect(r.body.purchase.upfrontPayment.paymentNo).toMatch(/^SPR-\d{6}$/);
    expect((await supplierRow(s.id)).dueAmount).toBe(0);
  });

  it("part payment and existing supplier advance follow the same FIFO rules as Purchases", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const older = await createPurchase({ supplierId: s.id, total: 300, date: "2026-10-01" });
    // Part-paid: Rs. 200 paid now settles the older Rs. 300 purchase first (FIFO).
    const r = await addMedicine({ ...stock, supplierId: s.id, paymentType: "CREDIT", paidAmount: 200, paymentMethod: "BANK", paymentReference: "TXN-1", purchaseDate: "2026-10-03", idempotencyKey: key() });
    expect(r.status).toBe(201);
    expect(r.body.purchase).toMatchObject({ paidNowAppliedToOlderDues: 200, dueAmount: 500 });
    expect((await db.purchase.findUniqueOrThrow({ where: { id: older.body.id } })).paidAmount).toBe(200);
    expect((await supplierRow(s.id)).dueAmount).toBe(600);

    // Pay 1,000: clears 600 due, Rs. 400 advance is used by the next medicine purchase.
    await call(payments.POST, { params: { id: String(s.id) }, body: { amount: 1000, method: "CASH", paidDate: "2026-10-04", idempotencyKey: key() } });
    const next = await addMedicine({ name: "Cetirizine", strength: "10mg", ...stock, batchNumber: "C-1", supplierId: s.id, paymentType: "CREDIT", idempotencyKey: key() });
    expect(next.body.purchase).toMatchObject({ advanceApplied: 400, dueAmount: 100 });
    expect((await supplierRow(s.id)).dueAmount).toBe(100);
    expect((await reconcileSuppliers(db)).clean).toBe(true);
  });

  it("refuses credit without a vendor and leaves nothing half-saved", async () => {
    await asAdmin();
    const r = await addMedicine({ ...stock, paymentType: "CREDIT", idempotencyKey: key() });
    expect(r.status).toBe(400);
    expect(await db.medicine.count()).toBe(0);
    const bad = await addMedicine({ ...stock, expiryDate: "", supplierId: (await makeSupplier()).id, idempotencyKey: key() });
    expect(bad.status).toBe(400);
    expect(await db.medicine.count()).toBe(0);
    expect(await db.purchase.count()).toBe(0);
  });

  it("rolls back the new medicine when the purchase fails (duplicate invoice)", async () => {
    await asAdmin();
    const s = await makeSupplier();
    await createPurchase({ supplierId: s.id, total: 100, invoiceNo: "INV-1" });
    const before = await db.medicine.count();
    const r = await addMedicine({ ...stock, supplierId: s.id, invoiceNo: "INV-1", paymentType: "CREDIT", idempotencyKey: key() });
    expect(r.status).toBe(409);
    expect(await db.medicine.count()).toBe(before);
  });

  it("a double-clicked save records one medicine and one purchase", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const k = key();
    const body = { ...stock, supplierId: s.id, paymentType: "CREDIT", idempotencyKey: k };
    const [a, b] = [await addMedicine(body), await addMedicine(body)];
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body.id).toBe(a.body.id);
    expect(await db.medicine.count()).toBe(1);
    expect(await db.purchase.count()).toBe(1);
    expect((await supplierRow(s.id)).dueAmount).toBe(500);
  });

  it("opening stock adds the batch without a purchase or anything owed", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const r = await addMedicine({ ...stock, entryType: "OPENING", supplierId: s.id, idempotencyKey: key() });
    expect(r.status).toBe(201);
    expect(r.body.purchase).toBeNull();
    expect(r.body.batches[0]).toMatchObject({ quantity: 110, supplierId: s.id });
    expect(await db.purchase.count()).toBe(0);
    expect(await db.stockTransaction.count({ where: { medicineId: r.body.id, type: "PURCHASE" } })).toBe(1);
    expect((await supplierRow(s.id)).dueAmount).toBe(0);
  });

  it("a cashier can add the medicine record but not stock", async () => {
    await asCashier();
    const denied = await addMedicine({ ...stock, idempotencyKey: key() });
    expect(denied.status).toBe(403);
    expect(await db.medicine.count()).toBe(0);
    const ok = await addMedicine({});
    expect(ok.status).toBe(201);
    expect(ok.body.batches).toEqual([]);
  });

  it("keeps a typed SKU, generates one when blank, and stops duplicates", async () => {
    await asAdmin();
    const typed = await addMedicine({ sku: "PCM-500" });
    expect(typed.body.sku).toBe("PCM-500");
    const dup = await addMedicine({ sku: "" });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toContain("already exists");
    const other = await addMedicine({ strength: "650mg" });
    expect(other.status).toBe(201);
    expect(other.body.sku).toMatch(/^MED-\d{5}$/);
    expect((await addMedicine({ name: "" })).status).toBe(400);
  });
});
