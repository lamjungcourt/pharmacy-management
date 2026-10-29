// Static guarantee (M1): every pharmacy business API goes through requireTenant() and
// never uses the unscoped database client. A new route that forgets the guard fails here.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { apiError } from "@/lib/api-error";

const ROOT = join(__dirname, "..");
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
const rel = (p: string) => relative(ROOT, p).replace(/\\/g, "/");

// Sign-in itself cannot require a signed-in pharmacy user.
const PUBLIC_ROUTES = new Set(["app/api/auth/login/route.ts", "app/api/auth/logout/route.ts", "app/api/auth/me/route.ts"]);
// Only these files may import the raw, unscoped client (sign-in, the guards, and reading
// the signed-in user's own pharmacy name for the page header).
const RAW_DB_ALLOWED = new Set([
  "lib/prisma.ts", "lib/tenant.ts", "app/layout.tsx",
  "app/api/auth/login/route.ts", "app/api/auth/logout/route.ts", "app/api/auth/me/route.ts", "app/api/auth/change-password/route.ts",
  // M3: reads the signed-in pharmacy's own subscription rows (platform tables, keyed by
  // the pharmacyId from requireTenant — checked in tests/m3-enforcement.test.ts).
  "app/api/subscription/route.ts",
]);
/** The guard each area must use. */
function requiredGuard(r: string): RegExp {
  if (r.startsWith("app/api/platform/")) return /requireSuperAdmin\(/;
  if (r === "app/api/auth/change-password/route.ts") return /requireUser\(\{ allowPasswordChange: true \}\)/;
  return /requireTenant\(/;
}

describe("tenant guards (static)", () => {
  const routes = files(join(ROOT, "app", "api")).filter((f) => f.endsWith("route.ts"));

  it("every API route calls its area's guard in every handler (requireTenant / requireSuperAdmin)", () => {
    expect(routes.length).toBeGreaterThan(25);
    for (const f of routes) {
      const r = rel(f);
      if (PUBLIC_ROUTES.has(r)) continue;
      const src = readFileSync(f, "utf8");
      const handlers = [...src.matchAll(/export async function (GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => m.index!);
      expect(handlers.length, r).toBeGreaterThan(0);
      handlers.forEach((start, i) => {
        const body = src.slice(start, handlers[i + 1] ?? src.length);
        // DELETE handlers that only answer 405 need no data access.
        if (/status: 405/.test(body) && !/db\./.test(body)) return;
        expect(body, `${r}: handler #${i + 1} must call ${requiredGuard(r)}`).toMatch(requiredGuard(r));
      });
    }
  });

  it("no route or library outside the tenant layer imports the unscoped database client", () => {
    const all = [...files(join(ROOT, "app")), ...files(join(ROOT, "lib")), ...files(join(ROOT, "components"))].filter((f) => /\.(ts|tsx)$/.test(f));
    const offenders = all
      .filter((f) => /from\s+["'](@\/lib\/prisma|\.\/prisma|\.\.\/lib\/prisma)["']/.test(readFileSync(f, "utf8")))
      .map(rel)
      .filter((r) => !RAW_DB_ALLOWED.has(r));
    expect(offenders).toEqual([]);
  });

  it("old unscoped guards are gone", () => {
    const auth = readFileSync(join(ROOT, "lib", "auth.ts"), "utf8");
    expect(auth).not.toMatch(/export async function require(Admin|Session)/);
  });

  it("a database tenant-guard error never reveals another pharmacy", async () => {
    const res = apiError(new Error("Cross-pharmacy reference rejected: Sale.customerId = 9 belongs to pharmacy 2, row belongs to pharmacy 1"));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
  });
});
