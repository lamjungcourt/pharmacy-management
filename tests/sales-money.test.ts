// Consolidated release: sale returns (cash refund / credit), audited void, customer
// payments with FIFO allocation and overpayment rejection, sale input hardening,
// security fixes (no user rows / internal errors in responses), tenant isolation.
import { describe, expect, it } from "vitest";
import { testDb as db, makePharmacy, testPharmacy } from "./db";
import { call, key, loginAs, makeUser } from "./helpers";
import { DEFAULT_CASHIER_PERMISSIONS } from "@/lib/permissions";
import * as salesApi from "@/app/api/sales/route";
import * as saleDetail from "@/app/api/sales/[id]/route";
import * as voidApi from "@/app/api/sales/[id]/void/route";
import * as returnsApi from "@/app/api/returns/route";
import * as medicinesApi from "@/app/api/medicines/route";
import * as customersApi from "@/app/api/customers/route";
import * as customerDetail from "@/app/api/customers/[id]/route";
import * as payApi from "@/app/api/customers/[id]/pay/route";
import * as ledgerApi from "@/app/api/customers/[id]/ledger/route";

async function setup(vatRate = 0) {
  await db.pharmacy.update({ where: { id: testPharmacy.id }, data: { vatRate } });
  const admin = await makeUser("ADMIN");
  await loginAs(admin);
  const med = await call(medicinesApi.POST, { body: { name: `Money Tab ${key().slice(0, 6)}`, batchNumber: `MT-${key().slice(0, 6)}`, quantity: 100, purchaseRate: 50, sellingRate: 100, expiryDate: "2028-06-30", vatExempt: false, idempotencyKey: key() } });
  expect(med.status, JSON.stringify(med.body)).toBeLessThan(300);
  return { admin, medicineId: med.body.id as number, batchId: med.body.batches[0].id as number };
}
const sell = (s: { medicineId: number; batchId: number }, qty: number, extra: Record<string, unknown> = {}) =>
  call(salesApi.POST, { body: { items: [{ medicineId: s.medicineId, batchId: s.batchId, quantity: qty }], paymentMethod: "CASH", ...extra } });
const ret = (invoiceNo: string, saleItemId: number, quantity: number, extra: Record<string, unknown> = {}) =>
  call(returnsApi.POST, { body: { invoiceNo, items: [{ saleItemId, quantity }], reason: "Customer returned", ...extra } });
const stock = async (batchId: number) => (await db.medicineBatch.findUniqueOrThrow({ where: { id: batchId } })).quantity;
const due = async (customerId: number) => (await db.customer.findUniqueOrThrow({ where: { id: customerId } })).dueAmount;
const pay = (customerId: number, body: Record<string, unknown>) => call(payApi.POST, { params: { id: String(customerId) }, body: { method: "CASH", ...body } });
const ledger = (customerId: number) => call(ledgerApi.GET, { url: `/api/customers/${customerId}/ledger`, params: { id: String(customerId) } });
const customer = async (name: string, openingBalance = 0) => (await call(customersApi.POST, { body: { name, phone: "98" + key().replace(/\D/g, "").slice(0, 8), openingBalance } })).body.id as number;

describe("sale returns", () => {
  it("cash sale: full value at the bill's net rate (discount + VAT share) is refunded, recorded and audited; stock comes back", async () => {
    const s = await setup(13);
    const sale = await sell(s, 10, { discount: 100 }); // 1000 - 100 = 900 + 13% = 1017
    expect(sale.body.total).toBe(1017);
    const r = await ret(sale.body.invoiceNo, sale.body.items[0].id, 2, { refundMethod: "CASH" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ returnNo: "RET-00001", settled: true, totalAmount: 203.4, creditAmount: 0, refundAmount: 203.4, refundMethod: "CASH" });
    expect(await stock(s.batchId)).toBe(92);
    const a = await db.auditLog.findFirstOrThrow({ where: { action: "SALE_RETURN" } });
    expect(a.metadata).toMatchObject({ refund: 203.4, credit: 0, refundMethod: "CASH" });
  });

  it("credit sale: the return reduces what the invoice owes; any excess is refunded", async () => {
    const s = await setup();
    const c = await customer("Credit Return");
    const sale = await sell(s, 10, { customerId: c, paid: 700 }); // owes 300
    expect(await due(c)).toBe(300);
    const r1 = await ret(sale.body.invoiceNo, sale.body.items[0].id, 2); // 200 -> all credit
    expect(r1.body).toMatchObject({ totalAmount: 200, creditAmount: 200, refundAmount: 0 });
    expect(await due(c)).toBe(100);
    const r2 = await ret(sale.body.invoiceNo, sale.body.items[0].id, 3); // 300: 100 credit + 200 refund
    expect(r2.body).toMatchObject({ totalAmount: 300, creditAmount: 100, refundAmount: 200, refundMethod: "CASH" });
    expect(await due(c)).toBe(0);
    const l = (await ledger(c)).body;
    expect(l).toMatchObject({ currentBalance: 0, reconciled: true });
    expect(l.invoices[0]).toMatchObject({ returned: 300, outstanding: 0 });
  });

  it("cannot return more than was sold across repeated returns; a duplicate submit saves once", async () => {
    const s = await setup();
    const sale = await sell(s, 10);
    const line = sale.body.items[0].id;
    expect((await ret(sale.body.invoiceNo, line, 6)).status).toBe(201);
    const over = await ret(sale.body.invoiceNo, line, 6);
    expect(over.status).toBe(409);
    expect(over.body.error).toMatch(/Only 4 unit\(s\)/);
    const k = key();
    const a = await ret(sale.body.invoiceNo, line, 4, { idempotencyKey: k });
    const b = await ret(sale.body.invoiceNo, line, 4, { idempotencyKey: k });
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(b.body.replayed).toBe(true);
    expect((await ret(sale.body.invoiceNo, line, 1)).body.error).toMatch(/already returned/);
    expect(await db.return.count()).toBe(2);
    expect(await stock(s.batchId)).toBe(100); // 100 - 10 + 6 + 4
    for (const bad of [0, -1, 1.5]) expect((await ret(sale.body.invoiceNo, line, bad)).status).toBe(400);
  });

  it("two returns at the same moment cannot both take the last units", async () => {
    const s = await setup();
    const sale = await sell(s, 10);
    const line = sale.body.items[0].id;
    const [a, b] = await Promise.all([ret(sale.body.invoiceNo, line, 6), ret(sale.body.invoiceNo, line, 6)]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect((await db.returnItem.aggregate({ _sum: { quantity: true } }))._sum.quantity).toBe(6);
    expect(await stock(s.batchId)).toBe(96);
  });

  it("cashier responses never carry the purchase cost", async () => {
    const s = await setup();
    const sale = await sell(s, 5);
    await loginAs(await makeUser("CASHIER"));
    const r = await ret(sale.body.invoiceNo, sale.body.items[0].id, 1);
    expect(r.status).toBe(201);
    expect(JSON.stringify(r.body)).not.toMatch(/purchaseRate/);
    const c = await customer("Cost Check");
    await loginAs(s.admin);
    const sale2 = await sell(s, 2, { customerId: c, paid: 0 });
    await ret(sale2.body.invoiceNo, sale2.body.items[0].id, 1);
    await loginAs(await makeUser("CASHIER"));
    const detail = await call(customerDetail.GET, { params: { id: String(c) } });
    expect(JSON.stringify(detail.body)).not.toMatch(/purchaseRate/);
  });
});

describe("sale void (cancellation)", () => {
  it("admin voids a credit sale: stock back, balance reduced, counter payment recorded as refunded, audited; no double void", async () => {
    const s = await setup();
    const c = await customer("Void Me");
    const sale = await sell(s, 10, { customerId: c, paid: 400 }); // owes 600
    expect(await stock(s.batchId)).toBe(90);
    expect((await call(voidApi.POST, { params: { id: String(sale.body.id) }, body: {} })).status).toBe(400);
    const v = await call(voidApi.POST, { params: { id: String(sale.body.id) }, body: { reason: "Billed to wrong customer" } });
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expect(v.body.sale).toMatchObject({ cancelled: true, voidRefund: 400, cancelReason: "Billed to wrong customer" });
    expect(await stock(s.batchId)).toBe(100);
    expect(await due(c)).toBe(0);
    expect((await ledger(c)).body).toMatchObject({ entries: [], reconciled: true });
    expect((await call(voidApi.POST, { params: { id: String(sale.body.id) }, body: { reason: "again" } })).status).toBe(409);
    expect(await db.auditLog.count({ where: { action: "SALE_VOIDED" } })).toBe(1);
    expect(await db.sale.count()).toBe(1); // original kept, marked voided
    expect((await ret(sale.body.invoiceNo, sale.body.items[0].id, 1)).status).toBe(409);
  });

  it("refused for cashiers, for sales with returns or applied payments, and across pharmacies", async () => {
    const s = await setup();
    const c = await customer("Paid Later");
    const withReturn = await sell(s, 5);
    await ret(withReturn.body.invoiceNo, withReturn.body.items[0].id, 1);
    expect((await call(voidApi.POST, { params: { id: String(withReturn.body.id) }, body: { reason: "test" } })).body.error).toMatch(/has returns/);
    const credit = await sell(s, 5, { customerId: c, paid: 0 });
    expect((await pay(c, { amount: 100 })).status).toBe(201);
    expect((await call(voidApi.POST, { params: { id: String(credit.body.id) }, body: { reason: "test" } })).body.error).toMatch(/payments have been applied/);
    const plain = await sell(s, 1);
    await loginAs(await makeUser("CASHIER"));
    expect((await call(voidApi.POST, { params: { id: String(plain.body.id) }, body: { reason: "test" } })).status).toBe(403);
    const pb = await makePharmacy("PH-B");
    await loginAs(await makeUser("ADMIN", pb.id));
    expect((await call(voidApi.POST, { params: { id: String(plain.body.id) }, body: { reason: "test" } })).status).toBe(404);
    expect((await db.sale.findUniqueOrThrow({ where: { id: plain.body.id } })).cancelled).toBe(false);
  });
});

describe("customer payments", () => {
  it("FIFO allocation (opening first, then oldest invoice), receipt number, method and reference stored, audited", async () => {
    const s = await setup();
    const c = await customer("FIFO Customer", 150);
    const s1 = await sell(s, 3, { customerId: c, paid: 0 }); // 300
    const s2 = await sell(s, 2, { customerId: c, paid: 0 }); // 200
    expect(await due(c)).toBe(650);
    const p = await pay(c, { amount: 400, method: "BANK", reference: "NIBL-7788", note: "Partial" });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    expect(p.body.payment).toMatchObject({ paymentNo: "CPR-00001", method: "BANK", reference: "NIBL-7788", amount: 400 });
    expect(p.body.payment.allocations.map((a: { saleId: number | null; amount: number }) => [a.saleId, a.amount])).toEqual([[null, 150], [s1.body.id, 250]]);
    expect(await due(c)).toBe(250);
    const l = (await ledger(c)).body;
    expect(l.reconciled).toBe(true);
    const byId = Object.fromEntries(l.invoices.map((i: { saleId: number }) => [i.saleId, i]));
    expect(byId[s1.body.id]).toMatchObject({ paidLater: 250, outstanding: 50 });
    expect(byId[s2.body.id]).toMatchObject({ paidLater: 0, outstanding: 200 });
    expect(l.entries.find((e: { type: string }) => e.type === "PAYMENT")).toMatchObject({ reference: "CPR-00001", method: "BANK", transactionRef: "NIBL-7788" });
    expect(await db.auditLog.count({ where: { action: "CUSTOMER_PAYMENT" } })).toBe(1);
  });

  it("rejects overpayment, payment when nothing is owed, missing reference and bad amounts; idempotent", async () => {
    const s = await setup();
    const c = await customer("Over Payer");
    await sell(s, 1, { customerId: c, paid: 0 }); // 100
    expect((await pay(c, { amount: 150 })).body.error).toMatch(/more than the customer owes \(Rs. 100.00\)/);
    expect((await pay(c, { amount: 50, method: "WALLET" })).body.error).toMatch(/reference/);
    for (const amount of [0, -5, "abc", 1.234]) expect((await pay(c, { amount })).status, String(amount)).toBe(400);
    const k = key();
    const a = await pay(c, { amount: 100, idempotencyKey: k });
    const b = await pay(c, { amount: 100, idempotencyKey: k });
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(await db.customerPayment.count()).toBe(1);
    expect((await pay(c, { amount: 1 })).body.error).toMatch(/owes nothing/);
    expect(await due(c)).toBe(0);
  });

  it("two full payments at the same moment: only one is accepted", async () => {
    const s = await setup();
    const c = await customer("Double Click");
    await sell(s, 3, { customerId: c, paid: 0 }); // 300
    const [a, b] = await Promise.all([pay(c, { amount: 300 }), pay(c, { amount: 300 })]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(await due(c)).toBe(0);
    expect(await db.customerPayment.count()).toBe(1);
  });

  it("permission and tenant isolation", async () => {
    const s = await setup();
    const c = await customer("Guarded");
    await sell(s, 1, { customerId: c, paid: 0 });
    await loginAs(await makeUser("CASHIER", undefined, { permissions: { ...DEFAULT_CASHIER_PERMISSIONS, customers: ["view"] } }));
    expect((await pay(c, { amount: 10 })).status).toBe(403);
    const pb = await makePharmacy("PH-B");
    await loginAs(await makeUser("ADMIN", pb.id));
    expect((await pay(c, { amount: 10 })).status).toBe(404);
    expect(await db.customerPayment.count()).toBe(0);
  });
});

describe("sale input hardening and security", () => {
  it("double-submitted bill (same key, also in parallel) is saved once and stock moves once", async () => {
    const s = await setup();
    const k = key();
    const a = await sell(s, 2, { idempotencyKey: k });
    const b = await sell(s, 2, { idempotencyKey: k });
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(b.body.invoiceNo).toBe(a.body.invoiceNo);
    const k2 = key();
    const [c, d] = await Promise.all([sell(s, 3, { idempotencyKey: k2 }), sell(s, 3, { idempotencyKey: k2 })]);
    expect([c.status, d.status].sort()).toEqual([200, 201]);
    expect(c.body.invoiceNo).toBe(d.body.invoiceNo);
    expect(await db.sale.count()).toBe(2);
    expect(await stock(s.batchId)).toBe(95);
  });

  it("refuses discount above the subtotal, negative or fractional values and archived medicines", async () => {
    const s = await setup();
    expect((await sell(s, 1, { discount: 150 })).body.error).toMatch(/cannot be more than the bill subtotal/);
    expect((await sell(s, 1, { discount: -5 })).status).toBe(400);
    expect((await sell(s, 1.5)).status).toBe(400);
    expect((await sell(s, 1, { paid: -10 })).status).toBe(400);
    expect((await sell(s, 1, { paymentMethod: "BITCOIN" })).status).toBe(400);
    await db.medicine.update({ where: { id: s.medicineId }, data: { isActive: false } });
    const r = await sell(s, 1);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/archived/);
    expect(await db.sale.count()).toBe(0);
    expect(await stock(s.batchId)).toBe(100);
  });

  it("no user record (password hash, token version) and no internal database text in responses", async () => {
    const s = await setup();
    const c = await customer("Privacy");
    const sale = await sell(s, 1, { customerId: c, paid: 0 });
    const responses = [
      sale,
      await call(salesApi.GET, { url: "/api/sales" }),
      await call(saleDetail.GET, { params: { id: String(sale.body.id) } }),
      await call(customerDetail.GET, { params: { id: String(c) } }),
    ];
    for (const r of responses) {
      const t = JSON.stringify(r.body);
      expect(t).not.toMatch(/passwordHash|tokenVersion|"permissions"/);
    }
    expect(sale.body.cashier).toEqual({ id: s.admin.id, name: s.admin.name });
    const bad = await call(salesApi.POST, { body: { items: [{ medicineId: "abc", batchId: s.batchId, quantity: 1 }] } });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(bad.body)).not.toMatch(/prisma|Invalid `|invocation|\.findUnique/i);
  });
});

describe("older customer payments (before allocations were stored)", () => {
  it("unambiguous ones are allocated FIFO on --apply; customers whose balance does not reconcile are only flagged", async () => {
    const { reviewCustomerBalances } = await import("@/lib/customer-reconcile");
    const s = await setup();
    const ok = await customer("Clean Legacy", 100);
    const sale = await sell(s, 2, { customerId: ok, paid: 0 }); // 200
    // Old-style payment: no allocation rows, balance updated the old way.
    await db.customerPayment.create({ data: { pharmacyId: testPharmacy.id, customerId: ok, amount: 150, note: "old payment" } });
    await db.customer.update({ where: { id: ok }, data: { dueAmount: { decrement: 150 } } });
    const bad = await customer("Messy Legacy");
    await sell(s, 1, { customerId: bad, paid: 0 });
    await db.customerPayment.create({ data: { pharmacyId: testPharmacy.id, customerId: bad, amount: 40 } });
    await db.customer.update({ where: { id: bad }, data: { dueAmount: 999 } }); // does not match the records
    const dry = await reviewCustomerBalances(db);
    expect(dry.rows.find((r) => r.customerId === ok)?.status).toBe("BACKFILL_READY");
    expect(dry.rows.find((r) => r.customerId === bad)?.status).toBe("AMBIGUOUS");
    expect(await db.customerPaymentAllocation.count()).toBe(0);
    const applied = await reviewCustomerBalances(db, { apply: true });
    expect(applied.backfilled).toBe(1);
    const allocs = await db.customerPaymentAllocation.findMany({ orderBy: { id: "asc" } });
    expect(allocs.map((a) => [a.saleId, a.amount])).toEqual([[null, 100], [sale.body.id, 50]]);
    expect((await db.customer.findUniqueOrThrow({ where: { id: bad } })).dueAmount).toBe(999); // never changed
    expect((await reviewCustomerBalances(db, { apply: true })).backfilled).toBe(0); // idempotent
  });
});

describe("returns on invoices that already have an older (pre-release) return", () => {
  it("count the older returned units and value; credit only what the ledger says is still owed", async () => {
    const s = await setup();
    const c = await customer("Mixed Returns");
    const sale = await sell(s, 10, { customerId: c, paid: 0 }); // owes 1000
    // Old-version return of 3 units: stock back, no money effect, not settled.
    await db.return.create({ data: { pharmacyId: testPharmacy.id, saleId: sale.body.id, totalAmount: 300, reason: "old", items: { create: [{ pharmacyId: testPharmacy.id, saleItemId: sale.body.items[0].id, quantity: 3, amount: 300 }] } } });
    const l0 = (await ledger(c)).body;
    expect([l0.currentBalance, l0.recordedBalance, l0.reconciled]).toEqual([700, 1000, false]);
    const over = await ret(sale.body.invoiceNo, sale.body.items[0].id, 8);
    expect(over.body.error).toMatch(/Only 7 unit\(s\)/);
    const r = await ret(sale.body.invoiceNo, sale.body.items[0].id, 7);
    expect(r.body).toMatchObject({ totalAmount: 700, creditAmount: 700, refundAmount: 0 });
    expect(await due(c)).toBe(300); // the older 300 mismatch stays visible for review, never guessed away
    const l1 = (await ledger(c)).body;
    expect([l1.currentBalance, l1.reconciled]).toEqual([0, false]);
  });
});

describe("independent review findings (regressions)", () => {
  it("a return after a credit adjustment credits only what is really owed; the rest is refunded", async () => {
    const s = await setup();
    const { POST: adjust } = await import("@/app/api/customers/[id]/adjustments/route");
    const c = await customer("Adjusted");
    const sale = await sell(s, 10, { customerId: c, paid: 0 }); // owes 1000
    const a = await call(adjust, { params: { id: String(c) }, body: { type: "CREDIT", amount: 300, reason: "Goodwill", idempotencyKey: key() } });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    const r = await ret(sale.body.invoiceNo, sale.body.items[0].id, 10);
    expect(r.body).toMatchObject({ totalAmount: 1000, creditAmount: 700, refundAmount: 300 });
    expect(await due(c)).toBe(0);
    expect((await ledger(c)).body).toMatchObject({ currentBalance: 0, reconciled: true });
  });

  it("an older full-price return does not under-value a later return on a discounted bill", async () => {
    const s = await setup();
    const m2 = await call(medicinesApi.POST, { body: { name: `Second ${key().slice(0, 5)}`, batchNumber: `S2-${key().slice(0, 5)}`, quantity: 50, purchaseRate: 50, sellingRate: 500, expiryDate: "2028-06-30", vatExempt: false, idempotencyKey: key() } });
    const sale = await call(salesApi.POST, { body: { items: [{ medicineId: s.medicineId, batchId: s.batchId, quantity: 5 }, { medicineId: m2.body.id, batchId: m2.body.batches[0].id, quantity: 1 }], discount: 200, paymentMethod: "CASH" } });
    expect(sale.body.total).toBe(800); // 500 + 500 - 200
    const lineA = sale.body.items.find((i: { medicineId: number }) => i.medicineId === s.medicineId).id;
    const lineB = sale.body.items.find((i: { medicineId: number }) => i.medicineId === m2.body.id).id;
    // Old-version return of line A, stored at full price (500), not settled.
    await db.return.create({ data: { pharmacyId: testPharmacy.id, saleId: sale.body.id, totalAmount: 500, items: { create: [{ pharmacyId: testPharmacy.id, saleItemId: lineA, quantity: 5, amount: 500 }] } } });
    const r = await ret(sale.body.invoiceNo, lineB, 1);
    expect(r.body).toMatchObject({ totalAmount: 400, refundAmount: 400 });
  });

  it("payments and adjustments cannot be back-dated before the customer's latest transaction", async () => {
    const s = await setup();
    const { POST: adjust } = await import("@/app/api/customers/[id]/adjustments/route");
    const c = await customer("Backdate");
    await sell(s, 3, { customerId: c, paid: 0 }); // today
    const p = await pay(c, { amount: 100, paidDate: "2026-09-01" });
    expect(p.status).toBe(409);
    expect(p.body.error).toMatch(/cannot be earlier than the customer's last transaction/);
    const a = await call(adjust, { params: { id: String(c) }, body: { type: "DEBIT", amount: 10, reason: "Late fee", adjustmentDate: "2026-09-01", idempotencyKey: key() } });
    expect(a.status).toBe(409);
    expect((await pay(c, { amount: 100 })).status).toBe(201); // today is fine
  });

  it("a return and a payment for the same customer at the same moment both complete (no deadlock)", async () => {
    const s = await setup();
    const c = await customer("Busy Counter");
    const sale = await sell(s, 10, { customerId: c, paid: 0 }); // 1000
    for (let i = 0; i < 3; i++) {
      const [r, p] = await Promise.all([ret(sale.body.invoiceNo, sale.body.items[0].id, 1), pay(c, { amount: 50 })]);
      expect([r.status, p.status], JSON.stringify([r.body, p.body])).toEqual([201, 201]);
    }
    const l = (await ledger(c)).body;
    expect([l.currentBalance, l.reconciled]).toEqual([550, true]); // 1000 - 3x100 - 3x50
  });
});
