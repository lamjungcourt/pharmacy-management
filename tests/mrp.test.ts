// MRP stored separately from selling price and purchase cost; flagged (not blocked)
// when the selling price is above it; never copied from the selling price.
import { describe, expect, it } from "vitest";
import { testDb as db } from "./db";
import { call, key, loginAs, makeMedicine, makeUser } from "./helpers";
import { parseCsv, toCsv } from "@/lib/import-export/csv";
import * as purchasesApi from "@/app/api/purchases/route";
import * as purchaseApi from "@/app/api/purchases/[id]/route";
import * as medicinesApi from "@/app/api/medicines/route";
import * as importApi from "@/app/api/import/route";
import * as commitApi from "@/app/api/import/[id]/commit/route";
import * as exportApi from "@/app/api/export/[dataset]/route";

const buy = (items: Record<string, unknown>[]) =>
  call(purchasesApi.POST, { body: { purchaseDate: "2026-10-20", paymentType: "CASH", paidAmount: items.reduce((s, i) => s + Number(i.quantity) * Number(i.purchaseRate), 0), idempotencyKey: key(), items } });
const line = (medicineId: number, extra: Record<string, unknown> = {}) => ({ medicineId, batchNumber: "MRP-B1", quantity: 10, freeQuantity: 0, purchaseRate: 50, sellingRate: 80, expiryDate: "2028-12-31", ...extra });

describe("MRP", () => {
  it("is stored on the purchase line and the batch, separately from selling price and cost", async () => {
    await loginAs(await makeUser("ADMIN"));
    const m = await makeMedicine("MRP Tab");
    const r = await buy([line(m.id, { mrp: 95.5 })]);
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const item = await db.purchaseItem.findFirstOrThrow({ where: { purchaseId: r.body.id } });
    const batch = await db.medicineBatch.findUniqueOrThrow({ where: { id: item.batchId } });
    expect([item.mrp, batch.mrp, batch.sellingRate, batch.purchaseRate]).toEqual([95.5, 95.5, 80, 50]);
    // A later purchase of the same batch without an MRP keeps the known MRP; a new one updates it.
    await buy([line(m.id)]);
    expect((await db.medicineBatch.findUniqueOrThrow({ where: { id: item.batchId } })).mrp).toBe(95.5);
    await buy([line(m.id, { mrp: 99 })]);
    expect((await db.medicineBatch.findUniqueOrThrow({ where: { id: item.batchId } })).mrp).toBe(99);
    const detail = (await call(purchaseApi.GET, { params: { id: String(r.body.id) } })).body.purchase;
    expect(detail.items[0].mrp).toBe(95.5);
  });

  it("is never guessed: stock without an MRP stays empty (not copied from the selling price)", async () => {
    await loginAs(await makeUser("ADMIN"));
    const m = await makeMedicine("No MRP");
    const r = await buy([line(m.id)]);
    const item = await db.purchaseItem.findFirstOrThrow({ where: { purchaseId: r.body.id } });
    expect(item.mrp).toBeNull();
    expect((await db.medicineBatch.findUniqueOrThrow({ where: { id: item.batchId } })).mrp).toBeNull();
    const opening = await call(medicinesApi.POST, { body: { name: "Opening MRP", batchNumber: "OP-1", quantity: 5, purchaseRate: 10, sellingRate: 15, mrp: 18, expiryDate: "2028-06-30", entryType: "OPENING", idempotencyKey: key() } });
    expect(opening.status, JSON.stringify(opening.body)).toBeLessThan(300);
    expect(opening.body.batches[0].mrp).toBe(18);
  });

  it("RC3: with the MRP ceiling ON (default) a selling price above MRP is refused at purchase", async () => {
    await loginAs(await makeUser("ADMIN"));
    const m = await makeMedicine("Ceiling MRP");
    const r = await buy([line(m.id, { sellingRate: 120, mrp: 100 })]);
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/above the MRP/);
    expect((await buy([line(m.id, { sellingRate: 100, mrp: 100 })])).status).toBeLessThan(300);
  });

  it("with the MRP ceiling switched OFF: selling price above MRP is allowed but flagged; invalid MRP refused", async () => {
    await loginAs(await makeUser("ADMIN"));
    await db.pharmacy.update({ where: { id: 1 }, data: { enforceMrpCeiling: false } });
    const m = await makeMedicine("Above MRP");
    const ok = await buy([line(m.id, { sellingRate: 120, mrp: 100 })]);
    expect(ok.status).toBeLessThan(300);
    for (const mrp of [-1, "abc", 1.234]) expect((await buy([line(m.id, { batchNumber: `X${String(mrp)}`, mrp })])).status, String(mrp)).toBe(400);
    const res = await exportApi.GET(new Request("http://localhost/x?format=csv"), { params: Promise.resolve({ dataset: "stock" }) });
    const rows = parseCsv(Buffer.from(await res.arrayBuffer()).toString("utf8"));
    const h = rows[0];
    const r = rows.find((x) => x[h.indexOf("Batch No.")] === "MRP-B1")!;
    expect([r[h.indexOf("Selling Price")], r[h.indexOf("MRP")], r[h.indexOf("Status")]]).toEqual(["120", "100", "Price above MRP"]);
  });

  it("Excel/CSV import stores MRP and warns when the selling price is above it", async () => {
    await loginAs(await makeUser("ADMIN"));
    const csv = toCsv(["Medicine Name", "Batch No.", "Expiry Date", "Quantity", "Purchase Price", "MRP", "Selling Price"], [
      ["Import MRP One", "IM-1", "2028-01-31", "20", "10", "15", "14"],
      ["Import MRP Two", "IM-2", "2028-01-31", "20", "10", "12", "13"],
    ]);
    const form = new FormData();
    form.set("dataset", "MEDICINES");
    form.set("file", new Blob([csv]), "mrp.csv");
    const res = await importApi.POST(new Request("http://localhost/api/import", { method: "POST", body: form }));
    const job = await res.json();
    expect(res.status, JSON.stringify(job)).toBeLessThan(300);
    const all = JSON.stringify(job);
    expect(all).not.toMatch(/MRP '.*' is not stored/);
    expect(all).toMatch(/Selling Price 13 is above MRP 12/);
    const c = await call(commitApi.POST, { params: { id: String(job.id) }, body: {} });
    expect(c.status, JSON.stringify(c.body)).toBeLessThan(300);
    const b = await db.medicineBatch.findMany({ where: { batchNumber: { in: ["IM-1", "IM-2"] } }, orderBy: { batchNumber: "asc" } });
    expect(b.map((x) => [x.batchNumber, x.sellingRate, x.mrp])).toEqual([["IM-1", 14, 15], ["IM-2", 13, 12]]);
  });
});
