// Payment/receipt numbers (SPR-), the cash payment receipt data, search and reset.
import { describe, expect, it } from "vitest";
import { testDb as db, PHARMACY_A } from "./db";
import { asAdmin, asCashier, call, key, makeSupplier } from "./helpers";
import { createPurchase } from "./purchase-helpers";
import * as payments from "@/app/api/suppliers/[id]/payments/route";
import * as paymentDetail from "@/app/api/supplier-payments/[id]/route";
import * as paymentSearch from "@/app/api/supplier-payments/route";
import * as voidRoute from "@/app/api/supplier-payments/[id]/void/route";
import * as reset from "@/app/api/reset/route";

const pay = (supplierId: number, amount: number, method = "CASH", extra: Record<string, unknown> = {}) =>
  call(payments.POST, { params: { id: String(supplierId) }, body: { amount, method, idempotencyKey: key(), ...extra } });

describe("payment / receipt numbers", () => {
  it("are unique, sequential across all methods and suppliers, and never reused after a void", async () => {
    await asAdmin();
    const a = await makeSupplier();
    const b = await makeSupplier();
    await createPurchase({ supplierId: a.id, total: 50_000, paid: 5_000, method: "CASH" }); // up-front payment numbered too
    const nos: string[] = [];
    nos.push((await pay(a.id, 1_000, "CASH")).body.payment.paymentNo);
    nos.push((await pay(b.id, 2_000, "BANK", { reference: "B-1" })).body.payment.paymentNo);
    const third = await pay(a.id, 3_000, "CHEQUE", { reference: "C-9" });
    nos.push(third.body.payment.paymentNo);
    expect(nos).toEqual(["SPR-000002", "SPR-000003", "SPR-000004"]);

    const v = await call(voidRoute.POST, { params: { id: String(third.body.payment.id) }, body: { reason: "Cheque bounced" } });
    expect(v.body.payment).toMatchObject({ paymentNo: "SPR-000004", status: "VOIDED" });
    const after = await pay(a.id, 500);
    expect(after.body.payment.paymentNo).toBe("SPR-000005");

    const all = await db.supplierPayment.findMany({ select: { paymentNo: true } });
    expect(new Set(all.map((p) => p.paymentNo)).size).toBe(all.length);
    expect(all.every((p) => /^SPR-\d{6}$/.test(p.paymentNo ?? ""))).toBe(true);
  });

  it("a retried submission returns the same receipt instead of a new number", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const k = key();
    const first = await pay(s.id, 1_000, "CASH", { idempotencyKey: k });
    const again = await pay(s.id, 1_000, "CASH", { idempotencyKey: k });
    expect(again.body.payment.paymentNo).toBe(first.body.payment.paymentNo);
    expect(await db.supplierPayment.count()).toBe(1);
  });
});

describe("cash payment receipt", () => {
  it("returns everything the printed receipt needs, including balance and advance after the payment", async () => {
    const admin = await asAdmin();
    await db.pharmacy.update({ where: { id: PHARMACY_A }, data: { name: "Himalayan Care Pharmacy" } });
    const s = await makeSupplier({ name: "ABC Pharma" });
    await createPurchase({ supplierId: s.id, total: 70_000, date: "2026-10-01" });
    const first = await pay(s.id, 25_000, "CASH", { notes: "Cash handed to sales rep", paidDate: "2026-10-03" });
    const r = await call(paymentDetail.GET, { params: { id: String(first.body.payment.id) } });
    expect(r.status).toBe(200);
    expect(r.body.settings.name).toBe("Himalayan Care Pharmacy");
    expect(r.body.payment).toMatchObject({
      paymentNo: "SPR-000001", amount: 25_000, method: "CASH", notes: "Cash handed to sales rep", status: "ACTIVE",
      supplier: expect.objectContaining({ name: "ABC Pharma" }), createdBy: expect.objectContaining({ name: admin.name }),
    });
    expect(r.body.payment.paidDate.slice(0, 10)).toBe("2026-10-03");
    expect(r.body.afterPayment).toEqual({ balance: 45_000, payable: 45_000, advance: 0 });

    // A later overpayment: its receipt shows the advance created at that point.
    const over = await pay(s.id, 60_000, "CASH");
    const r2 = await call(paymentDetail.GET, { params: { id: String(over.body.payment.id) } });
    expect(r2.body.afterPayment).toEqual({ balance: -15_000, payable: 0, advance: 15_000 });
    // The first receipt still shows the balance as it was right after that payment.
    expect((await call(paymentDetail.GET, { params: { id: String(first.body.payment.id) } })).body.afterPayment.payable).toBe(45_000);
  });

  it("is admin only", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const p = await pay(s.id, 100);
    await asCashier();
    expect((await call(paymentDetail.GET, { params: { id: String(p.body.payment.id) } })).status).toBe(403);
    expect((await call(paymentSearch.GET, { url: "/api/supplier-payments?q=SPR" })).status).toBe(403);
  });
});

describe("receipt search", () => {
  it("finds a payment by full receipt number, by its digits, or by bank/cheque reference — voided ones included", async () => {
    await asAdmin();
    const s = await makeSupplier({ name: "Search Pharma" });
    await pay(s.id, 100, "CASH");
    const cheque = await pay(s.id, 200, "CHEQUE", { reference: "CHQ-998877" });
    await call(voidRoute.POST, { params: { id: String(cheque.body.payment.id) }, body: { reason: "Stopped" } });
    const byNo = await call(paymentSearch.GET, { url: "/api/supplier-payments?q=SPR-000002" });
    expect(byNo.body.map((p: any) => [p.paymentNo, p.status, p.supplier.name])).toEqual([["SPR-000002", "VOIDED", "Search Pharma"]]);
    const byDigits = await call(paymentSearch.GET, { url: "/api/supplier-payments?q=1" });
    expect(byDigits.body.map((p: any) => p.paymentNo)).toContain("SPR-000001");
    const byRef = await call(paymentSearch.GET, { url: "/api/supplier-payments?q=chq-9988" });
    expect(byRef.body).toHaveLength(1);
    expect((await call(paymentSearch.GET, { url: "/api/supplier-payments?q=x" })).status).toBe(400);
  });
});

describe("development reset", () => {
  it("removes supplier payments and allocations too", async () => {
    await asAdmin();
    const s = await makeSupplier();
    await createPurchase({ supplierId: s.id, total: 1_000, paid: 400, method: "CASH" });
    expect(await db.supplierPaymentAllocation.count()).toBeGreaterThan(0);
    const r = await call(reset.POST, { body: { confirm: "RESET" } });
    expect(r.status).toBe(200);
    expect([await db.supplierPaymentAllocation.count(), await db.supplierPayment.count(), await db.supplier.count()]).toEqual([0, 0, 0]);
  });
});
