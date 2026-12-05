// RC3 sales invoice editing: permissions, restrictions, stock, customer balance, VAT,
// revision history and audit.
import { describe, expect, it } from "vitest";
import { testDb as db, testPharmacy } from "./db";
import { call, key, loginAs, makeMedicine, makeUser } from "./helpers";
import { getCustomerLedger } from "@/lib/customer-ledger";
import * as salesApi from "@/app/api/sales/route";
import * as saleApi from "@/app/api/sales/[id]/route";
import * as voidApi from "@/app/api/sales/[id]/void/route";
import * as returnsApi from "@/app/api/returns/route";
import * as customersApi from "@/app/api/customers/route";
import * as payApi from "@/app/api/customers/[id]/pay/route";

async function stock(name: string, rate: number, qty = 50, extra: { vatExempt?: boolean } = {}) {
  const m = await makeMedicine(name);
  if (extra.vatExempt) await db.medicine.update({ where: { id: m.id }, data: { vatExempt: true } });
  const b = await db.medicineBatch.create({ data: { pharmacyId: testPharmacy.id, medicineId: m.id, batchNumber: `E-${m.id}`, purchaseRate: rate / 2, sellingRate: rate, quantity: qty, expiryDate: new Date("2029-01-01") } });
  return { m, b };
}
const sell = (body: Record<string, unknown>) => call(salesApi.POST, { body: { paymentMethod: "CASH", idempotencyKey: key(), ...body } });
const edit = (id: number, body: Record<string, unknown>) => call(saleApi.PUT, { method: "PUT", params: { id: String(id) }, body });
const qtyOf = async (batchId: number) => (await db.medicineBatch.findUniqueOrThrow({ where: { id: batchId } })).quantity;

async function setup() {
  await db.pharmacy.update({ where: { id: testPharmacy.id }, data: { vatRate: 13 } });
  const admin = await makeUser("ADMIN");
  await loginAs(admin);
  const a = await stock("EditA", 100);
  const c = await call(customersApi.POST, { body: { name: "Edit Customer" } });
  return { admin, a, customerId: c.body.id as number };
}

describe("sales invoice editing", () => {
  it("credit sale: reducing quantity puts stock back, lowers the customer balance, keeps a revision and audits", async () => {
    const { a, customerId } = await setup();
    const s = await sell({ items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 4 }], customerId, paid: 0 });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    expect(s.body.total).toBe(452);
    expect(await qtyOf(a.b.id)).toBe(46);
    const r = await edit(s.body.id, { items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 1 }], reason: "customer took only one" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect([r.body.sale.total, r.body.sale.tax, r.body.sale.invoiceNo, r.body.sale.editCount, r.body.customerBalanceChange]).toEqual([113, 13, s.body.invoiceNo, 1, -339]);
    expect(await qtyOf(a.b.id)).toBe(49);
    expect((await db.customer.findUniqueOrThrow({ where: { id: customerId } })).dueAmount).toBe(113);
    const ledger = await getCustomerLedger(db, customerId);
    expect([ledger.currentBalance, ledger.reconciled]).toEqual([113, true]);
    const rev = await db.saleRevision.findFirstOrThrow({ where: { saleId: s.body.id } });
    expect([rev.revisionNo, (rev.snapshot as any).total, rev.reason]).toEqual([1, 452, "customer took only one"]);
    expect(await db.auditLog.count({ where: { action: "SALE_EDITED", entityId: String(s.body.id) } })).toBe(1);
    // revisions are permanent
    await expect(db.saleRevision.delete({ where: { id: rev.id } })).rejects.toThrow();
    const g = await call(saleApi.GET, { params: { id: String(s.body.id) } });
    expect(g.body.sale.revisions.map((x: any) => [x.revisionNo, x.total])).toEqual([[1, 452]]);
  });

  it("adds a new line at the current price, keeps the old line's original price, VAT with the bill's stored rate", async () => {
    const { a } = await setup();
    const s = await sell({ items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 1 }] });
    await db.medicineBatch.update({ where: { id: a.b.id }, data: { sellingRate: 150 } });
    await db.pharmacy.update({ where: { id: testPharmacy.id }, data: { vatRate: 15 } });
    const ex = await stock("EditExempt", 50, 10, { vatExempt: true });
    const r = await edit(s.body.id, { items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 2 }, { medicineId: ex.m.id, batchId: ex.b.id, quantity: 1 }], paid: 276, reason: "added an item" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // old line stays at 100; VAT 13% (the bill's rate) on 200 only; exempt 50 has none
    expect([r.body.sale.subtotal, r.body.sale.tax, r.body.sale.total, r.body.sale.vatRate, r.body.collected]).toEqual([250, 26, 276, 13, 163]);
  });

  it("walk-in bill: lower total records the refund; higher total needs the amount paid", async () => {
    const { a } = await setup();
    const s = await sell({ items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 2 }] });
    expect(s.body.paid).toBe(226);
    const more = await edit(s.body.id, { items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 3 }], reason: "one more" });
    expect(more.status).toBe(400);
    expect(more.body.error).toMatch(/fully paid/);
    const less = await edit(s.body.id, { items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 1 }], reason: "one less" });
    expect([less.status, less.body.refund, less.body.sale.paid]).toEqual([200, 113, 113]);
  });

  it("is refused for cashiers, without a reason, for voided sales, sales with returns or payments, and pre-RC3 bills", async () => {
    const { admin, a, customerId } = await setup();
    const s = await sell({ items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 2 }] });
    expect((await edit(s.body.id, { items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 1 }] })).status).toBe(400);
    await loginAs(await makeUser("CASHIER"));
    expect((await edit(s.body.id, { items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 1 }], reason: "cashier try" })).status).toBe(403);
    await loginAs(admin);
    // returns
    const item = await db.saleItem.findFirstOrThrow({ where: { saleId: s.body.id } });
    await call(returnsApi.POST, { body: { invoiceNo: s.body.invoiceNo, items: [{ saleItemId: item.id, quantity: 1 }], idempotencyKey: key() } });
    expect((await edit(s.body.id, { items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 1 }], reason: "after return" })).status).toBe(409);
    // voided
    const v = await sell({ items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 1 }] });
    await call(voidApi.POST, { params: { id: String(v.body.id) }, body: { reason: "mistake" } });
    expect((await edit(v.body.id, { items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 1 }], reason: "after void" })).status).toBe(409);
    // payment applied
    const cr = await sell({ items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 1 }], customerId, paid: 0 });
    const pay = await call(payApi.POST, { params: { id: String(customerId) }, body: { amount: 50, method: "CASH", idempotencyKey: key() } });
    expect(pay.status, JSON.stringify(pay.body)).toBeLessThan(300);
    expect((await edit(cr.body.id, { items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 2 }], reason: "after payment" })).status).toBe(409);
    // pre-RC3 bill
    const legacy = await sell({ items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 1 }] });
    await db.sale.update({ where: { id: legacy.body.id }, data: { vatRate: null, vatMode: null } });
    const l = await edit(legacy.body.id, { items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 1 }], reason: "legacy" });
    expect(l.status).toBe(409);
    expect(l.body.error).toMatch(/before RC3/);
  });

  it("cannot take more stock than exists; a failed edit changes nothing", async () => {
    const { a } = await setup();
    const s = await sell({ items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 2 }] });
    const before = await qtyOf(a.b.id);
    const r = await edit(s.body.id, { items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 100 }], paid: 99999, reason: "too many" });
    expect(r.status).toBe(400);
    expect(await qtyOf(a.b.id)).toBe(before);
    expect(await db.saleRevision.count()).toBe(0);
    expect((await db.sale.findUniqueOrThrow({ where: { id: s.body.id } })).editCount).toBe(0);
  });
});
