// RC3: VAT summary report, tax settings, VAT-exempt permission, cost redaction, purchase edit audit.
import { describe, expect, it } from "vitest";
import { testDb as db, testPharmacy } from "./db";
import { call, key, loginAs, makeMedicine, makeUser } from "./helpers";
import * as salesApi from "@/app/api/sales/route";
import * as returnsApi from "@/app/api/returns/route";
import * as purchasesApi from "@/app/api/purchases/route";
import * as purchaseApi from "@/app/api/purchases/[id]/route";
import * as vatApi from "@/app/api/reports/vat/route";
import * as settingsApi from "@/app/api/settings/route";
import * as medicinesApi from "@/app/api/medicines/route";
import * as medicineApi from "@/app/api/medicines/[id]/route";

const today = new Date().toISOString().slice(0, 10);

async function stocked(name: string, rate: number, vatExempt = false) {
  const m = await makeMedicine(name);
  await db.medicine.update({ where: { id: m.id }, data: { vatExempt } });
  const b = await db.medicineBatch.create({ data: { pharmacyId: testPharmacy.id, medicineId: m.id, batchNumber: `R-${m.id}`, purchaseRate: rate / 2, sellingRate: rate, landedCost: rate / 2, quantity: 100, expiryDate: new Date("2029-01-01") } });
  return { m, b };
}

describe("VAT summary report", () => {
  it("adds output VAT less returns, input VAT less purchase returns, and reconciles every bill", async () => {
    await db.pharmacy.update({ where: { id: testPharmacy.id }, data: { vatRate: 13 } });
    await loginAs(await makeUser("ADMIN"));
    const a = await stocked("RptTax", 100);
    const e = await stocked("RptEx", 40, true);
    const s1 = await call(salesApi.POST, { body: { paymentMethod: "CASH", idempotencyKey: key(), items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 3 }, { medicineId: e.m.id, batchId: e.b.id, quantity: 1 }] } });
    expect(s1.status, JSON.stringify(s1.body)).toBe(201);
    const s2 = await call(salesApi.POST, { body: { paymentMethod: "CASH", idempotencyKey: key(), applyVat: false, items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 1 }] } });
    expect(s2.status).toBe(201);
    // a pre-RC3 style bill (no snapshot) is still reported as stored
    const legacy = await call(salesApi.POST, { body: { paymentMethod: "CASH", idempotencyKey: key(), items: [{ medicineId: a.m.id, batchId: a.b.id, quantity: 1 }] } });
    await db.sale.update({ where: { id: legacy.body.id }, data: { vatRate: null, vatMode: null, taxableAmount: null, exemptAmount: null } });
    const line = await db.saleItem.findFirstOrThrow({ where: { saleId: s1.body.id, medicineId: a.m.id } });
    await call(returnsApi.POST, { body: { invoiceNo: s1.body.invoiceNo, items: [{ saleItemId: line.id, quantity: 1 }], idempotencyKey: key() } });
    const pm = await makeMedicine("RptBuy");
    const p = await call(purchasesApi.POST, { body: { purchaseDate: today, paymentType: "CASH", paidAmount: 1130, idempotencyKey: key(), items: [{ medicineId: pm.id, batchNumber: "RB", quantity: 10, purchaseRate: 100, sellingRate: 120, vatPercent: 13, expiryDate: "2029-01-01" }] } });
    expect(p.status, JSON.stringify(p.body)).toBeLessThan(300);

    const r = await call(vatApi.GET, { url: `/api/reports/vat?from=${today}&to=${today}` });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // sales: s1 taxable 300 (VAT 39) + exempt 40; s2 no VAT 100; legacy 100 + VAT 13
    expect([r.body.sales.bills, r.body.sales.taxableValue, r.body.sales.nonTaxableValue, r.body.sales.vat]).toEqual([3, 400, 140, 52]);
    // RC3.1: 40 exempt medicine + 100 taxable medicine sold on a bill without VAT
    expect([r.body.sales.exemptValue, r.body.sales.noVatValue]).toEqual([40, 100]);
    expect([r.body.salesReturns.count, r.body.salesReturns.vat]).toEqual([1, 13]);
    expect(r.body.outputVat).toBe(39);
    expect([r.body.purchases.taxableValue, r.body.purchases.vat, r.body.inputVat]).toEqual([1000, 130, 130]);
    expect(r.body.vatPayable).toBe(-91);
    expect(r.body.reconciliation).toMatchObject({ salesChecked: 2, preRc3Sales: 1, mismatches: [] });
    // a tampered bill is caught
    await db.sale.update({ where: { id: s1.body.id }, data: { tax: 40 } });
    const bad = await call(vatApi.GET, { url: `/api/reports/vat?from=${today}&to=${today}` });
    expect(bad.body.reconciliation.mismatches.length).toBeGreaterThan(0);
    expect((await call(vatApi.GET, { url: "/api/reports/vat?from=bad" })).status).toBe(400);
  });
});

describe("tax & pricing settings", () => {
  it("validates the VAT rate and mode, keeps the MRP switch when not sent, and audits changes", async () => {
    await loginAs(await makeUser("ADMIN"));
    const put = (body: Record<string, unknown>) => call(settingsApi.PUT, { method: "PUT", body: { name: "Pharmacy A", ...body } });
    expect((await put({ vatRate: "abc" })).status).toBe(400);
    expect((await put({ vatRate: 150 })).status).toBe(400);
    expect((await put({ vatRate: 13, vatPricingMode: "SOMETIMES" })).status).toBe(400);
    const ok = await put({ vatRate: 13, vatPricingMode: "INCLUSIVE", enforceMrpCeiling: false });
    expect([ok.status, ok.body.vatRate, ok.body.vatPricingMode, ok.body.enforceMrpCeiling]).toEqual([200, 13, "INCLUSIVE", false]);
    const older = await put({ vatRate: 13 }); // an older screen that does not send the new fields
    expect([older.body.vatPricingMode, older.body.enforceMrpCeiling]).toEqual(["INCLUSIVE", false]);
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "TAX_PRICING_SETTINGS_CHANGED" } });
    expect(log.metadata).toMatchObject({ vatRate: { before: 0, after: 13 }, vatPricingMode: { before: "EXCLUSIVE", after: "INCLUSIVE" } });
  });
});

describe("VAT-exempt items and cost redaction", () => {
  it("only a Pharmacy Admin can change a medicine's VAT status (audited)", async () => {
    const cashier = await makeUser("CASHIER", testPharmacy.id, { permissions: { medicines: ["view", "add", "edit"] } });
    await loginAs(await makeUser("ADMIN"));
    const created = await call(medicinesApi.POST, { body: { name: "Exempt Syrup", vatExempt: true } });
    expect([created.status, created.body.vatExempt]).toEqual([201, true]);
    await loginAs(cashier);
    expect((await call(medicineApi.PUT, { method: "PUT", params: { id: String(created.body.id) }, body: { name: "Exempt Syrup", vatExempt: false } })).status).toBe(403);
    await loginAs(await makeUser("ADMIN"));
    const r = await call(medicineApi.PUT, { method: "PUT", params: { id: String(created.body.id) }, body: { name: "Exempt Syrup", vatExempt: false } });
    expect([r.status, r.body.vatExempt]).toEqual([200, false]);
    // RC3.1: the classification chosen at registration is audited too.
    expect(await db.auditLog.count({ where: { action: "MEDICINE_VAT_STATUS_CHANGED" } })).toBe(2);
  });

  it("a cashier never receives landed cost", async () => {
    await stocked("CostHidden", 50);
    await loginAs(await makeUser("CASHIER"));
    const r = await call(medicinesApi.GET, { url: "/api/medicines" });
    expect(r.status).toBe(200);
    const b = r.body[0].batches[0];
    expect(b.landedCost).toBeUndefined();
    expect(b.purchaseRate).toBeUndefined();
  });
});

describe("purchase edit audit", () => {
  it("records before/after and the reason; VAT % recalculated on the edited lines", async () => {
    await loginAs(await makeUser("ADMIN"));
    const m = await makeMedicine("EditBuy");
    const p = await call(purchasesApi.POST, { body: { purchaseDate: today, paymentType: "CASH", paidAmount: 1000, idempotencyKey: key(), items: [{ medicineId: m.id, batchNumber: "EB", quantity: 10, purchaseRate: 100, sellingRate: 120, expiryDate: "2029-01-01" }] } });
    expect(p.status, JSON.stringify(p.body)).toBeLessThan(300);
    const e = await call(purchaseApi.PUT, { method: "PUT", params: { id: String(p.body.id) }, body: { reason: "VAT missed on entry", items: [{ medicineId: m.id, batchNumber: "EB", quantity: 10, purchaseRate: 100, sellingRate: 120, vatPercent: 13, expiryDate: "2029-01-01" }] } });
    // a cash purchase without a supplier must stay fully paid → the total cannot change
    expect(e.status).toBe(400);
    const t = await call(purchaseApi.PUT, { method: "PUT", params: { id: String(p.body.id) }, body: { notes: "checked", reason: "note" } });
    expect(t.status).toBe(200);
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "PURCHASE_DETAILS_EDITED" } });
    expect(log.reason).toBe("note");
    expect((log.metadata as any).after.notes).toBe("checked");
  });
});

describe("development sample data", () => {
  it("loads consistent data into an empty dev pharmacy, refuses production, non-dev databases and pharmacies with records", async () => {
    const { loadSampleData } = await import("../prisma/seed-dev-sample");
    await db.pharmacy.update({ where: { id: testPharmacy.id }, data: { code: "PH-0001" } });
    await makeUser("ADMIN");
    await expect(loadSampleData(db, "postgresql://u:p@localhost/pharmacy_live")).rejects.toThrow(/development database/);
    const env = process.env as Record<string, string | undefined>;
    const prev = env.NODE_ENV;
    env.NODE_ENV = "production";
    await expect(loadSampleData(db, "postgresql://u:p@localhost/pharmacy_dev")).rejects.toThrow(/production/);
    env.NODE_ENV = prev;
    const msg = await loadSampleData(db, "postgresql://u:p@localhost/pharmacy_dev");
    expect(msg).toMatch(/Sample data loaded/);
    expect([await db.purchase.count(), await db.purchaseDraft.count(), await db.medicine.count({ where: { vatExempt: true } })]).toEqual([2, 1, 4]);
    const sup = await db.supplier.findFirstOrThrow({ where: { name: "Sample Pharma Distributors" } });
    const p1 = await db.purchase.findFirstOrThrow({ where: { invoiceNo: "SMP-INV-001" } });
    expect(sup.dueAmount).toBe(p1.totalAmount);
    const p2 = await db.purchase.findFirstOrThrow({ where: { invoiceNo: "SMP-INV-002" } });
    expect(p2.vatAmount).toBeGreaterThan(0);
    expect(p2.paidAmount).toBe(p2.totalAmount);
    await expect(loadSampleData(db, "postgresql://u:p@localhost/pharmacy_dev")).rejects.toThrow(/already has/);
  });
});
