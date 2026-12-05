import { describe, expect, it } from "vitest";
import { testDb as db, PHARMACY_A } from "./db";
import { asAdmin, call, key, makeMedicine, makeSupplier, purchaseRow, seedPurchase, supplierRow } from "./helpers";
import * as payments from "@/app/api/suppliers/[id]/payments/route";
import * as legacyPay from "@/app/api/suppliers/[id]/pay/route";
import * as voidRoute from "@/app/api/supplier-payments/[id]/void/route";
import * as paymentDetail from "@/app/api/supplier-payments/[id]/route";
import * as supplierDetail from "@/app/api/suppliers/[id]/route";
import * as suppliers from "@/app/api/suppliers/route";
import { reconcileSuppliers } from "@/lib/supplier-reconcile";

const pay = (supplierId: number, body: Record<string, unknown>) =>
  call(payments.POST, { params: { id: String(supplierId) }, body: { method: "CASH", idempotencyKey: key(), ...body } });

describe("supplier payments", () => {
  it("handles the requirement example: 100,000 purchase, 30,000 then 20,000 paid", async () => {
    await asAdmin();
    const s = await makeSupplier({ name: "ABC Pharma" });
    const p = await seedPurchase(s.id, 100_000);
    let r = await pay(s.id, { amount: 30_000 });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ appliedToDues: 30_000, advanceFromThisPayment: 0, balance: 70_000, payable: 70_000, advance: 0 });
    r = await pay(s.id, { amount: 20_000, method: "BANK", reference: "TXN-881", notes: "Second instalment" });
    expect(r.body).toMatchObject({ balance: 50_000, payable: 50_000 });
    expect(r.body.payment).toMatchObject({ paymentNo: "SPR-000002", method: "BANK", reference: "TXN-881", notes: "Second instalment", status: "ACTIVE" });
    expect(r.body.payment.createdBy.name).toMatch(/ADMIN/);
    expect((await purchaseRow(p.id)).paidAmount).toBe(50_000);
    expect((await supplierRow(s.id)).dueAmount).toBe(50_000);
  });

  it("keeps an overpayment as supplier advance and applies it to the next purchase", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const p1 = await seedPurchase(s.id, 70_000, new Date("2026-10-01"));
    const r = await pay(s.id, { amount: 100_000 });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ appliedToDues: 70_000, advanceFromThisPayment: 30_000, balance: -30_000, payable: 0, advance: 30_000 });
    expect((await purchaseRow(p1.id)).paidAmount).toBe(70_000);

    const p2 = await seedPurchase(s.id, 50_000, new Date("2026-10-03"));
    expect((await purchaseRow(p2.id)).paidAmount).toBe(30_000);
    expect((await supplierRow(s.id)).dueAmount).toBe(20_000);
    const alloc = await db.supplierPaymentAllocation.findMany({ where: { purchaseId: p2.id } });
    expect(alloc).toEqual([expect.objectContaining({ paymentId: r.body.payment.id, amount: 30_000 })]);
  });

  it("supports multiple partial payments down to exactly zero", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const p = await seedPurchase(s.id, 1_000);
    await pay(s.id, { amount: 250.5 });
    await pay(s.id, { amount: 249.5 });
    const r = await pay(s.id, { amount: 500 });
    expect(r.body).toMatchObject({ balance: 0, payable: 0, advance: 0, advanceFromThisPayment: 0 });
    expect((await purchaseRow(p.id)).paidAmount).toBe(1_000);
  });

  it("settles the opening balance before purchases (FIFO)", async () => {
    await asAdmin();
    const s = await makeSupplier({ openingBalance: 10_000 });
    const p = await seedPurchase(s.id, 5_000);
    const r = await pay(s.id, { amount: 12_000 });
    expect(r.body.balance).toBe(3_000);
    const allocs = await db.supplierPaymentAllocation.findMany({ where: { paymentId: r.body.payment.id }, orderBy: { id: "asc" } });
    expect(allocs.map((a) => [a.purchaseId, a.amount])).toEqual([[null, 10_000], [p.id, 2_000]]);
  });

  it.each([
    [{ amount: 0 }, "greater than zero"],
    [{ amount: -100 }, "negative"],
    [{ amount: "abc" }, "must be a number"],
    [{ amount: "Infinity" }, "must be a number"],
    [{ amount: 10.123 }, "2 decimal places"],
    [{ amount: 100, method: "CRYPTO" }, "method"],
    [{ amount: 100, method: undefined }, "method"],
    [{ amount: 100, paidDate: "2099-01-01" }, "future"],
    [{ amount: 100, paidDate: "07/10/2026" }, "YYYY-MM-DD"],
    [{ amount: 100, idempotencyKey: undefined }, "idempotencyKey"],
    [{ amount: 100, reference: "x".repeat(101) }, "100 characters"],
  ])("rejects invalid payment %j", async (body, msg) => {
    await asAdmin();
    const s = await makeSupplier();
    const r = await pay(s.id, body);
    expect(r.status).toBe(400);
    expect(r.body.error).toContain(msg);
    expect(await db.supplierPayment.count()).toBe(0);
  });

  it("rejects a purchase of another supplier, unknown suppliers and non-JSON bodies", async () => {
    await asAdmin();
    const a = await makeSupplier();
    const b = await makeSupplier();
    const pb = await seedPurchase(b.id, 100);
    expect((await pay(a.id, { amount: 10, purchaseId: pb.id })).status).toBe(400);
    expect((await pay(99999, { amount: 10 })).status).toBe(404);
    const form = await call(payments.POST, { params: { id: String(a.id) }, body: "amount=10", contentType: "application/x-www-form-urlencoded" });
    expect(form.status).toBe(415);
  });

  it("records a payment once per idempotency key", async () => {
    await asAdmin();
    const s = await makeSupplier();
    await seedPurchase(s.id, 1_000);
    const k = key();
    const first = await pay(s.id, { amount: 400, idempotencyKey: k });
    const again = await pay(s.id, { amount: 400, idempotencyKey: k });
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.payment.id).toBe(first.body.payment.id);
    expect(await db.supplierPayment.count()).toBe(1);
    expect((await supplierRow(s.id)).dueAmount).toBe(600);
    expect((await pay(s.id, { amount: 999, idempotencyKey: k })).status).toBe(409);
  });

  it("serialises concurrent payments for one supplier (no lost updates, no double allocation)", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const p = await seedPurchase(s.id, 1_000);
    const sameKey = key();
    const results = await Promise.all([
      pay(s.id, { amount: 1_000 }),
      pay(s.id, { amount: 1_000 }),
      pay(s.id, { amount: 300, idempotencyKey: sameKey }),
      pay(s.id, { amount: 300, idempotencyKey: sameKey }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 201, 201, 201]);
    expect(await db.supplierPayment.count()).toBe(3);
    expect((await supplierRow(s.id)).dueAmount).toBe(-1_300);
    expect((await purchaseRow(p.id)).paidAmount).toBe(1_000);
    expect((await reconcileSuppliers(db)).clean).toBe(true);
  });

  it("allows paying an archived supplier", async () => {
    await asAdmin();
    const s = await makeSupplier({ isActive: false });
    await seedPurchase(s.id, 500);
    const r = await pay(s.id, { amount: 500 });
    expect(r.status).toBe(201);
    expect(r.body.balance).toBe(0);
  });

  it("never changes stock", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const med = await makeMedicine();
    const batch = await db.medicineBatch.create({
      data: { pharmacyId: PHARMACY_A, medicineId: med.id, batchNumber: "B1", purchaseRate: 10, sellingRate: 12, quantity: 50, expiryDate: new Date("2028-01-01"), supplierId: s.id },
    });
    const p = await seedPurchase(s.id, 500);
    const r = await pay(s.id, { amount: 500 });
    await call(voidRoute.POST, { params: { id: String(r.body.payment.id) }, body: { reason: "Entered twice" } });
    expect((await db.medicineBatch.findUniqueOrThrow({ where: { id: batch.id } })).quantity).toBe(50);
    expect(await db.stockTransaction.count()).toBe(0);
    expect((await purchaseRow(p.id)).paidAmount).toBe(0);
  });

  it("keeps the legacy /pay endpoint working through the ledger", async () => {
    await asAdmin();
    const s = await makeSupplier();
    await seedPurchase(s.id, 800);
    const r = await call(legacyPay.POST, { params: { id: String(s.id) }, body: { amount: 300 } });
    expect(r.status).toBe(201);
    expect(r.body.payment).toMatchObject({ method: "CASH", amount: 300 });
    expect((await supplierRow(s.id)).dueAmount).toBe(500);
  });

  it("returns payment detail for the voucher", async () => {
    await asAdmin();
    const s = await makeSupplier();
    await seedPurchase(s.id, 800);
    const r = await pay(s.id, { amount: 300 });
    const d = await call(paymentDetail.GET, { params: { id: String(r.body.payment.id) } });
    expect(d.status).toBe(200);
    expect(d.body.payment.supplier.id).toBe(s.id);
    expect(d.body.payment.allocations).toHaveLength(1);
  });
});

describe("voiding supplier payments", () => {
  it("reopens the purchase and records who voided it and why", async () => {
    const admin = await asAdmin();
    const s = await makeSupplier();
    const p = await seedPurchase(s.id, 1_000);
    const r = await pay(s.id, { amount: 1_000 });
    const v = await call(voidRoute.POST, { params: { id: String(r.body.payment.id) }, body: { reason: "Cheque bounced" } });
    expect(v.status).toBe(200);
    expect(v.body.payment).toMatchObject({ status: "VOIDED", voidReason: "Cheque bounced", voidedById: admin.id });
    expect(v.body.balance).toBe(1_000);
    expect((await purchaseRow(p.id)).paidAmount).toBe(0);
    expect(await db.supplierPaymentAllocation.count({ where: { paymentId: r.body.payment.id, releasedAt: null } })).toBe(0);
    // released, not deleted: the allocation stays as audit history
    expect(await db.supplierPaymentAllocation.findMany({ where: { paymentId: r.body.payment.id } })).toEqual([
      expect.objectContaining({ purchaseId: p.id, amount: 1_000, releaseReason: "PAYMENT_VOID", releasedAt: expect.any(Date) }),
    ]);

    const again = await call(voidRoute.POST, { params: { id: String(r.body.payment.id) }, body: { reason: "Cheque bounced" } });
    expect(again.status).toBe(409);
    const noReason = await call(voidRoute.POST, { params: { id: String(r.body.payment.id) }, body: {} });
    expect(noReason.status).toBe(400);
  });

  it("re-applies other available advance to the reopened purchase", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const p = await seedPurchase(s.id, 100_000);
    const a = await pay(s.id, { amount: 50_000 });
    const b = await pay(s.id, { amount: 100_000 }); // 50,000 to dues + 50,000 advance
    expect(b.body.advance).toBe(50_000);
    await call(voidRoute.POST, { params: { id: String(a.body.payment.id) }, body: { reason: "Duplicate entry" } });
    expect((await purchaseRow(p.id)).paidAmount).toBe(100_000);
    const sup = await supplierRow(s.id);
    expect(sup.dueAmount).toBe(0);
    expect((await reconcileSuppliers(db)).clean).toBe(true);
  });
});

describe("supplier profile and maintenance", () => {
  it("summary covers the whole history regardless of list filters", async () => {
    await asAdmin();
    const s = await makeSupplier({ openingBalance: 1_000 });
    await seedPurchase(s.id, 5_000, new Date("2026-09-01"), "OLD-1");
    await seedPurchase(s.id, 2_000, new Date("2026-10-01"), "NEW-1");
    await pay(s.id, { amount: 3_000 });
    const all = await call(supplierDetail.GET, { url: `/api/suppliers/${s.id}`, params: { id: String(s.id) } });
    const filtered = await call(supplierDetail.GET, { url: `/api/suppliers/${s.id}?invoiceNo=NEW&from=2026-10-01`, params: { id: String(s.id) } });
    expect(filtered.body.purchases).toHaveLength(1);
    expect(filtered.body.summary).toEqual(all.body.summary);
    expect(all.body.summary).toMatchObject({ openingBalance: 1_000, totalPurchased: 7_000, totalPaid: 3_000, balance: 5_000, payable: 5_000, advance: 0 });
    expect(all.body.openPurchases.map((p: { outstanding: number }) => p.outstanding)).toEqual([3_000, 2_000]);
  });

  it("creates suppliers with a validated opening balance and locks it after the first transaction", async () => {
    await asAdmin();
    const bad = await call(suppliers.POST, { body: { name: "Neg", openingBalance: -5 } });
    expect(bad.status).toBe(400);
    const c = await call(suppliers.POST, { body: { name: "New Co", openingBalance: 2_500 } });
    expect(c.status).toBe(201);
    expect(c.body.dueAmount).toBe(2_500);
    const id = String(c.body.id);
    const edit = await call(supplierDetail.PUT, { method: "PUT", params: { id }, body: { name: "New Co", openingBalance: 3_000 } });
    expect(edit.status).toBe(200);
    expect(edit.body.dueAmount).toBe(3_000);
    await pay(c.body.id, { amount: 100 });
    const locked = await call(supplierDetail.PUT, { method: "PUT", params: { id }, body: { name: "New Co", openingBalance: 4_000 } });
    expect(locked.status).toBe(409);
    const rename = await call(supplierDetail.PUT, { method: "PUT", params: { id }, body: { name: "Renamed Co", openingBalance: 3_000 } });
    expect(rename.status).toBe(200);
  });

  it("archives (never deletes) a supplier with financial history", async () => {
    await asAdmin();
    const s = await makeSupplier();
    await pay(s.id, { amount: 100 }); // advance only, no purchases
    const r = await call(supplierDetail.DELETE, { method: "DELETE", params: { id: String(s.id) } });
    expect(r.body.archived).toBe(true);
    expect(await db.supplierPayment.count()).toBe(1);
    const fresh = await makeSupplier();
    const r2 = await call(supplierDetail.DELETE, { method: "DELETE", params: { id: String(fresh.id) } });
    expect(r2.body.archived).toBe(false);
  });

  it("lists payable and advance per supplier, archived ones on request", async () => {
    await asAdmin();
    const a = await makeSupplier({ name: "A Owed" });
    await seedPurchase(a.id, 900);
    const b = await makeSupplier({ name: "B Advance" });
    await pay(b.id, { amount: 400 });
    await makeSupplier({ name: "C Archived", isActive: false });
    const list = await call(suppliers.GET, { url: "/api/suppliers" });
    expect(list.body.map((s: { name: string; payable: number; advance: number }) => [s.name, s.payable, s.advance])).toEqual([
      ["A Owed", 900, 0],
      ["B Advance", 0, 400],
    ]);
    const all = await call(suppliers.GET, { url: "/api/suppliers?includeInactive=1" });
    expect(all.body).toHaveLength(3);
  });
});
