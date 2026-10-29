// MANDATORY PROOF (M1): Pharmacy A cannot read, list, search, modify, void, delete,
// report on, export, print or reuse anything of Pharmacy B — and after every attempt,
// every row of Pharmacy B is exactly as it was.
import { beforeEach, describe, expect, it } from "vitest";
import { testDb as db, PHARMACY_A, makePharmacy } from "./db";
import { call, key, loginAs, makeUser } from "./helpers";
import { scopeArgs, tenantDb, TENANT_MODELS } from "@/lib/tenant";
import * as medicines from "@/app/api/medicines/route";
import * as medicineDetail from "@/app/api/medicines/[id]/route";
import * as suppliers from "@/app/api/suppliers/route";
import * as supplierDetail from "@/app/api/suppliers/[id]/route";
import * as ledger from "@/app/api/suppliers/[id]/ledger/route";
import * as supplierPayments from "@/app/api/suppliers/[id]/payments/route";
import * as legacyPay from "@/app/api/suppliers/[id]/pay/route";
import * as paymentSearch from "@/app/api/supplier-payments/route";
import * as paymentDetail from "@/app/api/supplier-payments/[id]/route";
import * as paymentVoid from "@/app/api/supplier-payments/[id]/void/route";
import * as purchases from "@/app/api/purchases/route";
import * as purchaseDetail from "@/app/api/purchases/[id]/route";
import * as purchaseVoid from "@/app/api/purchases/[id]/void/route";
import * as purchaseReturns from "@/app/api/purchase-returns/route";
import * as customers from "@/app/api/customers/route";
import * as customerDetail from "@/app/api/customers/[id]/route";
import * as customerPay from "@/app/api/customers/[id]/pay/route";
import * as sales from "@/app/api/sales/route";
import * as saleDetail from "@/app/api/sales/[id]/route";
import * as salesReturns from "@/app/api/returns/route";
import * as stockAdjust from "@/app/api/stock/adjust/route";
import * as users from "@/app/api/users/route";
import * as userDetail from "@/app/api/users/[id]/route";
import * as settings from "@/app/api/settings/route";
import * as dashboard from "@/app/api/dashboard/route";
import * as reports from "@/app/api/reports/route";
import * as reconcile from "@/app/api/admin/reconcile/suppliers/route";
import * as reset from "@/app/api/reset/route";
import * as seed from "@/app/api/seed/route";

type U = Awaited<ReturnType<typeof makeUser>>;

/** Build one pharmacy's data through the real APIs, signed in as its admin. */
async function buildPharmacy(admin: U, label: string) {
  await loginAs(admin);
  const sup = await call(suppliers.POST, { body: { name: `${label} Supplier`, openingBalance: 1000 } });
  const med = await call(medicines.POST, {
    body: {
      name: `${label} Paracetamol`, genericName: "Acetaminophen", strength: "500mg",
      batchNumber: `${label}-B1`, quantity: 100, freeQuantity: 10, purchaseRate: 5, sellingRate: 8, expiryDate: "2028-06-30",
      supplierId: sup.body.id, invoiceNo: `${label}-INV-1`, purchaseDate: "2026-10-01", paymentType: "CREDIT", idempotencyKey: key(),
    },
  });
  const medicineId = med.body.id;
  const batchId = med.body.batches[0].id;
  const purchaseId = med.body.purchase.id;
  const pay = await call(supplierPayments.POST, { params: { id: String(sup.body.id) }, body: { amount: 300, paidDate: "2026-10-02", method: "CASH", idempotencyKey: key() } });
  const ret = await call(purchaseReturns.POST, { body: { purchaseId, items: [{ medicineId, batchId, quantity: 2 }] } });
  const cust = await call(customers.POST, { body: { name: `${label} Customer`, phone: "98" } });
  const sale = await call(sales.POST, { body: { items: [{ medicineId, batchId, quantity: 3 }], customerId: cust.body.id, paid: 10, paymentMethod: "CASH" } });
  const sret = await call(salesReturns.POST, { body: { invoiceNo: sale.body.invoiceNo, items: [{ saleItemId: sale.body.items[0].id, quantity: 1 }], reason: "x" } });
  const cpay = await call(customerPay.POST, { params: { id: String(cust.body.id) }, body: { amount: 5 } });
  const adj = await call(stockAdjust.POST, { body: { batchId, delta: -1, type: "DAMAGED", reason: "broken" } });
  const cashier = await call(users.POST, { body: { name: `${label} Cashier`, username: `${label.toLowerCase()}-cashier`, password: "secret123", role: "CASHIER" } });
  for (const [n, r] of Object.entries({ sup, med, pay, ret, cust, sale, sret, cpay, adj, cashier })) expect(r.status, `${label} ${n}: ${JSON.stringify(r.body)}`).toBeLessThan(300);
  return {
    supplierId: sup.body.id as number,
    medicineId: medicineId as number,
    batchId: batchId as number,
    purchaseId: purchaseId as number,
    paymentId: pay.body.payment.id as number,
    paymentNo: pay.body.payment.paymentNo as string,
    returnId: ret.body.id as number,
    customerId: cust.body.id as number,
    saleId: sale.body.id as number,
    invoiceNo: sale.body.invoiceNo as string,
    saleItemId: sale.body.items[0].id as number,
    cashierId: cashier.body.id as number,
  };
}

const TENANT_TABLES = [...TENANT_MODELS];

/** Every row of every table belonging to the pharmacy, plus its profile and sequences. */
async function pharmacyState(pharmacyId: number) {
  const out: Record<string, unknown> = {};
  for (const t of TENANT_TABLES) {
    out[t] = await db.$queryRawUnsafe(`SELECT row_to_json(x)::text AS j FROM "${t}" x WHERE "pharmacyId" = ${pharmacyId} ORDER BY "id"`);
  }
  out.Pharmacy = await db.$queryRawUnsafe(`SELECT row_to_json(x)::text AS j FROM "Pharmacy" x WHERE "id" = ${pharmacyId}`);
  out.DocumentSequence = await db.$queryRawUnsafe(`SELECT row_to_json(x)::text AS j FROM "DocumentSequence" x WHERE "pharmacyId" = ${pharmacyId} ORDER BY "type"`);
  return out;
}

let A: Awaited<ReturnType<typeof buildPharmacy>>;
let B: Awaited<ReturnType<typeof buildPharmacy>>;
let adminA: U;
let cashierA: U;
let B_ID: number;

beforeEach(async () => {
  const pb = await makePharmacy("PH-B");
  B_ID = pb.id;
  adminA = await makeUser("ADMIN", PHARMACY_A);
  const adminB = await makeUser("ADMIN", B_ID);
  A = await buildPharmacy(adminA, "A");
  B = await buildPharmacy(adminB, "B");
  cashierA = await makeUser("CASHIER", PHARMACY_A);
  await loginAs(adminA);
});

const id = (n: number) => ({ id: String(n) });
const notOk = (status: number) => status >= 400;

describe("Pharmacy A vs Pharmacy B — complete isolation", () => {
  it("both pharmacies have their own numbering (both start at INV-00001, SPR-000001, PRN-000001, MED-00001)", async () => {
    expect(A.invoiceNo).toBe("INV-00001");
    expect(B.invoiceNo).toBe("INV-00001");
    expect(A.paymentNo).toBe("SPR-000001");
    expect(B.paymentNo).toBe("SPR-000001");
    const skus = await db.medicine.findMany({ select: { pharmacyId: true, sku: true }, orderBy: { id: "asc" } });
    expect(skus).toEqual([{ pharmacyId: PHARMACY_A, sku: "MED-00001" }, { pharmacyId: B_ID, sku: "MED-00001" }]);
  });

  it("lists, searches, dashboards and reports show only Pharmacy A", async () => {
    const before = await pharmacyState(B_ID);
    const onlyA = async (r: { status: number; body: any }, key: string, aIds: number[]) => {
      expect(r.status).toBe(200);
      const rows = Array.isArray(r.body) ? r.body : r.body[key];
      expect(rows.map((x: any) => x.id).sort()).toEqual([...aIds].sort());
    };
    await onlyA(await call(medicines.GET, { url: "/api/medicines" }), "", [A.medicineId]);
    await onlyA(await call(medicines.GET, { url: "/api/medicines?q=Paracetamol" }), "", [A.medicineId]);
    await onlyA(await call(suppliers.GET, { url: "/api/suppliers" }), "", [A.supplierId]);
    await onlyA(await call(purchases.GET, { url: "/api/purchases" }), "", [A.purchaseId]);
    await onlyA(await call(customers.GET, { url: "/api/customers" }), "", [A.customerId]);
    await onlyA(await call(sales.GET, { url: "/api/sales" }), "", [A.saleId]);
    // Same receipt number exists in both pharmacies: search returns only A's.
    await onlyA(await call(paymentSearch.GET, { url: `/api/supplier-payments?q=${B.paymentNo}` }), "", [A.paymentId]);
    const prs = await call(purchaseReturns.GET, { url: "/api/purchase-returns" });
    expect(prs.body.map((r: any) => r.id)).toEqual([A.returnId]);
    const srs = await call(salesReturns.GET);
    expect(srs.body.every((r: any) => r.sale.invoiceNo === "INV-00001") && srs.body.length).toBe(1);
    const us = await call(users.GET);
    expect(us.body.every((u: any) => u.username !== "b-cashier")).toBe(true);
    const dash = await call(dashboard.GET);
    expect(dash.body.totalMedicines).toBe(1);
    const aSupplier = await db.supplier.findUniqueOrThrow({ where: { id: A.supplierId } });
    expect(dash.body.totalSupplierDue).toBe(Math.max(aSupplier.dueAmount, 0));
    const rep = await call(reports.GET, { url: "/api/reports" });
    expect(rep.status).toBe(200);
    expect(JSON.stringify(rep.body)).not.toContain("B Supplier");
    const rec = await call(reconcile.GET);
    expect(rec.body.rows.map((s: any) => s.supplierId)).toEqual([A.supplierId]);
    const set = await call(settings.GET);
    expect(set.body.id).toBe(PHARMACY_A);
    expect(await pharmacyState(B_ID)).toEqual(before);
  });

  it("every detail, print and export endpoint returns 404 for Pharmacy B's records", async () => {
    const before = await pharmacyState(B_ID);
    const attempts: [string, () => Promise<{ status: number }>][] = [
      ["medicine detail", () => call(medicineDetail.GET, { params: id(B.medicineId) })],
      ["supplier detail", () => call(supplierDetail.GET, { params: id(B.supplierId) })],
      ["supplier ledger", () => call(ledger.GET, { url: "/x", params: id(B.supplierId) })],
      ["supplier ledger CSV export", () => call(ledger.GET, { url: "/x?format=csv", params: id(B.supplierId) })],
      ["supplier payment history", () => call(supplierPayments.GET, { url: "/x", params: id(B.supplierId) })],
      ["payment receipt", () => call(paymentDetail.GET, { params: id(B.paymentId) })],
      ["purchase detail / print", () => call(purchaseDetail.GET, { params: id(B.purchaseId) })],
      ["customer detail", () => call(customerDetail.GET, { params: id(B.customerId) })],
      ["sale invoice print", () => call(saleDetail.GET, { params: id(B.saleId) })],
    ];
    for (const [name, f] of attempts) expect((await f()).status, name).toBe(404);
    // Looking up an invoice number that both pharmacies have returns A's own sale.
    const same = await call(saleDetail.GET, { params: { id: "INV-00001" } });
    expect(same.body.sale.id).toBe(A.saleId);
    expect(await pharmacyState(B_ID)).toEqual(before);
  });

  it("every modify / void / delete / pay / adjust / return attempt on Pharmacy B fails and changes nothing", async () => {
    const before = await pharmacyState(B_ID);
    const attempts: [string, () => Promise<{ status: number; body: any }>][] = [
      ["edit medicine", () => call(medicineDetail.PUT, { params: id(B.medicineId), body: { name: "hacked" } })],
      ["archive medicine", () => call(medicineDetail.DELETE, { params: id(B.medicineId), method: "DELETE" })],
      ["edit supplier", () => call(supplierDetail.PUT, { params: id(B.supplierId), body: { name: "hacked" } })],
      ["delete supplier", () => call(supplierDetail.DELETE, { params: id(B.supplierId), method: "DELETE" })],
      ["pay B's supplier", () => call(supplierPayments.POST, { params: id(B.supplierId), body: { amount: 50, method: "CASH", idempotencyKey: key() } })],
      ["legacy pay B's supplier", () => call(legacyPay.POST, { params: id(B.supplierId), body: { amount: 50, idempotencyKey: key() } })],
      ["void B's payment", () => call(paymentVoid.POST, { params: id(B.paymentId), body: { reason: "hack attempt" } })],
      ["edit B's purchase", () => call(purchaseDetail.PUT, { params: id(B.purchaseId), body: { notes: "hacked" } })],
      ["void B's purchase", () => call(purchaseVoid.POST, { params: id(B.purchaseId), body: { reason: "hack attempt" } })],
      ["purchase from B's supplier", () =>
        call(purchases.POST, { body: { supplierId: B.supplierId, paymentType: "CREDIT", idempotencyKey: key(), items: [{ medicineId: A.medicineId, batchNumber: "X1", quantity: 1, purchaseRate: 1, expiryDate: "2028-01-01" }] } })],
      ["purchase of B's medicine", () =>
        call(purchases.POST, { body: { supplierId: A.supplierId, paymentType: "CREDIT", idempotencyKey: key(), items: [{ medicineId: B.medicineId, batchNumber: "X2", quantity: 1, purchaseRate: 1, expiryDate: "2028-01-01" }] } })],
      ["return against B's purchase", () => call(purchaseReturns.POST, { body: { purchaseId: B.purchaseId, items: [{ medicineId: B.medicineId, batchId: B.batchId, quantity: 1 }] } })],
      ["return B's batch without purchase", () => call(purchaseReturns.POST, { body: { items: [{ medicineId: B.medicineId, batchId: B.batchId, quantity: 1 }] } })],
      ["edit customer", () => call(customerDetail.PUT, { params: id(B.customerId), body: { name: "hacked" } })],
      ["delete customer", () => call(customerDetail.DELETE, { params: id(B.customerId), method: "DELETE" })],
      ["receive B's customer payment", () => call(customerPay.POST, { params: id(B.customerId), body: { amount: 1 } })],
      ["sell B's batch", () => call(sales.POST, { body: { items: [{ medicineId: B.medicineId, batchId: B.batchId, quantity: 1 }], paymentMethod: "CASH" } })],
      ["credit sale to B's customer", () => call(sales.POST, { body: { items: [{ medicineId: A.medicineId, batchId: A.batchId, quantity: 1 }], customerId: B.customerId, paid: 0, paymentMethod: "CASH" } })],
      ["return B's sale line", () => call(salesReturns.POST, { body: { invoiceNo: B.invoiceNo, items: [{ saleItemId: B.saleItemId, quantity: 1 }] } })],
      ["adjust B's stock", () => call(stockAdjust.POST, { body: { batchId: B.batchId, delta: -5, reason: "hack" } })],
      ["edit B's user", () => call(userDetail.PUT, { params: id(B.cashierId), body: { role: "PHARMACY_ADMIN", password: "owned1234" } })],
      ["delete B's user", () => call(userDetail.DELETE, { params: id(B.cashierId), method: "DELETE" })],
    ];
    for (const [name, f] of attempts) {
      const r = await f();
      expect(notOk(r.status), `${name}: ${r.status} ${JSON.stringify(r.body)}`).toBe(true);
      if (process.env.SHOW_ATTEMPTS) console.log(`ATTEMPT ${name} -> ${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
    }
    expect(await pharmacyState(B_ID)).toEqual(before);
  });

  it("a Cashier of Pharmacy A is equally isolated", async () => {
    await loginAs(cashierA);
    const before = await pharmacyState(B_ID);
    expect((await call(medicineDetail.GET, { params: id(B.medicineId) })).status).toBe(404);
    expect((await call(customerDetail.GET, { params: id(B.customerId) })).status).toBe(404);
    expect((await call(saleDetail.GET, { params: id(B.saleId) })).status).toBe(404);
    expect((await call(customerPay.POST, { params: id(B.customerId), body: { amount: 1 } })).status).toBe(404);
    const list = await call(medicines.GET, { url: "/api/medicines" });
    expect(list.body.map((m: any) => m.id)).toEqual([A.medicineId]);
    expect(await pharmacyState(B_ID)).toEqual(before);
  });

  it("settings, demo seed and RESET only affect the caller's own pharmacy", async () => {
    const before = await pharmacyState(B_ID);
    expect((await call(settings.PUT, { method: "PUT", body: { name: "A Renamed", vatRate: 5 } })).status).toBe(200);
    expect((await call(seed.POST)).status).toBe(200);
    expect((await call(reset.POST, { body: { confirm: "RESET" } })).status).toBe(200);
    expect(await db.medicine.count({ where: { pharmacyId: PHARMACY_A } })).toBe(0);
    expect((await db.pharmacy.findUniqueOrThrow({ where: { id: PHARMACY_A } })).name).toBe("A Renamed");
    expect(await pharmacyState(B_ID)).toEqual(before);
  });
});

describe("tenant data-access layer", () => {
  it("a scoped client cannot see, change or create another pharmacy's rows", async () => {
    const a = tenantDb(PHARMACY_A, db);
    expect(await a.medicine.findUnique({ where: { id: B.medicineId } })).toBeNull();
    expect(await a.medicine.count()).toBe(1);
    await expect(a.medicine.update({ where: { id: B.medicineId }, data: { name: "x" } })).rejects.toThrow();
    expect((await a.medicine.updateMany({ where: {}, data: { minStock: 7 } })).count).toBe(1);
    expect((await db.medicine.findUniqueOrThrow({ where: { id: B.medicineId } })).minStock).not.toBe(7);
    await expect(a.supplier.create({ data: { pharmacyId: B_ID, name: "sneaky" } })).rejects.toThrow(/another pharmacy/);
    await expect(a.supplier.findMany({ where: { pharmacyId: B_ID } })).rejects.toThrow(/another pharmacy/);
    await a.$transaction(async (tx) => {
      expect(await tx.supplier.findUnique({ where: { id: B.supplierId } })).toBeNull();
    });
  });

  it("scopeArgs adds the pharmacy to filters and creates, and refuses unknown operations", () => {
    expect(scopeArgs("Medicine", "findMany", { where: { name: "x" } }, 3)).toEqual({ where: { name: "x", pharmacyId: 3 } });
    expect(scopeArgs("Medicine", "createMany", { data: [{ name: "a" }, { name: "b" }] }, 3)).toEqual({ data: [{ name: "a", pharmacyId: 3 }, { name: "b", pharmacyId: 3 }] });
    expect(() => scopeArgs("Medicine", "update", { where: { id: 1 }, data: { pharmacyId: 4 } }, 3)).toThrow(/another pharmacy/);
    expect(() => scopeArgs("Medicine", "someNewOperation", {}, 3)).toThrow(/does not support/);
  });

  it("the database itself rejects a row that points at another pharmacy's row", async () => {
    await expect(
      db.purchaseItem.create({
        data: { pharmacyId: PHARMACY_A, purchaseId: A.purchaseId, medicineId: B.medicineId, batchId: B.batchId, quantity: 1, purchaseRate: 1, amount: 1 },
      })
    ).rejects.toThrow(/Cross-pharmacy reference rejected/);
    await expect(db.$executeRawUnsafe(`UPDATE "Supplier" SET "pharmacyId" = ${B_ID} WHERE "id" = ${A.supplierId}`)).rejects.toThrow(/cannot be changed/);
  });
});
