// M2: passwords and sessions — reset, forced change, immediate session end.
import { describe, expect, it } from "vitest";
import { testDb as db, PHARMACY_A, makePharmacy } from "./db";
import { call, loginAs, makeUser } from "./helpers";
import { sessionCookie } from "./session";
import { hashPassword, verifyPassword } from "@/lib/auth";
import { verifySessionToken } from "@/lib/session";
import * as login from "@/app/api/auth/login/route";
import * as me from "@/app/api/auth/me/route";
import * as changePassword from "@/app/api/auth/change-password/route";
import * as users from "@/app/api/users/route";
import * as userDetail from "@/app/api/users/[id]/route";
import * as resetPw from "@/app/api/users/[id]/reset-password/route";
import * as forcePw from "@/app/api/users/[id]/force-password-change/route";
import * as medicines from "@/app/api/medicines/route";

const pid = (id: number) => ({ id: String(id) });
const cookieFrom = (res: { headers: Headers }) => /pms_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? null;

async function signIn(username: string, password: string) {
  const r = await call(login.POST, { body: { username, password } });
  sessionCookie.token = cookieFrom(r);
  return r;
}

describe("sign-in", () => {
  it("works, records last sign-in, and refuses wrong passwords, deactivated accounts and old tokens", async () => {
    const u = await makeUser("CASHIER", PHARMACY_A, { username: "sita", passwordHash: await hashPassword("Sita#2026") });
    expect((await call(login.POST, { body: { username: "sita", password: "wrong" } })).status).toBe(401);
    expect((await call(login.POST, { body: { username: "nobody", password: "wrong" } })).body.error).toBe("Invalid username or password");
    const ok = await signIn("sita", "Sita#2026");
    expect(ok.status).toBe(200);
    expect((await verifySessionToken(sessionCookie.token!))?.tv).toBe(0);
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).lastLoginAt).not.toBeNull();
    await db.user.update({ where: { id: u.id }, data: { isActive: false } });
    expect((await call(login.POST, { body: { username: "sita", password: "Sita#2026" } })).status).toBe(403);
    // A token from before M2 (no token version) is not accepted.
    const { SignJWT } = await import("jose");
    const old = await new SignJWT({ id: u.id, name: "x", username: "sita", role: "CASHIER" }).setProtectedHeader({ alg: "HS256" }).sign(new TextEncoder().encode("dev-only-insecure-secret-change-me"));
    expect(await verifySessionToken(old)).toBeNull();
  });
});

describe("admin password reset", () => {
  it("ends the user's sessions at once and forces a new password before anything else works", async () => {
    const cashier = await makeUser("CASHIER", PHARMACY_A, { username: "hari", passwordHash: await hashPassword("Hari#2026") });
    await signIn("hari", "Hari#2026");
    const hariToken = sessionCookie.token;
    expect((await call(medicines.GET, { url: "/api/medicines" })).status).toBe(200);

    await loginAs(await makeUser("ADMIN"));
    const r = await call(resetPw.POST, { params: pid(cashier.id), body: {} });
    expect(r.status).toBe(200);
    const temp = r.body.temporaryPassword as string;
    expect(temp).toHaveLength(10);

    // Hari's existing session is over immediately.
    sessionCookie.token = hariToken;
    expect((await call(medicines.GET, { url: "/api/medicines" })).status).toBe(401);
    expect((await call(me.GET)).status).toBe(401);

    // Old password no longer works; the temporary one signs in but only to change it.
    expect((await call(login.POST, { body: { username: "hari", password: "Hari#2026" } })).status).toBe(401);
    const li = await signIn("hari", temp);
    expect(li.body.user.mustChangePassword).toBe(true);
    const blocked = await call(medicines.GET, { url: "/api/medicines" });
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe("PASSWORD_CHANGE_REQUIRED");
    expect((await call(me.GET)).body.mustChangePassword).toBe(true);

    // Change rules: correct current password, 8+ characters, different, confirmation matches.
    expect((await call(changePassword.POST, { body: { currentPassword: "nope", newPassword: "NewHari#1" } })).status).toBe(400);
    expect((await call(changePassword.POST, { body: { currentPassword: temp, newPassword: "short" } })).status).toBe(400);
    expect((await call(changePassword.POST, { body: { currentPassword: temp, newPassword: temp } })).status).toBe(400);
    expect((await call(changePassword.POST, { body: { currentPassword: temp, newPassword: "NewHari#1", confirmPassword: "Other#123" } })).status).toBe(400);
    const tempSession = sessionCookie.token;
    const ch = await call(changePassword.POST, { body: { currentPassword: temp, newPassword: "NewHari#1", confirmPassword: "NewHari#1" } });
    expect(ch.status).toBe(200);
    // The browser gets a fresh cookie and can work; the pre-change session is over.
    sessionCookie.token = cookieFrom(ch);
    expect((await call(medicines.GET, { url: "/api/medicines" })).status).toBe(200);
    sessionCookie.token = tempSession;
    expect((await call(medicines.GET, { url: "/api/medicines" })).status).toBe(401);
    const final = await db.user.findUniqueOrThrow({ where: { id: cashier.id } });
    expect(final.mustChangePassword).toBe(false);
    expect(await verifyPassword("NewHari#1", final.passwordHash)).toBe(true);
  });

  it("force password change, role change, permission change and deactivation all end sessions immediately", async () => {
    const admin = await makeUser("ADMIN");
    const victims = await Promise.all([1, 2, 3, 4].map(() => makeUser("CASHIER")));
    const tokens: (string | null)[] = [];
    for (const v of victims) {
      await loginAs(v);
      tokens.push(sessionCookie.token);
    }
    await loginAs(admin);
    expect((await call(forcePw.POST, { params: pid(victims[0].id) })).status).toBe(200);
    expect((await call(userDetail.PUT, { method: "PUT", params: pid(victims[1].id), body: { role: "PHARMACY_ADMIN" } })).status).toBe(200);
    expect((await call(userDetail.PUT, { method: "PUT", params: pid(victims[2].id), body: { permissions: { billing: ["add"] } } })).status).toBe(200);
    expect((await call(userDetail.PUT, { method: "PUT", params: pid(victims[3].id), body: { isActive: false, reason: "left" } })).status).toBe(200);
    for (const t of tokens) {
      sessionCookie.token = t;
      expect((await call(me.GET)).status).toBe(401);
    }
    // A renamed user keeps their session (not an access change).
    const kept = await makeUser("CASHIER");
    await loginAs(kept);
    const keptToken = sessionCookie.token;
    await loginAs(admin);
    await call(userDetail.PUT, { method: "PUT", params: pid(kept.id), body: { name: "Renamed" } });
    sessionCookie.token = keptToken;
    expect((await call(me.GET)).status).toBe(200);
  });

  it("protection rules: cannot reset/force your own account, demote/deactivate/delete the protected admin, or touch another pharmacy", async () => {
    const main = await makeUser("ADMIN", PHARMACY_A, { isProtected: true });
    const other = await makeUser("ADMIN");
    await loginAs(other);
    expect((await call(userDetail.PUT, { method: "PUT", params: pid(main.id), body: { role: "CASHIER" } })).status).toBe(400);
    expect((await call(userDetail.PUT, { method: "PUT", params: pid(main.id), body: { isActive: false, reason: "x" } })).status).toBe(400);
    expect((await call(userDetail.DELETE, { method: "DELETE", params: pid(main.id) })).status).toBe(400);
    expect((await call(resetPw.POST, { params: pid(other.id), body: {} })).status).toBe(400);
    expect((await call(forcePw.POST, { params: pid(other.id) })).status).toBe(400);
    expect((await call(userDetail.PUT, { method: "PUT", params: pid(other.id), body: { role: "CASHIER" } })).status).toBe(400);
    const b = await makePharmacy("PH-B");
    const bUser = await makeUser("CASHIER", b.id);
    expect((await call(resetPw.POST, { params: pid(bUser.id), body: {} })).status).toBe(404);
    expect((await call(forcePw.POST, { params: pid(bUser.id) })).status).toBe(404);
    expect((await db.user.findUniqueOrThrow({ where: { id: bUser.id } })).tokenVersion).toBe(0);
  });

  it("new accounts must change their password; passwords under 8 characters are refused", async () => {
    await loginAs(await makeUser("ADMIN"));
    expect((await call(users.POST, { body: { name: "Short", username: "shorty", password: "abc" } })).status).toBe(400);
    const r = await call(users.POST, { body: { name: "New Cashier", username: "newcashier", password: "Cashier#1" } });
    expect(r.status).toBe(201);
    expect(r.body.mustChangePassword).toBe(true);
    expect(r.body.role).toBe("CASHIER");
  });
});
