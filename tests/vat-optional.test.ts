// VAT is optional per bill: the pharmacy's VAT rate applies by default (unchanged
// behaviour), and a bill can be made without VAT (applyVat: false).
import { describe, expect, it } from "vitest";
import { testDb as db, testPharmacy } from "./db";
import { call, key, loginAs, makeUser } from "./helpers";
import * as salesApi from "@/app/api/sales/route";
import * as medicinesApi from "@/app/api/medicines/route";
import * as customersApi from "@/app/api/customers/route";

async function setup(vatRate: number) {
  await db.pharmacy.update({ where: { id: testPharmacy.id }, data: { vatRate } });
  await loginAs(await makeUser("CASHIER"));
  const admin = await makeUser("ADMIN");
  await loginAs(admin);
  const med = await call(medicinesApi.POST, {
    body: { name: "VAT Tab", vatExempt: false, batchNumber: "V-1", quantity: 100, purchaseRate: 5, sellingRate: 100, expiryDate: "2028-06-30", idempotencyKey: key() },
  });
  expect(med.status, JSON.stringify(med.body)).toBeLessThan(300);
  return { items: [{ medicineId: med.body.id, batchId: med.body.batches[0].id, quantity: 2 }] };
}
const sell = (body: Record<string, unknown>) => call(salesApi.POST, { body: { paymentMethod: "CASH", ...body } });

describe("optional VAT on bills", () => {
  it("default (applyVat not sent) still applies the pharmacy VAT rate", async () => {
    const { items } = await setup(13);
    const r = await sell({ items, discount: 20 });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    expect([r.body.subtotal, r.body.discount, r.body.tax, r.body.total]).toEqual([200, 20, 23.4, 203.4]);
  });

  it("applyVat=true applies VAT; applyVat=false makes a bill without VAT", async () => {
    const { items } = await setup(13);
    const withVat = await sell({ items, applyVat: true });
    expect(withVat.body.tax).toBe(26);
    expect(withVat.body.total).toBe(226);
    const noVat = await sell({ items, discount: 20, applyVat: false });
    expect(noVat.status, JSON.stringify(noVat.body)).toBeLessThan(300);
    expect([noVat.body.tax, noVat.body.total, noVat.body.paid, noVat.body.change]).toEqual([0, 180, 180, 0]);
  });

  it("credit sale without VAT charges the customer only the amount without VAT", async () => {
    const { items } = await setup(13);
    const c = await call(customersApi.POST, { body: { name: "No VAT Customer" } });
    const r = await sell({ items, customerId: c.body.id, paid: 50, applyVat: false });
    expect(r.body.total).toBe(200);
    expect((await db.customer.findUniqueOrThrow({ where: { id: c.body.id } })).dueAmount).toBe(150);
  });

  it("a pharmacy with VAT rate 0 never charges VAT", async () => {
    const { items } = await setup(0);
    const r = await sell({ items, applyVat: true });
    expect([r.body.tax, r.body.total]).toEqual([0, 200]);
  });

  it("rejects a non-boolean applyVat and saves nothing", async () => {
    const { items } = await setup(13);
    const r = await sell({ items, applyVat: "no" });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/applyVat/);
    expect(await db.sale.count()).toBe(0);
  });
});
