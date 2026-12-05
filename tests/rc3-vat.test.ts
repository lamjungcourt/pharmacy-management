// RC3 VAT, pricing and costing: pure calculations and the API paths that use them.
import { describe, expect, it } from "vitest";
import { testDb as db, testPharmacy } from "./db";
import { call, key, loginAs, makeMedicine, makeUser } from "./helpers";
import { allocate, computeSaleVat, returnValueOfLine } from "@/lib/vat";
import { averageCost, landedUnitCosts, marginPercent, markupPercent } from "@/lib/pricing";
import { computePurchaseTotals } from "@/lib/purchase-service";
import * as salesApi from "@/app/api/sales/route";
import * as returnsApi from "@/app/api/returns/route";
import * as purchasesApi from "@/app/api/purchases/route";
import * as batchPriceApi from "@/app/api/medicines/[id]/batches/[batchId]/route";

describe("VAT calculation (pure)", () => {
  it("allocates exactly, largest remainder first", () => {
    expect(allocate(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocate(0, [5, 5])).toEqual([0, 0]);
    expect(allocate(7, [0, 0])).toEqual([0, 0]);
    expect(allocate(1001, [333, 333, 334]).reduce((s, x) => s + x, 0)).toBe(1001);
  });

  it("EXCLUSIVE: discount before VAT, one rounding per bill, exempt lines carry no VAT", () => {
    const b = computeSaleVat(
      [
        { quantity: 3, ratePaisa: 3333, vatExempt: false }, // 99.99
        { quantity: 1, ratePaisa: 5000, vatExempt: true }, // 50.00 exempt
      ],
      { discountP: 1000, vatRate: 13, mode: "EXCLUSIVE", applyVat: true }
    );
    expect(b.subtotalP).toBe(14999);
    expect(b.lines.map((l) => l.discountP)).toEqual([667, 333]);
    expect(b.taxableP).toBe(9999 - 667); // 93.32
    expect(b.vatP).toBe(Math.round((9332 * 13) / 100)); // 12.13
    expect(b.exemptP).toBe(5000 - 333);
    expect(b.lines[1].vatP).toBe(0);
    expect(b.totalP).toBe(14999 - 1000 + b.vatP);
    expect(b.lines.reduce((s, l) => s + l.totalP, 0)).toBe(b.totalP);
  });

  it("INCLUSIVE: VAT is extracted from the price and the total is not increased", () => {
    const b = computeSaleVat([{ quantity: 1, ratePaisa: 11300, vatExempt: false }], { discountP: 0, vatRate: 13, mode: "INCLUSIVE", applyVat: true });
    expect([b.taxableP, b.vatP, b.totalP]).toEqual([10000, 1300, 11300]);
  });

  it("no VAT when applyVat is false or the rate is 0; rejects bad rates and discounts", () => {
    const l = [{ quantity: 2, ratePaisa: 10000, vatExempt: false }];
    expect(computeSaleVat(l, { discountP: 0, vatRate: 13, mode: "EXCLUSIVE", applyVat: false }).vatP).toBe(0);
    expect(computeSaleVat(l, { discountP: 0, vatRate: 0, mode: "EXCLUSIVE", applyVat: true }).vatP).toBe(0);
    expect(() => computeSaleVat(l, { discountP: 0, vatRate: 101, mode: "EXCLUSIVE", applyVat: true })).toThrow();
    expect(() => computeSaleVat(l, { discountP: 30000, vatRate: 13, mode: "EXCLUSIVE", applyVat: true })).toThrow();
  });

  it("returning a line in parts adds up exactly to the line total and VAT", () => {
    const line = { quantity: 3, totalP: 10001, vatP: 1151 };
    const parts = [returnValueOfLine(line, 0, 1), returnValueOfLine(line, 1, 1), returnValueOfLine(line, 2, 1)];
    expect(parts.reduce((s, p) => s + p.valueP, 0)).toBe(10001);
    expect(parts.reduce((s, p) => s + p.vatP, 0)).toBe(1151);
  });
});

describe("pricing & costing (pure)", () => {
  it("margin, markup, landed cost and on-hand average cost", () => {
    expect(marginPercent(125, 100)).toBe(20);
    expect(markupPercent(125, 100)).toBe(25);
    expect(markupPercent(10, 0)).toBeNull();
    // 10 paid + 2 free units, net 1000.00, charges 120.00 split by value
    expect(landedUnitCosts([{ netExVatP: 100000, units: 12 }, { netExVatP: 50000, units: 10 }], 12000)).toEqual([90, 54]);
    expect(averageCost([{ quantity: 10, landedCost: 90, purchaseRate: 100 }, { quantity: 30, landedCost: null, purchaseRate: 50 }, { quantity: 0, landedCost: 1, purchaseRate: 1 }])).toBe(60);
    expect(averageCost([])).toBeNull();
  });

  it("purchase VAT % is charged on the value after the invoice discount", () => {
    const line = { medicineId: 1, batchNumber: "B", quantity: 10, freeQuantity: 0, purchaseRate: 100, sellingRate: 120, discount: 0, vat: 0, vatPercent: 13, expiryDate: "2028-01-01", mrp: null, ccRate: null };
    const t = computePurchaseTotals([line], { discountPercent: 10 });
    expect([t.subtotal, t.invoiceDiscount, t.vatAmount, t.totalAmount]).toEqual([1000, 100, 117, 1017]);
    // legacy: VAT amount entered by hand is used unchanged
    const legacy = computePurchaseTotals([{ ...line, vatPercent: null, vat: 130 }], {});
    expect(legacy.vatAmount).toBe(130);
  });
});

async function stockedMedicine(opts: { name: string; rate: number; vatExempt?: boolean; mrp?: number | null; qty?: number }) {
  const m = await makeMedicine(opts.name);
  if (opts.vatExempt) await db.medicine.update({ where: { id: m.id }, data: { vatExempt: true } });
  const batch = await db.medicineBatch.create({
    data: { pharmacyId: testPharmacy.id, medicineId: m.id, batchNumber: `B-${m.id}`, purchaseRate: opts.rate / 2, sellingRate: opts.rate, mrp: opts.mrp ?? null, quantity: opts.qty ?? 50, expiryDate: new Date("2029-01-01") },
  });
  return { m, batch };
}
const sell = (body: Record<string, unknown>) => call(salesApi.POST, { body: { paymentMethod: "CASH", idempotencyKey: key(), ...body } });

describe("sales VAT (API)", () => {
  it("stores a VAT snapshot; exempt items carry no VAT; settings changes never alter the old bill", async () => {
    await db.pharmacy.update({ where: { id: testPharmacy.id }, data: { vatRate: 13 } });
    await loginAs(await makeUser("ADMIN"));
    const a = await stockedMedicine({ name: "Taxable", rate: 100 });
    const e = await stockedMedicine({ name: "Exempt", rate: 50, vatExempt: true });
    const r = await sell({ items: [{ medicineId: a.m.id, batchId: a.batch.id, quantity: 2 }, { medicineId: e.m.id, batchId: e.batch.id, quantity: 2 }], discount: 30 });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    // subtotal 300, discount 30 → taxable 200−20 = 180, exempt 100−10 = 90, VAT 23.40
    expect([r.body.subtotal, r.body.discount, r.body.taxableAmount, r.body.exemptAmount, r.body.tax, r.body.total, r.body.vatRate, r.body.vatMode]).toEqual([300, 30, 180, 90, 23.4, 293.4, 13, "EXCLUSIVE"]);
    const items = await db.saleItem.findMany({ where: { saleId: r.body.id }, orderBy: { id: "asc" } });
    expect(items.map((i) => [i.discount, i.vatAmount, i.vatExempt])).toEqual([[20, 23.4, false], [10, 0, true]]);
    await db.pharmacy.update({ where: { id: testPharmacy.id }, data: { vatRate: 15, vatPricingMode: "INCLUSIVE" } });
    const again = await db.sale.findUniqueOrThrow({ where: { id: r.body.id } });
    expect([again.tax, again.total, again.vatRate, again.vatMode]).toEqual([23.4, 293.4, 13, "EXCLUSIVE"]);
  });

  it("VAT-inclusive pricing: price already contains VAT, total unchanged", async () => {
    await db.pharmacy.update({ where: { id: testPharmacy.id }, data: { vatRate: 13, vatPricingMode: "INCLUSIVE" } });
    await loginAs(await makeUser("ADMIN"));
    const a = await stockedMedicine({ name: "Incl", rate: 113 });
    const r = await sell({ items: [{ medicineId: a.m.id, batchId: a.batch.id, quantity: 1 }] });
    expect([r.body.total, r.body.taxableAmount, r.body.tax]).toEqual([113, 100, 13]);
  });

  it("a return refunds the line's own net value and VAT (exempt line: no VAT)", async () => {
    await db.pharmacy.update({ where: { id: testPharmacy.id }, data: { vatRate: 13 } });
    await loginAs(await makeUser("ADMIN"));
    const a = await stockedMedicine({ name: "RetTax", rate: 100 });
    const e = await stockedMedicine({ name: "RetEx", rate: 100, vatExempt: true });
    const r = await sell({ items: [{ medicineId: a.m.id, batchId: a.batch.id, quantity: 2 }, { medicineId: e.m.id, batchId: e.batch.id, quantity: 2 }], discount: 40 });
    const [ta, te] = await db.saleItem.findMany({ where: { saleId: r.body.id }, orderBy: { id: "asc" } });
    const ex = await call(returnsApi.POST, { body: { invoiceNo: r.body.invoiceNo, items: [{ saleItemId: te.id, quantity: 1 }], idempotencyKey: key() } });
    expect(ex.status, JSON.stringify(ex.body)).toBeLessThan(300);
    const exRet = await db.return.findFirstOrThrow({ where: { saleId: r.body.id }, orderBy: { id: "desc" } });
    expect([exRet.totalAmount, exRet.vatAmount]).toEqual([90, 0]);
    const tx1 = await call(returnsApi.POST, { body: { invoiceNo: r.body.invoiceNo, items: [{ saleItemId: ta.id, quantity: 2 }], idempotencyKey: key() } });
    expect(tx1.status, JSON.stringify(tx1.body)).toBeLessThan(300);
    const taxRet = await db.return.findFirstOrThrow({ where: { saleId: r.body.id }, orderBy: { id: "desc" } });
    expect([taxRet.totalAmount, taxRet.vatAmount]).toEqual([180 + 23.4, 23.4]);
  });

  it("MRP ceiling: a batch priced above MRP cannot be sold; an admin corrects the price (audited) and the old sale keeps its rate", async () => {
    await loginAs(await makeUser("ADMIN"));
    const ok = await stockedMedicine({ name: "AtMrp", rate: 100, mrp: 100 });
    const first = await sell({ items: [{ medicineId: ok.m.id, batchId: ok.batch.id, quantity: 1 }] });
    expect(first.status).toBe(201);
    await db.medicineBatch.update({ where: { id: ok.batch.id }, data: { sellingRate: 120 } });
    const blocked = await sell({ items: [{ medicineId: ok.m.id, batchId: ok.batch.id, quantity: 1 }] });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatch(/above the MRP/);
    const bad = await call(batchPriceApi.PATCH, { method: "PATCH", params: { id: String(ok.m.id), batchId: String(ok.batch.id) }, body: { sellingRate: 130, reason: "price list" } });
    expect(bad.status).toBe(400);
    const fix = await call(batchPriceApi.PATCH, { method: "PATCH", params: { id: String(ok.m.id), batchId: String(ok.batch.id) }, body: { sellingRate: 95, reason: "price list update" } });
    expect(fix.status, JSON.stringify(fix.body)).toBe(200);
    expect(await db.auditLog.count({ where: { action: "BATCH_PRICE_CHANGED" } })).toBe(1);
    expect((await db.saleItem.findFirstOrThrow({ where: { saleId: first.body.id } })).sellingRate).toBe(100);
    expect((await sell({ items: [{ medicineId: ok.m.id, batchId: ok.batch.id, quantity: 1 }] })).status).toBe(201);
  });

  it("batch price change is admin-only", async () => {
    await loginAs(await makeUser("CASHIER"));
    const ok = await stockedMedicine({ name: "CashierPrice", rate: 10 });
    const r = await call(batchPriceApi.PATCH, { method: "PATCH", params: { id: String(ok.m.id), batchId: String(ok.batch.id) }, body: { sellingRate: 9, reason: "try" } });
    expect(r.status).toBe(403);
  });
});

describe("purchase VAT % and landed cost (API)", () => {
  it("stores VAT % per line, VAT after discount, landed unit cost on the line and batch; charges never touch the supplier total", async () => {
    await loginAs(await makeUser("ADMIN"));
    const m = await makeMedicine("Landed");
    const r = await call(purchasesApi.POST, {
      body: {
        purchaseDate: "2026-11-20", paymentType: "CASH", paidAmount: 1017, idempotencyKey: key(), discountPercent: 10, landedCharges: 90,
        items: [{ medicineId: m.id, batchNumber: "LC-1", quantity: 10, freeQuantity: 2, purchaseRate: 100, sellingRate: 120, vatPercent: 13, expiryDate: "2029-01-01" }],
      },
    });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    expect([r.body.totalAmount, r.body.vatAmount, r.body.landedCharges]).toEqual([1017, 117, 90]);
    const item = await db.purchaseItem.findFirstOrThrow({ where: { purchaseId: r.body.id } });
    // (900 net + 90 charges) / 12 units = 82.50
    expect([item.vatRate, item.vat, item.landedUnitCost]).toEqual([13, 117, 82.5]);
    expect((await db.medicineBatch.findUniqueOrThrow({ where: { id: item.batchId } })).landedCost).toBe(82.5);
  });
});
