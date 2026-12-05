// RC3.1 — medicine-level VAT, printed bill, classification and reconciliation.
// Realistic Nepal pharmacy cases at 13% VAT. Every expected figure is worked out by hand in
// the comments (Rs.), so a reviewer can check the arithmetic without running anything.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { testDb as db, testPharmacy } from "./db";
import { call, key, loginAs, makeMedicine, makeUser } from "./helpers";
import { buildInvoiceView } from "@/lib/invoice-view";
import * as salesApi from "@/app/api/sales/route";
import * as saleApi from "@/app/api/sales/[id]/route";
import * as returnsApi from "@/app/api/returns/route";
import * as vatApi from "@/app/api/reports/vat/route";
import * as reportsApi from "@/app/api/reports/route";
import * as medicinesApi from "@/app/api/medicines/route";
import * as classifyApi from "@/app/api/medicines/vat-classification/route";
import * as settingsApi from "@/app/api/settings/route";

type Cls = "APPLICABLE" | "EXEMPT" | "UNCLASSIFIED";
async function med(name: string, price: number, cls: Cls) {
  const m = await makeMedicine(name);
  await db.medicine.update({ where: { id: m.id }, data: { vatExempt: cls === "EXEMPT" ? true : cls === "APPLICABLE" ? false : null } });
  const b = await db.medicineBatch.create({ data: { pharmacyId: testPharmacy.id, medicineId: m.id, batchNumber: `B-${m.id}`, purchaseRate: price / 2, sellingRate: price, quantity: 100, expiryDate: new Date("2029-03-31") } });
  return { medicineId: m.id, batchId: b.id };
}
const line = (x: { medicineId: number; batchId: number }, quantity: number) => ({ ...x, quantity });
const sell = (items: unknown[], extra: Record<string, unknown> = {}) => call(salesApi.POST, { body: { paymentMethod: "CASH", idempotencyKey: key(), items, ...extra } });
const linesOf = (saleId: number) => db.saleItem.findMany({ where: { saleId }, orderBy: { id: "asc" } });
const giveBack = (invoiceNo: string, items: { saleItemId: number; quantity: number }[]) => call(returnsApi.POST, { body: { invoiceNo, items, idempotencyKey: key() } });
const lastReturn = (saleId: number) => db.return.findFirstOrThrow({ where: { saleId }, orderBy: { id: "desc" }, include: { items: { orderBy: { id: "asc" } } } });

async function shop(mode: "EXCLUSIVE" | "INCLUSIVE" = "EXCLUSIVE") {
  await db.pharmacy.update({ where: { id: testPharmacy.id }, data: { vatRate: 13, vatPricingMode: mode } });
  await loginAs(await makeUser("ADMIN"));
  return {
    sanitizer: await med("Hand Sanitizer 100ml", mode === "INCLUSIVE" ? 113 : 110, "APPLICABLE"), // VAT applicable
    lotion: await med("Baby Lotion 200ml", 290, "APPLICABLE"), // VAT applicable
    paracetamol: await med("Paracetamol 500mg (strip)", 20, "EXEMPT"), // medicine, VAT exempt
    amoxicillin: await med("Amoxicillin 500mg (strip)", 90, "EXEMPT"), // medicine, VAT exempt
  };
}

describe("1–6: medicine-level VAT on invoices (13%)", () => {
  it("1. only VAT-applicable medicines: VAT on every line", async () => {
    const s = await shop();
    // 2 x 110 + 1 x 290 = 510.00; VAT 13% = 66.30; total 576.30
    const r = await sell([line(s.sanitizer, 2), line(s.lotion, 1)]);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect([r.body.subtotal, r.body.taxableAmount, r.body.exemptAmount, r.body.tax, r.body.total]).toEqual([510, 510, 0, 66.3, 576.3]);
    // line VAT: 220 x 13% = 28.60, 290 x 13% = 37.70
    expect((await linesOf(r.body.id)).map((l) => [l.vatExempt, l.vatAmount])).toEqual([[false, 28.6], [false, 37.7]]);
  });

  it("2. only VAT-exempt medicines: no VAT at all, whole bill exempt", async () => {
    const s = await shop();
    // 3 x 20 + 2 x 90 = 240.00, all exempt; VAT 0; total 240.00
    const r = await sell([line(s.paracetamol, 3), line(s.amoxicillin, 2)]);
    expect([r.body.subtotal, r.body.taxableAmount, r.body.exemptAmount, r.body.tax, r.body.total, r.body.vatRate]).toEqual([240, 0, 240, 0, 240, 13]);
    expect((await linesOf(r.body.id)).map((l) => [l.vatExempt, l.vatAmount])).toEqual([[true, 0], [true, 0]]);
  });

  it("3. mixed invoice: VAT only on the applicable medicine", async () => {
    const s = await shop();
    // sanitizer 110 (VAT 14.30) + paracetamol 5 x 20 = 100 exempt → total 224.30
    const r = await sell([line(s.sanitizer, 1), line(s.paracetamol, 5)]);
    expect([r.body.subtotal, r.body.taxableAmount, r.body.exemptAmount, r.body.tax, r.body.total]).toEqual([210, 110, 100, 14.3, 224.3]);
    expect((await linesOf(r.body.id)).map((l) => l.vatAmount)).toEqual([14.3, 0]);
  });

  it("4. discount: shared by value before VAT; VAT only on the discounted applicable value", async () => {
    const s = await shop();
    // 2 x 110 = 220 (applicable) + 90 (exempt) = 310; discount 31 (10%) → shares 22.00 / 9.00
    // taxable 198.00 → VAT 25.74; exempt 81.00; total 310 − 31 + 25.74 = 304.74
    const r = await sell([line(s.sanitizer, 2), line(s.amoxicillin, 1)], { discount: 31 });
    expect([r.body.subtotal, r.body.discount, r.body.taxableAmount, r.body.exemptAmount, r.body.tax, r.body.total]).toEqual([310, 31, 198, 81, 25.74, 304.74]);
    expect((await linesOf(r.body.id)).map((l) => [l.discount, l.vatAmount])).toEqual([[22, 25.74], [9, 0]]);
  });

  it("5. VAT-inclusive pricing: VAT extracted from the price of applicable medicines only; total not increased", async () => {
    const s = await shop("INCLUSIVE");
    // 2 x 113 (incl. VAT) = 226 + paracetamol 20 = 246; discount 24.60 (10%) → shares 22.60 / 2.00
    // applicable 203.40 incl. VAT → taxable 203.40 / 1.13 = 180.00, VAT 23.40; exempt 18.00; total 221.40
    const r = await sell([line(s.sanitizer, 2), line(s.paracetamol, 1)], { discount: 24.6 });
    expect([r.body.vatMode, r.body.subtotal, r.body.taxableAmount, r.body.exemptAmount, r.body.tax, r.body.total]).toEqual(["INCLUSIVE", 246, 180, 18, 23.4, 221.4]);
    expect((await linesOf(r.body.id)).map((l) => [l.discount, l.vatAmount])).toEqual([[22.6, 23.4], [2, 0]]);
  });

  it("6. VAT-exclusive pricing: VAT added on top, rounded once per bill", async () => {
    const s = await shop("EXCLUSIVE");
    await db.medicineBatch.update({ where: { id: s.lotion.batchId }, data: { sellingRate: 99.99 } });
    // 3 x 99.99 = 299.97; 13% = 38.9961 → 39.00; total 338.97 (+ exempt 20 → 358.97)
    const r = await sell([line(s.lotion, 3), line(s.paracetamol, 1)]);
    expect([r.body.vatMode, r.body.taxableAmount, r.body.tax, r.body.exemptAmount, r.body.total]).toEqual(["EXCLUSIVE", 299.97, 39, 20, 358.97]);
  });
});

describe("7–8: returns reverse the VAT of each medicine", () => {
  it("7. partial returns: each returned medicine reverses its own VAT; exempt medicine reverses none", async () => {
    const s = await shop();
    const r = await sell([line(s.sanitizer, 2), line(s.amoxicillin, 1)], { discount: 31 }); // case 4: 304.74
    const [san, amox] = await linesOf(r.body.id);
    // 1 of 2 sanitizer: line total 198 + 25.74 = 223.74 → half 111.87, VAT half of 25.74 = 12.87
    expect((await giveBack(r.body.invoiceNo, [{ saleItemId: san.id, quantity: 1 }])).status).toBe(201);
    let ret = await lastReturn(r.body.id);
    expect([ret.totalAmount, ret.vatAmount, ret.items[0].vatAmount]).toEqual([111.87, 12.87, 12.87]);
    // the exempt amoxicillin: 90 − 9 discount = 81.00, VAT 0
    await giveBack(r.body.invoiceNo, [{ saleItemId: amox.id, quantity: 1 }]);
    ret = await lastReturn(r.body.id);
    expect([ret.totalAmount, ret.vatAmount, ret.items[0].vatAmount]).toEqual([81, 0, 0]);
    // the last sanitizer gets the remainder: 223.74 − 111.87 = 111.87, VAT 25.74 − 12.87 = 12.87
    await giveBack(r.body.invoiceNo, [{ saleItemId: san.id, quantity: 1 }]);
    ret = await lastReturn(r.body.id);
    expect([ret.totalAmount, ret.vatAmount]).toEqual([111.87, 12.87]);
    const all = await db.return.findMany({ where: { saleId: r.body.id } });
    expect(Math.round(all.reduce((t, x) => t + x.totalAmount, 0) * 100) / 100).toBe(304.74);
    expect(Math.round(all.reduce((t, x) => t + (x.vatAmount ?? 0), 0) * 100) / 100).toBe(25.74);
  });

  it("8. full return at once: the whole bill and exactly its VAT come back", async () => {
    const s = await shop();
    const r = await sell([line(s.sanitizer, 1), line(s.paracetamol, 5)]); // case 3: 224.30, VAT 14.30
    const [san, para] = await linesOf(r.body.id);
    const g = await giveBack(r.body.invoiceNo, [{ saleItemId: san.id, quantity: 1 }, { saleItemId: para.id, quantity: 5 }]);
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    const ret = await lastReturn(r.body.id);
    expect([ret.totalAmount, ret.vatAmount, ret.refundAmount]).toEqual([224.3, 14.3, 224.3]);
    expect(ret.items.map((i) => [i.amount, i.vatAmount])).toEqual([[124.3, 14.3], [100, 0]]);
  });
});

describe("9. printed invoice VAT breakdown", () => {
  const printed = async (saleId: number) => {
    const g = await call(saleApi.GET, { params: { id: String(saleId) } }); // what the print page loads
    expect(g.status).toBe(200);
    return buildInvoiceView(g.body.sale);
  };

  it("mixed bill with discount: every line and the VAT summary, straight from the saved bill", async () => {
    const s = await shop();
    const r = await sell([line(s.sanitizer, 2), line(s.amoxicillin, 1)], { discount: 31 });
    const v = await printed(r.body.id);
    expect(v.lines.map((l) => [l.name.replace(/ \d+$/, ""), l.quantity, l.unitPrice, l.discount, l.vatClass, l.taxable, l.vat, l.exempt, l.total])).toEqual([
      ["Hand Sanitizer 100ml", 2, 110, 22, "APPLICABLE", 198, 25.74, null, 223.74],
      ["Amoxicillin 500mg (strip)", 1, 90, 9, "EXEMPT", null, null, 81, 81], // no VAT shown on the exempt medicine
    ]);
    expect(v.summary).toMatchObject({ subtotal: 310, discount: 31, taxable: 198, vatRate: 13, totalVat: 25.74, exempt: 81, noVat: 0, grandTotal: 304.74 });
    expect(v.check).toEqual({ ok: true, problems: [] });
    expect(v.pricesIncludeVat).toBe(false);
  });

  it("VAT-inclusive bill: taxable shown excluding VAT, line totals = prices paid", async () => {
    const s = await shop("INCLUSIVE");
    const r = await sell([line(s.sanitizer, 2), line(s.paracetamol, 1)], { discount: 24.6 });
    const v = await printed(r.body.id);
    expect(v.lines.map((l) => [l.vatClass, l.taxable, l.vat, l.total])).toEqual([["APPLICABLE", 180, 23.4, 203.4], ["EXEMPT", null, null, 18]]);
    expect(v.summary).toMatchObject({ taxable: 180, totalVat: 23.4, exempt: 18, grandTotal: 221.4 });
    expect([v.pricesIncludeVat, v.check.ok]).toEqual([true, true]);
  });

  it("exempt-only bill still prints a VAT summary (taxable 0, VAT 0, exempt = whole bill)", async () => {
    const s = await shop();
    const r = await sell([line(s.paracetamol, 3), line(s.amoxicillin, 2)]);
    const v = await printed(r.body.id);
    expect(v.lines.every((l) => l.vatClass === "EXEMPT" && l.vat === null)).toBe(true);
    expect(v.summary).toMatchObject({ taxable: 0, totalVat: 0, exempt: 240, grandTotal: 240 });
    expect(v.vatCharged).toBe(true);
  });

  it("bill with VAT switched off: applicable medicine shown as 'no VAT', never as 'exempt'", async () => {
    const s = await shop();
    const r = await sell([line(s.sanitizer, 1), line(s.paracetamol, 1)], { applyVat: false });
    expect([r.body.tax, r.body.total, r.body.exemptAmount, r.body.taxableAmount]).toEqual([0, 130, 20, 0]);
    const v = await printed(r.body.id);
    expect(v.lines.map((l) => l.vatClass)).toEqual(["NO_VAT", "EXEMPT"]);
    expect(v.summary).toMatchObject({ exempt: 20, noVat: 110, totalVat: 0, grandTotal: 130 });
    expect(v.vatCharged).toBe(false);
  });

  it("a tampered bill is detected on the print view", async () => {
    const s = await shop();
    const r = await sell([line(s.sanitizer, 1)]);
    await db.sale.update({ where: { id: r.body.id }, data: { tax: 15 } });
    expect((await printed(r.body.id)).check.ok).toBe(false);
  });
});

describe("VAT classification (no silent classification)", () => {
  it("a new medicine is NOT classified unless someone chooses; a choice at registration is audited", async () => {
    await loginAs(await makeUser("ADMIN"));
    const a = await call(medicinesApi.POST, { body: { name: "Unknown Syrup" } });
    const b = await call(medicinesApi.POST, { body: { name: "Exempt Tab", vatExempt: true } });
    expect([a.body.vatExempt, b.body.vatExempt]).toEqual([null, true]);
    expect(await db.auditLog.count({ where: { action: "MEDICINE_VAT_STATUS_CHANGED", entityId: String(b.body.id) } })).toBe(1);
    const list = await call(medicinesApi.GET, { url: "/api/medicines?vat=unclassified" });
    expect(list.body.map((m: { name: string }) => m.name)).toEqual(["Unknown Syrup"]);
    const st = await call(settingsApi.GET);
    expect(st.body.unclassifiedMedicines).toBe(1);
  });

  it("BLOCK (default): an unclassified medicine cannot be sold on a VAT bill, but can on a bill without VAT", async () => {
    await db.pharmacy.update({ where: { id: testPharmacy.id }, data: { vatRate: 13 } });
    await loginAs(await makeUser("ADMIN"));
    const u = await med("Unclassified Gel", 150, "UNCLASSIFIED");
    const blocked = await sell([line(u, 1)]);
    expect([blocked.status, blocked.body.code]).toEqual([409, "VAT_UNCLASSIFIED"]);
    expect(await db.sale.count()).toBe(0);
    expect((await db.medicineBatch.findUniqueOrThrow({ where: { id: u.batchId } })).quantity).toBe(100);
    const noVat = await sell([line(u, 1)], { applyVat: false });
    expect(noVat.status).toBe(201);
    expect((await linesOf(noVat.body.id))[0].vatExempt).toBeNull(); // nothing was decided for it
  });

  it("an admin's explicit rule (TAXABLE / EXEMPT) is applied and recorded on the line", async () => {
    await db.pharmacy.update({ where: { id: testPharmacy.id }, data: { vatRate: 13, unclassifiedVatRule: "TAXABLE" } });
    await loginAs(await makeUser("ADMIN"));
    const u = await med("Rule Gel", 100, "UNCLASSIFIED");
    const t = await sell([line(u, 1)]);
    expect([t.body.tax, (await linesOf(t.body.id))[0].vatExempt]).toEqual([13, false]);
    await db.pharmacy.update({ where: { id: testPharmacy.id }, data: { unclassifiedVatRule: "EXEMPT" } });
    const e = await sell([line(u, 1)]);
    expect([e.body.tax, e.body.exemptAmount, (await linesOf(e.body.id))[0].vatExempt]).toEqual([0, 100, true]);
  });

  it("bulk classification: admin only, reason required, audited per medicine; old bills keep their VAT", async () => {
    const s = await shop();
    const u1 = await med("Bulk A", 50, "UNCLASSIFIED");
    const u2 = await med("Bulk B", 60, "UNCLASSIFIED");
    const before = await sell([line(s.sanitizer, 1)]); // VAT 14.30
    expect((await call(classifyApi.POST, { body: { medicineIds: [u1.medicineId, u2.medicineId], vatExempt: true } })).status).toBe(400);
    const ok = await call(classifyApi.POST, { body: { medicineIds: [u1.medicineId, u2.medicineId, s.sanitizer.medicineId], vatExempt: true, reason: "Medicines are VAT exempt (supplier invoice)" } });
    expect([ok.status, ok.body.changed]).toEqual([200, 3]);
    expect(await db.auditLog.count({ where: { action: "MEDICINE_VAT_STATUS_CHANGED", reason: "Medicines are VAT exempt (supplier invoice)" } })).toBe(3);
    // the earlier bill is unchanged and still prints its VAT
    const old = await db.sale.findUniqueOrThrow({ where: { id: before.body.id }, include: { items: true } });
    expect([old.tax, old.items[0].vatExempt, old.items[0].vatAmount]).toEqual([14.3, false, 14.3]);
    await loginAs(await makeUser("CASHIER"));
    expect((await call(classifyApi.POST, { body: { medicineIds: [u1.medicineId], vatExempt: false, reason: "cashier try" } })).status).toBe(403);
  });
});

describe("reconciliation: printed bills = database = reports", () => {
  it("every printed bill adds up, the VAT register sums to the summary, and the sales report equals the invoices", async () => {
    const s = await shop();
    const bills = [
      await sell([line(s.sanitizer, 2), line(s.lotion, 1)]),
      await sell([line(s.paracetamol, 3), line(s.amoxicillin, 2)]),
      await sell([line(s.sanitizer, 1), line(s.paracetamol, 5)]),
      await sell([line(s.sanitizer, 2), line(s.amoxicillin, 1)], { discount: 31 }),
      await sell([line(s.sanitizer, 1), line(s.paracetamol, 1)], { applyVat: false }),
    ];
    for (const b of bills) expect(b.status, JSON.stringify(b.body)).toBe(201);
    const [san] = await linesOf(bills[3].body.id);
    await giveBack(bills[3].body.invoiceNo, [{ saleItemId: san.id, quantity: 1 }]);

    for (const b of bills) {
      const g = await call(saleApi.GET, { params: { id: String(b.body.id) } });
      expect(buildInvoiceView(g.body.sale).check, b.body.invoiceNo).toEqual({ ok: true, problems: [] });
    }
    const today = new Date().toISOString().slice(0, 10);
    const v = (await call(vatApi.GET, { url: `/api/reports/vat?from=${today}&to=${today}` })).body;
    const sum = (k: "taxable" | "exempt" | "noVat" | "vat" | "total") => Math.round(v.invoices.reduce((t: number, i: Record<string, number>) => t + i[k], 0) * 100) / 100;
    // 576.30 + 240 + 224.30 + 304.74 + 130 = 1475.34 ; VAT 66.30 + 0 + 14.30 + 25.74 = 106.34
    expect([sum("total"), v.sales.total]).toEqual([1475.34, 1475.34]);
    expect([sum("vat"), v.sales.vat]).toEqual([106.34, 106.34]);
    // taxable 510 + 110 + 198 = 818 ; exempt 240 + 100 + 81 + 20 = 441 ; sold without VAT 110
    expect([sum("taxable"), v.sales.taxableValue, sum("exempt"), v.sales.exemptValue, sum("noVat"), v.sales.noVatValue]).toEqual([818, 818, 441, 441, 110, 110]);
    expect([v.salesReturns.vat, v.outputVat]).toEqual([12.87, 93.47]);
    expect(v.reconciliation.mismatches).toEqual([]);
    const rep = (await call(reportsApi.GET, { url: `/api/reports?from=${today}&to=${today}` })).body;
    expect([rep.summary.billCount, rep.summary.totalRevenue, rep.summary.totalTax, rep.summary.totalDiscount]).toEqual([5, 1475.34, 106.34, 31]);
  });
});

describe("RC3.1 migration (existing RC3 data)", () => {
  it("medicines RC3 defaulted to 'applicable' become NOT classified; explicit choices are kept; bills untouched", async () => {
    const MIG = join(__dirname, "..", "prisma", "migrations");
    const all = readdirSync(MIG, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    const RC31 = "20261205200000_rc3_1_vat_classification";
    const u = new URL(process.env.TEST_DATABASE_URL!);
    const admin = new Client({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "pharmacy_test_rc31_migration"`);
    await admin.query(`CREATE DATABASE "pharmacy_test_rc31_migration"`);
    await admin.end();
    u.pathname = "/pharmacy_test_rc31_migration";
    const c = new Client({ connectionString: u.toString() });
    await c.connect();
    try {
      for (const m of all.filter((m) => m < RC31)) await c.query(readFileSync(join(MIG, m, "migration.sql"), "utf8"));
      await c.query(`INSERT INTO "Pharmacy" ("id","code","name","vatRate","updatedAt") VALUES (1,'PH-1','One',13,now()),(2,'PH-2','Two',13,now())`);
      await c.query(`INSERT INTO "Medicine" ("id","pharmacyId","name","sku","vatExempt","updatedAt") VALUES
        (1,1,'Defaulted','S1',false,now()), (2,1,'Exempt','S2',true,now()), (3,1,'Admin said taxable','S3',false,now()), (4,2,'Other pharmacy','S4',false,now())`);
      // Explicit RC3 decision for medicine 3 only (an entry for "4" in the wrong pharmacy must not count for medicine 4).
      await c.query(`INSERT INTO "AuditLog" ("pharmacyId","category","action","entity","entityId") VALUES (1,'BUSINESS','MEDICINE_VAT_STATUS_CHANGED','Medicine','3'), (1,'BUSINESS','MEDICINE_VAT_STATUS_CHANGED','Medicine','4')`);
      await c.query(readFileSync(join(MIG, RC31, "migration.sql"), "utf8"));
      const rows = (await c.query(`SELECT "id","vatExempt" FROM "Medicine" ORDER BY "id"`)).rows;
      expect(rows).toEqual([{ id: 1, vatExempt: null }, { id: 2, vatExempt: true }, { id: 3, vatExempt: false }, { id: 4, vatExempt: null }]);
      expect((await c.query(`SELECT "unclassifiedVatRule" FROM "Pharmacy" WHERE id = 1`)).rows[0].unclassifiedVatRule).toBe("BLOCK");
    } finally {
      await c.end();
    }
  });
});
