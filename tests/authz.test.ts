import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { testDb as db, PHARMACY_A } from "./db";
import { asAdmin, asCashier, call, key, loginAs, makeSupplier, makeUser, seedPurchase } from "./helpers";
import { sessionCookie } from "./session";
import { middleware } from "@/middleware";
import { createSessionToken } from "@/lib/session";
import * as suppliers from "@/app/api/suppliers/route";
import * as supplierDetail from "@/app/api/suppliers/[id]/route";
import * as payments from "@/app/api/suppliers/[id]/payments/route";
import * as legacyPay from "@/app/api/suppliers/[id]/pay/route";
import * as ledger from "@/app/api/suppliers/[id]/ledger/route";
import * as paymentDetail from "@/app/api/supplier-payments/[id]/route";
import * as voidPayment from "@/app/api/supplier-payments/[id]/void/route";
import * as paymentSearch from "@/app/api/supplier-payments/route";
import * as reconcile from "@/app/api/admin/reconcile/suppliers/route";
import * as purchases from "@/app/api/purchases/route";
import * as purchaseDetail from "@/app/api/purchases/[id]/route";
import * as purchaseVoid from "@/app/api/purchases/[id]/void/route";
import * as purchaseReturns from "@/app/api/purchase-returns/route";
import * as reports from "@/app/api/reports/route";

// Every financial supplier/purchase endpoint, called directly (bypassing middleware,
// i.e. a crafted request that somehow got past it).
function endpoints(ids: { supplierId: string; paymentId: string; purchaseId: string }) {
  const body = { amount: 10, method: "CASH", idempotencyKey: key(), reason: "test reason", fix: true, items: [] };
  return [
    ["GET /api/suppliers", () => call(suppliers.GET, { url: "/api/suppliers" })],
    ["POST /api/suppliers", () => call(suppliers.POST, { body: { name: "X" } })],
    ["GET /api/suppliers/[id]", () => call(supplierDetail.GET, { url: "/x", params: { id: ids.supplierId } })],
    ["PUT /api/suppliers/[id]", () => call(supplierDetail.PUT, { method: "PUT", params: { id: ids.supplierId }, body: { name: "X" } })],
    ["DELETE /api/suppliers/[id]", () => call(supplierDetail.DELETE, { method: "DELETE", params: { id: ids.supplierId } })],
    ["GET payments", () => call(payments.GET, { url: "/x", params: { id: ids.supplierId } })],
    ["POST payments", () => call(payments.POST, { params: { id: ids.supplierId }, body })],
    ["POST legacy pay", () => call(legacyPay.POST, { params: { id: ids.supplierId }, body })],
    ["GET ledger", () => call(ledger.GET, { url: "/x", params: { id: ids.supplierId } })],
    ["GET payment detail", () => call(paymentDetail.GET, { params: { id: ids.paymentId } })],
    ["POST payment void", () => call(voidPayment.POST, { params: { id: ids.paymentId }, body })],
    ["GET payment search", () => call(paymentSearch.GET, { url: "/api/supplier-payments?q=SPR" })],
    ["GET reconcile", () => call(reconcile.GET)],
    ["POST reconcile", () => call(reconcile.POST, { body })],
    ["GET /api/purchases", () => call(purchases.GET, { url: "/api/purchases" })],
    ["POST /api/purchases", () => call(purchases.POST, { body })],
    ["GET purchase", () => call(purchaseDetail.GET, { params: { id: ids.purchaseId } })],
    ["PUT purchase", () => call(purchaseDetail.PUT, { method: "PUT", params: { id: ids.purchaseId }, body })],
    ["DELETE purchase", () => call(purchaseDetail.DELETE, { method: "DELETE", params: { id: ids.purchaseId } })],
    ["POST purchase void", () => call(purchaseVoid.POST, { params: { id: ids.purchaseId }, body })],
    ["GET /api/purchase-returns", () => call(purchaseReturns.GET)],
    ["POST /api/purchase-returns", () => call(purchaseReturns.POST, { body })],
    ["GET /api/reports", () => call(reports.GET, { url: "/api/reports" })],
  ] as const;
}

async function fixtures() {
  const s = await makeSupplier();
  const p = await seedPurchase(s.id, 1_000);
  const pay = await db.supplierPayment.create({ data: { pharmacyId: PHARMACY_A, supplierId: s.id, amount: 100 } });
  return { supplierId: String(s.id), paymentId: String(pay.id), purchaseId: String(p.id) };
}

describe("authorization", () => {
  it("rejects a Cashier on every supplier/purchase financial endpoint (403) and changes nothing", async () => {
    const ids = await fixtures();
    await asCashier();
    const before = { payments: await db.supplierPayment.count(), purchases: await db.purchase.count(), suppliers: await db.supplier.count() };
    for (const [name, fn] of endpoints(ids)) {
      const r = await fn();
      expect(r.status, name).toBe(403);
    }
    expect({ payments: await db.supplierPayment.count(), purchases: await db.purchase.count(), suppliers: await db.supplier.count() }).toEqual(before);
  });

  it("rejects unauthenticated requests (401)", async () => {
    const ids = await fixtures();
    sessionCookie.token = null;
    for (const [name, fn] of endpoints(ids)) {
      expect((await fn()).status, name).toBe(401);
    }
  });

  it("rejects an admin who was demoted or deleted after logging in", async () => {
    const ids = await fixtures();
    const admin = await asAdmin();
    expect((await call(ledger.GET, { url: "/x", params: { id: ids.supplierId } })).status).toBe(200);
    await db.user.update({ where: { id: admin.id }, data: { role: "CASHIER" } });
    expect((await call(ledger.GET, { url: "/x", params: { id: ids.supplierId } })).status).toBe(403);
    const other = await makeUser("ADMIN");
    await loginAs(other);
    await db.user.delete({ where: { id: other.id } });
    // Since M1 the guard re-reads the account: a deleted account is treated as signed out.
    expect((await call(ledger.GET, { url: "/x", params: { id: ids.supplierId } })).status).toBe(401);
  });

  // Since M2 module APIs (suppliers, payments...) are permission-based and checked in the
  // handlers (see the cashier tests above); middleware still blocks the admin-only areas.
  it("middleware blocks Cashier sessions from admin-only and platform APIs", async () => {
    const cashier = await makeUser("CASHIER");
    const token = await createSessionToken({ id: cashier.id, name: cashier.name, username: cashier.username, role: "CASHIER", tv: 0 });
    for (const path of ["/api/admin/reconcile/suppliers", "/api/users", "/api/reset", "/api/seed", "/api/audit", "/api/platform/pharmacies"]) {
      const req = new NextRequest(`http://localhost${path}`, { method: "POST", headers: { cookie: `pms_session=${token}` } });
      const res = await middleware(req);
      expect(res.status, path).toBe(403);
    }
  });
});
