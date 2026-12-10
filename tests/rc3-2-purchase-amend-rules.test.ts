// RC3.2 Phase C: the rules around an amendment — shared batches, stock safety, supplier ledger,
// cash purchases, concurrency tokens, tenancy, authorisation, VAT lock and purchase returns.
import { afterEach, describe, expect, it } from "vitest";
import { testDb as db, testPharmacy, makePharmacy } from "./db";
import { asAdmin, call, key, loginAs, makeMedicine, makeSupplier, makeUser, rebalance } from "./helpers";
import { amend, amendNow, items, makePurchase, newLine, params, preflight, preview, stockTx } from "./rc3-2-amend-helpers";
import { sessionCookie } from "./session";
import { hashPassword } from "@/lib/auth";
import { fullPermissions } from "@/lib/permissions";
import { HOUR, setTestClock } from "@/lib/clock";
import * as supplierPayments from "@/app/api/suppliers/[id]/payments/route";
import * as purchaseReturns from "@/app/api/purchase-returns/route";
import * as purchaseDetail from "@/app/api/purchases/[id]/route";

const PW = "Correct-horse-9";
const setLock = (d: string | null) => db.pharmacy.update({ where: { id: testPharmacy.id }, data: { vatLockedThrough: d ? new Date(`${d}T00:00:00.000Z`) : null } });
const adminPw = async () => {
  const u = await makeUser("ADMIN", testPharmacy.id, { passwordHash: await hashPassword(PW) });
  await loginAs(u);
  return u;
};
async function two(opts: { supplier?: boolean; paid?: number; terms?: Record<string, unknown>; date?: string } = {}) {
  const sup = opts.supplier === false ? null : await makeSupplier();
  const a = await makeMedicine("RuleA");
  const b = await makeMedicine("RuleB");
  const p = await makePurchase({
    supplierId: sup?.id, paid: opts.paid, terms: opts.terms, date: opts.date, invoiceNo: opts.supplier === false ? undefined : `V-${Math.random().toString(36).slice(2, 7)}`,
    lines: [
      { medicineId: a.id, batchNumber: `RA-${a.id}`, quantity: 10, purchaseRate: 10 },
      { medicineId: b.id, batchNumber: `RB-${b.id}`, quantity: 5, purchaseRate: 20 },
    ],
  });
  return { sup, a, b, p };
}
const batchOf = (medicineId: number) => db.medicineBatch.findFirstOrThrow({ where: { medicineId } });
const snapshot = async (purchaseId: number) => ({
  purchase: await db.purchase.findUniqueOrThrow({ where: { id: purchaseId } }),
  items: await items(purchaseId),
  batches: await db.medicineBatch.findMany({ orderBy: { id: "asc" } }),
  stock: await db.stockTransaction.count(),
  amended: await db.auditLog.count({ where: { action: "PURCHASE_AMENDED" } }),
});
const expectUnchanged = async (purchaseId: number, before: Awaited<ReturnType<typeof snapshot>>) => {
  const now = await snapshot(purchaseId);
  expect(now.purchase).toEqual(before.purchase);
  expect(now.items).toEqual(before.items);
  expect(now.batches).toEqual(before.batches);
  expect([now.stock, now.amended]).toEqual([before.stock, before.amended]);
};

afterEach(() => setTestClock(null));

describe("shared batches", () => {
  it("a new line merging into an existing batch only adds quantity; batch rates stay; the difference is reported", async () => {
    await asAdmin();
    const { a, p } = await two();
    const { line } = await newLine("unused");
    const merge = { medicineId: a.id, batchNumber: `RA-${a.id}`, quantity: 4, freeQuantity: 0, purchaseRate: 12, sellingRate: 15, expiryDate: "2028-12-31", vatPercent: 0 };
    void line;
    const { prev, res } = await amendNow(p.id, { add: [merge] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const decisions = prev.body.plan.lines.added[0].batch.decisions;
    expect(decisions.find((d: { field: string }) => d.field === "purchaseRate")).toMatchObject({ action: "KEPT_EXISTING", batchValue: 10, lineValue: 12 });
    expect(prev.body.plan.warnings.join(" ")).toMatch(/stays 10/);
    const batch = await batchOf(a.id);
    expect([batch.quantity, batch.purchaseRate, batch.sellingRate]).toEqual([14, 10, 12.5]);
    const rows = await items(p.id);
    expect(rows).toHaveLength(3);
    expect(rows[2]).toMatchObject({ batchId: batch.id, purchaseRate: 12, sellingRate: 15, quantity: 4 });
  });

  it("rejects an expiry mismatch with the existing batch and changes nothing", async () => {
    await asAdmin();
    const { a, p } = await two();
    const before = await snapshot(p.id);
    const r = await preview(p.id, { add: [{ medicineId: a.id, batchNumber: `RA-${a.id}`, quantity: 1, purchaseRate: 10, expiryDate: "2029-01-31" }] });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("BATCH_EXPIRY_MISMATCH");
    expect((await amendNow(p.id, { add: [{ medicineId: a.id, batchNumber: `RA-${a.id}`, quantity: 1, purchaseRate: 10, expiryDate: "2029-01-31" }] })).res.status).toBe(409);
    await expectUnchanged(p.id, before);
  });

  it("two new lines for the same new batch share one created batch", async () => {
    await asAdmin();
    const { p } = await two();
    const m = await makeMedicine("SameNew");
    const l = { medicineId: m.id, batchNumber: "SN-1", quantity: 3, purchaseRate: 10, expiryDate: "2029-03-31" };
    const { res } = await amendNow(p.id, { add: [l, { ...l, quantity: 2 }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const batches = await db.medicineBatch.findMany({ where: { medicineId: m.id } });
    expect(batches).toHaveLength(1);
    expect(batches[0].quantity).toBe(5);
  });

  it("editing a rate on a batch shared with another purchase keeps the batch value", async () => {
    await asAdmin();
    const { a, p } = await two();
    const other = await makeSupplier();
    await makePurchase({ supplierId: other.id, lines: [{ medicineId: a.id, batchNumber: `RA-${a.id}`, quantity: 5, purchaseRate: 15, expiryDate: "2028-12-31" }] });
    const [ia] = await items(p.id);
    const { prev, res } = await amendNow(p.id, { edit: [{ purchaseItemId: ia.id, purchaseRate: 11 }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(prev.body.plan.lines.edited[0].batch.decisions.find((d: { field: string }) => d.field === "purchaseRate")).toMatchObject({ action: "KEPT_EXISTING" });
    expect((await batchOf(a.id)).purchaseRate).toBe(15); // the later purchase's value is untouched
    expect((await items(p.id))[0].purchaseRate).toBe(11); // this invoice line records its own rate
  });

  it("compare-and-swap: a batch price changed after the purchase is not overwritten", async () => {
    await asAdmin();
    const { b, p } = await two();
    await db.medicineBatch.updateMany({ where: { medicineId: b.id }, data: { sellingRate: 99 } }); // manual price change
    const ib = (await items(p.id))[1];
    const { prev, res } = await amendNow(p.id, { edit: [{ purchaseItemId: ib.id, sellingRate: 30 }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(prev.body.plan.lines.edited[0].batch.decisions.find((d: { field: string }) => d.field === "sellingRate")).toMatchObject({ action: "KEPT_EXISTING", batchValue: 99 });
    expect((await batchOf(b.id)).sellingRate).toBe(99);
    expect((await items(p.id))[1].sellingRate).toBe(30);
  });

  it("expiry of a shared batch cannot be changed from an amendment; a sole batch can", async () => {
    await asAdmin();
    const { a, b, p } = await two();
    const other = await makeSupplier();
    await makePurchase({ supplierId: other.id, lines: [{ medicineId: a.id, batchNumber: `RA-${a.id}`, quantity: 5, purchaseRate: 10, expiryDate: "2028-12-31" }] });
    const [ia, ib] = await items(p.id);
    const shared = await preview(p.id, { edit: [{ purchaseItemId: ia.id, expiryDate: "2030-01-31" }] });
    expect([shared.status, shared.body.code]).toEqual([409, "BATCH_SHARED_EXPIRY"]);
    const { res } = await amendNow(p.id, { edit: [{ purchaseItemId: ib.id, expiryDate: "2030-01-31" }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await batchOf(b.id)).expiryDate.toISOString().slice(0, 10)).toBe("2030-01-31");
  });
});

describe("stock safety", () => {
  it("never takes back stock that was already sold: remove / reduce fail, a smaller reduction works", async () => {
    await asAdmin();
    const { a, p } = await two();
    await db.medicineBatch.updateMany({ where: { medicineId: a.id }, data: { quantity: 3 } }); // 7 of 10 sold
    const [ia] = await items(p.id);
    const before = await snapshot(p.id);
    const rm = await amendNow(p.id, { remove: [ia.id] });
    expect([rm.prev.status, rm.prev.body.code]).toEqual([409, "STOCK_ALREADY_USED"]);
    const red = await amendNow(p.id, { edit: [{ purchaseItemId: ia.id, quantity: 6 }] });
    expect([red.prev.status, red.prev.body.code]).toEqual([409, "STOCK_ALREADY_USED"]);
    await expectUnchanged(p.id, before);
    const ok = await amendNow(p.id, { edit: [{ purchaseItemId: ia.id, quantity: 8 }] });
    expect(ok.res.status, JSON.stringify(ok.res.body)).toBe(200);
    expect((await batchOf(a.id)).quantity).toBe(1);
    const t = (await stockTx(p.id)).filter((x) => x.reference?.includes("amended"));
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ type: "ADJUSTMENT", quantity: -2, quantityOut: 2, balanceAfter: 1 });
  });

  it("stock sold between preview and confirm is caught under the lock (nothing changes)", async () => {
    await asAdmin();
    const { a, p } = await two();
    const [ia] = await items(p.id);
    const pre = await preflight(p.id);
    const prev = await call(amend.POST, { ...params(p.id), body: { dryRun: true, revision: pre.body.revision, remove: [ia.id] } });
    expect(prev.status).toBe(200);
    await db.medicineBatch.updateMany({ where: { medicineId: a.id }, data: { quantity: 2 } }); // sold in the meantime
    const before = await snapshot(p.id);
    const res = await call(amend.POST, { ...params(p.id), body: { dryRun: false, revision: pre.body.revision, impactToken: prev.body.impactToken, reason: "Remove duplicate line", idempotencyKey: key(), remove: [ia.id] } });
    expect(res.status).toBe(409);
    expect(["STALE_REVISION", "STOCK_ALREADY_USED"]).toContain(res.body.code);
    await expectUnchanged(p.id, before);
  });

  it("a failure half-way through the writes rolls everything back", async () => {
    await asAdmin();
    const { p } = await two();
    const n = await newLine("Rollback", { quantity: 9 });
    const before = await snapshot(p.id);
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION pms_test_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'pms test: stock write refused'; END; $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(`CREATE TRIGGER pms_test_fail_trg BEFORE INSERT ON "StockTransaction" FOR EACH ROW WHEN (NEW."reference" LIKE '%amended%') EXECUTE FUNCTION pms_test_fail()`);
    try {
      const pre = await preflight(p.id);
      const prev = await call(amend.POST, { ...params(p.id), body: { dryRun: true, revision: pre.body.revision, add: [n.line] } });
      const res = await call(amend.POST, { ...params(p.id), body: { dryRun: false, revision: pre.body.revision, impactToken: prev.body.impactToken, reason: "Forced failure test", idempotencyKey: key(), add: [n.line] } });
      expect(res.status).toBeGreaterThanOrEqual(400);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS pms_test_fail_trg ON "StockTransaction"`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS pms_test_fail()`);
    }
    await expectUnchanged(p.id, before);
    expect(await db.medicineBatch.count({ where: { medicineId: n.m.id } })).toBe(0); // the created batch rolled back too
  });
});

describe("supplier ledger", () => {
  it("increase on a credit purchase: due grows, payments and allocations are untouched, ledger reconciles", async () => {
    await asAdmin();
    const { sup, p } = await two({ paid: 100 }); // 100 paid up-front of 200
    const allocBefore = await db.supplierPaymentAllocation.findMany({ orderBy: { id: "asc" } });
    const payBefore = await db.supplierPayment.findMany({ orderBy: { id: "asc" } });
    const n = await newLine("Ledger1", { quantity: 6, purchaseRate: 20 }); // +120
    const { res } = await amendNow(p.id, { add: [n.line] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const purchase = await db.purchase.findUniqueOrThrow({ where: { id: p.id } });
    expect([purchase.totalAmount, purchase.paidAmount]).toEqual([320, 100]);
    expect((await db.supplier.findUniqueOrThrow({ where: { id: sup!.id } })).dueAmount).toBe(220);
    expect(await db.supplierPaymentAllocation.findMany({ orderBy: { id: "asc" } })).toEqual(allocBefore);
    expect(await db.supplierPayment.findMany({ orderBy: { id: "asc" } })).toEqual(payBefore);
    const caches = [(await db.supplier.findUniqueOrThrow({ where: { id: sup!.id } })).dueAmount, (await db.purchase.findUniqueOrThrow({ where: { id: p.id } })).paidAmount];
    await rebalance(sup!.id); // a from-scratch recompute must agree with what the amendment left
    expect([(await db.supplier.findUniqueOrThrow({ where: { id: sup!.id } })).dueAmount, (await db.purchase.findUniqueOrThrow({ where: { id: p.id } })).paidAmount]).toEqual(caches);
  });

  it("rejects a decrease below what is already paid against the invoice", async () => {
    await asAdmin();
    const { p } = await two({ paid: 100 });
    const [ia, ib] = await items(p.id);
    const before = await snapshot(p.id);
    const r = await preview(p.id, { edit: [{ purchaseItemId: ia.id, quantity: 4 }], remove: [ib.id] }); // total 40 < 100 paid
    expect([r.status, r.body.code]).toEqual([409, "TOTAL_BELOW_PAID"]);
    const ok = await amendNow(p.id, { remove: [ib.id] }); // total 100 == paid
    expect(ok.res.status, JSON.stringify(ok.res.body)).toBe(200);
    expect((await db.purchase.findUniqueOrThrow({ where: { id: p.id } })).totalAmount).toBe(100);
    void before;
  });

  it("SUPPLIER_ADVANCE_WOULD_APPLY: an increase that would consume an unapplied advance is refused, and an acknowledgement cannot override it", async () => {
    await asAdmin();
    const { sup, p } = await two({ paid: 200 }); // fully paid, then an advance on top
    const adv = await call(supplierPayments.POST, { params: { id: String(sup!.id) }, body: { amount: 500, paidDate: "2026-10-05", method: "CASH", idempotencyKey: key() } });
    expect(adv.status, JSON.stringify(adv.body)).toBeLessThan(300);
    const before = await snapshot(p.id);
    const allocBefore = await db.supplierPaymentAllocation.findMany({ orderBy: { id: "asc" } });
    const n = await newLine("Advance1", { quantity: 6, purchaseRate: 20 });
    const pre = await preflight(p.id);
    expect(pre.body.supplierAdvance).toMatchObject({ unappliedCredit: 500, canIncreaseTotal: false });
    const r = await preview(p.id, { add: [n.line] });
    expect([r.status, r.body.code]).toEqual([409, "SUPPLIER_ADVANCE_WOULD_APPLY"]);
    const forced = await call(amend.POST, { ...params(p.id), body: { dryRun: false, revision: pre.body.revision, impactToken: "i1:" + "0".repeat(64), reason: "Try to force it", idempotencyKey: key(), add: [n.line], acknowledgements: ["LINE_VALUES_CHANGED"] } });
    expect([forced.status, forced.body.code]).toEqual([409, "SUPPLIER_ADVANCE_WOULD_APPLY"]);
    await expectUnchanged(p.id, before);
    expect(await db.supplierPaymentAllocation.findMany({ orderBy: { id: "asc" } })).toEqual(allocBefore);
  });

  it("payments applied after the purchase (foreign allocations) block the amendment", async () => {
    await asAdmin();
    const { sup, p } = await two();
    await call(supplierPayments.POST, { params: { id: String(sup!.id) }, body: { amount: 50, paidDate: "2026-10-05", method: "CASH", idempotencyKey: key() } });
    const pre = await preflight(p.id);
    expect(pre.body.eligible).toBe(false);
    expect(pre.body.blockers.map((b: { code: string }) => b.code)).toContain("FOREIGN_ALLOCATIONS");
    const n = await newLine("Foreign1");
    expect((await preview(p.id, { add: [n.line] })).body.code).toBe("FOREIGN_ALLOCATIONS");
  });
});

describe("cash (supplier-less) purchases", () => {
  const cashBase = async () => {
    await adminPw();
    return two({ supplier: false, paid: 200 });
  };
  it("needs the exact cash difference and the admin's password; records both outcomes in the audit", async () => {
    const { p } = await cashBase();
    const n = await newLine("Cash1", { quantity: 5, purchaseRate: 20 }); // +100
    const pre = await preflight(p.id);
    expect(pre.body).toMatchObject({ requiresCashConfirmation: true, requiresPassword: true });
    const prev = await preview(p.id, { add: [n.line] });
    expect(prev.body.plan.cash).toMatchObject({ required: true, expectedDifference: 100, direction: "ADDITIONAL_CASH_PAID" });
    const body = (cash?: unknown) => ({ dryRun: false, revision: pre.body.revision, impactToken: prev.body.impactToken, reason: "Missed an item on the bill", idempotencyKey: key(), add: [n.line], cash });
    const before = await snapshot(p.id);

    expect((await call(amend.POST, { ...params(p.id), body: body() })).body.code).toBe("CASH_CONFIRMATION_REQUIRED");
    const wrongPw = await call(amend.POST, { ...params(p.id), body: body({ confirmedDifference: 100, password: "nope-nope-1" }) });
    expect([wrongPw.status, wrongPw.body.code]).toEqual([403, "REAUTH_FAILED"]);
    const wrongAmt = await call(amend.POST, { ...params(p.id), body: body({ confirmedDifference: 90, password: PW }) });
    expect([wrongAmt.status, wrongAmt.body.code]).toEqual([409, "CASH_DIFFERENCE_MISMATCH"]);
    const wrongSign = await call(amend.POST, { ...params(p.id), body: body({ confirmedDifference: -100, password: PW }) });
    expect(wrongSign.body.code).toBe("CASH_DIFFERENCE_MISMATCH");
    await expectUnchanged(p.id, before);

    const ok = await call(amend.POST, { ...params(p.id), body: body({ confirmedDifference: 100, password: PW }) });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const row = await db.purchase.findUniqueOrThrow({ where: { id: p.id } });
    expect([row.totalAmount, row.paidAmount]).toEqual([300, 300]); // stays fully paid
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "PURCHASE_AMENDED" } });
    expect((log.metadata as any).cash).toMatchObject({ expectedDifference: 100, confirmedDifference: 100, direction: "ADDITIONAL_CASH_PAID", reauthenticated: true });
    const everything = JSON.stringify(await db.auditLog.findMany());
    expect(everything).not.toContain(PW);
    expect(everything).not.toContain("nope-nope-1");
  });

  it("a decrease needs a negative (refund) confirmation", async () => {
    const { p } = await cashBase();
    const ib = (await items(p.id))[1];
    const pre = await preflight(p.id);
    const prev = await preview(p.id, { remove: [ib.id] });
    expect(prev.body.plan.cash).toMatchObject({ expectedDifference: -100, direction: "CASH_REFUNDED" });
    const send = (d: number) => call(amend.POST, { ...params(p.id), body: { dryRun: false, revision: pre.body.revision, impactToken: prev.body.impactToken, reason: "Item was never delivered", idempotencyKey: key(), remove: [ib.id], cash: { confirmedDifference: d, password: PW } } });
    expect((await send(100)).body.code).toBe("CASH_DIFFERENCE_MISMATCH");
    const ok = await send(-100);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const row = await db.purchase.findUniqueOrThrow({ where: { id: p.id } });
    expect([row.totalAmount, row.paidAmount]).toEqual([100, 100]);
    expect(((await db.auditLog.findFirstOrThrow({ where: { action: "PURCHASE_AMENDED" } })).metadata as any).cash).toMatchObject({ confirmedDifference: -100, direction: "CASH_REFUNDED" });
  });

  it("supplier purchases refuse a cash block", async () => {
    await asAdmin();
    const { p } = await two();
    const n = await newLine("NoCash");
    const { pre, prev } = await amendNow(p.id, { add: [n.line] });
    const r = await call(amend.POST, { ...params(p.id), body: { dryRun: false, revision: pre.body.revision, impactToken: prev.body.impactToken, reason: "Cash on a credit purchase", idempotencyKey: key(), add: [n.line], cash: { confirmedDifference: 100, password: PW } } });
    expect([r.status, r.body.code]).toEqual([400, "CASH_NOT_APPLICABLE"]);
  });
});

describe("revision, impact token and duplicate submission", () => {
  it("a stale revision is refused after another amendment", async () => {
    await asAdmin();
    const { p } = await two();
    const staleRev = (await preflight(p.id)).body.revision;
    const n1 = await newLine("Stale1");
    expect((await amendNow(p.id, { add: [n1.line] })).res.status).toBe(200);
    const n2 = await newLine("Stale2");
    const r = await preview(p.id, { add: [n2.line] }, staleRev);
    expect([r.status, r.body.code]).toEqual([409, "STALE_REVISION"]);
  });

  it("an altered request does not match the previewed impact token", async () => {
    await asAdmin();
    const { p } = await two();
    const pre = await preflight(p.id);
    const n = await newLine("Altered", { quantity: 5 });
    const prev = await preview(p.id, { add: [n.line] });
    const before = await snapshot(p.id);
    const tampered = { ...n.line, quantity: 500 };
    const r = await call(amend.POST, { ...params(p.id), body: { dryRun: false, revision: pre.body.revision, impactToken: prev.body.impactToken, reason: "Tampered quantity", idempotencyKey: key(), add: [tampered] } });
    expect([r.status, r.body.code]).toEqual([409, "IMPACT_CHANGED"]);
    await expectUnchanged(p.id, before);
    const missing = await call(amend.POST, { ...params(p.id), body: { dryRun: false, revision: pre.body.revision, reason: "No token", idempotencyKey: key(), add: [n.line] } });
    expect(missing.status).toBe(400);
  });

  it("the same idempotency key twice applies once; the second answer is a replay", async () => {
    await asAdmin();
    const { p } = await two();
    const n = await newLine("Dup1", { quantity: 7 });
    const pre = await preflight(p.id);
    const prev = await preview(p.id, { add: [n.line] });
    const send = () => call(amend.POST, { ...params(p.id), body: { dryRun: false, revision: pre.body.revision, impactToken: prev.body.impactToken, reason: "Double click test", idempotencyKey: "dup-key-0001", add: [n.line] } });
    const first = await send();
    const second = await send();
    expect([first.status, first.body.replayed, second.status, second.body.replayed]).toEqual([200, false, 200, true]);
    expect((await batchOf(n.m.id)).quantity).toBe(7);
    expect(await db.auditLog.count({ where: { action: "PURCHASE_AMENDED" } })).toBe(1);
    expect((await stockTx(p.id)).filter((t) => t.reference?.includes("amended"))).toHaveLength(1);
  });

  it("simultaneous identical submissions apply exactly once", async () => {
    await asAdmin();
    const { p } = await two();
    const n = await newLine("Dup2", { quantity: 4 });
    const pre = await preflight(p.id);
    const prev = await preview(p.id, { add: [n.line] });
    const body = { dryRun: false, revision: pre.body.revision, impactToken: prev.body.impactToken, reason: "Parallel double submit", idempotencyKey: "dup-key-0002", add: [n.line] };
    const rs = await Promise.all([call(amend.POST, { ...params(p.id), body }), call(amend.POST, { ...params(p.id), body }), call(amend.POST, { ...params(p.id), body })]);
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(rs.filter((r) => r.body.replayed === false)).toHaveLength(1);
    expect((await batchOf(n.m.id)).quantity).toBe(4);
    expect(await items(p.id)).toHaveLength(3);
    expect(await db.auditLog.count({ where: { action: "PURCHASE_AMENDED" } })).toBe(1);
  });

  it("two different amendments from the same revision: one wins, the other is told to reload", async () => {
    await asAdmin();
    const { p } = await two();
    const pre = await preflight(p.id);
    const n1 = await newLine("Race1", { quantity: 3 });
    const n2 = await newLine("Race2", { quantity: 4 });
    const t1 = (await call(amend.POST, { ...params(p.id), body: { dryRun: true, revision: pre.body.revision, add: [n1.line] } })).body.impactToken;
    const t2 = (await call(amend.POST, { ...params(p.id), body: { dryRun: true, revision: pre.body.revision, add: [n2.line] } })).body.impactToken;
    const go = (n: typeof n1, t: string) => call(amend.POST, { ...params(p.id), body: { dryRun: false, revision: pre.body.revision, impactToken: t, reason: "Racing amendment", idempotencyKey: key(), add: [n.line] } });
    const rs = await Promise.all([go(n1, t1), go(n2, t2)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(rs.find((r) => r.status === 409)!.body.code).toBe("STALE_REVISION");
    expect(await items(p.id)).toHaveLength(3);
  });

  it("two purchases taking back the same shared stock at once can never push the batch negative", async () => {
    await asAdmin();
    const m = await makeMedicine("RaceStock");
    const s1 = await makeSupplier();
    const s2 = await makeSupplier();
    const keep = { medicineId: (await makeMedicine("RaceKeep")).id, batchNumber: "KEEP-1", quantity: 1, purchaseRate: 1 };
    const l = { medicineId: m.id, batchNumber: "SHARED-RS", quantity: 10, purchaseRate: 10, expiryDate: "2028-12-31" };
    const p1 = await makePurchase({ supplierId: s1.id, lines: [l, keep] });
    const p2 = await makePurchase({ supplierId: s2.id, lines: [l, { ...keep, batchNumber: "KEEP-2" }] });
    await db.medicineBatch.updateMany({ where: { medicineId: m.id }, data: { quantity: 12 } }); // 8 sold of 20
    const prep = async (pid: number) => {
      const pre = await preflight(pid);
      const it = (await items(pid))[0];
      const prev = await call(amend.POST, { ...params(pid), body: { dryRun: true, revision: pre.body.revision, remove: [it.id] } });
      return { pid, pre, prev, it };
    };
    const [a, b] = [await prep(p1.id), await prep(p2.id)];
    const go = (x: typeof a) => call(amend.POST, { ...params(x.pid), body: { dryRun: false, revision: x.pre.body.revision, impactToken: x.prev.body.impactToken, reason: "Remove shared line", idempotencyKey: key(), remove: [x.it.id] } });
    const rs = await Promise.all([go(a), go(b)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await batchOf(m.id)).quantity).toBe(2);
  });
});

describe("tenant isolation and authorisation", () => {
  it("another pharmacy's purchase, medicine and lines are invisible", async () => {
    const pb = await makePharmacy("PB");
    const adminB = await makeUser("ADMIN", pb.id);
    await loginAs(adminB);
    const supB = await makeSupplier({ pharmacyId: pb.id });
    const medB = await makeMedicine("OtherPharmacy", pb.id);
    const pB = await makePurchase({ supplierId: supB.id, lines: [{ medicineId: medB.id, batchNumber: "PB-1", quantity: 5, purchaseRate: 10 }] });
    const itemB = (await items(pB.id))[0];
    await asAdmin();
    const { p } = await two();
    const n = await newLine("Mine");
    expect((await preflight(pB.id)).status).toBe(404);
    expect((await call(amend.POST, { ...params(pB.id), body: { dryRun: true, revision: "r1:" + "0".repeat(64), add: [n.line] } })).status).toBe(404);
    const foreignMed = await preview(p.id, { add: [{ ...n.line, medicineId: medB.id }] });
    expect([foreignMed.status, foreignMed.body.code]).toEqual([400, "MEDICINE_NOT_FOUND"]);
    const foreignLine = await preview(p.id, { edit: [{ purchaseItemId: itemB.id, quantity: 9 }] });
    expect([foreignLine.status, foreignLine.body.code]).toEqual([400, "UNKNOWN_LINE"]);
    const foreignMove = await preview(p.id, { edit: [{ purchaseItemId: (await items(p.id))[0].id, medicineId: medB.id }] });
    expect([foreignMove.status, foreignMove.body.code]).toEqual([400, "MEDICINE_NOT_FOUND"]);
    expect((await db.medicineBatch.findFirstOrThrow({ where: { medicineId: medB.id } })).quantity).toBe(5);
  });

  it("cashiers (even with every permission), signed-out callers and other roles are refused", async () => {
    await asAdmin();
    const { p } = await two();
    const n = await newLine("Authz");
    const cashier = await makeUser("CASHIER", testPharmacy.id, { permissions: fullPermissions() });
    await loginAs(cashier);
    const g = await preflight(p.id);
    const post = await call(amend.POST, { ...params(p.id), body: { dryRun: true, revision: "r1:" + "0".repeat(64), add: [n.line] } });
    expect([g.status, post.status]).toEqual([403, 403]);
    sessionCookie.token = null;
    expect((await preflight(p.id)).status).toBe(401);
    expect((await call(amend.POST, { ...params(p.id), body: { dryRun: true, revision: "r1:" + "0".repeat(64), add: [n.line] } })).status).toBe(401);
  });

  it("an expired subscription can read the preflight but cannot preview or amend", async () => {
    await makeUser("SUPER_ADMIN"); // enforcement is on only while a Super Admin exists
    await asAdmin();
    const { p } = await two();
    const n = await newLine("Expired");
    const pre = await preflight(p.id);
    const before = await snapshot(p.id);
    const sub = await db.subscription.findUniqueOrThrow({ where: { pharmacyId: testPharmacy.id } });
    setTestClock(new Date(sub.trialEndsAt.getTime() + HOUR));
    const reference = await call(purchaseDetail.PUT, { method: "PUT", params: { id: String(p.id) }, body: { notes: "blocked" } }); // an ordinary write
    expect(reference.status).toBeGreaterThanOrEqual(400);
    expect((await preflight(p.id)).status).toBe(200); // reads stay allowed
    const body = { revision: pre.body.revision, add: [n.line] };
    const dry = await call(amend.POST, { ...params(p.id), body: { dryRun: true, ...body } });
    const real = await call(amend.POST, { ...params(p.id), body: { dryRun: false, impactToken: "i1:" + "0".repeat(64), reason: "Expired subscription", idempotencyKey: key(), ...body } });
    expect([dry.status, real.status]).toEqual([reference.status, reference.status]);
    setTestClock(null);
    await expectUnchanged(p.id, before);
  });
});

describe("VAT period lock", () => {
  it("blocks preflight, preview and execute for a purchase in a locked period (Nepal date boundary)", async () => {
    await asAdmin();
    const { p } = await two({ date: "2026-10-31" });
    const n = await newLine("Lock1");
    await setLock("2026-10-30"); // the day before: open
    expect((await preflight(p.id)).body.eligible).toBe(true);
    await setLock("2026-10-31"); // on the date: locked
    const pre = await preflight(p.id);
    expect(pre.body.eligible).toBe(false);
    expect(pre.body.vatLock).toMatchObject({ locked: true, vatLockedThrough: "2026-10-31", purchaseNepalDate: "2026-10-31" });
    const prev = await preview(p.id, { add: [n.line] }, pre.body.revision);
    expect([prev.status, prev.body.code]).toEqual([409, "VAT_PERIOD_LOCKED"]);
  });

  it("is re-checked inside the transaction: locking after the preview stops the execute", async () => {
    await asAdmin();
    const { p } = await two({ date: "2026-10-05" });
    const n = await newLine("Lock2");
    const pre = await preflight(p.id);
    const prev = await preview(p.id, { add: [n.line] });
    expect(prev.status).toBe(200);
    await setLock("2026-10-31");
    const before = await snapshot(p.id);
    const r = await call(amend.POST, { ...params(p.id), body: { dryRun: false, revision: pre.body.revision, impactToken: prev.body.impactToken, reason: "Locked in between", idempotencyKey: key(), add: [n.line] } });
    expect([r.status, r.body.code]).toEqual([409, "VAT_PERIOD_LOCKED"]);
    await expectUnchanged(p.id, before);
  });

  it("records the VAT lock state in the audit event", async () => {
    await asAdmin();
    const { p } = await two({ date: "2026-11-05" });
    await setLock("2026-10-31");
    const n = await newLine("Lock3");
    expect((await amendNow(p.id, { add: [n.line] })).res.status).toBe(200);
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "PURCHASE_AMENDED" } });
    expect((log.metadata as any).vatLock).toEqual({ vatLockedThrough: "2026-10-31", purchaseNepalDate: "2026-11-05", lockedPeriod: false });
  });
});

describe("purchase returns", () => {
  it("a purchase with a return cannot be amended", async () => {
    await asAdmin();
    const { a, p } = await two();
    const batch = await batchOf(a.id);
    const ret = await call(purchaseReturns.POST, { body: { purchaseId: p.id, reason: "Damaged", items: [{ medicineId: a.id, batchId: batch.id, quantity: 1 }] } });
    expect(ret.status, JSON.stringify(ret.body)).toBeLessThan(300);
    const pre = await preflight(p.id);
    expect(pre.body.eligible).toBe(false);
    expect(pre.body.blockers.map((b: { code: string }) => b.code)).toContain("PURCHASE_HAS_RETURNS");
    const n = await newLine("Ret1");
    expect((await preview(p.id, { add: [n.line] })).body.code).toBe("PURCHASE_HAS_RETURNS");
  });

  it("FINDING (documented, not changed): the purchase-return route does not check the VAT lock", async () => {
    await asAdmin();
    const { a, p } = await two({ date: "2026-10-05" });
    await setLock("2026-10-31");
    const batch = await batchOf(a.id);
    const ret = await call(purchaseReturns.POST, { body: { purchaseId: p.id, reason: "Expired on delivery", items: [{ medicineId: a.id, batchId: batch.id, quantity: 1 }] } });
    expect(ret.status).toBeLessThan(300); // today a return against a locked-period invoice is accepted
    expect((await db.purchase.findUniqueOrThrow({ where: { id: p.id } })).returnedAmount).toBeGreaterThan(0);
  });
});

describe("invoice recalculation", () => {
  it("equals a purchase entered from scratch with the same lines and terms (discount, VAT, landed cost, rounding)", async () => {
    await asAdmin();
    const terms = { discountAmount: 20, landedCharges: 30, roundOff: true };
    const mk = async () => {
      const sup = await makeSupplier();
      const a = await makeMedicine("EqA");
      const b = await makeMedicine("EqB");
      const c = await makeMedicine("EqC");
      return { sup, a, b, c };
    };
    const x = await mk();
    const lineA = { batchNumber: "EQ-A", quantity: 10, purchaseRate: 10, vatPercent: 13 };
    const lineB = { batchNumber: "EQ-B", quantity: 5, purchaseRate: 20, vatPercent: 13 };
    const lineC = { batchNumber: "EQ-C", quantity: 7, freeQuantity: 1, purchaseRate: 14.5, vatPercent: 13 };
    const p = await makePurchase({ supplierId: x.sup.id, terms, lines: [{ medicineId: x.a.id, ...lineA }, { medicineId: x.b.id, ...lineB }] });
    const { prev, res } = await amendNow(p.id, { add: [{ medicineId: x.c.id, expiryDate: "2028-12-31", sellingRate: 18, ...lineC }] });
    expect(prev.body.plan.requiredAcknowledgements).toEqual(["LINE_VALUES_CHANGED"]);
    expect([res.status, res.body.code]).toEqual([409, "ACKNOWLEDGEMENT_REQUIRED"]); // redistribution must be acknowledged
    expect(prev.body.plan.lines.valueChanges.length).toBeGreaterThan(0);

    const pre = await preflight(p.id);
    const prev2 = await preview(p.id, { add: [{ medicineId: x.c.id, expiryDate: "2028-12-31", sellingRate: 18, ...lineC }] });
    const ok = await call(amend.POST, { ...params(p.id), body: { dryRun: false, revision: pre.body.revision, impactToken: prev2.body.impactToken, reason: "Third item missed", idempotencyKey: key(), acknowledgements: ["LINE_VALUES_CHANGED"], add: [{ medicineId: x.c.id, expiryDate: "2028-12-31", sellingRate: 18, ...lineC }] } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);

    const y = await mk();
    const fresh = await makePurchase({ supplierId: y.sup.id, terms, lines: [{ medicineId: y.a.id, ...lineA, batchNumber: "EQ2-A" }, { medicineId: y.b.id, ...lineB, batchNumber: "EQ2-B" }, { medicineId: y.c.id, sellingRate: 18, ...lineC, batchNumber: "EQ2-C" }] });
    const pick = (r: any) => ({ subtotal: r.subtotal, discountAmount: r.discountAmount, invoiceDiscount: r.invoiceDiscount, vatAmount: r.vatAmount, landedCharges: r.landedCharges, roundingAmount: r.roundingAmount, totalAmount: r.totalAmount });
    expect(pick(await db.purchase.findUniqueOrThrow({ where: { id: p.id } }))).toEqual(pick(await db.purchase.findUniqueOrThrow({ where: { id: fresh.id } })));
    const lineVals = (rows: Awaited<ReturnType<typeof items>>) => rows.map((r) => [r.discount, r.vat, r.amount, r.landedUnitCost]);
    expect(lineVals(await items(p.id))).toEqual(lineVals(await items(fresh.id)));
    // sole-owner batches follow the recalculated landed cost (compare-and-swap)
    for (const r of await items(p.id)) expect(r.batch.landedCost).toBe(r.landedUnitCost);
    // the sum of the lines plus rounding is the total
    const rows = await items(p.id);
    const hdr = await db.purchase.findUniqueOrThrow({ where: { id: p.id } });
    expect(Math.round(rows.reduce((s, r) => s + r.amount, 0) * 100) + Math.round(hdr.roundingAmount * 100)).toBe(Math.round(hdr.totalAmount * 100));
  });
});

describe("audit event", () => {
  it("is complete: reason, before/after header and lines, stock movements, batch decisions, payments, supplier balance, VAT lock", async () => {
    await asAdmin();
    const { sup, a, p } = await two({ paid: 50 });
    const [ia, ib] = await items(p.id);
    const n = await newLine("Audit1", { quantity: 2, purchaseRate: 10 });
    const { res } = await amendNow(p.id, { add: [n.line], edit: [{ purchaseItemId: ia.id, quantity: 11 }], remove: [ib.id] }, { reason: "Corrections after supplier statement" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "PURCHASE_AMENDED" } });
    expect(log).toMatchObject({ category: "BUSINESS", entity: "Purchase", entityId: String(p.id), reason: "Corrections after supplier statement", actorRole: "PHARMACY_ADMIN" });
    const m = log.metadata as any;
    expect(m.revisionBefore).toMatch(/^r1:/);
    expect(m.revisionAfter).toMatch(/^r1:/);
    expect(m.revisionAfter).not.toBe(m.revisionBefore);
    expect(m.invoice.header.before.totalAmount).toBe(200);
    expect(m.invoice.header.after.totalAmount).toBe(130); // 110 + 20
    expect(m.invoice.supplierId).toBe(sup!.id);
    expect([m.lines.added.length, m.lines.edited.length, m.lines.removed.length]).toEqual([1, 1, 1]);
    expect(m.lines.edited[0].changes.quantity).toEqual({ from: 10, to: 11 });
    expect(m.lines.removed[0].purchaseItemId).toBe(ib.id);
    expect(m.stock.movements.map((x: any) => `${x.type}:${x.quantity}`).sort()).toEqual(["ADJUSTMENT:-5", "PURCHASE:1", "PURCHASE:2"]);
    expect(Array.isArray(m.batchDecisions)).toBe(true);
    expect(m.payments).toMatchObject({ paidBefore: 50, paidAfter: 50, dueBefore: 150, dueAfter: 80 });
    expect(m.payments.allocationsBefore).toEqual(m.payments.allocationsAfter);
    expect(m.supplierBalance).toMatchObject({ before: 150, after: 80 });
    expect(m.vatLock).toMatchObject({ vatLockedThrough: null, lockedPeriod: false });
    expect(m.acknowledgements).toEqual([]);
    expect(m.cash).toBeNull();
    expect(m.idempotencyKey).toBeTruthy();
    expect(JSON.stringify(m)).not.toMatch(/password/i);
    void a;
  });

  it("the invoice reference and vendor invoice number never change", async () => {
    await asAdmin();
    const { p } = await two();
    const before = await db.purchase.findUniqueOrThrow({ where: { id: p.id } });
    const n = await newLine("Ref1");
    expect((await amendNow(p.id, { add: [n.line] })).res.status).toBe(200);
    const after = await db.purchase.findUniqueOrThrow({ where: { id: p.id } });
    expect([after.id, after.invoiceNo, after.supplierId, after.purchaseDate, after.creditDueDate]).toEqual([before.id, before.invoiceNo, before.supplierId, before.purchaseDate, before.creditDueDate]);
  });
});

describe("request validation", () => {
  it("is strict: unknown keys, empty edits, missing reason / token / idempotency key, ccRate ignored", async () => {
    await asAdmin();
    const { p } = await two();
    const [ia] = await items(p.id);
    const n = await newLine("Strict1");
    const rev = (await preflight(p.id)).body.revision;
    const post = (body: Record<string, unknown>) => call(amend.POST, { ...params(p.id), body });
    expect((await post({ dryRun: true, revision: rev, add: [n.line], surprise: 1 })).status).toBe(400);
    expect((await post({ dryRun: true, revision: rev, add: [{ ...n.line, quantiy: 3 }] })).status).toBe(400);
    expect((await post({ dryRun: true, revision: rev, edit: [{ purchaseItemId: ia.id }] })).status).toBe(400);
    expect((await post({ dryRun: true, revision: rev, edit: [{ purchaseItemId: ia.id, invoiceNo: "X" }] })).status).toBe(400); // the vendor invoice number is not editable here
    expect((await post({ dryRun: true, revision: rev })).status).toBe(400); // nothing to do
    expect((await post({ dryRun: true, revision: rev, edit: [{ purchaseItemId: ia.id, quantity: 11 }], remove: [ia.id] })).status).toBe(400);
    const prev = await post({ dryRun: true, revision: rev, add: [{ ...n.line, ccRate: 3 }] });
    expect(prev.status, JSON.stringify(prev.body)).toBe(200); // legacy ccRate tolerated
    const noReason = await post({ dryRun: false, revision: rev, impactToken: prev.body.impactToken, idempotencyKey: key(), add: [{ ...n.line, ccRate: 3 }] });
    expect(noReason.status).toBe(400);
    const ok = await post({ dryRun: false, revision: rev, impactToken: prev.body.impactToken, reason: "ccRate must not be stored", idempotencyKey: key(), add: [{ ...n.line, ccRate: 3 }] });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await items(p.id))[2].ccRate).toBeNull();
  });

  it("business validation: inactive medicine, MRP ceiling, last line, unknown line", async () => {
    await asAdmin();
    const { p } = await two();
    const [ia, ib] = await items(p.id);
    const n = await newLine("Biz1");
    await db.medicine.update({ where: { id: n.m.id }, data: { isActive: false } });
    expect((await preview(p.id, { add: [n.line] })).body.code).toBe("MEDICINE_INACTIVE");
    const n2 = await newLine("Biz2", { sellingRate: 40, mrp: 30 });
    expect((await preview(p.id, { add: [n2.line] })).body.code).toBe("MRP_CEILING");
    expect((await preview(p.id, { remove: [ia.id, ib.id] })).body.code).toBe("INVOICE_WOULD_BE_EMPTY");
    expect((await preview(p.id, { remove: [999999] })).body.code).toBe("UNKNOWN_LINE");
  });

  it("the older PUT keeps working on an amended purchase (text-only edit)", async () => {
    await asAdmin();
    const { p } = await two();
    const n = await newLine("Put1");
    expect((await amendNow(p.id, { add: [n.line] })).res.status).toBe(200);
    const r = await call(purchaseDetail.PUT, { method: "PUT", params: { id: String(p.id) }, body: { notes: "Checked against the printed bill" } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });
});
