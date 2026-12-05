// Setup: `npm run db:seed` / `platform:create-superadmin` create the Super Admin so a new
// installation never runs with subscription enforcement paused.
import { describe, expect, it } from "vitest";
import { testDb as db } from "./db";
import { verifyPassword } from "@/lib/auth";
import { enforcementState } from "@/lib/subscription";
import { ensureSuperAdmin, superAdminCredentials } from "@/lib/superadmin";

describe("Super Admin setup", () => {
  it("creates the Super Admin when none exists: no pharmacy, must change password, audited; enforcement switches on", async () => {
    expect((await enforcementState(db)).reason).toBe("NO_SUPER_ADMIN");
    const r = await ensureSuperAdmin(db, { onlyIfNone: true, env: { NODE_ENV: "development" }, via: "seed" });
    expect(r).toMatchObject({ outcome: "created", username: "superadmin", usedDefault: true });
    const u = await db.user.findUniqueOrThrow({ where: { username: "superadmin" } });
    expect(u).toMatchObject({ role: "SUPER_ADMIN", pharmacyId: null, mustChangePassword: true, isActive: true });
    expect(await verifyPassword("superadmin123", u.passwordHash)).toBe(true);
    expect(await db.auditLog.count({ where: { action: "SUPER_ADMIN_CREATED", entityId: String(u.id) } })).toBe(1);
    expect((await enforcementState(db)).enabled).toBe(true);
  });

  it("running setup again changes nothing (an existing Super Admin keeps its password)", async () => {
    await ensureSuperAdmin(db, { env: { SUPER_ADMIN_USERNAME: "owner", SUPER_ADMIN_PASSWORD: "Owner#Platform26" } });
    const before = await db.user.findUniqueOrThrow({ where: { username: "owner" } });
    const r = await ensureSuperAdmin(db, { onlyIfNone: true, env: { NODE_ENV: "development" } });
    expect(r).toEqual({ outcome: "exists", username: "owner" });
    expect(await db.user.count({ where: { role: "SUPER_ADMIN" } })).toBe(1);
    expect(await db.user.findUniqueOrThrow({ where: { id: before.id } })).toEqual(before);
  });

  it("--reset recovers access: new password, forced change, sessions ended, audited", async () => {
    await ensureSuperAdmin(db, { env: { SUPER_ADMIN_PASSWORD: "First#Password1" } });
    const before = await db.user.findUniqueOrThrow({ where: { username: "superadmin" } });
    await db.user.update({ where: { id: before.id }, data: { isActive: false, mustChangePassword: false } });
    const r = await ensureSuperAdmin(db, { reset: true, env: { SUPER_ADMIN_PASSWORD: "Second#Password2" } });
    expect(r.outcome).toBe("recovered");
    const after = await db.user.findUniqueOrThrow({ where: { id: before.id } });
    expect(after).toMatchObject({ isActive: true, mustChangePassword: true, tokenVersion: before.tokenVersion + 1 });
    expect(await verifyPassword("Second#Password2", after.passwordHash)).toBe(true);
    expect(await db.auditLog.count({ where: { action: "SUPER_ADMIN_RECOVERED" } })).toBe(1);
  });

  it("production: no default or short password, and never a pharmacy username", async () => {
    expect(() => superAdminCredentials({ NODE_ENV: "production" })).toThrow(/required in production/);
    expect(() => superAdminCredentials({ NODE_ENV: "production", SUPER_ADMIN_USERNAME: "sa", SUPER_ADMIN_PASSWORD: "superadmin123" })).toThrow(/12 characters/);
    expect(() => superAdminCredentials({ NODE_ENV: "production", SUPER_ADMIN_USERNAME: "owner", SUPER_ADMIN_PASSWORD: "short" })).toThrow(/12 characters/);
    expect(superAdminCredentials({ NODE_ENV: "production", SUPER_ADMIN_USERNAME: "Owner", SUPER_ADMIN_PASSWORD: "A-long-secret-2026" })).toMatchObject({ username: "owner" });
    await db.user.create({ data: { pharmacyId: 1, name: "Shop", username: "shopadmin", passwordHash: "x", role: "PHARMACY_ADMIN" } });
    await expect(ensureSuperAdmin(db, { env: { SUPER_ADMIN_USERNAME: "shopadmin", SUPER_ADMIN_PASSWORD: "Some#Password1" } })).rejects.toThrow(/pharmacy account/);
    expect(await db.user.count({ where: { role: "SUPER_ADMIN" } })).toBe(0);
  });
});
