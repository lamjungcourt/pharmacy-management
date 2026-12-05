// Editing supplier and customer names/details after creation: by id, validated,
// duplicate-checked (Import rules), audited, permission-checked, tenant-isolated —
// and every purchase, sale, payment, return and ledger stays exactly as it was.
import { describe, expect, it } from "vitest";
import { testDb as db, makePharmacy } from "./db";
import { call, key, loginAs, makeUser } from "./helpers";
import { integritySnapshot, compareSnapshots } from "@/lib/integrity";
import { DEFAULT_CASHIER_PERMISSIONS } from "@/lib/permissions";
import * as suppliers from "@/app/api/suppliers/route";
import * as supplierDetail from "@/app/api/suppliers/[id]/route";
import * as supplierPayments from "@/app/api/suppliers/[id]/payments/route";
import * as supplierLedger from "@/app/api/suppliers/[id]/ledger/route";
import * as purchases from "@/app/api/purchases/route";
import * as medicines from "@/app/api/medicines/route";
import * as customers from "@/app/api/customers/route";
import * as customerDetail from "@/app/api/customers/[id]/route";
import * as customerPay from "@/app/api/customers/[id]/pay/route";
import * as customerLedger from "@/app/api/customers/[id]/ledger/route";
import * as sales from "@/app/api/sales/route";
import * as returnsApi from "@/app/api/returns/route";

const snapshot = () => integritySnapshot((sql) => db.$queryRawUnsafe(sql));
const putSupplier = (id: number, body: unknown) => call(supplierDetail.PUT, { method: "PUT", params: { id: String(id) }, body });
const putCustomer = (id: number, body: unknown) => call(customerDetail.PUT, { method: "PUT", params: { id: String(id) }, body });

async function supplierWithHistory() {
  const sup = await call(suppliers.POST, { body: { name: "Himal Pharma", phone: "9800000001", openingBalance: 1000 } });
  const med = await call(medicines.POST, {
    body: { name: "Edit Paracetamol", batchNumber: "EP-1", quantity: 100, purchaseRate: 5, sellingRate: 8, expiryDate: "2028-06-30",
      supplierId: sup.body.id, invoiceNo: "HP-001", purchaseDate: "2026-10-01", paymentType: "CREDIT", idempotencyKey: key() },
  });
  const pay = await call(supplierPayments.POST, { params: { id: String(sup.body.id) }, body: { amount: 300, paidDate: "2026-10-02", method: "CASH", idempotencyKey: key() } });
  for (const r of [sup, med, pay]) expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return { id: sup.body.id as number, medicineId: med.body.id as number, batchId: med.body.batches[0].id as number };
}

describe("edit supplier", () => {
  it("rename keeps purchases, payments, ledger and balance; new name shows everywhere and is searchable", async () => {
    await loginAs(await makeUser("ADMIN"));
    const s = await supplierWithHistory();
    const ledgerBefore = (await call(supplierLedger.GET, { url: `/api/suppliers/${s.id}/ledger`, params: { id: String(s.id) } })).body;
    const detailBefore = (await call(supplierDetail.GET, { url: `/api/suppliers/${s.id}`, params: { id: String(s.id) } })).body;
    const before = await snapshot();

    const r = await putSupplier(s.id, { name: "  Himalayan   Pharma Distributors ", phone: "9800000099" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ id: s.id, name: "Himalayan Pharma Distributors", phone: "9800000099" });

    expect(compareSnapshots(before, await snapshot())).toEqual([]); // money, stock, numbers, row counts identical
    const ledgerAfter = (await call(supplierLedger.GET, { url: `/api/suppliers/${s.id}/ledger`, params: { id: String(s.id) } })).body;
    expect(ledgerAfter.entries).toEqual(ledgerBefore.entries);
    expect(ledgerAfter.closingBalance).toBe(ledgerBefore.closingBalance);
    const detailAfter = (await call(supplierDetail.GET, { url: `/api/suppliers/${s.id}`, params: { id: String(s.id) } })).body;
    expect(detailAfter.supplier.name).toBe("Himalayan Pharma Distributors");
    expect(detailAfter.summary).toEqual(detailBefore.summary);
    expect(detailAfter.payments.map((p: { id: number; amount: number }) => [p.id, p.amount])).toEqual(detailBefore.payments.map((p: { id: number; amount: number }) => [p.id, p.amount]));

    const found = (await call(suppliers.GET, { url: "/api/suppliers?q=himalayan" })).body;
    expect(found.map((x: { id: number }) => x.id)).toEqual([s.id]);
    expect((await call(suppliers.GET, { url: "/api/suppliers?q=Himal Pharma" })).body).toEqual([]);
    const pur = (await call(purchases.GET, { url: "/api/purchases?q=Himalayan" })).body;
    const list = Array.isArray(pur) ? pur : pur.purchases ?? pur.rows;
    expect(list.some((p: { invoiceNo: string; supplier: { name: string } }) => p.invoiceNo === "HP-001" && p.supplier.name === "Himalayan Pharma Distributors")).toBe(true);

    const a = await db.auditLog.findMany({ where: { action: "SUPPLIER_UPDATED" } });
    expect(a).toHaveLength(1);
    expect(a[0].metadata).toMatchObject({ changes: { name: { from: "Himal Pharma", to: "Himalayan Pharma Distributors" }, phone: { from: "9800000001", to: "9800000099" } } });
  });

  it("duplicate names (any case/spacing, archived too) are refused; own name in new case is fine; fields can be cleared", async () => {
    await loginAs(await makeUser("ADMIN"));
    const a = await call(suppliers.POST, { body: { name: "Alpha Traders", phone: "1", company: "Alpha Co" } });
    const b = await call(suppliers.POST, { body: { name: "Beta Traders" } });
    const arch = await call(suppliers.POST, { body: { name: "Gamma Old" } });
    await db.supplier.update({ where: { id: arch.body.id }, data: { isActive: false } });
    const dup = await putSupplier(b.body.id, { name: "  alpha   TRADERS " });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatch(/already named 'Alpha Traders'/);
    expect((await putSupplier(b.body.id, { name: "gamma old" })).body.error).toMatch(/archived/);
    expect((await putSupplier(a.body.id, { name: "ALPHA TRADERS" })).status).toBe(200);
    const cleared = await putSupplier(a.body.id, { name: "ALPHA TRADERS", phone: "", company: null });
    expect(cleared.body).toMatchObject({ phone: null, company: null });
    const untouched = await putSupplier(a.body.id, { name: "ALPHA TRADERS", email: "x@y.com" });
    expect(untouched.body).toMatchObject({ phone: null, email: "x@y.com" });
    expect((await db.supplier.findUniqueOrThrow({ where: { id: b.body.id } })).name).toBe("Beta Traders");
  });

  it("invalid input, wrong id, other pharmacy and missing permission are refused and change nothing", async () => {
    await loginAs(await makeUser("ADMIN"));
    const s = await call(suppliers.POST, { body: { name: "Delta Supply" } });
    for (const body of [{ name: "" }, { name: "   " }, {}, { name: "x".repeat(201) }, { name: "Ok", phone: "9".repeat(51) }]) {
      const r = await putSupplier(s.body.id, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect((await putSupplier(0, { name: "X" })).status).toBe(400);
    expect((await putSupplier(999999, { name: "X" })).status).toBe(404);
    await loginAs(await makeUser("CASHIER")); // default cashier: no supplier edit
    expect((await putSupplier(s.body.id, { name: "Cashier Rename" })).status).toBe(403);
    const pb = await makePharmacy("PH-B");
    await loginAs(await makeUser("ADMIN", pb.id));
    expect((await putSupplier(s.body.id, { name: "Cross Rename" })).status).toBe(404);
    expect((await db.supplier.findUniqueOrThrow({ where: { id: s.body.id } })).name).toBe("Delta Supply");
    expect(await db.auditLog.count({ where: { action: "SUPPLIER_UPDATED" } })).toBe(0);
  });
});

async function customerWithHistory() {
  const med = await call(medicines.POST, { body: { name: "Edit Cetirizine", batchNumber: "EC-1", quantity: 50, purchaseRate: 5, sellingRate: 10, expiryDate: "2028-06-30", idempotencyKey: key() } });
  const cust = await call(customers.POST, { body: { name: "Ram Bahadur", phone: "9811111111", openingBalance: 100 } });
  const sale = await call(sales.POST, { body: { items: [{ medicineId: med.body.id, batchId: med.body.batches[0].id, quantity: 10 }], customerId: cust.body.id, paid: 20, paymentMethod: "CASH" } });
  const pay = await call(customerPay.POST, { params: { id: String(cust.body.id) }, body: { amount: 30 } });
  const ret = await call(returnsApi.POST, { body: { invoiceNo: sale.body.invoiceNo, items: [{ saleItemId: sale.body.items[0].id, quantity: 1 }], reason: "Damaged" } });
  for (const r of [med, cust, sale, pay, ret]) expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return { id: cust.body.id as number, invoiceNo: sale.body.invoiceNo as string };
}

describe("edit customer", () => {
  it("rename keeps sales, payments, returns, ledger and dues; new name shows in search, sales and ledger", async () => {
    await loginAs(await makeUser("ADMIN"));
    const c = await customerWithHistory();
    const ledgerBefore = (await call(customerLedger.GET, { url: `/api/customers/${c.id}/ledger`, params: { id: String(c.id) } })).body;
    const rowBefore = await db.customer.findUniqueOrThrow({ where: { id: c.id } });
    const before = await snapshot();

    const r = await putCustomer(c.id, { name: "Ram Bahadur Thapa", phone: "9811111111", address: "Besisahar", email: "ram@example.com", panVat: "", dueAmount: 0, openingBalance: 0 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(compareSnapshots(before, await snapshot())).toEqual([]);
    const rowAfter = await db.customer.findUniqueOrThrow({ where: { id: c.id } });
    expect([rowAfter.dueAmount, rowAfter.openingBalance, rowAfter.createdAt]).toEqual([rowBefore.dueAmount, rowBefore.openingBalance, rowBefore.createdAt]);
    expect(rowAfter).toMatchObject({ name: "Ram Bahadur Thapa", address: "Besisahar", email: "ram@example.com", panVat: null });

    const ledgerAfter = (await call(customerLedger.GET, { url: `/api/customers/${c.id}/ledger`, params: { id: String(c.id) } })).body;
    expect(ledgerAfter.entries).toEqual(ledgerBefore.entries);
    expect(ledgerAfter.invoices).toEqual(ledgerBefore.invoices);
    expect([ledgerAfter.currentBalance, ledgerAfter.recordedBalance]).toEqual([ledgerBefore.currentBalance, ledgerBefore.recordedBalance]);
    expect(ledgerAfter.customer.name).toBe("Ram Bahadur Thapa");

    expect((await call(customers.GET, { url: "/api/customers?q=thapa" })).body.map((x: { id: number }) => x.id)).toEqual([c.id]);
    const saleList = (await call(sales.GET, { url: "/api/sales?q=Thapa" })).body;
    const rows = Array.isArray(saleList) ? saleList : saleList.sales;
    expect(rows.some((s: { invoiceNo: string; customer: { name: string } }) => s.invoiceNo === c.invoiceNo && s.customer.name === "Ram Bahadur Thapa")).toBe(true);
    const detail = (await call(customerDetail.GET, { url: `/api/customers/${c.id}`, params: { id: String(c.id) } })).body;
    expect(detail.customer.name).toBe("Ram Bahadur Thapa");
    expect(detail.payments).toHaveLength(1);
    expect(detail.returns).toHaveLength(1);

    const a = await db.auditLog.findMany({ where: { action: "CUSTOMER_UPDATED" } });
    expect(a).toHaveLength(1);
    expect(Object.keys((a[0].metadata as { changes: object }).changes).sort()).toEqual(["address", "email", "name"]);
    // Saving with no changes writes no audit row.
    expect((await putCustomer(c.id, { name: "Ram Bahadur Thapa" })).status).toBe(200);
    expect(await db.auditLog.count({ where: { action: "CUSTOMER_UPDATED" } })).toBe(1);
  });

  it("duplicate rule (same name AND phone) and validation", async () => {
    await loginAs(await makeUser("ADMIN"));
    const a = await call(customers.POST, { body: { name: "Sita Devi", phone: "98-1234-5678" } });
    const b = await call(customers.POST, { body: { name: "Gita Devi", phone: "9812345678" } });
    const dup = await putCustomer(b.body.id, { name: " sita   DEVI " });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatch(/Sita Devi/);
    expect((await putCustomer(b.body.id, { name: "Sita Devi", phone: "9800000000" })).status).toBe(200); // same name, different phone: allowed
    for (const body of [{ name: "" }, { phone: "1" }, { name: "x".repeat(201) }, { name: "Ok", email: "not-an-email" }]) {
      expect((await putCustomer(a.body.id, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call(customerDetail.PUT, { method: "PUT", params: { id: String(a.body.id) }, body: "{bad json" })).status).toBe(400);
    expect((await putCustomer(Number.NaN, { name: "X" })).status).toBe(400);
    expect((await putCustomer(999999, { name: "X" })).status).toBe(404);
    expect((await db.customer.findUniqueOrThrow({ where: { id: a.body.id } })).name).toBe("Sita Devi");
  });

  it("permission and tenant isolation", async () => {
    await loginAs(await makeUser("ADMIN"));
    const c = await call(customers.POST, { body: { name: "Hari Prasad" } });
    // Default cashiers may edit customers (existing permission); a cashier without it may not.
    await loginAs(await makeUser("CASHIER"));
    expect((await putCustomer(c.body.id, { name: "Hari Prasad Sharma" })).status).toBe(200);
    const noEdit = { ...DEFAULT_CASHIER_PERMISSIONS, customers: ["view", "add"] };
    await loginAs(await makeUser("CASHIER", undefined, { permissions: noEdit }));
    expect((await putCustomer(c.body.id, { name: "Not Allowed" })).status).toBe(403);
    const pb = await makePharmacy("PH-B");
    await loginAs(await makeUser("ADMIN", pb.id));
    expect((await putCustomer(c.body.id, { name: "Cross Rename" })).status).toBe(404);
    expect((await db.customer.findUniqueOrThrow({ where: { id: c.body.id } })).name).toBe("Hari Prasad Sharma");
  });
});
