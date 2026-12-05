// M2: Super Admin (platform) — pharmacies, pharmacy admins, Super Admin protection, and
// the hard separation between platform and pharmacy business data.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { testDb as db, PHARMACY_A } from "./db";
import { call, key, loginAs, makeUser, makeSupplier } from "./helpers";
import { createSessionToken } from "@/lib/session";
import { middleware } from "@/middleware";
import * as login from "@/app/api/auth/login/route";
import * as pharmacies from "@/app/api/platform/pharmacies/route";
import * as pharmacyDetail from "@/app/api/platform/pharmacies/[id]/route";
import * as suspend from "@/app/api/platform/pharmacies/[id]/suspend/route";
import * as reactivate from "@/app/api/platform/pharmacies/[id]/reactivate/route";
import * as pharmacyUsers from "@/app/api/platform/pharmacies/[id]/users/route";
import * as superAdmins from "@/app/api/platform/super-admins/route";
import * as userStatus from "@/app/api/platform/users/[id]/status/route";
import * as platformReset from "@/app/api/platform/users/[id]/reset-password/route";
import * as summary from "@/app/api/platform/summary/route";
import * as platformAudit from "@/app/api/platform/audit/route";
import * as users from "@/app/api/users/route";
import * as medicines from "@/app/api/medicines/route";
import * as suppliers from "@/app/api/suppliers/route";
import * as ledger from "@/app/api/suppliers/[id]/ledger/route";
import * as purchases from "@/app/api/purchases/route";
import * as sales from "@/app/api/sales/route";
import * as customers from "@/app/api/customers/route";
import * as dashboard from "@/app/api/dashboard/route";
import * as reports from "@/app/api/reports/route";
import * as settings from "@/app/api/settings/route";
import * as stock from "@/app/api/stock/adjust/route";
import * as audit from "@/app/api/audit/route";
import { hashPassword } from "@/lib/auth";
import { setUserActive } from "@/lib/user-admin";
import * as userDetail from "@/app/api/users/[id]/route";
import * as userReset from "@/app/api/users/[id]/reset-password/route";
import * as userForce from "@/app/api/users/[id]/force-password-change/route";

const asSuper = async () => {
  const u = await makeUser("SUPER_ADMIN");
  await loginAs(u);
  return u;
};
const pid = (id: number) => ({ id: String(id) });

describe("Super Admin: pharmacies", () => {
  it("creates a pharmacy with its first protected Pharmacy Admin in one step (14-day trial NOT part of M2)", async () => {
    await asSuper();
    const r = await call(pharmacies.POST, { body: { name: "Lamjung Care", address: "Besishahar", phone: "9800", admin: { name: "Ram", username: "ram-admin", password: "Start#2026" } } });
    expect(r.status).toBe(201);
    expect(r.body.pharmacy).toMatchObject({ code: "PH-0001", name: "Lamjung Care", status: "ACTIVE" });
    const admin = await db.user.findUniqueOrThrow({ where: { username: "ram-admin" } });
    expect(admin).toMatchObject({ role: "PHARMACY_ADMIN", pharmacyId: r.body.pharmacy.id, isProtected: true, mustChangePassword: true, isActive: true });
    // The new admin can sign in (and is sent to change the password first).
    const li = await call(login.POST, { body: { username: "ram-admin", password: "Start#2026" } });
    expect(li.status).toBe(200);
    expect(li.body.user.mustChangePassword).toBe(true);
  });

  it("generates a temporary password when none is given; a duplicate username rolls everything back", async () => {
    await asSuper();
    const r = await call(pharmacies.POST, { body: { name: "Gen Pharmacy", admin: { name: "A", username: "gen-admin" } } });
    expect(r.status).toBe(201);
    expect(r.body.temporaryPassword).toMatch(/^[A-Za-z0-9]{10}$/);
    const before = await db.pharmacy.count();
    const dup = await call(pharmacies.POST, { body: { name: "Dup Pharmacy", admin: { name: "B", username: "gen-admin" } } });
    expect(dup.status).toBe(409);
    expect(await db.pharmacy.count()).toBe(before);
  });

  it("edits, suspends (blocks every business API) and reactivates a pharmacy, with reasons", async () => {
    await asSuper();
    const cashier = await makeUser("CASHIER", PHARMACY_A, { passwordHash: await hashPassword("cashier123") });
    expect((await call(pharmacyDetail.PUT, { method: "PUT", params: pid(PHARMACY_A), body: { phone: "9811111111" } })).body.phone).toBe("9811111111");
    expect((await call(suspend.POST, { params: pid(PHARMACY_A), body: {} })).status).toBe(400); // reason required
    expect((await call(suspend.POST, { params: pid(PHARMACY_A), body: { reason: "Unpaid invoice" } })).body.status).toBe("SUSPENDED");
    await loginAs(cashier);
    expect((await call(medicines.GET, { url: "/api/medicines" })).status).toBe(403);
    // M3 (approved): suspended users may still sign in, but only to reach Subscription/Support.
    const li = await call(login.POST, { body: { username: cashier.username, password: "cashier123" } });
    expect(li.status).toBe(200);
    expect(li.body.user.pharmacySuspended).toBe(true);
    expect((await call(medicines.GET, { url: "/api/medicines" })).status).toBe(403);
    await asSuper();
    expect((await call(reactivate.POST, { params: pid(PHARMACY_A), body: { reason: "Paid" } })).body.status).toBe("ACTIVE");
    await loginAs(cashier);
    expect((await call(medicines.GET, { url: "/api/medicines" })).status).toBe(200);
  });

  it("creates more Pharmacy Admins and shows user accounts only", async () => {
    await asSuper();
    const r = await call(pharmacyUsers.POST, { params: pid(PHARMACY_A), body: { name: "Second Admin", username: "second-admin", password: "Second#123" } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ role: "PHARMACY_ADMIN", pharmacyId: PHARMACY_A, mustChangePassword: true });
    const list = await call(pharmacyUsers.GET, { params: pid(PHARMACY_A) });
    expect(Object.keys(list.body[0]).sort()).toEqual(["createdAt", "id", "isActive", "isProtected", "lastLoginAt", "mustChangePassword", "name", "role", "username"]);
    const s = await call(summary.GET);
    expect(s.body).toMatchObject({ pharmacies: 1, active: 1, suspended: 0 });
  });
});

describe("Super Admin has NO access to pharmacy business data", () => {
  it("every pharmacy business API answers 403 for a Super Admin", async () => {
    const s = await makeSupplier();
    await asSuper();
    const attempts: [string, () => Promise<{ status: number }>][] = [
      ["medicines", () => call(medicines.GET, { url: "/api/medicines" })],
      ["suppliers", () => call(suppliers.GET, { url: "/api/suppliers" })],
      ["supplier ledger", () => call(ledger.GET, { url: "/x", params: pid(s.id) })],
      ["purchases", () => call(purchases.GET, { url: "/api/purchases" })],
      ["sales", () => call(sales.GET, { url: "/api/sales" })],
      ["customers", () => call(customers.GET, { url: "/api/customers" })],
      ["dashboard", () => call(dashboard.GET)],
      ["reports", () => call(reports.GET, { url: "/api/reports" })],
      ["pharmacy profile", () => call(settings.GET)],
      ["stock adjustment", () => call(stock.POST, { body: { batchId: 1, delta: 1 } })],
      ["pharmacy users", () => call(users.GET)],
      ["pharmacy audit log", () => call(audit.GET, { url: "/api/audit" })],
      ["create supplier", () => call(suppliers.POST, { body: { name: "x" } })],
    ];
    for (const [name, f] of attempts) expect((await f()).status, name).toBe(403);
  });

  it("platform routes never touch business tables (static check)", () => {
    const root = join(__dirname, "..", "app", "api", "platform");
    const files = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
    const business = /\.(medicine|medicineBatch|supplier|customer|supplierPayment|supplierPaymentAllocation|customerPayment|purchase|purchaseItem|purchaseReturn|purchaseReturnItem|sale|saleItem|return|returnItem|stockTransaction)\.|\b(medicines|suppliers|customers|purchases|sales|stockTransactions|medicineBatches)\s*:\s*(true|\{)/;
    const offenders = [...files(root), join(__dirname, "..", "lib", "platform.ts")].filter((f) => business.test(readFileSync(f, "utf8"))).map((f) => relative(join(__dirname, ".."), f));
    expect(offenders).toEqual([]);
  });

  it("the platform audit log shows security/platform events only, never business events", async () => {
    await db.auditLog.create({ data: { pharmacyId: PHARMACY_A, category: "BUSINESS", action: "PURCHASE_CREATED", entity: "Purchase", entityId: "1" } });
    await asSuper();
    await call(suspend.POST, { params: pid(PHARMACY_A), body: { reason: "Testing audit" } });
    const r = await call(platformAudit.GET, { url: "/api/platform/audit" });
    expect(r.body.map((x: any) => x.action)).toContain("PHARMACY_SUSPENDED");
    expect(r.body.some((x: any) => x.category === "BUSINESS")).toBe(false);
  });
});

describe("pharmacy users can never use Super Admin functions", () => {
  it("platform APIs answer 403 to a Pharmacy Admin and a Cashier", async () => {
    for (const role of ["ADMIN", "CASHIER"] as const) {
      await loginAs(await makeUser(role));
      expect((await call(pharmacies.GET)).status, role).toBe(403);
      expect((await call(pharmacies.POST, { body: { name: "x", admin: { name: "y", username: "hack-" + role.toLowerCase() } } })).status, role).toBe(403);
      expect((await call(superAdmins.POST, { body: { name: "x", username: "evil-" + role.toLowerCase() } })).status, role).toBe(403);
      expect((await call(suspend.POST, { params: pid(PHARMACY_A), body: { reason: "hack attempt" } })).status, role).toBe(403);
      expect((await call(summary.GET)).status, role).toBe(403);
    }
    expect(await db.user.count({ where: { role: "SUPER_ADMIN" } })).toBe(0);
  });

  it("a Pharmacy Admin cannot create a Super Admin through the Users page either", async () => {
    await loginAs(await makeUser("ADMIN"));
    const r = await call(users.POST, { body: { name: "x", username: "sneaky", password: "Sneaky#123", role: "SUPER_ADMIN" } });
    expect(r.status).toBe(400);
    expect(await db.user.count({ where: { role: "SUPER_ADMIN" } })).toBe(0);
  });

  it("middleware keeps pharmacy users out of /platform and keeps a Super Admin out of pharmacy pages", async () => {
    const tok = (role: "PHARMACY_ADMIN" | "SUPER_ADMIN") => createSessionToken({ id: 1, name: "x", username: "x", role, tv: 0 });
    const req = async (path: string, role: "PHARMACY_ADMIN" | "SUPER_ADMIN") =>
      middleware(new NextRequest(`http://localhost${path}`, { headers: { cookie: `pms_session=${await tok(role)}` } }));
    expect((await req("/api/platform/pharmacies", "PHARMACY_ADMIN")).status).toBe(403);
    expect((await req("/platform", "PHARMACY_ADMIN")).headers.get("location")).toMatch(/\/$/);
    expect((await req("/medicines", "SUPER_ADMIN")).headers.get("location")).toMatch(/\/platform$/);
    expect((await req("/platform/pharmacies", "SUPER_ADMIN")).status).toBe(200);
  });
});

describe("Super Admin accounts: creation and protection", () => {
  it("only a Super Admin creates another Super Admin, who has no pharmacy and must change password", async () => {
    await asSuper();
    const r = await call(superAdmins.POST, { body: { name: "Second", username: "super2", password: "Super#2026" } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ role: "SUPER_ADMIN", pharmacyId: null, mustChangePassword: true });
  });

  it("cannot deactivate yourself or the last active Super Admin; there is no delete", async () => {
    const me = await asSuper();
    expect((await call(userStatus.POST, { params: pid(me.id), body: { isActive: false, reason: "test" } })).status).toBe(400);
    const other = await makeUser("SUPER_ADMIN");
    expect((await call(userStatus.POST, { params: pid(other.id), body: { isActive: false, reason: "left the company" } })).status).toBe(200);
    // Now `me` is the last active Super Admin: the rule refuses to deactivate it, whoever asks.
    await expect(
      db.$transaction((tx) => setUserActive(tx, { id: other.id, username: other.username, role: "SUPER_ADMIN", pharmacyId: null }, me.id, false, "test"))
    ).rejects.toThrow(/last active Super Admin/);
    expect((await db.user.findUniqueOrThrow({ where: { id: me.id } })).isActive).toBe(true);
    // No platform route deletes user accounts at all.
    const routes = readdirSync(join(__dirname, "..", "app", "api", "platform", "users", "[id]"));
    expect(routes.sort()).toEqual(["force-password-change", "reset-password", "status"]);
  });

  it("a Pharmacy Admin cannot delete, reset, force, deactivate or change a Super Admin (not in their pharmacy)", async () => {
    const sa = await makeUser("SUPER_ADMIN");
    await loginAs(await makeUser("ADMIN"));
    const before = await db.user.findUniqueOrThrow({ where: { id: sa.id } });
    for (const [name, r] of [
      ["delete", await call(userDetail.DELETE, { method: "DELETE", params: pid(sa.id) })],
      ["deactivate", await call(userDetail.PUT, { method: "PUT", params: pid(sa.id), body: { isActive: false, reason: "lockout attempt" } })],
      ["demote", await call(userDetail.PUT, { method: "PUT", params: pid(sa.id), body: { role: "CASHIER" } })],
      ["reset", await call(userReset.POST, { params: pid(sa.id), body: {} })],
      ["force", await call(userForce.POST, { params: pid(sa.id) })],
    ] as const) expect(r.status, name).toBe(404);
    expect(await db.user.findUniqueOrThrow({ where: { id: sa.id } })).toEqual(before);
  });

  it("the database refuses a Super Admin with a pharmacy (and a pharmacy user without one)", async () => {
    await expect(db.user.create({ data: { pharmacyId: PHARMACY_A, name: "x", username: "bad-super", passwordHash: "x", role: "SUPER_ADMIN" } })).rejects.toThrow();
    await expect(db.user.create({ data: { pharmacyId: null, name: "x", username: "bad-cashier", passwordHash: "x", role: "CASHIER" } })).rejects.toThrow();
  });

  it("Super Admin can reset a Pharmacy Admin's password (forced change, sessions ended)", async () => {
    const admin = await makeUser("ADMIN");
    await asSuper();
    const r = await call(platformReset.POST, { params: pid(admin.id), body: {} });
    expect(r.status).toBe(200);
    expect(r.body.temporaryPassword).toMatch(/^[A-Za-z0-9]{10}$/);
    const after = await db.user.findUniqueOrThrow({ where: { id: admin.id } });
    expect(after).toMatchObject({ mustChangePassword: true, tokenVersion: 1 });
    expect((await call(login.POST, { body: { username: admin.username, password: r.body.temporaryPassword } })).status).toBe(200);
    void key;
  });
});
