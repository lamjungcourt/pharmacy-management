// Production security: demo-data loading (/api/seed) and clearing (/api/reset) are
// refused in production for everyone, administrators included; they keep working in
// development/test installations.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { testDb as db } from "./db";
import { asAdmin, asCashier, call, makeMedicine } from "./helpers";
import { sessionCookie } from "./session";
import { demoToolsEnabled, DEMO_TOOLS_DISABLED_MESSAGE } from "@/lib/demo-tools";
import * as seed from "@/app/api/seed/route";
import * as reset from "@/app/api/reset/route";

afterEach(() => vi.unstubAllEnvs());

const counts = async () => ({
  medicines: await db.medicine.count(),
  suppliers: await db.supplier.count(),
  customers: await db.customer.count(),
  sales: await db.sale.count(),
  users: await db.user.count(),
});

describe("demo data tools in production", () => {
  it("refuses loading and clearing demo data for a signed-in Pharmacy Admin; nothing changes", async () => {
    await asAdmin();
    await makeMedicine("Real stock");
    const before = await counts();
    vi.stubEnv("NODE_ENV", "production");
    const s = await call(seed.POST);
    expect(s.status).toBe(403);
    expect(s.body).toEqual({ error: DEMO_TOOLS_DISABLED_MESSAGE });
    const r = await call(reset.POST, { body: { confirm: "RESET" } });
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: DEMO_TOOLS_DISABLED_MESSAGE });
    vi.unstubAllEnvs();
    expect(await counts()).toEqual(before);
  });

  it("refuses them for cashiers and signed-out requests too (refused before any other check)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    sessionCookie.token = null;
    expect((await call(seed.POST)).status).toBe(403);
    expect((await call(reset.POST, { body: { confirm: "RESET" } })).status).toBe(403);
    vi.unstubAllEnvs();
    await asCashier();
    vi.stubEnv("NODE_ENV", "production");
    expect((await call(seed.POST)).status).toBe(403);
    expect((await call(reset.POST, { body: { confirm: "RESET" } })).status).toBe(403);
  });

  it("no setting can switch them on in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    for (const name of ["ALLOW_DEMO_DATA", "DEMO_TOOLS", "ENABLE_DEMO", "SUBSCRIPTION_ENFORCEMENT"]) vi.stubEnv(name, "true");
    expect(demoToolsEnabled()).toBe(false);
  });

  it("the Settings page shows the Clear Demo Data panel only outside production", () => {
    const src = readFileSync(join(__dirname, "..", "app", "settings", "page.tsx"), "utf8");
    expect(src).toContain('{process.env.NODE_ENV !== "production" && <DangerZone />}');
  });
});

describe("demo data tools outside production (development / tests)", () => {
  it("still work for a Pharmacy Admin, and clearing still needs the typed RESET", async () => {
    expect(demoToolsEnabled()).toBe(true);
    await asAdmin();
    expect((await call(seed.POST)).status).toBe(200);
    expect(await db.medicine.count()).toBeGreaterThan(0);
    expect((await call(reset.POST, { body: { confirm: "yes" } })).status).toBe(400);
    expect((await call(reset.POST, { body: { confirm: "RESET" } })).status).toBe(200);
    expect(await db.medicine.count()).toBe(0);
  });

  it("are still refused for a cashier", async () => {
    await asCashier();
    expect((await call(seed.POST)).status).toBe(403);
    expect((await call(reset.POST, { body: { confirm: "RESET" } })).status).toBe(403);
  });
});
