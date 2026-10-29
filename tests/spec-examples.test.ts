// The worked examples from the approved Supplier Payment / Due specification.
import { describe, expect, it } from "vitest";
import { testDb as db } from "./db";
import { asAdmin, call, key, makeSupplier, purchaseRow, supplierRow } from "./helpers";
import { createPurchase } from "./purchase-helpers";
import * as payments from "@/app/api/suppliers/[id]/payments/route";
import * as supplierDetail from "@/app/api/suppliers/[id]/route";
import { reconcileSuppliers } from "@/lib/supplier-reconcile";

const pay = (supplierId: number, amount: number, method = "CASH", extra: Record<string, unknown> = {}) =>
  call(payments.POST, { params: { id: String(supplierId) }, body: { amount, method, idempotencyKey: key(), ...extra } });
const summary = async (id: number) => (await call(supplierDetail.GET, { url: `/api/suppliers/${id}`, params: { id: String(id) } })).body.summary;

describe("specification examples", () => {
  it("§1/§28: purchase 100,000 + payment 120,000 → due 0, advance 20,000; next purchase 50,000 consumes it → 30,000 due", async () => {
    await asAdmin();
    const s = await makeSupplier();
    await createPurchase({ supplierId: s.id, total: 100_000, date: "2026-10-01" });
    const p = await pay(s.id, 120_000);
    expect(p.status).toBe(201);
    expect(p.body).toMatchObject({ payable: 0, advance: 20_000, appliedToDues: 100_000, advanceFromThisPayment: 20_000 });
    let sum = await summary(s.id);
    expect(sum).toMatchObject({ payable: 0, advance: 20_000, balance: -20_000 });

    const next = await createPurchase({ supplierId: s.id, total: 50_000, date: "2026-10-03" });
    expect(next.body).toMatchObject({ advanceApplied: 20_000, dueAmount: 30_000 });
    sum = await summary(s.id);
    expect(sum).toMatchObject({ payable: 30_000, advance: 0 });
  });

  it("§2: outstanding 70,000 + payment 100,000 → due 0, advance 30,000 (not rejected)", async () => {
    await asAdmin();
    const s = await makeSupplier();
    await createPurchase({ supplierId: s.id, total: 70_000 });
    const p = await pay(s.id, 100_000);
    expect(p.status).toBe(201);
    expect(p.body).toMatchObject({ payable: 0, advance: 30_000 });
  });

  it("§3 FIFO: A 50,000 and B 40,000, payment 60,000 → A 50,000, B 10,000, no advance", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const a = await createPurchase({ supplierId: s.id, total: 50_000, date: "2026-10-01" });
    const b = await createPurchase({ supplierId: s.id, total: 40_000, date: "2026-10-02" });
    const p = await pay(s.id, 60_000);
    const allocs = await db.supplierPaymentAllocation.findMany({ where: { paymentId: p.body.payment.id }, orderBy: { id: "asc" } });
    expect(allocs.map((x) => [x.purchaseId, x.amount])).toEqual([[a.body.id, 50_000], [b.body.id, 10_000]]);
    expect(p.body).toMatchObject({ advance: 0, payable: 30_000 });
    expect((await purchaseRow(a.body.id)).paidAmount).toBe(50_000);
    expect((await purchaseRow(b.body.id)).paidAmount).toBe(10_000);
  });

  it("§9: advance 20,000, new purchase 100,000 with 30,000 cash → advance used 20,000, payment 30,000, outstanding 50,000", async () => {
    await asAdmin();
    const s = await makeSupplier();
    await pay(s.id, 20_000); // advance
    const r = await createPurchase({ supplierId: s.id, total: 100_000, paid: 30_000, method: "CASH", date: "2026-10-05" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ advanceApplied: 20_000, paidAmount: 50_000, dueAmount: 50_000, supplierBalance: 50_000 });
    const upfront = await db.supplierPayment.findFirstOrThrow({ where: { source: "PURCHASE_UPFRONT" } });
    expect(upfront).toMatchObject({ amount: 30_000, method: "CASH", purchaseId: r.body.id });
    expect((await supplierRow(s.id)).dueAmount).toBe(50_000);
    expect((await reconcileSuppliers(db)).clean).toBe(true);
  });

  it("§6: CHEQUE and BANK payments carry their reference; cash needs none", async () => {
    await asAdmin();
    const s = await makeSupplier();
    await createPurchase({ supplierId: s.id, total: 9_000 });
    const c = await pay(s.id, 3_000, "CHEQUE", { reference: "CHQ-445566" });
    const b = await pay(s.id, 3_000, "BANK", { reference: "NIBL-TXN-77" });
    const k = await pay(s.id, 3_000, "CASH");
    expect([c.status, b.status, k.status]).toEqual([201, 201, 201]);
    expect(c.body.payment).toMatchObject({ method: "CHEQUE", reference: "CHQ-445566" });
    expect(b.body.payment).toMatchObject({ method: "BANK", reference: "NIBL-TXN-77" });
    expect(k.body.payment).toMatchObject({ method: "CASH", reference: null });
    expect(k.body.payable).toBe(0);
  });
});
