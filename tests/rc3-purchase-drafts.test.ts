// RC3 purchase drafts: Save / Edit / Resume / Delete / Preview / Finalize.
import { describe, expect, it } from "vitest";
import { testDb as db, testPharmacy } from "./db";
import { call, loginAs, makeMedicine, makeSupplier, makeUser } from "./helpers";
import * as draftsApi from "@/app/api/purchases/drafts/route";
import * as draftApi from "@/app/api/purchases/drafts/[id]/route";
import * as finalizeApi from "@/app/api/purchases/drafts/[id]/finalize/route";
import * as previewApi from "@/app/api/purchases/preview/route";

const line = (medicineId: number, extra: Record<string, unknown> = {}) => ({ medicineId, batchNumber: "DR-1", quantity: 10, freeQuantity: 0, purchaseRate: 100, sellingRate: 120, vatPercent: 13, expiryDate: "2029-06-30", ...extra });
const create = (data: unknown) => call(draftsApi.POST, { body: { data } });
const save = (id: number, data: unknown, version: number) => call(draftApi.PUT, { method: "PUT", params: { id: String(id) }, body: { data, version } });
const finalize = (id: number, body: Record<string, unknown> = {}) => call(finalizeApi.POST, { params: { id: String(id) }, body });

describe("purchase drafts", () => {
  it("saving and editing a draft never touches stock or supplier balances; resume returns the saved form", async () => {
    await loginAs(await makeUser("ADMIN"));
    const s = await makeSupplier({ name: "Draft Supplier" });
    const m = await makeMedicine("Draft Med");
    const c = await create({ supplierId: s.id, invoiceNo: "D-001", paymentType: "CREDIT", items: [line(m.id, { quantity: "" })], _ui: { note: "half typed" } });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect([c.body.status, c.body.version]).toEqual(["DRAFT", 1]);
    const e = await save(c.body.id, { supplierId: s.id, invoiceNo: "D-001", paymentType: "CREDIT", items: [line(m.id)] }, 1);
    expect([e.status, e.body.version]).toEqual([200, 2]);
    expect(await db.medicineBatch.count()).toBe(0);
    expect(await db.purchase.count()).toBe(0);
    expect((await db.supplier.findUniqueOrThrow({ where: { id: s.id } })).dueAmount).toBe(0);
    const list = await call(draftsApi.GET);
    expect(list.body.map((d: any) => [d.id, d.invoiceNo, d.supplierName, d.lines])).toEqual([[c.body.id, "D-001", "Draft Supplier", 1]]);
    const r = await call(draftApi.GET, { params: { id: String(c.body.id) } });
    expect(r.body.data.items[0].quantity).toBe(10);
  });

  it("an older copy cannot overwrite a newer save (version conflict)", async () => {
    await loginAs(await makeUser("ADMIN"));
    const m = await makeMedicine("Conflict");
    const c = await create({ items: [line(m.id)] });
    expect((await save(c.body.id, { items: [line(m.id, { quantity: 5 })] }, 1)).status).toBe(200);
    const stale = await save(c.body.id, { items: [line(m.id, { quantity: 7 })] }, 1);
    expect(stale.status).toBe(409);
    expect(stale.body.currentVersion).toBe(2);
  });

  it("preview shows the server figures and saves nothing; an incomplete draft cannot be finalized", async () => {
    await loginAs(await makeUser("ADMIN"));
    const m = await makeMedicine("Preview");
    const p = await call(previewApi.POST, { body: { paymentType: "CASH", discountPercent: 10, items: [line(m.id)] } });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect([p.body.totals.subtotal, p.body.totals.invoiceDiscount, p.body.totals.vatAmount, p.body.totals.totalAmount, p.body.lines[0].landedUnitCost]).toEqual([1000, 100, 117, 1017, 90]);
    expect(await db.purchase.count()).toBe(0);
    const c = await create({ paymentType: "CASH", items: [line(m.id, { expiryDate: "" })] });
    const f = await finalize(c.body.id);
    expect(f.status).toBe(400);
    expect((await db.purchaseDraft.findUniqueOrThrow({ where: { id: c.body.id } })).status).toBe("DRAFT");
  });

  it("finalize records the purchase once: stock and supplier ledger move only now; repeats return the same purchase", async () => {
    await loginAs(await makeUser("ADMIN"));
    const s = await makeSupplier({ name: "Final Supplier" });
    const m = await makeMedicine("Final Med");
    const c = await create({ supplierId: s.id, invoiceNo: "F-100", purchaseDate: "2026-12-01", paymentType: "CREDIT", paidAmount: 0, items: [line(m.id)] });
    const f1 = await finalize(c.body.id, { version: 1 });
    expect(f1.status, JSON.stringify(f1.body)).toBe(201);
    expect([f1.body.totalAmount, f1.body.vatAmount, f1.body.draftId]).toEqual([1130, 130, c.body.id]);
    expect((await db.supplier.findUniqueOrThrow({ where: { id: s.id } })).dueAmount).toBe(1130);
    expect((await db.medicineBatch.findFirstOrThrow({ where: { medicineId: m.id } })).quantity).toBe(10);
    const f2 = await finalize(c.body.id);
    expect([f2.status, f2.body.id]).toEqual([200, f1.body.id]);
    expect(await db.purchase.count()).toBe(1);
    expect((await db.medicineBatch.findFirstOrThrow({ where: { medicineId: m.id } })).quantity).toBe(10);
    // finalized drafts can no longer be saved or deleted, and leave the open list
    expect((await save(c.body.id, { items: [] }, 1)).status).toBe(409);
    expect((await call(draftApi.DELETE, { method: "DELETE", params: { id: String(c.body.id) } })).status).toBe(409);
    expect((await call(draftsApi.GET)).body).toEqual([]);
    expect(await db.auditLog.count({ where: { action: "PURCHASE_DRAFT_FINALIZED" } })).toBe(1);
  });

  it("two finalize requests at the same moment record one purchase", async () => {
    await loginAs(await makeUser("ADMIN"));
    const m = await makeMedicine("Race");
    const c = await create({ paymentType: "CASH", items: [line(m.id)] });
    const [a, b] = await Promise.all([finalize(c.body.id), finalize(c.body.id)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.id).toBe(b.body.id);
    expect(await db.purchase.count()).toBe(1);
    expect((await db.medicineBatch.findFirstOrThrow({ where: { medicineId: m.id } })).quantity).toBe(10);
    // cash purchase: paid in full with the server's own total
    expect(a.body.paidAmount).toBe(a.body.totalAmount);
  });

  it("a duplicate supplier invoice number is refused at finalize", async () => {
    await loginAs(await makeUser("ADMIN"));
    const s = await makeSupplier({ name: "Dup Supplier" });
    const m = await makeMedicine("Dup");
    const d1 = await create({ supplierId: s.id, invoiceNo: "SAME-1", paymentType: "CREDIT", items: [line(m.id)] });
    const d2 = await create({ supplierId: s.id, invoiceNo: "SAME-1", paymentType: "CREDIT", items: [line(m.id, { batchNumber: "DR-2" })] });
    expect((await finalize(d1.body.id)).status).toBe(201);
    const second = await finalize(d2.body.id);
    expect(second.status).toBe(409);
    expect(second.body.error).toMatch(/already recorded/);
  });

  it("delete: soft, audited; only the creator or an admin; deleted drafts cannot be finalized", async () => {
    const cashier1 = await makeUser("CASHIER", testPharmacy.id, { permissions: { purchases: ["view", "add"] } });
    const cashier2 = await makeUser("CASHIER", testPharmacy.id, { permissions: { purchases: ["view", "add"] } });
    await loginAs(cashier1);
    const m = await makeMedicine("Del");
    const c = await create({ items: [line(m.id)] });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    await loginAs(cashier2);
    expect((await call(draftApi.DELETE, { method: "DELETE", params: { id: String(c.body.id) } })).status).toBe(403);
    await loginAs(cashier1);
    const d = await call(draftApi.DELETE, { method: "DELETE", params: { id: String(c.body.id) }, body: { reason: "entered twice" } });
    expect([d.status, d.body.status]).toEqual([200, "DELETED"]);
    expect(await db.purchaseDraft.count()).toBe(1);
    expect((await db.auditLog.findFirstOrThrow({ where: { action: "PURCHASE_DRAFT_DELETED" } })).reason).toBe("entered twice");
    expect((await finalize(c.body.id)).status).toBe(409);
  });

  it("a cashier without purchase permission cannot use drafts; drafts of another pharmacy are invisible", async () => {
    await loginAs(await makeUser("ADMIN"));
    const m = await makeMedicine("Iso");
    const c = await create({ items: [line(m.id)] });
    await loginAs(await makeUser("CASHIER"));
    expect((await create({ items: [] })).status).toBe(403);
    const other = await db.pharmacy.create({ data: { code: "PH-B", name: "Pharmacy B" } });
    await loginAs(await makeUser("ADMIN", other.id));
    expect((await call(draftApi.GET, { params: { id: String(c.body.id) } })).status).toBe(404);
    expect((await finalize(c.body.id)).status).toBe(404);
    expect((await call(draftsApi.GET)).body).toEqual([]);
  });
});
