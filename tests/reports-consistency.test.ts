import { describe, expect, it } from "vitest";
import { testDb as db, PHARMACY_A } from "./db";
import { asAdmin, asCashier, call, key, loginAs, makeMedicine, makeSupplier } from "./helpers";
import { createPurchase } from "./purchase-helpers";
import * as dashboard from "@/app/api/dashboard/route";
import * as reports from "@/app/api/reports/route";
import * as suppliers from "@/app/api/suppliers/route";
import * as supplierDetail from "@/app/api/suppliers/[id]/route";
import * as payments from "@/app/api/suppliers/[id]/payments/route";
import * as voidPayment from "@/app/api/supplier-payments/[id]/void/route";
import { reconcileSuppliers } from "@/lib/supplier-reconcile";

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const pay = (supplierId: number, amount: number, method = "CASH") =>
  call(payments.POST, { params: { id: String(supplierId) }, body: { amount, method, idempotencyKey: key() } });

async function scenario() {
  const owed = await makeSupplier({ name: "Owed Co" });
  await createPurchase({ supplierId: owed.id, total: 10_000, paid: 2_000, date: today() });
  await pay(owed.id, 3_000, "BANK");
  const adv = await makeSupplier({ name: "Advance Co" });
  await createPurchase({ supplierId: adv.id, total: 1_000, date: today() });
  await pay(adv.id, 4_000);
  const archived = await makeSupplier({ name: "Archived Co" });
  await createPurchase({ supplierId: archived.id, total: 2_500, date: today() });
  await db.supplier.update({ where: { id: archived.id }, data: { isActive: false } });
  const opening = await makeSupplier({ name: "Opening Co", openingBalance: 7_000 });
  await pay(opening.id, 1_500, "WALLET");
  // expected: payable 5,000 + 2,500 + 5,500 = 13,000; advance 3,000
  return { owed, adv, archived, opening };
}

describe("supplier figures are consistent everywhere", () => {
  it("supplier list, detail, dashboard, reports, aging and reconciliation agree", async () => {
    await asAdmin();
    const s = await scenario();

    const list = await call(suppliers.GET, { url: "/api/suppliers?includeInactive=1" });
    const listPayable = list.body.reduce((t: number, x: { payable: number }) => t + x.payable, 0);
    const listAdvance = list.body.reduce((t: number, x: { advance: number }) => t + x.advance, 0);

    const detailBalances: number[] = [];
    for (const id of [s.owed.id, s.adv.id, s.archived.id, s.opening.id]) {
      const d = await call(supplierDetail.GET, { url: `/api/suppliers/${id}`, params: { id: String(id) } });
      detailBalances.push(d.body.summary.balance);
    }
    expect(detailBalances).toEqual([5_000, -3_000, 2_500, 5_500]);

    const dash = await call(dashboard.GET);
    const rep = await call(reports.GET, { url: "/api/reports" });
    const rec = await reconcileSuppliers(db);
    const aging = rep.body.supplierAging;
    const agingTotal = aging.opening + aging.d0_30 + aging.d31_60 + aging.d61_90 + aging.d90plus;

    expect([listPayable, dash.body.totalSupplierPayable, dash.body.totalSupplierDue, rep.body.summary.totalSupplierDue, rec.totalPayable, agingTotal]).toEqual(
      Array(6).fill(13_000)
    );
    expect([listAdvance, dash.body.totalSupplierAdvance, rep.body.summary.totalSupplierAdvance, rec.totalAdvance]).toEqual(Array(4).fill(3_000));
    expect(aging.opening).toBe(5_500);
    expect(rec.clean).toBe(true);
  });

  it("reports actual supplier payments in the period by method, excluding voided ones", async () => {
    await asAdmin();
    const s = await scenario();
    let rep = await call(reports.GET, { url: "/api/reports" });
    // up-front 2,000 cash + 3,000 bank + 4,000 cash + 1,500 wallet
    expect(rep.body.summary.totalSupplierPayments).toBe(10_500);
    expect(rep.body.summary.supplierPaymentsByMethod).toEqual({ CASH: 6_000, BANK: 3_000, WALLET: 1_500 });
    const bank = await db.supplierPayment.findFirstOrThrow({ where: { supplierId: s.owed.id, method: "BANK" } });
    await call(voidPayment.POST, { params: { id: String(bank.id) }, body: { reason: "Bounced" } });
    rep = await call(reports.GET, { url: "/api/reports" });
    expect(rep.body.summary.totalSupplierPayments).toBe(7_500);
    expect(rep.body.summary.totalSupplierDue).toBe(16_000);
    // Purchases made in the period: every rupee is either settled or still unpaid.
    expect(rep.body.summary.totalPurchaseAmount).toBe(13_500);
    expect(rep.body.summary.totalPurchasePaid + rep.body.summary.totalPurchaseDue + rep.body.summary.totalPurchaseReturned).toBe(13_500);
  });

  it("never exposes supplier figures to a Cashier", async () => {
    await asAdmin();
    await scenario();
    await asCashier();
    const dash = await call(dashboard.GET);
    expect(dash.status).toBe(200);
    expect(dash.body.totalSupplierDue).toBeNull();
    expect(dash.body.totalSupplierPayable).toBeNull();
    expect(dash.body.totalSupplierAdvance).toBeNull();
    expect((await call(reports.GET, { url: "/api/reports" })).status).toBe(403);
  });

  it("supplier payments and voids do not change profit", async () => {
    const admin = await asAdmin();
    const s = await makeSupplier();
    const med = await makeMedicine();
    await createPurchase({ supplierId: s.id, lines: [{ medicineId: med.id, batchNumber: "PF-1", quantity: 10, purchaseRate: 100 }], date: today() });
    const batch = await db.medicineBatch.findFirstOrThrow({ where: { batchNumber: "PF-1" } });
    await db.sale.create({
      data: {
        pharmacyId: PHARMACY_A,
        invoiceNo: "S-1", cashierId: admin.id, subtotal: 250, total: 250, paid: 250, change: 0, paymentMethod: "CASH",
        items: { create: [{ pharmacyId: PHARMACY_A, medicineId: med.id, batchId: batch.id, quantity: 2, sellingRate: 125, purchaseRate: 100, amount: 250 }] },
      },
    });
    await loginAs(admin);
    const before = await call(dashboard.GET);
    const p = await pay(s.id, 600);
    await call(voidPayment.POST, { params: { id: String(p.body.payment.id) }, body: { reason: "Test void" } });
    await pay(s.id, 2_000);
    const after = await call(dashboard.GET);
    expect(before.body.todayProfit).toBe(50);
    expect(after.body.todayProfit).toBe(before.body.todayProfit);
    expect(after.body.stockValue).toBe(before.body.stockValue);
  });
});
