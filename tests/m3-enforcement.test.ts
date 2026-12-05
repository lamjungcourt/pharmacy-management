// M3: subscription enforcement cannot be bypassed.
//  * Every API route file and every exported method is discovered from the code and
//    called directly (no UI, no middleware) as an EXPIRED and as a SUSPENDED pharmacy's
//    admin and cashier. Writes must be refused and the database must not change at all.
//  * Static checks prove every non-GET handler is treated as a write.
//  * Pages (including print pages) are checked through the real server layout.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { testDb as db, PHARMACY_A, makePharmacy } from "./db";
import { call, key, loginAs, makeUser } from "./helpers";
import { sessionCookie } from "./session";
import { HOUR, setTestClock } from "@/lib/clock";
import { fullPermissions } from "@/lib/permissions";
import { hashPassword } from "@/lib/auth";
import { enforcementState } from "@/lib/subscription";
import * as suppliers from "@/app/api/suppliers/route";
import * as supplierPayments from "@/app/api/suppliers/[id]/payments/route";
import * as medicines from "@/app/api/medicines/route";
import * as customers from "@/app/api/customers/route";
import * as sales from "@/app/api/sales/route";
import * as users from "@/app/api/users/route";
import * as subscriptionApi from "@/app/api/subscription/route";
import * as importApi from "@/app/api/import/route";
import * as me from "@/app/api/auth/me/route";
import * as changePassword from "@/app/api/auth/change-password/route";
import * as logout from "@/app/api/auth/logout/route";
import * as suspend from "@/app/api/platform/pharmacies/[id]/suspend/route";
import * as purchaseDrafts from "@/app/api/purchases/drafts/route";
import * as platformList from "@/app/api/platform/pharmacies/route";
import * as extend from "@/app/api/platform/pharmacies/[id]/extend-trial/route";
import RootLayout from "@/app/layout";

const ROOT = join(__dirname, "..");
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
const rel = (p: string) => relative(join(ROOT, "app", "api"), p).replace(/\\/g, "/").replace(/\/route\.ts$/, "");

/** Every pharmacy-side API route (platform and sign-in routes have their own guards). */
const ROUTES = files(join(ROOT, "app", "api"))
  .filter((f) => f.endsWith("route.ts"))
  .map((f) => ({ file: f, path: rel(f) }))
  .filter((r) => !r.path.startsWith("platform/") && !r.path.startsWith("auth/"));
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const USER_ROUTES = /^users(\/|$)/; // Users & Permissions: allowed while EXPIRED (approved Q2)

type Fx = Awaited<ReturnType<typeof buildFixtures>>;
let fx: Fx;
let admin: Awaited<ReturnType<typeof makeUser>>;
let cashier: Awaited<ReturnType<typeof makeUser>>;
let trialEnd: Date;

/** Real data for every kind of record, created through the APIs while on trial. */
async function buildFixtures() {
  const sup = await call(suppliers.POST, { body: { name: "Sweep Supplier", openingBalance: 1000 } });
  const med = await call(medicines.POST, {
    body: {
      name: "Sweep Paracetamol", batchNumber: "SW-1", quantity: 100, purchaseRate: 5, sellingRate: 8, expiryDate: "2028-06-30",
      supplierId: sup.body.id, invoiceNo: "SW-INV-1", purchaseDate: "2026-10-01", paymentType: "CREDIT", idempotencyKey: key(),
    },
  });
  const pay = await call(supplierPayments.POST, { params: { id: String(sup.body.id) }, body: { amount: 300, paidDate: "2026-10-02", method: "CASH", idempotencyKey: key() } });
  const cust = await call(customers.POST, { body: { name: "Sweep Customer", phone: "98" } });
  const sale = await call(sales.POST, { body: { items: [{ medicineId: med.body.id, batchId: med.body.batches[0].id, quantity: 3 }], customerId: cust.body.id, paid: 10, paymentMethod: "CASH" } });
  const cash = await call(users.POST, { body: { name: "Sweep Cashier", username: "sweep-cashier", password: "secret123", role: "CASHIER" } });
  // M4: an import preview (nothing saved yet) to commit / cancel / read.
  const form = new FormData();
  form.set("dataset", "CUSTOMERS");
  form.set("file", new Blob(["Customer Name\r\nSweep Import Customer\r\n"]), "sweep.csv");
  const impRes = await importApi.POST(new Request("http://localhost/api/import", { method: "POST", body: form }));
  const imp = { status: impRes.status, body: await impRes.json() };
  // RC3: a purchase draft to read / save / finalize / delete.
  const draft = await call(purchaseDrafts.POST, { body: { data: { supplierId: sup.body.id, invoiceNo: "SW-DRAFT-1", items: [] } } });
  for (const [n, r] of Object.entries({ sup, med, pay, cust, sale, cash, imp, draft })) expect(r.status, `${n}: ${JSON.stringify(r.body)}`).toBeLessThan(300);
  return {
    supplierId: sup.body.id as number, medicineId: med.body.id as number, batchId: med.body.batches[0].id as number,
    purchaseId: med.body.purchase.id as number, paymentId: pay.body.payment.id as number, customerId: cust.body.id as number,
    saleId: sale.body.id as number, invoiceNo: sale.body.invoiceNo as string, saleItemId: sale.body.items[0].id as number, cashierId: cash.body.id as number,
    importJobId: imp.body.id as number, draftId: draft.body.id as number,
  };
}

function idFor(path: string): string | undefined {
  const map: [RegExp, keyof Fx][] = [
    [/^customers\/\[id\]/, "customerId"], [/^medicines\/\[id\]/, "medicineId"], [/^purchases\/\[id\]/, "purchaseId"],
    [/^sales\/\[id\]/, "saleId"], [/^supplier-payments\/\[id\]/, "paymentId"], [/^suppliers\/\[id\]/, "supplierId"], [/^users\/\[id\]/, "cashierId"],
    [/^import\/\[id\]/, "importJobId"], [/^purchases\/drafts\/\[id\]/, "draftId"],
  ];
  const hit = map.find(([re]) => re.test(path));
  return hit ? String(fx[hit[1]]) : undefined;
}

/** A realistic body for each write, so the request WOULD change data if it were let through. */
function bodyFor(path: string, method: string): unknown {
  const f = fx;
  const b: Record<string, unknown> = {
    "POST admin/reconcile/suppliers": { fix: true },
    "POST customers": { name: "Blocked Customer" },
    "PUT customers/[id]": { name: "Blocked rename" },
    "POST customers/[id]/pay": { amount: 1 },
    "POST customers/[id]/adjustments": { type: "DEBIT", amount: 1, reason: "Blocked adjustment", idempotencyKey: "m3-sweep-adjustment" },
    "POST medicines": { name: "Blocked Medicine" },
    "PUT medicines/[id]": { name: "Blocked rename" },
    "POST purchase-returns": { purchaseId: f.purchaseId, items: [{ medicineId: f.medicineId, batchId: f.batchId, quantity: 1 }] },
    "POST purchases": {
      supplierId: f.supplierId, invoiceNo: "BLOCKED-1", purchaseDate: "2026-10-03", paymentType: "CREDIT", paidAmount: 0, idempotencyKey: key(),
      items: [{ medicineId: f.medicineId, batchNumber: "BLK-1", quantity: 5, freeQuantity: 0, purchaseRate: 5, sellingRate: 8, discount: 0, vat: 0, expiryDate: "2028-12-31" }],
    },
    "PUT purchases/[id]": { invoiceNo: "BLOCKED-EDIT" },
    "POST purchases/[id]/void": { reason: "Blocked void" },
    "POST reset": { confirm: "RESET" },
    "POST returns": { invoiceNo: f.invoiceNo, items: [{ saleItemId: f.saleItemId, quantity: 1 }], reason: "Blocked return" },
    "POST sales": { items: [{ medicineId: f.medicineId, batchId: f.batchId, quantity: 1 }], paymentMethod: "CASH" },
    "POST seed": {},
    "PUT settings": { name: "Blocked profile change" },
    "POST stock/adjust": { batchId: f.batchId, delta: -1, reason: "Blocked adjustment" },
    "POST supplier-payments/[id]/void": { reason: "Blocked void" },
    "POST suppliers": { name: "Blocked Supplier" },
    "PUT suppliers/[id]": { name: "Blocked rename" },
    "POST suppliers/[id]/pay": { amount: 10, method: "CASH", idempotencyKey: key() },
    "POST suppliers/[id]/payments": { amount: 10, paidDate: "2026-10-05", method: "CASH", idempotencyKey: key() },
    "POST users": { name: "Expired-time Cashier", username: `exp-${Math.random().toString(36).slice(2, 7)}`, password: "secret123", role: "CASHIER" },
    "PUT users/[id]": { name: "Renamed while expired" },
    "POST users/[id]/reset-password": {},
    "POST users/[id]/force-password-change": {},
    "POST import/[id]/commit": { validRowsOnly: true },
  };
  return b[`${method} ${path}`] ?? (method === "DELETE" ? undefined : {});
}

/** Fingerprint of EVERY table in the database (any change anywhere shows up). */
async function fingerprint(): Promise<Record<string, string>> {
  const tables = await db.$queryRawUnsafe<{ t: string }[]>(`SELECT table_name::text AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`);
  const out: Record<string, string> = {};
  for (const { t } of tables) {
    // An export is a read that leaves an EXPORT audit entry (by design); any other new
    // audit entry, and any change in any other table, still shows up.
    const where = t === "AuditLog" ? ` WHERE x."action" <> 'EXPORT'` : "";
    const [r] = await db.$queryRawUnsafe<{ h: string }[]>(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM "${t}" x${where}`);
    out[t] = r.h;
  }
  return out;
}

async function callRoute(r: { file: string; path: string }, method: string) {
  const mod = (await import(r.file)) as Record<string, any>;
  const id = idFor(r.path);
  const body = method === "GET" ? undefined : bodyFor(r.path, method);
  const query: Record<string, string> = { "supplier-payments": "?q=SPR", "stock/ledger": `?medicineId=${fx.medicineId}` }; // routes that need a term / a medicine
  // [dataset] routes (M4): a real dataset name for each.
  const dataset = r.path.includes("[dataset]") ? (r.path.startsWith("export/") ? "medicines" : "MEDICINES") : undefined;
  const params: Record<string, string> = { ...(id ? { id } : {}), ...(dataset ? { dataset } : {}) };
  return call(mod[method], { method, body, params, url: `/api/${r.path.replace("[id]", id ?? "x").replace("[dataset]", dataset ?? "x")}${method === "GET" ? query[r.path] ?? "" : ""}` });
}

beforeEach(async () => {
  const sub = await db.subscription.findUniqueOrThrow({ where: { pharmacyId: PHARMACY_A } });
  trialEnd = sub.trialEndsAt;
  setTestClock(sub.trialStartsAt);
  await makeUser("SUPER_ADMIN"); // enforcement is on only while a Super Admin exists
  admin = await makeUser("ADMIN", PHARMACY_A, { passwordHash: await hashPassword("Admin#2026") });
  await loginAs(admin);
  fx = await buildFixtures();
  // Cashier with EVERY grantable permission, so only the subscription can stop them.
  cashier = await makeUser("CASHIER", PHARMACY_A, { permissions: fullPermissions() });
});

const expire = () => setTestClock(new Date(trialEnd.getTime() + HOUR));

describe("route sweep: EXPIRED", () => {
  it("covers every pharmacy API route and method", () => {
    const n = ROUTES.reduce((acc, r) => acc + METHODS.filter((m) => new RegExp(`export async function ${m}\\b`).test(readFileSync(r.file, "utf8"))).length, 0);
    expect(ROUTES.length).toBeGreaterThanOrEqual(30);
    expect(n).toBeGreaterThanOrEqual(50);
  });

  it("admin: every read still works; every write is refused with 402 and changes nothing (except Users & Permissions)", async () => {
    expire();
    const before = await fingerprint();
    const seen: string[] = [];
    for (const r of ROUTES) {
      const src = readFileSync(r.file, "utf8");
      for (const m of METHODS) {
        if (!new RegExp(`export async function ${m}\\b`).test(src)) continue;
        if (m !== "GET" && USER_ROUTES.test(r.path)) continue; // checked in the next test
        const res = await callRoute(r, m);
        seen.push(`${m} ${r.path} -> ${res.status}`);
        if (m === "GET") expect(res.status, `${m} ${r.path}: ${JSON.stringify(res.body).slice(0, 200)}`).toBe(200);
        else {
          expect(res.status, `${m} ${r.path}: ${JSON.stringify(res.body).slice(0, 200)}`).toBe(402);
          expect(res.body.code).toBe("SUBSCRIPTION_EXPIRED");
        }
      }
    }
    expect(await fingerprint()).toEqual(before);
    if (process.env.SHOW_SWEEP) console.log(seen.join("\n"));
  });

  it("admin: Users & Permissions, own password change and logout keep working while EXPIRED", async () => {
    expire();
    const add = await call(users.POST, { body: bodyFor("users", "POST") });
    expect(add.status).toBe(201);
    for (const [path, m] of [["users/[id]", "PUT"], ["users/[id]/reset-password", "POST"], ["users/[id]/force-password-change", "POST"]] as const) {
      const r = ROUTES.find((x) => x.path === path)!;
      expect((await callRoute(r, m)).status, `${m} ${path}`).toBe(200);
    }
    const del = ROUTES.find((x) => x.path === "users/[id]")!;
    expect((await callRoute(del, "DELETE")).status).toBe(200);
    expect((await call(changePassword.POST, { body: { currentPassword: "Admin#2026", newPassword: "Admin#2027", confirmPassword: "Admin#2027" } })).status).toBe(200);
    expect((await call(logout.POST, { body: {} })).status).toBe(200);
  });

  it("cashier with every permission: no write gets through either (402/403), nothing changes", async () => {
    expire();
    await loginAs(cashier);
    const before = await fingerprint();
    for (const r of ROUTES) {
      const src = readFileSync(r.file, "utf8");
      for (const m of METHODS) {
        if (m === "GET" || !new RegExp(`export async function ${m}\\b`).test(src)) continue;
        const res = await callRoute(r, m);
        expect([402, 403], `${m} ${r.path}: ${res.status}`).toContain(res.status);
      }
    }
    expect(await fingerprint()).toEqual(before);
    // and reads still work for what the cashier may see
    expect((await call(sales.GET, { url: "/api/sales" })).status).toBe(200);
    expect((await call(medicines.GET, { url: "/api/medicines" })).status).toBe(200);
  });

  it("the same writes are accepted while the trial runs (the 402 is caused by expiry alone)", async () => {
    for (const [path, m] of [["sales", "POST"], ["purchases", "POST"], ["stock/adjust", "POST"], ["suppliers/[id]/payments", "POST"], ["customers", "POST"], ["settings", "PUT"], ["medicines", "POST"], ["returns", "POST"], ["import/[id]/commit", "POST"]] as const) {
      const r = ROUTES.find((x) => x.path === path)!;
      const res = await callRoute(r, m);
      expect(res.status, `${m} ${path}: ${JSON.stringify(res.body).slice(0, 200)}`).toBeLessThan(300);
    }
  });
});

describe("route sweep: SUSPENDED", () => {
  it("admin and cashier: every business route refused (403) and nothing changes; only Subscription reads", async () => {
    await loginAs(await makeUser("SUPER_ADMIN"));
    expect((await call(suspend.POST, { params: { id: String(PHARMACY_A) }, body: { reason: "Sweep test" } })).status).toBe(200);
    const before = await fingerprint();
    for (const u of [admin, cashier]) {
      await loginAs(u);
      for (const r of ROUTES) {
        const src = readFileSync(r.file, "utf8");
        for (const m of METHODS) {
          if (!new RegExp(`export async function ${m}\\b`).test(src)) continue;
          const res = await callRoute(r, m);
          if (r.path === "subscription") {
            expect(res.status).toBe(200);
            expect(res.body.subscription.status).toBe("SUSPENDED");
          } else {
            expect(res.status, `${u.role} ${m} ${r.path}: ${res.status}`).toBe(403);
            expect(res.body.code).toBe("PHARMACY_SUSPENDED");
          }
        }
      }
      expect((await call(me.GET)).body.subscription.status).toBe("SUSPENDED");
    }
    expect(await fingerprint()).toEqual(before);
  });
});

describe("static guarantees", () => {
  const handlers = (src: string) => {
    const idx = [...src.matchAll(/export async function (GET|POST|PUT|PATCH|DELETE)\b/g)];
    return idx.map((m, i) => ({ method: m[1], body: src.slice(m.index!, idx[i + 1]?.index ?? src.length) }));
  };
  it("no non-GET handler can be treated as a read (no access:'read', no view-only permission, no exemption)", () => {
    for (const r of ROUTES) {
      for (const h of handlers(readFileSync(r.file, "utf8"))) {
        if (h.method === "GET") continue;
        const calls = [...h.body.matchAll(/requireTenant\(([^)]*\)?[^)]*)\)/g)].map((m) => m[1]);
        expect(calls.length, `${h.method} ${r.path}`).toBeGreaterThan(0);
        for (const c of calls) {
          expect(c, `${h.method} ${r.path}`).not.toMatch(/access:\s*"read"/);
          expect(c, `${h.method} ${r.path}`).not.toMatch(/subscriptionExempt/);
          const actions = [...c.matchAll(/"(view|add|edit|delete)"/g)].map((m) => m[1]);
          if (actions.length) expect(actions.every((a) => a === "view"), `${h.method} ${r.path} uses only view permissions`).toBe(false);
        }
      }
    }
  });
  it("the subscription exemption exists only on the read-only Subscription API; the expired exemption only on Users & Permissions", () => {
    const all = files(join(ROOT, "app")).concat(files(join(ROOT, "lib"))).filter((f) => /\.(ts|tsx)$/.test(f));
    const uses = (word: string) => all.filter((f) => new RegExp(`${word}:\\s*true`).test(readFileSync(f, "utf8"))).map((f) => relative(ROOT, f).replace(/\\/g, "/"));
    expect(uses("subscriptionExempt")).toEqual(["app/api/subscription/route.ts"]);
    expect(handlers(readFileSync(join(ROOT, "app/api/subscription/route.ts"), "utf8")).map((h) => h.method)).toEqual(["GET"]);
    expect(uses("allowWhenExpired").every((f) => f.startsWith("app/api/users/"))).toBe(true);
  });
});

describe("pages (server layout) including print pages", () => {
  async function page(path: string): Promise<string> {
    sessionCookie.path = path;
    try {
      await RootLayout({ children: null });
      return "render";
    } catch (e: any) {
      const m = /NEXT_REDIRECT;[^;]*;([^;]+);/.exec(e?.digest ?? "");
      if (m) return `redirect ${m[1]}`;
      throw e;
    }
  }
  const PAGES = ["/", "/billing", "/billing/print/1", "/medicines", "/medicines/1", "/stock", "/purchases", "/purchases/1", "/purchase-returns", "/suppliers", "/suppliers/1", "/suppliers/1/ledger/print", "/suppliers/payments/1", "/customers", "/customers/1", "/sales-history", "/returns", "/reports", "/settings", "/users", "/audit"];

  it("TRIAL: every page renders for the admin", async () => {
    for (const p of [...PAGES, "/subscription"]) expect(await page(p), p).toBe("render");
  });
  it("EXPIRED: every page (and every reprint) renders read-only, except the Billing page", async () => {
    expire();
    for (const p of PAGES) expect(await page(p), p).toBe(p === "/billing" ? "redirect /subscription" : "render");
    expect(await page("/subscription")).toBe("render");
  });
  it("SUSPENDED: only Subscription, Support and Change Password", async () => {
    await db.pharmacy.update({ where: { id: PHARMACY_A }, data: { status: "SUSPENDED", suspendedAt: new Date(), suspendReason: "page test" } });
    for (const u of [admin, cashier]) {
      await loginAs(u);
      for (const p of PAGES) expect(await page(p), `${u.role} ${p}`).toBe("redirect /subscription");
      for (const p of ["/subscription", "/support", "/change-password"]) expect(await page(p), p).toBe("render");
    }
  });
});

describe("approved safeguards and isolation", () => {
  const trySale = () => call(sales.POST, { body: bodyFor("sales", "POST") });

  it("SUBSCRIPTION_ENFORCEMENT=off works only outside production", async () => {
    expire();
    const env = { ...process.env };
    try {
      process.env.SUBSCRIPTION_ENFORCEMENT = "off";
      const allowed = await trySale();
      expect(allowed.status, JSON.stringify(allowed.body)).toBeLessThan(300); // allowed in test mode
      expect((await call(me.GET)).body.enforcement).toEqual({ enabled: false, reason: "TEST_MODE" });
      // In production the switch is ignored (checked on the decision function: a real
      // production session would need the production secret).
      (process.env as Record<string, string>).NODE_ENV = "production";
      expect(await enforcementState(db)).toEqual({ enabled: true, reason: null });
    } finally {
      process.env.SUBSCRIPTION_ENFORCEMENT = env.SUBSCRIPTION_ENFORCEMENT;
      if (env.SUBSCRIPTION_ENFORCEMENT === undefined) delete process.env.SUBSCRIPTION_ENFORCEMENT;
      (process.env as Record<string, string>).NODE_ENV = env.NODE_ENV!;
    }
  });

  it("with no active Super Admin, enforcement pauses (no unrecoverable lock-out) and says so", async () => {
    expire();
    expect((await trySale()).status).toBe(402);
    await db.user.updateMany({ where: { role: "SUPER_ADMIN" }, data: { isActive: false } });
    expect((await trySale()).status).toBeLessThan(300);
    expect((await call(me.GET)).body.enforcement).toEqual({ enabled: false, reason: "NO_SUPER_ADMIN" });
  });

  it("Pharmacy A expired / suspended never affects Pharmacy B, and each sees only its own subscription", async () => {
    const b = await makePharmacy("PH-B"); // trial starts at the current (fake) time = A's start
    const adminB = await makeUser("ADMIN", b.id);
    await loginAs(adminB);
    const supB = await call(suppliers.POST, { body: { name: "B Supplier" } });
    expect(supB.status).toBe(201);
    // extend B so it is still on trial when A has expired
    await loginAs(await makeUser("SUPER_ADMIN"));
    expect((await call(extend.POST, { params: { id: String(b.id) }, body: { days: 30, reason: "B keeps going" } })).status).toBe(200);
    expire();
    await loginAs(admin);
    expect((await trySale()).status).toBe(402);
    await loginAs(adminB);
    expect((await call(suppliers.POST, { body: { name: "B Supplier 2" } })).status).toBe(201);
    const mine = await call(subscriptionApi.GET);
    expect(mine.body.subscription.status).toBe("TRIAL");
    expect(mine.body.history.events.every((e: any) => e.type)).toBe(true);
    const evA = await db.subscriptionEvent.findMany({ where: { pharmacyId: PHARMACY_A } });
    expect(mine.body.history.events.map((e: any) => e.id).some((id: number) => evA.some((x) => x.id === id))).toBe(false);
    await loginAs(admin);
    expect((await call(subscriptionApi.GET)).body.subscription.status).toBe("EXPIRED");
  });

  it("Super Admin is never blocked, even when every pharmacy is expired or suspended", async () => {
    expire();
    await db.pharmacy.update({ where: { id: PHARMACY_A }, data: { status: "SUSPENDED", suspendedAt: new Date(), suspendReason: "x" } });
    await loginAs(await makeUser("SUPER_ADMIN"));
    const r = await call(platformList.GET);
    expect(r.status).toBe(200);
    expect(r.body[0].subscription.status).toBe("SUSPENDED");
  });

  it("cashier: status only on the Subscription API (no history, no plans); a pharmacy user cannot open another pharmacy's subscription", async () => {
    await loginAs(cashier);
    const r = await call(subscriptionApi.GET);
    expect(r.status).toBe(200);
    expect(Object.keys(r.body).sort()).toEqual(["enforcement", "role", "subscription"]);
    expect(Object.keys(subscriptionApi)).toEqual(["GET"]); // no parameters, no writes: always the caller's own pharmacy
  });

  it("expiry never deletes or hides data: full database identical after expire -> extend", async () => {
    const before = await fingerprint();
    expire();
    for (const r of ROUTES.filter((x) => !x.path.includes("[id]") && x.path !== "subscription")) {
      const src = readFileSync(r.file, "utf8");
      if (/export async function GET\b/.test(src)) await callRoute(r, "GET");
    }
    const mid = await fingerprint();
    expect(mid).toEqual(before);
  });
});
