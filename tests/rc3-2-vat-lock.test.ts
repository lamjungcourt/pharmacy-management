// RC3.2 Phase B: VAT period lock (Option A) and password re-authentication.
import { describe, expect, it } from "vitest";
import { testDb as db, testPharmacy } from "./db";
import { asAdmin, asCashier, call, key, loginAs, makeMedicine, makeSupplier, makeUser } from "./helpers";
import { createPurchase } from "./purchase-helpers";
import { hashPassword } from "@/lib/auth";
import { isInLockedPeriod, nepalDateString, getVatLock } from "@/lib/period-lock";
import * as vatLock from "@/app/api/settings/vat-lock/route";
import * as profile from "@/app/api/settings/route";
import * as purchaseDetail from "@/app/api/purchases/[id]/route";
import * as purchaseVoid from "@/app/api/purchases/[id]/void/route";
import * as draftsApi from "@/app/api/purchases/drafts/route";
import * as finalizeApi from "@/app/api/purchases/drafts/[id]/finalize/route";
import * as medicines from "@/app/api/medicines/route";

const PW = "Correct-horse-9";
const setLock = (d: string | null) => db.pharmacy.update({ where: { id: testPharmacy.id }, data: { vatLockedThrough: d ? new Date(`${d}T00:00:00.000Z`) : null } });
const lockNow = async () => getVatLock(db, testPharmacy.id);
const adminWithPassword = async () => {
  const u = await makeUser("ADMIN", testPharmacy.id, { passwordHash: await hashPassword(PW) });
  await loginAs(u);
  return u;
};
const put = (body: unknown) => call(vatLock.PUT, { method: "PUT", body });
const edit = (id: number, body: Record<string, unknown>) => call(purchaseDetail.PUT, { method: "PUT", params: { id: String(id) }, body });
const line = (medicineId: number, extra: Record<string, unknown> = {}) => ({ medicineId, batchNumber: `L-${Math.random().toString(36).slice(2, 8)}`, quantity: 10, freeQuantity: 0, purchaseRate: 10, sellingRate: 12, vatPercent: 0, expiryDate: "2029-06-30", ...extra });

describe("Nepal calendar date (UTC+05:45)", () => {
  it("rolls over at 18:15 UTC, not at UTC midnight", () => {
    expect(nepalDateString(new Date("2026-11-30T18:14:59.999Z"))).toBe("2026-11-30");
    expect(nepalDateString(new Date("2026-11-30T18:15:00.000Z"))).toBe("2026-12-01");
    expect(nepalDateString(new Date("2026-12-01T00:00:00.000Z"))).toBe("2026-12-01"); // a stored YYYY-MM-DD
    expect(nepalDateString(new Date("2026-12-31T18:15:00.000Z"))).toBe("2027-01-01"); // year boundary
  });
  it("locks on or before the lock date; NULL means no lock", () => {
    const d = (s: string) => new Date(s);
    expect(isInLockedPeriod("2026-10-31", d("2026-10-31T18:14:00Z"))).toBe(true); // 23:59 Nepal on the lock date
    expect(isInLockedPeriod("2026-10-31", d("2026-10-31T18:15:00Z"))).toBe(false); // already 1 Nov in Nepal
    expect(isInLockedPeriod("2026-10-31", d("2026-10-01T00:00:00Z"))).toBe(true);
    expect(isInLockedPeriod(null, d("2020-01-01T00:00:00Z"))).toBe(false);
  });
});

describe("VAT lock settings API", () => {
  it("any user can read it; a cashier cannot change it; NULL by default", async () => {
    await asCashier();
    const g = await call(vatLock.GET);
    expect(g.status).toBe(200);
    expect(g.body.vatLockedThrough).toBeNull();
    expect((await put({ vatLockedThrough: "2026-10-31" })).status).toBe(403);
    expect(await lockNow()).toBeNull();
  });

  it("an admin locks forward without a password; the change is audited; strict validation", async () => {
    const admin = await asAdmin();
    expect((await put({ vatLockedThrough: "2026-10-31", reason: "Filed Ashwin return" })).body).toMatchObject({ vatLockedThrough: "2026-10-31", previous: null, changed: true });
    expect(await lockNow()).toBe("2026-10-31");
    const a = await db.auditLog.findFirstOrThrow({ where: { action: "VAT_LOCK_SET" } });
    expect(a).toMatchObject({ actorUserId: admin.id, entity: "Pharmacy", reason: "Filed Ashwin return" });
    expect(a.metadata).toMatchObject({ before: { vatLockedThrough: null }, after: { vatLockedThrough: "2026-10-31" } });
    // validation
    for (const bad of [{ vatLockedThrough: "2026-13-01" }, { vatLockedThrough: "31/10/2026" }, { vatLockedThrough: "2999-01-01" }, { vatLockedThrough: "2026-02-30" }, {}, { vatLockedThrough: "2026-10-31", isAdmin: true }]) {
      expect((await put(bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(await lockNow()).toBe("2026-10-31");
  });

  it("moving the lock forward again needs no password; setting the same date is a no-op", async () => {
    await asAdmin();
    await setLock("2026-10-31");
    expect((await put({ vatLockedThrough: "2026-11-30" })).body.changed).toBe(true);
    expect((await put({ vatLockedThrough: "2026-11-30" })).body.changed).toBe(false);
    expect(await db.auditLog.count({ where: { action: "VAT_LOCK_SET" } })).toBe(1);
  });

  it("reopening or clearing needs a reason AND the admin's password; wrong password changes nothing", async () => {
    await adminWithPassword();
    await setLock("2026-11-30");
    expect((await put({ vatLockedThrough: null, password: PW })).status).toBe(400); // no reason
    expect((await put({ vatLockedThrough: null, reason: "abc", password: PW })).status).toBe(400); // too short
    expect((await put({ vatLockedThrough: null, reason: "Correct a filing error" })).status).toBe(400); // no password
    const wrong = await put({ vatLockedThrough: null, reason: "Correct a filing error", password: "wrong-password" });
    expect(wrong.status).toBe(403);
    expect(wrong.body.code).toBe("REAUTH_FAILED");
    expect(await lockNow()).toBe("2026-11-30");
    expect(await db.auditLog.count({ where: { action: "REAUTH_FAILED" } })).toBe(1);

    // moving EARLIER is a reopen too
    const earlier = await put({ vatLockedThrough: "2026-10-31", reason: "Reopen November", password: PW });
    expect(earlier.status).toBe(200);
    expect(await lockNow()).toBe("2026-10-31");
    const cleared = await put({ vatLockedThrough: null, reason: "Auditor asked for a correction", password: PW, expectedCurrent: "2026-10-31" });
    expect(cleared.body).toMatchObject({ vatLockedThrough: null, previous: "2026-10-31" });
    const reopen = await db.auditLog.findFirstOrThrow({ where: { action: "VAT_LOCK_REOPENED" } });
    expect(reopen.metadata).toMatchObject({ before: { vatLockedThrough: "2026-11-30" }, after: { vatLockedThrough: "2026-10-31" }, reauthenticated: true });
    const clear = await db.auditLog.findFirstOrThrow({ where: { action: "VAT_LOCK_CLEARED" } });
    expect(clear.reason).toBe("Auditor asked for a correction");
  });

  it("never stores or logs the password anywhere in the audit trail", async () => {
    await adminWithPassword();
    await setLock("2026-11-30");
    await put({ vatLockedThrough: null, reason: "Failing then succeeding", password: "Wrong-secret-77" });
    await put({ vatLockedThrough: null, reason: "Failing then succeeding", password: PW });
    const all = JSON.stringify(await db.auditLog.findMany());
    expect(all).not.toContain(PW);
    expect(all).not.toContain("Wrong-secret-77");
    expect(all.toLowerCase()).not.toContain("password\":");
  });

  it("repeated wrong passwords lock re-authentication (the password is no longer compared)", async () => {
    await adminWithPassword();
    await setLock("2026-11-30");
    for (let i = 0; i < 10; i++) await put({ vatLockedThrough: null, reason: "guessing attempt", password: `guess-${i}-xxxx` });
    const locked = await put({ vatLockedThrough: null, reason: "guessing attempt", password: PW }); // correct, but locked out
    expect(locked.status).toBe(429);
    expect(await lockNow()).toBe("2026-11-30");
  });

  it("an optimistic expectedCurrent that no longer matches is refused", async () => {
    await asAdmin();
    await setLock("2026-10-31");
    const r = await put({ vatLockedThrough: "2026-11-30", expectedCurrent: "2026-09-30" });
    expect(r.status).toBe(409);
    expect(await lockNow()).toBe("2026-10-31");
  });

  it("the full-profile PUT cannot change the lock (field is ignored, not mass-assigned)", async () => {
    await asAdmin();
    await setLock("2026-10-31");
    const r = await call(profile.PUT, { method: "PUT", body: { name: "Test Pharmacy", vatRate: 13, vatLockedThrough: null } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await lockNow()).toBe("2026-10-31");
    expect(JSON.stringify((await call(profile.GET)).body)).not.toContain("vatLockedThrough");
  });
});

describe("VAT lock enforcement on every purchase route", () => {
  it("new purchases: on/before the lock date refused (boundary), the day after allowed; nothing is written when refused", async () => {
    await asAdmin();
    const s = await makeSupplier();
    await setLock("2026-10-31");
    const m = await makeMedicine("LockCreate");
    const refused = await createPurchase({ supplierId: s.id, lines: [{ medicineId: m.id, quantity: 5, purchaseRate: 10 }], date: "2026-10-31" });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "VAT_PERIOD_LOCKED", vatLockedThrough: "2026-10-31" });
    expect(await createPurchase({ supplierId: s.id, lines: [{ medicineId: m.id, quantity: 5, purchaseRate: 10 }], date: "2026-10-01" })).toMatchObject({ status: 409 });
    expect(await db.purchase.count()).toBe(0);
    expect(await db.medicineBatch.count()).toBe(0);
    expect(await db.stockTransaction.count()).toBe(0);
    const ok = await createPurchase({ supplierId: s.id, lines: [{ medicineId: m.id, quantity: 5, purchaseRate: 10 }], date: "2026-11-01" });
    expect(ok.status).toBe(201);
  });

  it("a replayed idempotency key still returns the original purchase after a lock is set", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const k = key();
    const first = await createPurchase({ supplierId: s.id, total: 100, date: "2026-10-01", idempotencyKey: k });
    expect(first.status).toBe(201);
    await setLock("2026-10-31");
    const again = await createPurchase({ supplierId: s.id, total: 100, date: "2026-10-01", idempotencyKey: k });
    expect([again.status, again.body.id]).toEqual([200, first.body.id]);
  });

  it("draft finalisation is refused in a locked period and the draft stays a draft", async () => {
    await asAdmin();
    const m = await makeMedicine("LockDraft");
    const s = await makeSupplier();
    const d = await call(draftsApi.POST, { body: { data: { supplierId: s.id, purchaseDate: "2026-10-05", paymentType: "CREDIT", items: [line(m.id)] } } });
    expect(d.status).toBe(201);
    await setLock("2026-10-31");
    const f = await call(finalizeApi.POST, { params: { id: String(d.body.id) }, body: {} });
    expect(f.status).toBe(409);
    expect(f.body.code).toBe("VAT_PERIOD_LOCKED");
    expect(await db.purchase.count()).toBe(0);
    expect((await db.purchaseDraft.findUniqueOrThrow({ where: { id: d.body.id } })).status).toBe("DRAFT");
    await setLock(null);
    expect((await call(finalizeApi.POST, { params: { id: String(d.body.id) }, body: {} })).status).toBeLessThan(300);
  });

  it("add-medicine-with-stock is refused in a locked period and creates no medicine", async () => {
    await asAdmin();
    await setLock("2026-10-31");
    const r = await call(medicines.POST, {
      body: { name: "Locked New Med", batchNumber: "LK-1", quantity: 10, purchaseRate: 5, sellingRate: 8, expiryDate: "2029-06-30", purchaseDate: "2026-10-10", paymentType: "CASH", idempotencyKey: key() },
    });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("VAT_PERIOD_LOCKED");
    expect(await db.medicine.count({ where: { name: "Locked New Med" } })).toBe(0);
    expect(await db.purchase.count()).toBe(0);
  });

  it("PUT: financial edits and vendor-invoice changes are refused; text-only edits stay allowed", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const p = await createPurchase({ supplierId: s.id, total: 1000, date: "2026-10-05", invoiceNo: "V-100" });
    await setLock("2026-10-31");
    const m = await makeMedicine("LockPut");
    for (const body of [{ items: [line(m.id)] }, { purchaseDate: "2026-10-06" }, { supplierId: null }, { invoiceNo: "V-101" }]) {
      const r = await edit(p.body.id, body);
      expect(r.status, JSON.stringify(body)).toBe(409);
      expect(r.body.code).toBe("VAT_PERIOD_LOCKED");
    }
    const same = await edit(p.body.id, { invoiceNo: "V-100", notes: "Checked with supplier", creditDueDate: "2026-12-30", invoiceFileName: "scan.pdf" });
    expect(same.status, JSON.stringify(same.body)).toBe(200);
    const row = await db.purchase.findUniqueOrThrow({ where: { id: p.body.id } });
    expect([row.invoiceNo, row.notes, row.totalAmount]).toEqual(["V-100", "Checked with supplier", 1000]);
    expect(await db.purchaseItem.count({ where: { purchaseId: p.body.id } })).toBe(1);
  });

  it("PUT: an open purchase cannot be back-dated into the locked period", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const p = await createPurchase({ supplierId: s.id, total: 500, date: "2026-11-05" });
    await setLock("2026-10-31");
    const r = await edit(p.body.id, { purchaseDate: "2026-10-30" });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("VAT_PERIOD_LOCKED");
    expect((await edit(p.body.id, { purchaseDate: "2026-11-06" })).status).toBe(200);
  });

  it("void: refused in a locked period, allowed again after the period is reopened", async () => {
    await adminWithPassword();
    const s = await makeSupplier();
    const p = await createPurchase({ supplierId: s.id, total: 500, date: "2026-10-05" });
    await setLock("2026-10-31");
    const v = await call(purchaseVoid.POST, { params: { id: String(p.body.id) }, body: { reason: "entered twice" } });
    expect(v.status).toBe(409);
    expect(v.body.code).toBe("VAT_PERIOD_LOCKED");
    expect((await db.purchase.findUniqueOrThrow({ where: { id: p.body.id } })).status).toBe("COMPLETED");
    expect((await put({ vatLockedThrough: null, reason: "Reopen to void duplicate", password: PW })).status).toBe(200);
    expect((await call(purchaseVoid.POST, { params: { id: String(p.body.id) }, body: { reason: "entered twice" } })).status).toBe(200);
  });

  it("with no lock (NULL) nothing changes: back-dated purchases and edits work as in RC3", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const p = await createPurchase({ supplierId: s.id, total: 500, date: "2020-01-05", invoiceNo: "OLD-1" });
    expect(p.status).toBe(201);
    expect((await edit(p.body.id, { invoiceNo: "OLD-2" })).status).toBe(200);
    expect(await lockNow()).toBeNull();
  });
});
