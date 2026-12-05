import { describe, expect, it } from "vitest";
import { testDb as db } from "./db";
import { asAdmin, call, key, makeMedicine, makeSupplier, purchaseRow, supplierRow } from "./helpers";
import { createPurchase } from "./purchase-helpers";
import * as purchaseDetail from "@/app/api/purchases/[id]/route";
import * as purchaseVoid from "@/app/api/purchases/[id]/void/route";
import * as purchases from "@/app/api/purchases/route";
import * as payments from "@/app/api/suppliers/[id]/payments/route";
import * as voidPayment from "@/app/api/supplier-payments/[id]/void/route";
import { reconcileSuppliers } from "@/lib/supplier-reconcile";
import { getSupplierLedger } from "@/lib/supplier-ledger";

const pay = (supplierId: number, amount: number, extra: Record<string, unknown> = {}) =>
  call(payments.POST, { params: { id: String(supplierId) }, body: { amount, method: "CASH", idempotencyKey: key(), paidDate: "2026-10-02", ...extra } });

describe("purchase creation and payment", () => {
  it("records an unpaid credit purchase as fully due", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const r = await createPurchase({ supplierId: s.id, total: 100_000 });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ totalAmount: 100_000, paidAmount: 0, dueAmount: 100_000, advanceApplied: 0, supplierBalance: 100_000 });
    expect(await db.supplierPayment.count()).toBe(0);
  });

  it("records a part-paid purchase with a linked up-front payment (requirement example)", async () => {
    const admin = await asAdmin();
    const s = await makeSupplier({ name: "ABC Pharma" });
    const r = await createPurchase({ supplierId: s.id, total: 100_000, paid: 30_000, method: "BANK", invoiceNo: "PUR-001" });
    expect(r.body).toMatchObject({ paidAmount: 30_000, dueAmount: 70_000, supplierBalance: 70_000 });
    const pays = await db.supplierPayment.findMany();
    expect(pays).toEqual([expect.objectContaining({ source: "PURCHASE_UPFRONT", purchaseId: r.body.id, amount: 30_000, method: "BANK", createdById: admin.id })]);
    await pay(s.id, 20_000, { paidDate: "2026-10-05" });
    expect((await purchaseRow(r.body.id)).paidAmount).toBe(50_000);
    expect((await supplierRow(s.id)).dueAmount).toBe(50_000);
    const ledger = await getSupplierLedger(db, s.id);
    expect(ledger.entries.map((e) => [e.type, e.reference, e.debit, e.credit, e.balance])).toEqual([
      ["PURCHASE", "PUR-001", 100_000, 0, 100_000],
      ["PAYMENT", "SPR-000001", 0, 30_000, 70_000],
      ["PAYMENT", "SPR-000002", 0, 20_000, 50_000],
    ]);
  });

  it("records a cash purchase as fully paid", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const r = await createPurchase({ supplierId: s.id, total: 5_000, paid: 5_000, paymentType: "CASH" });
    expect(r.body).toMatchObject({ paidAmount: 5_000, dueAmount: 0, supplierBalance: 0 });
  });

  it("applies existing supplier advance to a new purchase automatically (approved rule)", async () => {
    await asAdmin();
    const s = await makeSupplier();
    await createPurchase({ supplierId: s.id, total: 70_000, date: "2026-10-01" });
    const p = await pay(s.id, 100_000);
    expect(p.body).toMatchObject({ appliedToDues: 70_000, advanceFromThisPayment: 30_000, payable: 0, advance: 30_000 });
    const r = await createPurchase({ supplierId: s.id, total: 50_000, date: "2026-10-03" });
    expect(r.body).toMatchObject({ advanceApplied: 30_000, paidAmount: 30_000, dueAmount: 20_000, supplierBalance: 20_000 });
    const sup = await supplierRow(s.id);
    expect(Math.max(0, -sup.dueAmount)).toBe(0); // advance used up
  });

  it("uses existing advance first, then the up-front payment; the rest of the payment becomes advance (FIFO)", async () => {
    await asAdmin();
    const s = await makeSupplier();
    await pay(s.id, 1_000, { paidDate: "2026-09-30" }); // pure advance, paid before the purchase (older credit)
    const r = await createPurchase({ supplierId: s.id, total: 3_000, paid: 2_500 });
    expect(r.body).toMatchObject({
      paidAmount: 3_000, dueAmount: 0, supplierBalance: -500,
      advanceApplied: 1_000, paidNowAppliedToThisPurchase: 2_000, paidNowAppliedToOlderDues: 0, paidNowKeptAsAdvance: 500,
    });
    const upfront = await db.supplierPayment.findFirstOrThrow({ where: { source: "PURCHASE_UPFRONT" }, include: { allocations: true } });
    expect(upfront.allocations).toEqual([expect.objectContaining({ purchaseId: r.body.id, amount: 2_000, releasedAt: null })]);
  });

  it.each([
    [{ paid: 6_000, total: 5_000 }, "more than the purchase total"],
    [{ paid: 1_000, total: 5_000, paymentType: "CASH" as const }, "paid in full"],
    [{ supplierId: null, paid: 0, total: 5_000 }, "Select the supplier"],
  ])("rejects inconsistent payment %j", async (o, msg) => {
    await asAdmin();
    const s = await makeSupplier();
    const r = await createPurchase({ supplierId: s.id, ...o });
    expect(r.status).toBe(400);
    expect(r.body.error).toContain(msg);
    expect(await db.purchase.count()).toBe(0);
    expect(await db.medicineBatch.count()).toBe(0);
  });

  it.each([
    [{ quantity: -5, purchaseRate: 10 }, "quantity"],
    [{ quantity: 0, purchaseRate: 10 }, "quantity"],
    [{ quantity: 1.5, purchaseRate: 10 }, "whole number"],
    [{ quantity: 5, purchaseRate: -10 }, "negative"],
    [{ quantity: 5, purchaseRate: 10, discount: 60 }, "discount cannot be more"],
  ])("rejects invalid line %j", async (line, msg) => {
    await asAdmin();
    const s = await makeSupplier();
    const med = await makeMedicine();
    const r = await createPurchase({ supplierId: s.id, lines: [{ medicineId: med.id, ...line }] });
    expect(r.status).toBe(400);
    expect(r.body.error).toContain(msg);
    expect(await db.purchase.count()).toBe(0);
  });

  it("rejects purchases for archived suppliers and duplicate invoices", async () => {
    await asAdmin();
    const archived = await makeSupplier({ isActive: false });
    expect((await createPurchase({ supplierId: archived.id, total: 100 })).status).toBe(409);
    const s = await makeSupplier();
    expect((await createPurchase({ supplierId: s.id, total: 100, invoiceNo: "INV-9" })).status).toBe(201);
    const dup = await createPurchase({ supplierId: s.id, total: 100, invoiceNo: "INV-9" });
    expect(dup.status).toBe(409);
  });

  it("records a double-submitted purchase only once (stock and money)", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const med = await makeMedicine();
    const k = key();
    const line = { medicineId: med.id, batchNumber: "DBL-1", quantity: 10, purchaseRate: 100 };
    const [a, b] = await Promise.all([
      createPurchase({ supplierId: s.id, lines: [line], paid: 400, idempotencyKey: k }),
      createPurchase({ supplierId: s.id, lines: [line], paid: 400, idempotencyKey: k }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(await db.purchase.count()).toBe(1);
    expect(await db.supplierPayment.count()).toBe(1);
    expect((await db.medicineBatch.findFirstOrThrow({ where: { batchNumber: "DBL-1" } })).quantity).toBe(10);
    expect((await supplierRow(s.id)).dueAmount).toBe(600);
  });

  it("handles many purchases from one supplier FIFO", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const p1 = await createPurchase({ supplierId: s.id, total: 1_000, date: "2026-10-01" });
    const p2 = await createPurchase({ supplierId: s.id, total: 2_000, date: "2026-10-02" });
    const p3 = await createPurchase({ supplierId: s.id, total: 3_000, date: "2026-10-03" });
    await pay(s.id, 2_500);
    expect([(await purchaseRow(p1.body.id)).paidAmount, (await purchaseRow(p2.body.id)).paidAmount, (await purchaseRow(p3.body.id)).paidAmount]).toEqual([1_000, 1_500, 0]);
    const list = await call(purchases.GET, { url: `/api/purchases?supplierId=${s.id}&outstanding=1` });
    expect(list.body.map((p: { id: number; dueAmount: number }) => [p.id, p.dueAmount])).toEqual([
      [p3.body.id, 3_000],
      [p2.body.id, 500],
    ]);
    expect((await reconcileSuppliers(db)).clean).toBe(true);
  });

  it("shows how a purchase was settled in its detail", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const p = await createPurchase({ supplierId: s.id, total: 1_000, paid: 300 });
    await pay(s.id, 200);
    const d = await call(purchaseDetail.GET, { params: { id: String(p.body.id) } });
    expect(d.body.purchase.dueAmount).toBe(500);
    expect(d.body.purchase.allocations.map((a: { amount: number; payment: { source: string } }) => [a.payment.source, a.amount])).toEqual([
      ["PURCHASE_UPFRONT", 300],
      ["MANUAL", 200],
    ]);
  });
});

describe("purchase void", () => {
  it("voids an unpaid purchase: reverses stock and the amount owed", async () => {
    const admin = await asAdmin();
    const s = await makeSupplier();
    const r = await createPurchase({ supplierId: s.id, total: 1_000 });
    const v = await call(purchaseVoid.POST, { params: { id: String(r.body.id) }, body: { reason: "Entered twice" } });
    expect(v.status).toBe(200);
    expect(v.body.purchase).toMatchObject({ status: "CANCELLED", cancelReason: "Entered twice", cancelledById: admin.id });
    expect((await supplierRow(s.id)).dueAmount).toBe(0);
    expect((await db.medicineBatch.findFirstOrThrow()).quantity).toBe(0);
    const adj = await db.stockTransaction.findFirstOrThrow({ where: { type: "ADJUSTMENT" } });
    expect(adj).toMatchObject({ userId: admin.id, supplierId: s.id, quantityOut: 10 });
  });

  it("turns money paid against a voided purchase into supplier advance (D4)", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const r = await createPurchase({ supplierId: s.id, total: 100_000, paid: 30_000 });
    await pay(s.id, 20_000);
    const v = await call(purchaseVoid.POST, { params: { id: String(r.body.id) }, body: { reason: "Wrong supplier invoice" } });
    expect(v.body.releasedPayments).toBe(50_000);
    expect(v.body.supplierBalance).toEqual({ balance: -50_000, payable: 0, advance: 50_000 });
    const ledger = await getSupplierLedger(db, s.id);
    expect(ledger.entries.map((e) => e.type)).toEqual(["PURCHASE", "PAYMENT", "PAYMENT", "PURCHASE_VOID"]);
    expect(ledger.closingBalance).toBe(-50_000);
    // and the advance settles the next purchase
    const next = await createPurchase({ supplierId: s.id, total: 60_000, date: "2026-10-04" });
    expect(next.body).toMatchObject({ advanceApplied: 50_000, dueAmount: 10_000, supplierBalance: 10_000 });
  });

  it("re-applies released payments to other open purchases first", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const p1 = await createPurchase({ supplierId: s.id, total: 1_000, date: "2026-10-01" });
    const p2 = await createPurchase({ supplierId: s.id, total: 1_000, date: "2026-10-02" });
    await pay(s.id, 1_000); // settles p1
    await call(purchaseVoid.POST, { params: { id: String(p1.body.id) }, body: { reason: "Duplicate" } });
    expect((await purchaseRow(p2.body.id)).paidAmount).toBe(1_000);
    expect((await supplierRow(s.id)).dueAmount).toBe(0);
  });

  it("blocks voiding when stock has moved, twice, or without a reason; DELETE is refused", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const r = await createPurchase({ supplierId: s.id, total: 1_000 });
    expect((await call(purchaseVoid.POST, { params: { id: String(r.body.id) }, body: {} })).status).toBe(400);
    expect((await call(purchaseDetail.DELETE, { method: "DELETE", params: { id: String(r.body.id) } })).status).toBe(405);
    await db.medicineBatch.updateMany({ data: { quantity: 3 } }); // some sold
    expect((await call(purchaseVoid.POST, { params: { id: String(r.body.id) }, body: { reason: "Mistake" } })).status).toBe(409);
    await db.medicineBatch.updateMany({ data: { quantity: 10 } });
    expect((await call(purchaseVoid.POST, { params: { id: String(r.body.id) }, body: { reason: "Mistake" } })).status).toBe(200);
    expect((await call(purchaseVoid.POST, { params: { id: String(r.body.id) }, body: { reason: "Mistake" } })).status).toBe(409);
  });
});

describe("purchase edit restrictions (D5)", () => {
  it("allows text edits always and line edits before any later payment", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const med = await makeMedicine();
    const r = await createPurchase({ supplierId: s.id, lines: [{ medicineId: med.id, batchNumber: "E1", quantity: 10, purchaseRate: 100 }], paid: 200 });
    const edit = await call(purchaseDetail.PUT, {
      method: "PUT",
      params: { id: String(r.body.id) },
      body: { notes: "corrected", items: [{ medicineId: med.id, batchNumber: "E1", quantity: 12, purchaseRate: 100, expiryDate: "2028-12-31" }] },
    });
    expect(edit.status).toBe(200);
    expect(edit.body).toMatchObject({ totalAmount: 1_200, notes: "corrected" });
    expect((await supplierRow(s.id)).dueAmount).toBe(1_000);
    expect((await db.medicineBatch.findFirstOrThrow({ where: { batchNumber: "E1" } })).quantity).toBe(12);
    const hist = await db.stockTransaction.findMany({ where: { purchaseId: r.body.id }, orderBy: { id: "asc" } });
    expect(hist.map((h) => [h.type, h.quantity])).toEqual([["PURCHASE", 10], ["ADJUSTMENT", -10], ["PURCHASE", 12]]);
  });

  it("refuses financial edits after later payments, total below paid, supplier change after payment, and paid edits", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const other = await makeSupplier();
    const med = await makeMedicine();
    const r = await createPurchase({ supplierId: s.id, lines: [{ medicineId: med.id, batchNumber: "E2", quantity: 10, purchaseRate: 100 }], paid: 500 });
    const id = String(r.body.id);
    const line = (q: number) => [{ medicineId: med.id, batchNumber: "E2", quantity: q, purchaseRate: 100, expiryDate: "2028-12-31" }];
    expect((await call(purchaseDetail.PUT, { method: "PUT", params: { id }, body: { items: line(4) } })).status).toBe(409); // 400 < 500 paid
    expect((await call(purchaseDetail.PUT, { method: "PUT", params: { id }, body: { supplierId: other.id } })).status).toBe(409);
    expect((await call(purchaseDetail.PUT, { method: "PUT", params: { id }, body: { paidAmount: 900 } })).status).toBe(409);
    await pay(s.id, 100);
    expect((await call(purchaseDetail.PUT, { method: "PUT", params: { id }, body: { items: line(11) } })).status).toBe(409);
    expect((await call(purchaseDetail.PUT, { method: "PUT", params: { id }, body: { invoiceNo: "FIXED-1" } })).status).toBe(200);
    expect((await reconcileSuppliers(db)).clean).toBe(true);
  });
});

describe("voids keep the books consistent", () => {
  it("voiding the up-front payment of a voided purchase removes the advance it created", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const r = await createPurchase({ supplierId: s.id, total: 1_000, paid: 400 });
    await call(purchaseVoid.POST, { params: { id: String(r.body.id) }, body: { reason: "Cancelled order" } });
    expect((await supplierRow(s.id)).dueAmount).toBe(-400);
    const upfront = await db.supplierPayment.findFirstOrThrow({ where: { purchaseId: r.body.id } });
    const v = await call(voidPayment.POST, { params: { id: String(upfront.id) }, body: { reason: "Supplier refunded in cash" } });
    expect(v.status).toBe(200);
    expect(v.body.balance).toBe(0);
    expect((await reconcileSuppliers(db)).clean).toBe(true);
  });
});
