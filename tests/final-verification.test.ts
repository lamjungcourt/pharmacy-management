// Final verification of the approved business rules (FIFO, advance, void, receipts,
// search, integrity). Each test mirrors a scenario from the verification request.
import { describe, expect, it } from "vitest";
import { testDb as db, PHARMACY_A } from "./db";
import { asAdmin, call, key, makeSupplier, purchaseRow, supplierRow } from "./helpers";
import { createPurchase } from "./purchase-helpers";
import * as payments from "@/app/api/suppliers/[id]/payments/route";
import * as voidRoute from "@/app/api/supplier-payments/[id]/void/route";
import * as purchaseVoid from "@/app/api/purchases/[id]/void/route";
import * as paymentDetail from "@/app/api/supplier-payments/[id]/route";
import * as paymentSearch from "@/app/api/supplier-payments/route";
import * as returns from "@/app/api/purchase-returns/route";
import * as supplierDetail from "@/app/api/suppliers/[id]/route";
import { getSupplierLedger } from "@/lib/supplier-ledger";
import { reconcileSuppliers } from "@/lib/supplier-reconcile";
import { toPaisa } from "@/lib/money";

const pay = (supplierId: number, amount: number, method = "CASH", extra: Record<string, unknown> = {}) =>
  call(payments.POST, { params: { id: String(supplierId) }, body: { amount, method, idempotencyKey: key(), ...extra } });
const summary = async (id: number) => (await call(supplierDetail.GET, { url: `/api/suppliers/${id}`, params: { id: String(id) } })).body.summary;

/** Independent check of every financial invariant straight from the tables. */
async function assertIntegrity(supplierId: number) {
  const s = await db.supplier.findUniqueOrThrow({ where: { id: supplierId } });
  const ledger = await getSupplierLedger(db, supplierId);
  expect(toPaisa(s.dueAmount), "cached balance = ledger balance").toBe(toPaisa(ledger.closingBalance));
  const active = await db.supplierPaymentAllocation.findMany({ where: { supplierId, releasedAt: null } });
  const purchases = await db.purchase.findMany({ where: { supplierId } });
  for (const p of purchases) {
    const paid = active.filter((a) => a.purchaseId === p.id && a.paymentId != null).reduce((t, a) => t + toPaisa(a.amount), 0);
    const ret = active.filter((a) => a.purchaseId === p.id && a.purchaseReturnId != null).reduce((t, a) => t + toPaisa(a.amount), 0);
    expect(toPaisa(p.paidAmount), `purchase ${p.id} paidAmount = active payment allocations`).toBe(paid);
    expect(toPaisa(p.returnedAmount), `purchase ${p.id} returnedAmount = active return allocations`).toBe(ret);
    if (p.status === "CANCELLED") expect(paid + ret, `cancelled purchase ${p.id} has no active allocations`).toBe(0);
    else expect(paid + ret).toBeLessThanOrEqual(toPaisa(p.totalAmount));
  }
  for (const pay of await db.supplierPayment.findMany({ where: { supplierId } })) {
    const used = active.filter((a) => a.paymentId === pay.id).reduce((t, a) => t + toPaisa(a.amount), 0);
    if (pay.status === "VOIDED") expect(used, `voided payment ${pay.paymentNo} has no active allocations`).toBe(0);
    else expect(used).toBeLessThanOrEqual(toPaisa(pay.amount));
  }
  for (const r of await db.purchaseReturn.findMany({ where: { supplierId }, include: { items: true } })) {
    const used = active.filter((a) => a.purchaseReturnId === r.id).reduce((t, a) => t + toPaisa(a.amount), 0);
    expect(used).toBeLessThanOrEqual(toPaisa(r.totalAmount));
    expect(toPaisa(r.totalAmount), "return total = sum of its lines").toBe(r.items.reduce((t, i) => t + toPaisa(i.amount), 0));
  }
  const rec = await reconcileSuppliers(db, { supplierIds: [supplierId] });
  expect(rec.rows[0].issues, "reconciliation clean").toEqual([]);
}

describe("1. FIFO — paying 'from a purchase' cannot bypass oldest-first allocation", () => {
  it("rejects choosing a purchase; a payment always settles the oldest dues first", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const older = await createPurchase({ supplierId: s.id, total: 1_000, date: "2026-10-01" });
    const newer = await createPurchase({ supplierId: s.id, total: 2_000, date: "2026-10-02" });
    const aimed = await pay(s.id, 1_500, "CASH", { purchaseId: newer.body.id });
    expect(aimed.status).toBe(400);
    expect(aimed.body.error).toContain("FIFO");
    expect(await db.supplierPayment.count()).toBe(0);

    const p = await pay(s.id, 1_500);
    const allocs = await db.supplierPaymentAllocation.findMany({ where: { paymentId: p.body.payment.id }, orderBy: { id: "asc" } });
    expect(allocs.map((a) => [a.purchaseId, a.amount])).toEqual([[older.body.id, 1_000], [newer.body.id, 500]]);
    await assertIntegrity(s.id);
  });

  it("money paid while recording a NEW purchase also settles older dues first", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const older = await createPurchase({ supplierId: s.id, total: 1_000, date: "2026-10-01" });
    const r = await createPurchase({ supplierId: s.id, total: 3_000, paid: 1_500, method: "CASH", date: "2026-10-04" });
    expect(r.body).toMatchObject({ paidNowAppliedToOlderDues: 1_000, paidNowAppliedToThisPurchase: 500, paidNowKeptAsAdvance: 0, dueAmount: 2_500 });
    expect((await purchaseRow(older.body.id)).paidAmount).toBe(1_000);
    // the payment still records which purchase it was made with (informational)
    expect(await db.supplierPayment.findFirstOrThrow({ where: { source: "PURCHASE_UPFRONT" } })).toMatchObject({ purchaseId: r.body.id });
    // balance is identical to the canonical ledger: 1,000 + 3,000 - 1,500
    expect((await summary(s.id)).balance).toBe(2_500);
    expect((await getSupplierLedger(db, s.id)).closingBalance).toBe(2_500);
    await assertIntegrity(s.id);
  });

  it("supplier advance is used FIFO and every allocation change stays auditable", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const a = await createPurchase({ supplierId: s.id, total: 1_000, date: "2026-10-01" });
    const p1 = await pay(s.id, 1_000); // settles A
    await pay(s.id, 500); // advance
    const b = await createPurchase({ supplierId: s.id, total: 800, date: "2026-10-03" }); // advance 500 → B
    expect(b.body.advanceApplied).toBe(500);
    // void P1: A reopens, nothing is deleted
    await call(voidRoute.POST, { params: { id: String(p1.body.payment.id) }, body: { reason: "Duplicate entry" } });
    expect((await purchaseRow(a.body.id)).paidAmount).toBe(0);
    const history = await db.supplierPaymentAllocation.findMany({ where: { supplierId: s.id }, orderBy: { id: "asc" } });
    expect(history.map((h) => [h.paymentId, h.purchaseId, h.amount, h.releaseReason])).toEqual([
      [p1.body.payment.id, a.body.id, 1_000, "PAYMENT_VOID"],
      [expect.any(Number), b.body.id, 500, null],
    ]);
    expect((await summary(s.id))).toMatchObject({ payable: 1_300, advance: 0 });
    await assertIntegrity(s.id);
  });

  it("purchase void and return priority release (never delete) allocations; FIFO re-runs", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const a = await createPurchase({ supplierId: s.id, total: 1_000, date: "2026-10-01" });
    const b = await createPurchase({ supplierId: s.id, total: 1_000, date: "2026-10-02" });
    await pay(s.id, 1_000); // settles A
    await call(purchaseVoid.POST, { params: { id: String(a.body.id) }, body: { reason: "Wrong invoice" } });
    expect((await purchaseRow(b.body.id)).paidAmount).toBe(1_000); // freed money moved to B (FIFO)
    expect(await db.supplierPaymentAllocation.count({ where: { purchaseId: a.body.id, releaseReason: "PURCHASE_VOID" } })).toBe(1);
    // return 3 units of B (fully paid): return claims B, 300 of the payment is released and becomes advance
    const batch = await db.medicineBatch.findFirstOrThrow({ where: { purchaseItems: { some: { purchaseId: b.body.id } } } });
    const item = await db.purchaseItem.findFirstOrThrow({ where: { purchaseId: b.body.id } });
    const r = await call(returns.POST, { body: { purchaseId: b.body.id, items: [{ medicineId: item.medicineId, batchId: batch.id, quantity: 3 }] } });
    expect(r.status).toBe(201);
    expect(await purchaseRow(b.body.id)).toMatchObject({ paidAmount: 700, returnedAmount: 300 });
    expect(await db.supplierPaymentAllocation.count({ where: { purchaseId: b.body.id, releaseReason: "RETURN_PRIORITY" } })).toBe(1);
    expect((await summary(s.id))).toMatchObject({ payable: 0, advance: 300 });
    await assertIntegrity(s.id);
  });
});

describe("2. Advance scenarios", () => {
  it("A: outstanding 70,000, payment 100,000 → due 0, advance 30,000", async () => {
    await asAdmin();
    const s = await makeSupplier();
    await createPurchase({ supplierId: s.id, total: 70_000 });
    const p = await pay(s.id, 100_000);
    expect(p.status).toBe(201);
    expect(await summary(s.id)).toMatchObject({ payable: 0, advance: 30_000 });
    await assertIntegrity(s.id);
  });

  it("B: advance 30,000, new purchase 50,000, no payment → advance consumed 30,000, due 20,000", async () => {
    await asAdmin();
    const s = await makeSupplier();
    await pay(s.id, 30_000);
    const r = await createPurchase({ supplierId: s.id, total: 50_000 });
    expect(r.body).toMatchObject({ advanceApplied: 30_000, dueAmount: 20_000 });
    expect(await summary(s.id)).toMatchObject({ payable: 20_000, advance: 0 });
    await assertIntegrity(s.id);
  });

  it("C: advance 30,000, new purchase 50,000, new payment 10,000 → advance 30,000 used, payment 10,000, due 10,000", async () => {
    await asAdmin();
    const s = await makeSupplier();
    await pay(s.id, 30_000);
    const r = await createPurchase({ supplierId: s.id, total: 50_000, paid: 10_000, method: "CASH" });
    expect(r.body).toMatchObject({ advanceApplied: 30_000, paidNowAppliedToThisPurchase: 10_000, paidNowKeptAsAdvance: 0, dueAmount: 10_000 });
    expect(await summary(s.id)).toMatchObject({ payable: 10_000, advance: 0 });
    await assertIntegrity(s.id);

    // Same outcome when the 10,000 is paid separately after the purchase.
    const s2 = await makeSupplier();
    await pay(s2.id, 30_000);
    await createPurchase({ supplierId: s2.id, total: 50_000 });
    await pay(s2.id, 10_000);
    expect(await summary(s2.id)).toMatchObject({ payable: 10_000, advance: 0 });
    await assertIntegrity(s2.id);
  });

  it("D: purchase 100,000, payment 120,000, then void → balance back to 100,000 due; voided payment stays auditable", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const pur = await createPurchase({ supplierId: s.id, total: 100_000 });
    const p = await pay(s.id, 120_000);
    expect(await summary(s.id)).toMatchObject({ payable: 0, advance: 20_000 });
    const v = await call(voidRoute.POST, { params: { id: String(p.body.payment.id) }, body: { reason: "Entered twice" } });
    expect(v.status).toBe(200);
    expect(await summary(s.id)).toMatchObject({ payable: 100_000, advance: 0, balance: 100_000 });
    expect((await purchaseRow(pur.body.id)).paidAmount).toBe(0);
    const row = await db.supplierPayment.findUniqueOrThrow({ where: { id: p.body.payment.id } });
    expect(row).toMatchObject({ paymentNo: p.body.payment.paymentNo, amount: 120_000, status: "VOIDED", voidReason: "Entered twice", voidedById: expect.any(Number) });
    const ledger = await getSupplierLedger(db, s.id);
    expect(ledger.entries.map((e) => [e.type, e.reference, e.debit, e.credit, e.balance])).toEqual([
      ["PURCHASE", expect.any(String), 100_000, 0, 100_000],
      ["PAYMENT", p.body.payment.paymentNo, 0, 120_000, -20_000],
      ["PAYMENT_VOID", p.body.payment.paymentNo, 120_000, 0, 100_000],
    ]);
    const receipt = await call(paymentDetail.GET, { params: { id: String(p.body.payment.id) } });
    expect(receipt.body.payment.status).toBe("VOIDED");
    expect(receipt.body.releasedAllocations).toEqual([expect.objectContaining({ amount: 100_000, releaseReason: "PAYMENT_VOID" })]);
    await assertIntegrity(s.id);
  });
});

describe("3. Cash receipt", () => {
  it("cash payment gets an SPR number and a complete receipt; voided receipt stays available; number never reused", async () => {
    const admin = await asAdmin();
    const s = await makeSupplier({ name: "ABC Pharma" });
    await createPurchase({ supplierId: s.id, total: 10_000 });
    const p = await pay(s.id, 25_000, "CASH", { paidDate: "2026-10-06", notes: "Paid at counter" });
    expect(p.body.payment.paymentNo).toMatch(/^SPR-\d{6}$/);
    const r = await call(paymentDetail.GET, { params: { id: String(p.body.payment.id) } });
    expect(r.body.payment).toMatchObject({ paymentNo: p.body.payment.paymentNo, method: "CASH", amount: 25_000, notes: "Paid at counter", supplier: expect.objectContaining({ name: "ABC Pharma" }), createdBy: { id: admin.id, name: admin.name } });
    expect(r.body.payment.paidDate.slice(0, 10)).toBe("2026-10-06");
    expect(r.body.afterPayment).toEqual({ balance: -15_000, payable: 0, advance: 15_000 });
    await call(voidRoute.POST, { params: { id: String(p.body.payment.id) }, body: { reason: "Wrong supplier" } });
    const again = await call(paymentDetail.GET, { params: { id: String(p.body.payment.id) } });
    expect(again.status).toBe(200);
    expect(again.body.payment).toMatchObject({ paymentNo: p.body.payment.paymentNo, status: "VOIDED" });
    const next = await pay(s.id, 100);
    expect(next.body.payment.paymentNo).not.toBe(p.body.payment.paymentNo);
    expect(Number(next.body.payment.paymentNo.slice(4))).toBeGreaterThan(Number(p.body.payment.paymentNo.slice(4)));
  });
});

describe("4. Search", () => {
  it("finds payments by full SPR number, partial number (127), bank reference and cheque number", async () => {
    await asAdmin();
    const s = await makeSupplier({ name: "Search Co" });
    // Receipt numbers come from the pharmacy's own SPR series (DocumentSequence) since M1.
    await db.$executeRawUnsafe(`INSERT INTO "DocumentSequence" ("pharmacyId", "type", "next") VALUES (${PHARMACY_A}, 'SPR', 127)`);
    const cash = await pay(s.id, 100, "CASH");
    const bank = await pay(s.id, 200, "BANK", { reference: "NIBL-TXN-55120" });
    const cheque = await pay(s.id, 300, "CHEQUE", { reference: "CHQ-004471" });
    expect([cash.body.payment.paymentNo, bank.body.payment.paymentNo, cheque.body.payment.paymentNo]).toEqual(["SPR-000127", "SPR-000128", "SPR-000129"]);
    const q = async (text: string) => (await call(paymentSearch.GET, { url: `/api/supplier-payments?q=${encodeURIComponent(text)}` })).body.map((p: any) => p.paymentNo);
    expect(await q("SPR-000127")).toEqual(["SPR-000127"]);
    expect(await q("127")).toEqual(["SPR-000127"]);
    expect(await q("spr-00012")).toEqual(["SPR-000129", "SPR-000128", "SPR-000127"]);
    expect(await q("NIBL-TXN-55120")).toEqual(["SPR-000128"]);
    expect(await q("txn-551")).toEqual(["SPR-000128"]);
    expect(await q("CHQ-004471")).toEqual(["SPR-000129"]);
    expect(await q("004471")).toEqual(["SPR-000129"]);
  });
});
