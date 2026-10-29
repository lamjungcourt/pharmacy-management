// Purchase entry update: AD/BS dates (exact), invoice-level discount (% or amount) with
// rounding, optional CC rate for free items, credit date no longer required — while
// stock, supplier balances, returns, edits and old purchases stay correct.
import { describe, expect, it } from "vitest";
import { testDb as db } from "./db";
import { call, key, loginAs, makeMedicine, makeUser } from "./helpers";
import { BS_MAX_YEAR, BS_MIN_YEAR, adToBs, bsMonthDays, bsToAd, formatAD, formatBS, formatDual } from "@/lib/nepali-date";
import { computePurchaseTotals } from "@/lib/purchase-service";
import * as purchasesApi from "@/app/api/purchases/route";
import * as purchaseApi from "@/app/api/purchases/[id]/route";
import * as suppliersApi from "@/app/api/suppliers/route";
import * as supplierLedger from "@/app/api/suppliers/[id]/ledger/route";
import * as returnsApi from "@/app/api/purchase-returns/route";

describe("Nepali (BS) calendar", () => {
  it("matches the published calendar at known dates", () => {
    expect(bsToAd(2000, 1, 1)).toBe("1943-04-14");
    expect(bsToAd(2083, 1, 1)).toBe("2026-04-14"); // Nepali New Year 2083
    expect(bsToAd(2083, 7, 1)).toBe("2026-10-18"); // 1 Kartik 2083
    expect(adToBs("2026-10-26")).toEqual({ year: 2083, month: 7, day: 9 });
    expect(formatAD("2026-10-26")).toBe("26/10/2026");
    expect(formatBS("2026-10-26")).toBe("09/07/2083");
    expect(formatDual("2026-10-26")).toBe("26/10/2026 AD (09/07/2083 BS)");
    // A stored timestamp is shown as its calendar day in Nepal (UTC+05:45).
    expect(formatDual(new Date("2026-10-25T20:00:00Z"))).toBe("26/10/2026 AD (09/07/2083 BS)");
    expect(formatDual(new Date("2026-10-25T18:00:00Z"))).toBe("25/10/2026 AD (08/07/2083 BS)");
  });

  it("converts every day of the supported range both ways without gaps or overlaps", () => {
    let ad = "1943-04-14";
    let n = 0;
    for (let y = BS_MIN_YEAR; y <= BS_MAX_YEAR; y++) {
      for (let m = 1; m <= 12; m++) {
        const len = bsMonthDays(y, m);
        expect(len >= 29 && len <= 32, `${y}-${m}: ${len}`).toBe(true);
        for (let d = 1; d <= len; d++) {
          expect(bsToAd(y, m, d)).toBe(ad);
          expect(adToBs(ad)).toEqual({ year: y, month: m, day: d });
          const next = new Date(Date.parse(ad + "T00:00:00Z") + 86_400_000);
          ad = next.toISOString().slice(0, 10);
          n++;
        }
      }
    }
    expect(n).toBe(31777);
  });

  it("refuses invalid or unsupported dates instead of guessing", () => {
    expect(bsToAd(2083, 13, 1)).toBeNull();
    expect(bsToAd(2083, 1, 33)).toBeNull();
    expect(bsToAd(2083, 7, bsMonthDays(2083, 7) + 1)).toBeNull();
    expect(bsToAd(1999, 12, 30)).toBeNull();
    expect(bsToAd(BS_MAX_YEAR + 1, 1, 1)).toBeNull();
    expect(adToBs("1943-04-13")).toBeNull();
    expect(adToBs("2026-02-30")).toBeNull();
    expect(formatBS("1900-01-01")).toBe("");
  });
});

const line = (medicineId: number, quantity: number, purchaseRate: number, extra: Record<string, unknown> = {}) => ({
  medicineId, batchNumber: `B-${medicineId}-${quantity}-${purchaseRate}`, quantity, freeQuantity: 0, purchaseRate, discount: 0, vat: 0, expiryDate: "2028-12-31", ...extra,
});
const L = (q: number, r: number, extra: Record<string, unknown> = {}) => ({ medicineId: 1, batchNumber: "x", quantity: q, freeQuantity: 0, purchaseRate: r, discount: 0, vat: 0, expiryDate: "2028-12-31", ccRate: null, ...extra }) as never;

describe("invoice-level discount and rounding (arithmetic)", () => {
  it("reference invoice: 24,059.61 less 443.47, rounding -0.14 = 23,616.00", () => {
    const lines = [L(10, 1200), L(7, 1722.8), L(1, 0.01)]; // 12,000.00 + 12,059.60 + 0.01
    const t = computePurchaseTotals(lines, { discountAmount: 443.47, roundOff: true });
    expect([t.subtotal, t.invoiceDiscount, t.roundingAmount, t.totalAmount]).toEqual([24059.61, 443.47, -0.14, 23616]);
    const shares = t.computed.map((c) => c.discountP);
    expect(shares.reduce((a, b) => a + b, 0)).toBe(44347); // the whole discount, to the paisa
    expect(t.computed.reduce((s, c) => s + c.amountP, 0) + Math.round(t.roundingAmount * 100)).toBe(2361600);
  });

  it("% and amount give the same totals; validation", () => {
    const lines = [L(10, 100), L(5, 200), L(3, 33.33)]; // 1000 + 1000 + 99.99 = 2099.99
    const byPct = computePurchaseTotals(lines, { discountPercent: 2 });
    expect(byPct.invoiceDiscount).toBe(42); // 2% of 2099.99 = 41.9998 -> 42.00
    expect(byPct.discountPercent).toBe(2);
    const byAmt = computePurchaseTotals(lines, { discountAmount: 42 });
    expect(byAmt.totalAmount).toBe(byPct.totalAmount);
    expect(byAmt.discountPercent).toBeNull();
    expect(computePurchaseTotals(lines, { discountPercent: 2, discountAmount: 42 }).totalAmount).toBe(2057.99);
    expect(() => computePurchaseTotals(lines, { discountPercent: 2, discountAmount: 50 })).toThrow(/does not match/);
    expect(() => computePurchaseTotals(lines, { discountAmount: 2100 })).toThrow(/cannot be more than/);
    expect(() => computePurchaseTotals(lines, { discountPercent: 101 })).toThrow(/between 0 and 100/);
    expect(() => computePurchaseTotals([L(10, 100, { discount: 5 })], { discountAmount: 10 })).toThrow(/not both/);
    // No terms: exactly the previous calculation (line discount + line VAT, no rounding).
    const old = computePurchaseTotals([L(10, 100, { discount: 5, vat: 13 }), L(2, 50.55)]);
    expect([old.subtotal, old.discountAmount, old.vatAmount, old.roundingAmount, old.totalAmount]).toEqual([1101.1, 5, 13, 0, 1109.1]);
  });
});

async function setup() {
  await loginAs(await makeUser("ADMIN"));
  const sup = await call(suppliersApi.POST, { body: { name: "Concept Test Supplier" } });
  const m1 = await makeMedicine("Amoxy");
  const m2 = await makeMedicine("Cetzine");
  return { supplierId: sup.body.id as number, m1: m1.id, m2: m2.id };
}
const buy = (body: Record<string, unknown>) => call(purchasesApi.POST, { body: { purchaseDate: "2026-10-20", paymentType: "CREDIT", paidAmount: 0, idempotencyKey: key(), ...body } });

describe("purchase entry through the API", () => {
  it("multiple medicines, one invoice discount, rounding, free units with CC rate: stock and payable correct", async () => {
    const s = await setup();
    const r = await buy({
      supplierId: s.supplierId, invoiceNo: "CMC-1",
      items: [line(s.m1, 10, 1200, { freeQuantity: 5, ccRate: 1100 }), line(s.m2, 7, 1722.8)],
      discountAmount: 443.47, roundOff: true,
    });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const p = await db.purchase.findUniqueOrThrow({ where: { id: r.body.id }, include: { items: true } });
    expect([p.subtotal, p.invoiceDiscount, p.discountAmount, p.discountPercent, p.roundOff, p.roundingAmount, p.totalAmount]).toEqual([24059.6, 443.47, 443.47, null, true, -0.13, 23616]);
    const [a, b] = p.items;
    expect(a).toMatchObject({ quantity: 10, freeQuantity: 5, ccRate: 1100 });
    expect(b.ccRate).toBeNull();
    expect(Math.round((a.amount + b.amount + p.roundingAmount) * 100)).toBe(2361600);
    expect(Math.round((a.discount + b.discount) * 100)).toBe(44347);
    // Stock: paid + free units; free units are not charged.
    const batch = await db.medicineBatch.findUniqueOrThrow({ where: { id: a.batchId } });
    expect(batch.quantity).toBe(15);
    expect(batch.purchaseRate).toBe(1200); // stock valuation rule unchanged (CC rate not used)
    const sup = await db.supplier.findUniqueOrThrow({ where: { id: s.supplierId } });
    expect(sup.dueAmount).toBe(23616);
    const led = (await call(supplierLedger.GET, { url: `/api/suppliers/${s.supplierId}/ledger`, params: { id: String(s.supplierId) } })).body;
    expect(led.entries.at(-1)).toMatchObject({ debit: 23616, balance: 23616 });
    const detail = (await call(purchaseApi.GET, { params: { id: String(p.id) } })).body.purchase;
    expect(detail).toMatchObject({ invoiceDiscount: 443.47, roundingAmount: -0.13, totalAmount: 23616 });
    expect(detail.items[0].ccRate).toBe(1100);
  });

  it("discount by %, saved CC rate blank, cash purchase must equal the rounded total", async () => {
    const s = await setup();
    const r = await buy({ supplierId: s.supplierId, paymentType: "CASH", paidAmount: 1960, paymentMethod: "CASH", items: [line(s.m1, 10, 100), line(s.m2, 10, 100, { freeQuantity: 2, ccRate: "" })], discountPercent: 2, roundOff: true });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const p = await db.purchase.findUniqueOrThrow({ where: { id: r.body.id }, include: { items: true } });
    expect([p.invoiceDiscount, p.discountPercent, p.totalAmount, p.paidAmount]).toEqual([40, 2, 1960, 1960]);
    expect(p.items.map((i) => i.ccRate)).toEqual([null, null]);
    const wrong = await buy({ supplierId: s.supplierId, paymentType: "CASH", paidAmount: 2000, paymentMethod: "CASH", items: [line(s.m1, 1, 100)], discountPercent: 2 });
    expect(wrong.status).toBe(400);
  });

  it("invalid discounts and CC rates are refused and change nothing", async () => {
    const s = await setup();
    const before = await db.purchase.count();
    for (const extra of [{ discountAmount: -5 }, { discountAmount: 5000 }, { discountPercent: 150 }, { discountPercent: "abc" }, { discountAmount: 1.234 }]) {
      const r = await buy({ supplierId: s.supplierId, items: [line(s.m1, 10, 100)], ...extra });
      expect(r.status, JSON.stringify(extra)).toBe(400);
    }
    expect((await buy({ supplierId: s.supplierId, items: [line(s.m1, 10, 100, { freeQuantity: 1, ccRate: -1 })] })).status).toBe(400);
    expect((await buy({ supplierId: s.supplierId, items: [line(s.m1, 10, 100, { discount: 10 })], discountAmount: 5 })).body.error).toMatch(/not both/);
    expect(await db.purchase.count()).toBe(before);
  });

  it("credit purchase without a credit date works; old creditDueDate values are kept", async () => {
    const s = await setup();
    const r = await buy({ supplierId: s.supplierId, items: [line(s.m1, 10, 100)] });
    expect(r.status).toBeLessThan(300);
    expect((await db.purchase.findUniqueOrThrow({ where: { id: r.body.id } })).creditDueDate).toBeNull();
    const legacy = await buy({ supplierId: s.supplierId, items: [line(s.m2, 1, 100)], creditDueDate: "2026-11-30" });
    expect((await db.purchase.findUniqueOrThrow({ where: { id: legacy.body.id } })).creditDueDate?.toISOString().slice(0, 10)).toBe("2026-11-30");
    expect((await db.supplier.findUniqueOrThrow({ where: { id: s.supplierId } })).dueAmount).toBe(1100);
  });

  it("a return from a discounted invoice credits the net (discounted) rate; free units carry no credit", async () => {
    const s = await setup();
    const r = await buy({ supplierId: s.supplierId, items: [line(s.m1, 10, 100, { freeQuantity: 2, ccRate: 90 })], discountPercent: 10 });
    const p = await db.purchase.findUniqueOrThrow({ where: { id: r.body.id }, include: { items: true } });
    expect(p.totalAmount).toBe(900);
    const ret = await call(returnsApi.POST, { body: { purchaseId: p.id, items: [{ medicineId: s.m1, batchId: p.items[0].batchId, purchaseItemId: p.items[0].id, quantity: 2 }], reason: "Damaged" } });
    expect(ret.status, JSON.stringify(ret.body)).toBeLessThan(300);
    expect((await db.purchaseReturn.findFirstOrThrow()).totalAmount).toBe(180); // 2 x 90 (net), not 2 x 100
    expect((await db.supplier.findUniqueOrThrow({ where: { id: s.supplierId } })).dueAmount).toBe(720);
  });

  it("editing the lines keeps the invoice discount rule and moves stock exactly once", async () => {
    const s = await setup();
    const r = await buy({ supplierId: s.supplierId, items: [line(s.m1, 10, 100)], discountPercent: 5, roundOff: true });
    const batchId = (await db.purchaseItem.findFirstOrThrow({ where: { purchaseId: r.body.id } })).batchId;
    const sameBatch = (await db.medicineBatch.findUniqueOrThrow({ where: { id: batchId } })).batchNumber;
    const e = await call(purchaseApi.PUT, { method: "PUT", params: { id: String(r.body.id) }, body: { items: [line(s.m1, 20, 100.33, { batchNumber: sameBatch })] } });
    expect(e.status, JSON.stringify(e.body)).toBe(200);
    const p = await db.purchase.findUniqueOrThrow({ where: { id: r.body.id } });
    // 20 x 100.33 = 2006.60; 5% = 100.33; 1906.27 -> rounded 1906.00
    expect([p.subtotal, p.discountPercent, p.invoiceDiscount, p.roundingAmount, p.totalAmount]).toEqual([2006.6, 5, 100.33, -0.27, 1906]);
    expect((await db.medicineBatch.findUniqueOrThrow({ where: { id: batchId } })).quantity).toBe(20);
    expect((await db.supplier.findUniqueOrThrow({ where: { id: s.supplierId } })).dueAmount).toBe(1906);
    const moves = await db.stockTransaction.findMany({ where: { purchaseId: r.body.id }, orderBy: { id: "asc" } });
    expect(moves.map((m) => [m.type, m.quantity])).toEqual([["PURCHASE", 10], ["ADJUSTMENT", -10], ["PURCHASE", 20]]);
  });

  it("an old-style purchase (line discounts, no invoice terms) is stored exactly as before", async () => {
    const s = await setup();
    const r = await buy({ supplierId: s.supplierId, items: [line(s.m1, 10, 100, { discount: 25, vat: 10 })] });
    const p = await db.purchase.findUniqueOrThrow({ where: { id: r.body.id }, include: { items: true } });
    expect([p.subtotal, p.discountAmount, p.invoiceDiscount, p.discountPercent, p.roundOff, p.roundingAmount, p.vatAmount, p.totalAmount]).toEqual([1000, 25, 0, null, false, 0, 10, 985]);
    expect(p.items[0]).toMatchObject({ discount: 25, amount: 985, ccRate: null });
  });
});
