// Customer Ledger: derived statement of customer receivables (opening balance, credit
// sales, payments, returns, adjustments) with running balance, brought-forward, filters,
// CSV, FIFO invoice settlement, adjustments API and tenant isolation.
import { describe, expect, it } from "vitest";
import { testDb as db, makePharmacy, testPharmacy } from "./db";
import { call, key, loginAs, makeMedicine, makeUser } from "./helpers";
import { parseCsv } from "@/lib/import-export/csv";
import { getCustomerLedger, nepalDayEnd, nepalDayStart, parseNepalRange } from "@/lib/customer-ledger";
import * as ledgerApi from "@/app/api/customers/[id]/ledger/route";
import * as adjApi from "@/app/api/customers/[id]/adjustments/route";
import * as payApi from "@/app/api/customers/[id]/pay/route";
import * as customerApi from "@/app/api/customers/[id]/route";
import * as customersApi from "@/app/api/customers/route";
import * as salesApi from "@/app/api/sales/route";
import * as returnsApi from "@/app/api/returns/route";
import * as medicinesApi from "@/app/api/medicines/route";

let inv = 0;
async function setup(pharmacyId = testPharmacy.id) {
  const admin = await makeUser("ADMIN", pharmacyId);
  await loginAs(admin);
  const med = await makeMedicine("Ledger Med", pharmacyId);
  const batch = await db.medicineBatch.create({
    data: { pharmacyId, medicineId: med.id, batchNumber: `LB-${med.id}`, purchaseRate: 50, sellingRate: 100, expiryDate: new Date("2028-12-31"), quantity: 1000 },
  });
  return { admin, med, batch, pharmacyId };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

async function customer(ctx: Ctx, data: { name?: string; openingBalance?: number; createdAt?: Date } = {}) {
  const ob = data.openingBalance ?? 0;
  return db.customer.create({
    data: { pharmacyId: ctx.pharmacyId, name: data.name ?? `Customer ${++inv}`, phone: "9800000000", openingBalance: ob, dueAmount: ob, createdAt: data.createdAt ?? new Date("2026-09-01T04:00:00Z") },
  });
}

/** A sale row as the billing screen stores it (bill discount, VAT %). Updates dueAmount like the sales API. */
async function sale(ctx: Ctx, customerId: number | null, at: Date, opts: { qty?: number; rate?: number; discount?: number; vat?: number; paid?: number; cancelled?: boolean } = {}) {
  const qty = opts.qty ?? 10;
  const rate = opts.rate ?? 100;
  const subtotal = qty * rate;
  const discount = opts.discount ?? 0;
  const tax = Math.round((subtotal - discount) * (opts.vat ?? 0)) / 100;
  const total = subtotal - discount + tax;
  const paid = opts.paid ?? total;
  const s = await db.sale.create({
    data: {
      pharmacyId: ctx.pharmacyId, invoiceNo: `INV-T${++inv}`, saleDate: at, customerId, cashierId: ctx.admin.id, subtotal, discount, tax, total, paid,
      change: paid > total ? paid - total : 0, paymentMethod: "CASH", cancelled: opts.cancelled ?? false,
      items: { create: [{ pharmacyId: ctx.pharmacyId, medicineId: ctx.med.id, batchId: ctx.batch.id, quantity: qty, sellingRate: rate, purchaseRate: 50, amount: subtotal }] },
    },
    include: { items: true },
  });
  if (customerId && paid < total && !opts.cancelled) await db.customer.update({ where: { id: customerId }, data: { dueAmount: { increment: total - paid } } });
  return s;
}
async function payment(ctx: Ctx, customerId: number, amount: number, at: Date, note?: string) {
  await db.customer.update({ where: { id: customerId }, data: { dueAmount: { decrement: amount } } });
  return db.customerPayment.create({ data: { pharmacyId: ctx.pharmacyId, customerId, amount, paidDate: at, note } });
}
async function ret(ctx: Ctx, s: { id: number; items: { id: number; sellingRate: number }[] }, qty: number, at: Date) {
  return db.return.create({
    data: {
      pharmacyId: ctx.pharmacyId, saleId: s.id, returnDate: at, reason: "Test return", totalAmount: qty * s.items[0].sellingRate,
      items: { create: [{ pharmacyId: ctx.pharmacyId, saleItemId: s.items[0].id, quantity: qty, amount: qty * s.items[0].sellingRate }] },
    },
  });
}
const ledger = (customerId: number, query = "") => call(ledgerApi.GET, { url: `/api/customers/${customerId}/ledger?${query}`, params: { id: String(customerId) } });
const adjust = (customerId: number, body: Record<string, unknown>) => call(adjApi.POST, { params: { id: String(customerId) }, body });
const T = (s: string) => new Date(s);
const rows = (l: { entries: { type: string; debit: number; credit: number; balance: number }[] }) => l.entries.map((e) => [e.type, e.debit, e.credit, e.balance]);

describe("Customer ledger — statement", () => {
  it("customer with no transactions: empty statement, zero balances, reconciled", async () => {
    const ctx = await setup();
    const c = await customer(ctx);
    const r = await ledger(c.id);
    expect(r.status).toBe(200);
    expect(r.body.entries).toEqual([]);
    expect(r.body).toMatchObject({ broughtForward: 0, closingBalance: 0, currentBalance: 0, recordedBalance: 0, reconciled: true, totals: { debit: 0, credit: 0 }, invoices: [] });
  });

  it("opening balance, credit sale (unpaid part only), cash sale ignored, partial then full payment — running balance after each", async () => {
    const ctx = await setup();
    const c = await customer(ctx, { openingBalance: 500 });
    await sale(ctx, c.id, T("2026-09-05T05:00:00Z"), { paid: 300 }); // bill 1000, paid 300 -> debit 700
    await sale(ctx, c.id, T("2026-09-06T05:00:00Z")); // fully paid cash sale: not a receivable
    await payment(ctx, c.id, 400, T("2026-09-07T05:00:00Z")); // partial
    await payment(ctx, c.id, 800, T("2026-09-08T05:00:00Z")); // settles the rest (500 + 700 - 400)
    const r = await ledger(c.id);
    expect(rows(r.body)).toEqual([
      ["OPENING", 500, 0, 500],
      ["CREDIT_SALE", 700, 0, 1200],
      ["PAYMENT", 0, 400, 800],
      ["PAYMENT", 0, 800, 0],
    ]);
    expect(r.body.totals).toEqual({ debit: 1200, credit: 1200 });
    expect(r.body.closingBalance).toBe(0);
    expect(r.body.reconciled).toBe(true);
    // FIFO: the first 400 cleared the opening 500 only partly; the invoice was paid by the second payment.
    expect(r.body.invoices).toHaveLength(1);
    expect(r.body.invoices[0]).toMatchObject({ invoiceAmount: 1000, paidAtCounter: 300, creditAmount: 700, paidLater: 700, returned: 0, outstanding: 0 });
    const credit = r.body.entries.find((e: { type: string }) => e.type === "CREDIT_SALE");
    expect(credit.link).toMatchObject({ kind: "sale" });
    expect(credit.invoiceNo).toMatch(/^INV-T/);
  });

  it("partial payment leaves the newer invoice outstanding (oldest dues settled first)", async () => {
    const ctx = await setup();
    const c = await customer(ctx);
    const s1 = await sale(ctx, c.id, T("2026-09-05T05:00:00Z"), { paid: 0, qty: 3 }); // 300
    const s2 = await sale(ctx, c.id, T("2026-09-06T05:00:00Z"), { paid: 0, qty: 2 }); // 200
    await payment(ctx, c.id, 350, T("2026-09-07T05:00:00Z"));
    const r = await ledger(c.id);
    const byId = Object.fromEntries(r.body.invoices.map((i: { saleId: number }) => [i.saleId, i]));
    expect(byId[s1.id]).toMatchObject({ paidLater: 300, outstanding: 0 });
    expect(byId[s2.id]).toMatchObject({ paidLater: 50, outstanding: 150 });
    expect(r.body.closingBalance).toBe(150);
  });

  it("balance brought forward: opening counted once, period + B/F = whole history", async () => {
    const ctx = await setup();
    const c = await customer(ctx, { openingBalance: 500 });
    await sale(ctx, c.id, T("2026-09-05T05:00:00Z"), { paid: 0 }); // +1000
    await payment(ctx, c.id, 300, T("2026-09-10T05:00:00Z"));
    await sale(ctx, c.id, T("2026-09-20T05:00:00Z"), { paid: 0, qty: 2 }); // +200
    const all = (await ledger(c.id)).body;
    const p = (await ledger(c.id, "from=2026-09-10&to=2026-09-30")).body;
    expect(p.broughtForward).toBe(1500);
    expect(p.entries.map((e: { type: string }) => e.type)).toEqual(["PAYMENT", "CREDIT_SALE"]);
    expect(p.entries.some((e: { type: string }) => e.type === "OPENING")).toBe(false);
    expect(p.totals).toEqual({ debit: 200, credit: 300 });
    expect(p.closingBalance).toBe(1400);
    expect(p.closingBalance).toBe(all.closingBalance);
    // Period ending before later entries: closing = B/F + period only.
    const early = (await ledger(c.id, "to=2026-09-09")).body;
    expect(rows(early)).toEqual([["OPENING", 500, 0, 500], ["CREDIT_SALE", 1000, 0, 1500]]);
    expect(early.closingBalance).toBe(1500);
    expect(early.currentBalance).toBe(1400);
  });

  it("date filters use Nepal days (UTC+05:45)", async () => {
    const ctx = await setup();
    const c = await customer(ctx);
    // 2026-10-05 18:30 UTC = 2026-10-06 00:15 Nepal time
    await sale(ctx, c.id, T("2026-10-05T18:30:00Z"), { paid: 0, qty: 1 });
    expect((await ledger(c.id, "from=2026-10-06&to=2026-10-06")).body.entries).toHaveLength(1);
    expect((await ledger(c.id, "to=2026-10-05")).body.entries).toHaveLength(0);
    expect(nepalDayStart("2026-10-06").toISOString()).toBe("2026-10-05T18:15:00.000Z");
    expect(nepalDayEnd("2026-10-06").toISOString()).toBe("2026-10-06T18:14:59.999Z");
    expect(() => parseNepalRange("2026-10-07", "2026-10-06")).toThrow(/start date/);
    expect((await ledger(c.id, "from=2026-13-01")).status).toBe(400);
    expect((await ledger(c.id, "from=2026-10-07&to=2026-10-06")).status).toBe(400);
  });

  it("sales return reduces the receivable at the bill's net rate (discount and VAT share)", async () => {
    const ctx = await setup();
    const c = await customer(ctx);
    // 10 x 100 = 1000, discount 100, VAT 13% on 900 = 117 -> total 1017, nothing paid
    const s = await sale(ctx, c.id, T("2026-09-05T05:00:00Z"), { discount: 100, vat: 13, paid: 0 });
    await ret(ctx, s, 2, T("2026-09-06T05:00:00Z")); // 200 x 1017/1000 = 203.40
    const r = (await ledger(c.id)).body;
    expect(rows(r)).toEqual([["CREDIT_SALE", 1017, 0, 1017], ["RETURN", 0, 203.4, 813.6]]);
    expect(r.invoices[0]).toMatchObject({ invoiceAmount: 1017, returned: 203.4, outstanding: 813.6 });
  });

  it("return on a fully paid cash sale is a refund, not a ledger credit; over-returns are capped", async () => {
    const ctx = await setup();
    const c = await customer(ctx);
    const cash = await sale(ctx, c.id, T("2026-09-05T05:00:00Z")); // fully paid
    await ret(ctx, cash, 1, T("2026-09-06T05:00:00Z"));
    const credit = await sale(ctx, c.id, T("2026-09-07T05:00:00Z"), { paid: 0, qty: 10 }); // 1000
    await ret(ctx, credit, 6, T("2026-09-08T05:00:00Z"));
    await ret(ctx, credit, 6, T("2026-09-09T05:00:00Z")); // only 4 left to return
    const r = (await ledger(c.id)).body;
    const returns = r.entries.filter((e: { type: string }) => e.type === "RETURN");
    expect(returns[0]).toMatchObject({ credit: 0, refundable: 100, excessIgnored: false });
    expect(returns[1]).toMatchObject({ credit: 600, refundable: 0, excessIgnored: false });
    expect(returns[2]).toMatchObject({ credit: 400, refundable: 0, excessIgnored: true });
    expect(r.closingBalance).toBe(0);
    expect(r.closingBalance).toBeGreaterThanOrEqual(0);
  });

  it("credit balance customer: advance opening balance and overpayment show as a credit and are used by later sales", async () => {
    const ctx = await setup();
    const c = await customer(ctx, { openingBalance: -200 });
    let r = (await ledger(c.id)).body;
    expect(rows(r)).toEqual([["OPENING", 0, 200, -200]]);
    expect(r.closingBalance).toBe(-200);
    await sale(ctx, c.id, T("2026-09-05T05:00:00Z"), { paid: 0, qty: 1, rate: 150 }); // 150, covered by the advance
    await payment(ctx, c.id, 100, T("2026-09-06T05:00:00Z")); // overpayment: nothing owed
    r = (await ledger(c.id)).body;
    expect(rows(r)).toEqual([["OPENING", 0, 200, -200], ["CREDIT_SALE", 150, 0, -50], ["PAYMENT", 0, 100, -150]]);
    expect(r.invoices[0]).toMatchObject({ paidLater: 150, outstanding: 0 });
    expect(r.reconciled).toBe(true);
  });

  it("same-date transactions: stable order by time, then type, then record id", async () => {
    const ctx = await setup();
    const c = await customer(ctx);
    const at = T("2026-09-05T05:00:00Z");
    await payment(ctx, c.id, 50, at); // same instant as the sales: the sale (debit) comes first
    const a = await sale(ctx, c.id, at, { paid: 0, qty: 1 });
    const b = await sale(ctx, c.id, at, { paid: 0, qty: 2 });
    await sale(ctx, c.id, T("2026-09-05T03:00:00Z"), { paid: 0, qty: 3 }); // earlier the same day
    const r = (await ledger(c.id)).body;
    expect(r.entries.map((e: { type: string; debit: number; credit: number }) => [e.type, e.debit || -e.credit])).toEqual([
      ["CREDIT_SALE", 300], ["CREDIT_SALE", 100], ["CREDIT_SALE", 200], ["PAYMENT", -50],
    ]);
    expect(r.entries[1].link.id).toBe(a.id);
    expect(r.entries[2].link.id).toBe(b.id);
    const again = (await ledger(c.id)).body;
    expect(again.entries).toEqual(r.entries);
  });

  it("cancelled sales are not receivables", async () => {
    const ctx = await setup();
    const c = await customer(ctx);
    await sale(ctx, c.id, T("2026-09-05T05:00:00Z"), { paid: 0, cancelled: true });
    expect((await ledger(c.id)).body.entries).toEqual([]);
  });

  it("type filter and reference search hide rows but keep true running balances", async () => {
    const ctx = await setup();
    const c = await customer(ctx);
    const s = await sale(ctx, c.id, T("2026-09-05T05:00:00Z"), { paid: 0 });
    const p = await payment(ctx, c.id, 250, T("2026-09-06T05:00:00Z"));
    const pays = (await ledger(c.id, "type=PAYMENT")).body;
    expect(rows(pays)).toEqual([["PAYMENT", 0, 250, 750]]);
    expect(pays.closingBalance).toBe(750);
    const byInv = (await ledger(c.id, `q=${encodeURIComponent(s.invoiceNo.toLowerCase())}`)).body;
    expect(byInv.entries.map((e: { reference: string }) => e.reference)).toEqual([s.invoiceNo]);
    const byPay = (await ledger(c.id, `q=CPAY-${String(p.id).padStart(5, "0")}`)).body;
    expect(byPay.entries).toHaveLength(1);
    expect(byPay.entries[0].method).toBeNull(); // existing payments have no method column
    expect((await ledger(c.id, "type=BOGUS")).status).toBe(400);
  });

  it("CSV export: NPR columns, brought-forward and closing rows, respects filters", async () => {
    const ctx = await setup();
    const c = await customer(ctx, { openingBalance: 100 });
    await sale(ctx, c.id, T("2026-09-05T05:00:00Z"), { paid: 0, qty: 2 });
    await payment(ctx, c.id, 50, T("2026-09-10T05:00:00Z"), "Paid at shop");
    const r = await ledger(c.id, "from=2026-09-06&format=csv");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/csv");
    expect(r.headers.get("content-disposition")).toContain(`customer-${c.id}-ledger-2026-09-06.csv`);
    const csv = parseCsv(String(r.body));
    expect(csv[0]).toEqual(["Date", "Reference", "Transaction Type", "Invoice", "Description", "Method", "Notes", "Debit (NPR)", "Credit (NPR)", "Running Balance (NPR)", "Status"]);
    expect(csv[1].slice(2)).toEqual(["Balance brought forward", "", "Before 2026-09-06", "", "", "", "", "300.00", "Receivable"]);
    expect(csv[2]).toEqual(["10 Sep 2026", `CPAY-${String((await db.customerPayment.findFirstOrThrow()).id).padStart(5, "0")}`, "Payment received", "", "Payment received", "Not recorded", "Paid at shop", "0.00", "50.00", "250.00", "Receivable"]);
    expect(csv[3].slice(2)).toEqual(["Closing balance", "", "", "", "", "0.00", "50.00", "250.00", "Receivable"]);
    expect(csv).toHaveLength(4);
  });
});

describe("Customer ledger — adjustments", () => {
  it("admin debit/credit adjustments: reason, date, idempotent, audited, kept in step with the stored balance", async () => {
    const ctx = await setup();
    const c = await customer(ctx, { openingBalance: 100 });
    const k = key();
    const a = await adjust(c.id, { type: "DEBIT", amount: 25.5, reason: "Late fee agreed", adjustmentDate: "2026-09-10", idempotencyKey: k });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    const again = await adjust(c.id, { type: "DEBIT", amount: 25.5, reason: "Late fee agreed", idempotencyKey: k });
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect((await adjust(c.id, { type: "DEBIT", amount: 30, reason: "Different", idempotencyKey: k })).status).toBe(409);
    expect(await db.customerAdjustment.count()).toBe(1);
    expect((await db.customer.findUniqueOrThrow({ where: { id: c.id } })).dueAmount).toBe(125.5);
    const cr = await adjust(c.id, { type: "CREDIT", amount: 20, reason: "Goodwill discount", idempotencyKey: key() });
    expect(cr.status).toBe(201);
    const l = (await ledger(c.id)).body;
    expect(rows(l)).toEqual([["OPENING", 100, 0, 100], ["ADJUSTMENT_DEBIT", 25.5, 0, 125.5], ["ADJUSTMENT_CREDIT", 0, 20, 105.5]]);
    expect(l.entries[1]).toMatchObject({ notes: "Late fee agreed", reference: `CADJ-${String(a.body.adjustment.id).padStart(5, "0")}` });
    expect(l.reconciled).toBe(true);
    const audits = await db.auditLog.findMany({ where: { action: "CUSTOMER_ADJUSTMENT" } });
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({ category: "BUSINESS", entity: "Customer", entityId: String(c.id), reason: "Late fee agreed" });
  });

  it("validation: amount, decimals, reason, date, credit beyond balance, bad id", async () => {
    const ctx = await setup();
    const c = await customer(ctx, { openingBalance: 100 });
    const base = { type: "DEBIT", amount: 10, reason: "Valid reason", idempotencyKey: "" };
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ amount: 0 }, /greater than zero/],
      [{ amount: -5 }, /must be a number|negative/],
      [{ amount: 1.234 }, /2 decimal/],
      [{ amount: "abc" }, /number/],
      [{ reason: "x" }, /at least 3/],
      [{ reason: undefined }, /reason/],
      [{ type: "OTHER" }, /DEBIT or CREDIT/],
      [{ adjustmentDate: "2999-01-01" }, /future/],
      [{ adjustmentDate: "10/09/2026" }, /YYYY-MM-DD/],
      [{ type: "CREDIT", amount: 100.01 }, /cannot exceed/],
    ];
    for (const [patch, msg] of bad) {
      const r = await adjust(c.id, { ...base, idempotencyKey: key(), ...patch });
      expect(r.status, JSON.stringify(patch)).toBe(400);
      expect(r.body.error, JSON.stringify(patch)).toMatch(msg);
    }
    expect((await adjust(999999, { ...base, idempotencyKey: key() })).status).toBe(404);
    expect((await call(adjApi.POST, { params: { id: "abc" }, body: { ...base, idempotencyKey: key() } })).status).toBe(400);
    expect(await db.customerAdjustment.count()).toBe(0);
    expect((await db.customer.findUniqueOrThrow({ where: { id: c.id } })).dueAmount).toBe(100);
    // Full credit of the balance is fine.
    expect((await adjust(c.id, { ...base, type: "CREDIT", amount: 100, idempotencyKey: key() })).status).toBe(201);
  });

  it("only Pharmacy Admins may adjust; cashiers can view the ledger", async () => {
    const ctx = await setup();
    const c = await customer(ctx, { openingBalance: 100 });
    await loginAs(await makeUser("CASHIER"));
    expect((await ledger(c.id)).status).toBe(200);
    expect((await adjust(c.id, { type: "CREDIT", amount: 10, reason: "Not allowed", idempotencyKey: key() })).status).toBe(403);
    expect(await db.customerAdjustment.count()).toBe(0);
  });

  it("adjustments are append-only in the database", async () => {
    const ctx = await setup();
    const c = await customer(ctx, { openingBalance: 100 });
    const a = await adjust(c.id, { type: "DEBIT", amount: 10, reason: "Fee", idempotencyKey: key() });
    await expect(db.customerAdjustment.update({ where: { id: a.body.adjustment.id }, data: { amount: 1 } })).rejects.toThrow();
    await expect(db.customerAdjustment.delete({ where: { id: a.body.adjustment.id } })).rejects.toThrow();
    // A customer with an adjustment is never hard-deleted (records are kept).
    const del = await call(customerApi.DELETE, { method: "DELETE", params: { id: String(c.id) } });
    expect(del.status).toBe(409);
    expect(await db.customer.count({ where: { id: c.id } })).toBe(1);
  });
});

describe("Customer ledger — isolation and the existing flows", () => {
  it("another pharmacy's customer does not exist for the ledger or adjustments", async () => {
    const pb = await makePharmacy("PH-B");
    const ctxB = await setup(pb.id);
    const cb = await customer(ctxB, { openingBalance: 999 });
    await sale(ctxB, cb.id, T("2026-09-05T05:00:00Z"), { paid: 0 });
    await setup(); // signed in as Pharmacy A admin
    expect((await ledger(cb.id)).status).toBe(404);
    expect((await ledger(cb.id, "format=csv")).status).toBe(404);
    expect((await adjust(cb.id, { type: "DEBIT", amount: 1, reason: "Cross tenant", idempotencyKey: key() })).status).toBe(404);
    expect(await db.customerAdjustment.count()).toBe(0);
    // The database also rejects a cross-pharmacy adjustment row.
    await expect(
      db.customerAdjustment.create({ data: { pharmacyId: testPharmacy.id, customerId: cb.id, type: "DEBIT", amount: 1, reason: "bad", adjustmentDate: new Date(), createdById: 1, createdByUsername: "x", idempotencyKey: key() } })
    ).rejects.toThrow();
    // The builder itself is tenant-blind only through the scoped client the route passes.
    const direct = await getCustomerLedger(db, cb.id);
    expect(direct.customer.id).toBe(cb.id);
  });

  it("end to end through the existing billing, payment and returns APIs", async () => {
    await loginAs(await makeUser("ADMIN"));
    const med = await call(medicinesApi.POST, {
      body: { name: "E2E Paracetamol", batchNumber: "E2E-1", quantity: 50, purchaseRate: 5, sellingRate: 10, expiryDate: "2028-06-30", idempotencyKey: key() },
    });
    expect(med.status, JSON.stringify(med.body)).toBeLessThan(300);
    const cust = await call(customersApi.POST, { body: { name: "E2E Customer", phone: "9811111111", openingBalance: 40 } });
    const cid = cust.body.id as number;
    const sl = await call(salesApi.POST, { body: { items: [{ medicineId: med.body.id, batchId: med.body.batches[0].id, quantity: 10 }], customerId: cid, paid: 30, paymentMethod: "CASH" } });
    expect(sl.status, JSON.stringify(sl.body)).toBeLessThan(300);
    const pay = await call(payApi.POST, { params: { id: String(cid) }, body: { amount: 50 } });
    expect(pay.status).toBe(201);
    let l = (await ledger(cid)).body;
    expect(rows(l)).toEqual([["OPENING", 40, 0, 40], ["CREDIT_SALE", 70, 0, 110], ["PAYMENT", 0, 50, 60]]);
    expect(l.reconciled).toBe(true);
    expect(l.currentBalance).toBe(cust.body.dueAmount + 70 - 50);
    // A return on a credit sale reduces what that invoice owes, and the stored balance
    // moves with it (release fix: returns now settle money).
    const rt = await call(returnsApi.POST, { body: { invoiceNo: sl.body.invoiceNo, items: [{ saleItemId: sl.body.items[0].id, quantity: 2 }], reason: "Damaged" } });
    expect(rt.status, JSON.stringify(rt.body)).toBeLessThan(300);
    expect(rt.body).toMatchObject({ settled: true, totalAmount: 20, creditAmount: 20, refundAmount: 0 });
    l = (await ledger(cid)).body;
    expect(rows(l).at(-1)).toEqual(["RETURN", 0, 20, 40]);
    expect(l.reconciled).toBe(true);
    expect(l.recordedBalance).toBe(40);
    // Nothing in the existing records was modified by reading the ledger.
    const s = await db.sale.findUniqueOrThrow({ where: { id: sl.body.id } });
    expect([s.total, s.paid]).toEqual([100, 30]);
    expect(await db.customerPayment.count()).toBe(1);
    expect((await db.customerPaymentAllocation.findMany()).map((a) => a.amount)).toEqual([40, 10]); // opening 40 first, then the invoice
  });
});
