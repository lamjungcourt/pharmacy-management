// M2: per-user permissions for cashiers. Default = previous cashier access minus stock adjustment.
import { describe, expect, it } from "vitest";
import { testDb as db } from "./db";
import { call, key, loginAs, makeUser } from "./helpers";
import { createPurchase } from "./purchase-helpers";
import { DEFAULT_CASHIER_PERMISSIONS, resolvePermissions, sanitizePermissions } from "@/lib/permissions";
import * as userDetail from "@/app/api/users/[id]/route";
import * as me from "@/app/api/auth/me/route";
import * as medicines from "@/app/api/medicines/route";
import * as medicineDetail from "@/app/api/medicines/[id]/route";
import * as purchases from "@/app/api/purchases/route";
import * as suppliers from "@/app/api/suppliers/route";
import * as supplierPayments from "@/app/api/suppliers/[id]/payments/route";
import * as reports from "@/app/api/reports/route";
import * as customers from "@/app/api/customers/route";
import * as sales from "@/app/api/sales/route";
import * as stock from "@/app/api/stock/adjust/route";
import * as dashboard from "@/app/api/dashboard/route";
import * as users from "@/app/api/users/route";
import * as settings from "@/app/api/settings/route";
import * as reset from "@/app/api/reset/route";
import * as audit from "@/app/api/audit/route";
import * as paymentVoid from "@/app/api/supplier-payments/[id]/void/route";

async function cashierWith(perms?: object) {
  const c = await makeUser("CASHIER", undefined, perms ? { permissions: perms } : {});
  await loginAs(c);
  return c;
}

describe("cashier permissions", () => {
  it("default cashier = the access cashiers had before M2 (no cost/profit, no purchasing)", async () => {
    await loginAs(await makeUser("ADMIN"));
    const p = await createPurchase({ total: 1000, paymentType: "CASH", paid: 1000 }); // a medicine with a batch and cost price
    expect(p.status).toBe(201);
    await cashierWith();
    expect((await call(me.GET)).body.permissions).toEqual(DEFAULT_CASHIER_PERMISSIONS);
    const meds = await call(medicines.GET, { url: "/api/medicines" });
    expect(meds.status).toBe(200);
    expect(meds.body[0].batches[0].purchaseRate).toBeUndefined();
    expect((await call(customers.GET, { url: "/api/customers" })).status).toBe(200);
    expect((await call(customers.POST, { body: { name: "Walk-in" } })).status).toBe(201);
    expect((await call(sales.GET, { url: "/api/sales" })).status).toBe(200);
    const dash = await call(dashboard.GET);
    expect(dash.status).toBe(200);
    expect(dash.body.todayProfit ?? null).toBeNull();
    for (const [name, r] of [
      ["purchases", await call(purchases.GET, { url: "/api/purchases" })],
      ["suppliers", await call(suppliers.GET, { url: "/api/suppliers" })],
      ["reports", await call(reports.GET, { url: "/api/reports" })],
      ["medicine edit", await call(medicineDetail.PUT, { method: "PUT", params: { id: String(meds.body[0].id) }, body: { name: "x" } })],
    ] as const) expect(r.status, name).toBe(403);
  });

  it("granting a module opens exactly that module and action", async () => {
    const c = await cashierWith({ ...DEFAULT_CASHIER_PERMISSIONS, purchases: ["view"] });
    expect((await call(purchases.GET, { url: "/api/purchases" })).status).toBe(200);
    expect((await call(purchases.POST, { body: { paymentType: "CASH", idempotencyKey: key(), items: [] } })).status).toBe(403);
    await db.user.update({ where: { id: c.id }, data: { permissions: { ...DEFAULT_CASHIER_PERMISSIONS, suppliers: ["view", "add"], supplierPayments: ["view", "add"], profit: ["view"] } } });
    const s = await call(suppliers.POST, { body: { name: "Granted Supplier" } });
    expect(s.status).toBe(201);
    expect((await call(supplierPayments.POST, { params: { id: String(s.body.id) }, body: { amount: 10, method: "CASH", idempotencyKey: key() } })).status).toBe(201);
    // Reports need both "Reports" and "Cost price & profit".
    expect((await call(reports.GET, { url: "/api/reports" })).status).toBe(403);
    await db.user.update({ where: { id: c.id }, data: { permissions: { ...DEFAULT_CASHIER_PERMISSIONS, reports: ["view"], profit: ["view"] } } });
    expect((await call(reports.GET, { url: "/api/reports" })).status).toBe(200);
  });

  it("taking a permission away works on the next request (and ends the session when done by an admin)", async () => {
    const c = await cashierWith({ ...DEFAULT_CASHIER_PERMISSIONS, stock: ["view", "edit"] });
    expect((await call(stock.POST, { body: { batchId: 999999, delta: 1, reason: "recount" } })).status).toBe(404); // granted; batch unknown
    await loginAs(await makeUser("ADMIN"));
    await call(userDetail.PUT, { method: "PUT", params: { id: String(c.id) }, body: { permissions: { billing: ["add"] } } });
    await loginAs(c);
    expect((await call(stock.POST, { body: { batchId: 1, delta: 1, reason: "recount" } })).status).toBe(403);
    expect((await call(customers.GET, { url: "/api/customers" })).status).toBe(403);
  });

  it("admin-only areas can never be granted to a cashier", async () => {
    await cashierWith({ users: ["view", "add"], settings: ["edit"], audit: ["view"], ...DEFAULT_CASHIER_PERMISSIONS, purchases: ["view", "add"], suppliers: ["view", "add", "edit", "delete"], supplierPayments: ["view", "add"] });
    expect((await call(users.GET)).status).toBe(403);
    expect((await call(settings.PUT, { method: "PUT", body: { name: "x" } })).status).toBe(403);
    expect((await call(reset.POST, { body: { confirm: "RESET" } })).status).toBe(403);
    expect((await call(audit.GET, { url: "/api/audit" })).status).toBe(403);
    expect((await call(paymentVoid.POST, { params: { id: "1" }, body: { reason: "void attempt" } })).status).toBe(403);
  });

  it("stored permissions are sanitised; a Pharmacy Admin always has everything", () => {
    expect(sanitizePermissions({ purchases: ["add", "destroy"], users: ["view"], profit: "yes" })).toEqual({ purchases: ["view", "add"] });
    expect(resolvePermissions("PHARMACY_ADMIN", { billing: [] }).purchases).toEqual(["view", "add"]);
    expect(resolvePermissions("SUPER_ADMIN", null)).toEqual({});
  });

  it("only cashiers have adjustable permissions", async () => {
    await loginAs(await makeUser("ADMIN"));
    const other = await makeUser("ADMIN");
    expect((await call(userDetail.PUT, { method: "PUT", params: { id: String(other.id) }, body: { permissions: { billing: ["add"] } } })).status).toBe(400);
  });
});

describe("page access (server-side redirect rules)", async () => {
  const { canOpenPage, homeFor } = await import("@/lib/page-access");
  const cashier = { role: "CASHIER" as const, permissions: DEFAULT_CASHIER_PERMISSIONS };
  const admin = { role: "PHARMACY_ADMIN" as const, permissions: resolvePermissions("PHARMACY_ADMIN", null) };
  it("default cashier opens sales pages, not purchasing, supplier receipts, reports or admin pages", () => {
    for (const p of ["/", "/billing", "/medicines", "/medicines/5", "/stock", "/customers", "/sales-history", "/returns", "/support", "/change-password"]) expect(canOpenPage(cashier, p), p).toBe(true);
    for (const p of ["/purchases", "/purchases/3", "/purchase-returns", "/suppliers", "/suppliers/payments/1", "/reports", "/settings", "/users", "/audit"]) expect(canOpenPage(cashier, p), p).toBe(false);
  });
  it("supplier receipts need the supplier-payments permission, not just suppliers", () => {
    const c = { role: "CASHIER" as const, permissions: { ...DEFAULT_CASHIER_PERMISSIONS, suppliers: ["view"] as ("view")[] } };
    expect(canOpenPage(c, "/suppliers/7")).toBe(true);
    expect(canOpenPage(c, "/suppliers/payments/1")).toBe(false);
  });
  it("admin opens everything; a cashier without dashboard is sent to the first allowed page", () => {
    for (const p of ["/purchases", "/suppliers/payments/1", "/reports", "/settings", "/users", "/audit"]) expect(canOpenPage(admin, p), p).toBe(true);
    expect(homeFor(cashier)).toBe("/");
    expect(homeFor({ role: "CASHIER", permissions: { billing: ["add"] } })).toBe("/billing");
  });
});
