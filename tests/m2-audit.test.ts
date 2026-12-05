// M2: audit log — written with the action, append-only, visible to the right people only.
import { describe, expect, it } from "vitest";
import { testDb as db, PHARMACY_A, makePharmacy } from "./db";
import { call, loginAs, makeUser } from "./helpers";
import { hashPassword } from "@/lib/auth";
import { audit } from "@/lib/audit";
import * as login from "@/app/api/auth/login/route";
import * as logout from "@/app/api/auth/logout/route";
import * as users from "@/app/api/users/route";
import * as userDetail from "@/app/api/users/[id]/route";
import * as resetPw from "@/app/api/users/[id]/reset-password/route";
import * as auditApi from "@/app/api/audit/route";
import * as pharmacies from "@/app/api/platform/pharmacies/route";
import * as suspend from "@/app/api/platform/pharmacies/[id]/suspend/route";

const actions = async () => (await db.auditLog.findMany({ orderBy: { id: "asc" } })).map((a) => a.action);

describe("audit log", () => {
  it("records sign-in success and failure (with no password stored), and sign-out", async () => {
    await makeUser("CASHIER", PHARMACY_A, { username: "gita", passwordHash: await hashPassword("Gita#2026") });
    await call(login.POST, { body: { username: "gita", password: "bad-guess" } });
    const ok = await call(login.POST, { body: { username: "gita", password: "Gita#2026" } });
    expect(ok.status).toBe(200);
    const rows = await db.auditLog.findMany({ orderBy: { id: "asc" } });
    expect(rows.map((r) => [r.action, r.category, r.pharmacyId])).toEqual([["LOGIN_FAILED", "SECURITY", PHARMACY_A], ["LOGIN", "SECURITY", PHARMACY_A]]);
    expect(JSON.stringify(rows)).not.toContain("bad-guess");
    expect(rows[1]).toMatchObject({ actorUsername: "gita", actorRole: "CASHIER" });
    const { sessionCookie } = await import("./session");
    sessionCookie.token = /pms_session=([^;]+)/.exec(ok.headers.get("set-cookie") ?? "")?.[1] ?? null;
    await call(logout.POST, { body: {} });
    expect((await actions()).at(-1)).toBe("LOGOUT");
  });

  it("each protected action writes exactly one entry with who, role, pharmacy, item and reason", async () => {
    const admin = await makeUser("ADMIN");
    await loginAs(admin);
    const c = await call(users.POST, { body: { name: "Cashier", username: "cash1", password: "Cash#2026" } });
    await call(userDetail.PUT, { method: "PUT", params: { id: String(c.body.id) }, body: { permissions: { billing: ["add"] } } });
    await call(resetPw.POST, { params: { id: String(c.body.id) }, body: {} });
    await call(userDetail.PUT, { method: "PUT", params: { id: String(c.body.id) }, body: { isActive: false, reason: "Left the job" } });
    const rows = await db.auditLog.findMany({ orderBy: { id: "asc" } });
    expect(rows.map((r) => r.action)).toEqual(["USER_CREATED", "USER_PERMISSIONS_CHANGED", "PASSWORD_RESET", "USER_DEACTIVATED"]);
    for (const r of rows) expect(r).toMatchObject({ pharmacyId: PHARMACY_A, actorUserId: admin.id, actorRole: "PHARMACY_ADMIN", entity: "User", entityId: String(c.body.id) });
    expect(rows[3].reason).toBe("Left the job");
    expect(JSON.stringify(rows)).not.toMatch(/Cash#2026|temporaryPassword/);
  });

  it("a rolled-back action leaves no audit entry", async () => {
    await loginAs(await makeUser("SUPER_ADMIN"));
    await makeUser("CASHIER", PHARMACY_A, { username: "taken" });
    const before = await db.auditLog.count();
    const r = await call(pharmacies.POST, { body: { name: "Will Fail", admin: { name: "x", username: "taken" } } });
    expect(r.status).toBe(409);
    expect(await db.auditLog.count()).toBe(before); // PHARMACY_CREATED was rolled back too
    await expect(
      db.$transaction(async (tx) => {
        await audit(tx, { pharmacyId: null, actor: null, category: "PLATFORM", action: "SHOULD_VANISH", entity: "Test" });
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    expect(await db.auditLog.count({ where: { action: "SHOULD_VANISH" } })).toBe(0);
  });

  it("audit entries cannot be edited or deleted, even directly in the database", async () => {
    await db.auditLog.create({ data: { category: "SECURITY", action: "LOGIN", entity: "User" } });
    await expect(db.auditLog.updateMany({ data: { action: "X" } })).rejects.toThrow(/append-only/);
    await expect(db.auditLog.deleteMany({})).rejects.toThrow(/append-only/);
    expect(await db.auditLog.count()).toBe(1);
  });

  it("a pharmacy admin sees only their own pharmacy's log; cashiers see none", async () => {
    const b = await makePharmacy("PH-B");
    await db.auditLog.create({ data: { pharmacyId: b.id, category: "SECURITY", action: "LOGIN", entity: "User" } });
    await db.auditLog.create({ data: { pharmacyId: PHARMACY_A, category: "SECURITY", action: "LOGIN", entity: "User" } });
    await db.auditLog.create({ data: { pharmacyId: null, category: "PLATFORM", action: "SUPER_ADMIN_CREATED", entity: "User" } });
    await loginAs(await makeUser("ADMIN"));
    const r = await call(auditApi.GET, { url: "/api/audit" });
    expect(r.body.map((x: any) => x.pharmacyId)).toEqual([PHARMACY_A]);
    await loginAs(await makeUser("CASHIER"));
    expect((await call(auditApi.GET, { url: "/api/audit" })).status).toBe(403);
  });

  it("pharmacy suspension is audited with its reason", async () => {
    await loginAs(await makeUser("SUPER_ADMIN"));
    await call(suspend.POST, { params: { id: String(PHARMACY_A) }, body: { reason: "Licence expired" } });
    const row = await db.auditLog.findFirstOrThrow({ where: { action: "PHARMACY_SUSPENDED" } });
    expect(row).toMatchObject({ pharmacyId: PHARMACY_A, category: "PLATFORM", actorRole: "SUPER_ADMIN", reason: "Licence expired" });
  });
});
