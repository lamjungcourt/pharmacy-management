// Stock Ledger: per-medicine stock movements with running stock, derived from the
// existing StockTransaction records (read-only).
import { describe, expect, it } from "vitest";
import { testDb as db, makePharmacy, testPharmacy } from "./db";
import { call, key, loginAs, makeMedicine, makeUser } from "./helpers";
import { parseCsv } from "@/lib/import-export/csv";
import * as ledgerApi from "@/app/api/stock/ledger/route";
import * as medicinesApi from "@/app/api/medicines/route";
import * as salesApi from "@/app/api/sales/route";
import * as returnsApi from "@/app/api/returns/route";

const ledger = (query: string) => call(ledgerApi.GET, { url: `/api/stock/ledger?${query}` });

async function movement(pharmacyId: number, medicineId: number, batchId: number, quantity: number, at: string, type: "PURCHASE" | "SALE" | "ADJUSTMENT" = quantity > 0 ? "PURCHASE" : "SALE") {
  return db.stockTransaction.create({
    data: { pharmacyId, medicineId, batchId, type, quantity, quantityIn: Math.max(quantity, 0), quantityOut: Math.max(-quantity, 0), reference: `REF-${at}`, createdAt: new Date(at) },
  });
}

describe("stock ledger", () => {
  it("follows purchases, sales and returns through the existing APIs with running stock", async () => {
    await loginAs(await makeUser("ADMIN"));
    const med = await call(medicinesApi.POST, { body: { name: "Ledger Paracetamol", batchNumber: "SL-1", quantity: 100, purchaseRate: 5, sellingRate: 10, expiryDate: "2028-06-30", idempotencyKey: key() } });
    expect(med.status, JSON.stringify(med.body)).toBeLessThan(300);
    const sale = await call(salesApi.POST, { body: { items: [{ medicineId: med.body.id, batchId: med.body.batches[0].id, quantity: 30 }], paymentMethod: "CASH" } });
    expect(sale.status).toBeLessThan(300);
    const ret = await call(returnsApi.POST, { body: { invoiceNo: sale.body.invoiceNo, items: [{ saleItemId: sale.body.items[0].id, quantity: 5 }], reason: "Unopened" } });
    expect(ret.status).toBeLessThan(300);
    const r = await ledger(`medicineId=${med.body.id}`);
    expect(r.status).toBe(200);
    expect(r.body.entries.map((e: { type: string; quantityIn: number; quantityOut: number; balance: number }) => [e.type, e.quantityIn, e.quantityOut, e.balance])).toEqual([
      ["PURCHASE", 100, 0, 100], ["SALE", 0, 30, 70], ["RETURN", 5, 0, 75],
    ]);
    expect(r.body.entries[1].reference).toBe(sale.body.invoiceNo);
    expect(r.body).toMatchObject({ broughtForward: 0, totals: { in: 105, out: 30 }, closingStock: 75, currentStock: 75, unrecordedDifference: 0 });
  });

  it("brought forward and date range use Nepal days; CSV matches", async () => {
    await loginAs(await makeUser("ADMIN"));
    const m = await makeMedicine("Dated");
    const b = await db.medicineBatch.create({ data: { pharmacyId: testPharmacy.id, medicineId: m.id, batchNumber: "D-1", purchaseRate: 1, sellingRate: 2, expiryDate: new Date("2028-01-01"), quantity: 35 } });
    await movement(testPharmacy.id, m.id, b.id, 50, "2026-09-01T05:00:00Z");
    await movement(testPharmacy.id, m.id, b.id, -10, "2026-09-05T18:30:00Z"); // 6 Sep 00:15 Nepal time
    await movement(testPharmacy.id, m.id, b.id, -5, "2026-09-20T05:00:00Z");
    const p = (await ledger(`medicineId=${m.id}&from=2026-09-06&to=2026-09-10`)).body;
    expect(p.broughtForward).toBe(50);
    expect(p.entries.map((e: { quantityOut: number; balance: number }) => [e.quantityOut, e.balance])).toEqual([[10, 40]]);
    expect(p.closingStock).toBe(40);
    expect(p.currentStock).toBe(35);
    const csv = await ledger(`medicineId=${m.id}&from=2026-09-06&format=csv`);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    const rows = parseCsv(String(csv.body));
    expect(rows[0]).toEqual(["Date", "Reference", "Type", "Batch No.", "Supplier / Customer", "User", "Quantity In", "Quantity Out", "Running Stock"]);
    expect(rows[1].slice(2)).toEqual(["Brought forward", "", "Before 2026-09-06", "", "", "", "50"]);
    expect(rows[2]).toEqual(["6 Sep 2026", "REF-2026-09-05T18:30:00Z", "Sale", "D-1", "", "", "0", "10", "40"]);
    expect(rows.at(-1)!.slice(2)).toEqual(["Closing stock", "", "", "", "0", "15", "35"]);
    expect((await ledger(`medicineId=${m.id}&from=2026-09-10&to=2026-09-01`)).status).toBe(400);
  });

  it("reports stock not explained by recorded movements without changing anything", async () => {
    await loginAs(await makeUser("ADMIN"));
    const m = await makeMedicine("Legacy");
    await db.medicineBatch.create({ data: { pharmacyId: testPharmacy.id, medicineId: m.id, batchNumber: "L-1", purchaseRate: 1, sellingRate: 2, expiryDate: new Date("2028-01-01"), quantity: 12 } });
    const r = (await ledger(`medicineId=${m.id}`)).body;
    expect(r).toMatchObject({ entries: [], closingStock: 0, currentStock: 12, unrecordedDifference: 12 });
    expect(await db.stockTransaction.count()).toBe(0);
  });

  it("cashiers can view it (quantities only); other pharmacies cannot; bad ids refused", async () => {
    await loginAs(await makeUser("ADMIN"));
    const m = await makeMedicine("Shared");
    await loginAs(await makeUser("CASHIER"));
    const r = await ledger(`medicineId=${m.id}`);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toMatch(/purchaseRate|sellingRate|amount/);
    const pb = await makePharmacy("PH-B");
    await loginAs(await makeUser("ADMIN", pb.id));
    expect((await ledger(`medicineId=${m.id}`)).status).toBe(404);
    expect((await ledger(`medicineId=abc`)).status).toBe(400);
    expect((await ledger(``)).status).toBe(400);
  });
});
