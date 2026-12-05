// Tenant (pharmacy) isolation — the single entry point for every pharmacy business route.
//
//   const ctx = await requireTenant();              // any signed-in pharmacy user
//   const ctx = await requireTenant({ admin: true }); // pharmacy admin only
//   ctx.db.medicine.findMany(...)                    // automatically limited to ctx.pharmacyId
//
// * The pharmacy is resolved from the signed-in user's DATABASE record — never from the
//   request body, URL or cookie contents.
// * `ctx.db` is a Prisma client in which every query on a tenant model is forced into the
//   pharmacy: reads/updates/deletes get `pharmacyId` added to their filter (a record of
//   another pharmacy is simply "not found"), creates get `pharmacyId` set, and a query
//   that names a different pharmacy throws. Nested writes must set pharmacyId themselves
//   (the column is NOT NULL, so a missing value fails loudly).
// * The database itself rejects any row that points at another pharmacy's row and any
//   change of a row's pharmacy (triggers in migration 20261008000200_tenant_contract).
import type { PrismaClient } from "@prisma/client";
import { loadSubscriptionState, enforcementState } from "@/lib/subscription";
import { db } from "./prisma";
import { getSession, type SessionUser } from "./auth";
import { httpError } from "./api-error";
import { allows, resolvePermissions, type Action, type ModuleKey, type Permissions } from "./permissions";

/** Models that belong to a pharmacy (have a `pharmacyId` column). */
export const TENANT_MODELS: ReadonlySet<string> = new Set([
  "User",
  "Medicine",
  "MedicineBatch",
  "Supplier",
  "Customer",
  "SupplierPayment",
  "SupplierPaymentAllocation",
  "CustomerPayment",
  "Purchase",
  "PurchaseReturn",
  "PurchaseReturnItem",
  "PurchaseItem",
  "Sale",
  "SaleItem",
  "Return",
  "ReturnItem",
  "StockTransaction",
  "ImportJob",
  "CustomerAdjustment",
  "CustomerPaymentAllocation",
  "PurchaseDraft",
  "SaleRevision",
]);

/** Same API as PrismaClient; every tenant-model query is limited to one pharmacy. */
export type TenantDb = PrismaClient;

export type TenantContext = CurrentUser & { pharmacyId: number; db: TenantDb };

const FILTER_OPS = new Set([
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "count",
  "aggregate",
  "groupBy",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "delete",
  "deleteMany",
]);
const CREATE_OPS = new Set(["create", "createMany", "createManyAndReturn"]);

function crossTenant(model: string): never {
  // A programming error, never user input: refuse rather than guess.
  throw new Error(`Blocked a ${model} query for another pharmacy`);
}

function scopeData(model: string, data: any, pharmacyId: number): any {
  if (Array.isArray(data)) return data.map((d) => scopeData(model, d, pharmacyId));
  if (!data || typeof data !== "object") return data;
  if (data.pharmacyId !== undefined && data.pharmacyId !== pharmacyId) crossTenant(model);
  return { ...data, pharmacyId };
}

function checkUpdateData(model: string, data: any, pharmacyId: number) {
  if (data && typeof data === "object" && data.pharmacyId !== undefined && data.pharmacyId !== pharmacyId) crossTenant(model);
}

function scopeWhere(model: string, where: any, pharmacyId: number): any {
  if (where && where.pharmacyId !== undefined && where.pharmacyId !== pharmacyId) crossTenant(model);
  return { ...(where ?? {}), pharmacyId };
}

/** Exported for tests. */
export function scopeArgs(model: string, operation: string, args: any, pharmacyId: number): any {
  const a = { ...(args ?? {}) };
  if (FILTER_OPS.has(operation)) {
    a.where = scopeWhere(model, a.where, pharmacyId);
    if (operation.startsWith("update")) checkUpdateData(model, a.data, pharmacyId);
    return a;
  }
  if (CREATE_OPS.has(operation)) {
    a.data = scopeData(model, a.data, pharmacyId);
    return a;
  }
  if (operation === "upsert") {
    a.where = scopeWhere(model, a.where, pharmacyId);
    a.create = scopeData(model, a.create, pharmacyId);
    checkUpdateData(model, a.update, pharmacyId);
    return a;
  }
  // Unknown operation on a tenant model: fail closed.
  throw new Error(`Tenant scoping does not support ${model}.${operation}`);
}

/** A Prisma client limited to one pharmacy. */
export function tenantDb(pharmacyId: number, base: PrismaClient = db): TenantDb {
  if (!Number.isInteger(pharmacyId) || pharmacyId <= 0) throw new Error("tenantDb: invalid pharmacyId");
  return base.$extends({
    name: `tenant-${pharmacyId}`,
    query: {
      $allModels: {
        $allOperations({ model, operation, args, query }) {
          if (!model || !TENANT_MODELS.has(model)) return query(args);
          return query(scopeArgs(model, operation, args, pharmacyId));
        },
      },
    },
  }) as unknown as TenantDb;
}

export type CurrentUser = SessionUser & {
  pharmacyId: number | null;
  pharmacyStatus: "ACTIVE" | "SUSPENDED" | null;
  mustChangePassword: boolean;
  permissions: Permissions;
};

/**
 * The signed-in user, re-read from the database on every call. Returns null when there
 * is no valid session: no/invalid cookie, account deleted or deactivated, or the
 * session was ended by a token-version change (password reset/change, role or
 * permission change, deactivation).
 */
export async function loadCurrentUser(): Promise<CurrentUser | null> {
  const session = await getSession();
  if (!session) return null;
  const user = await db.user.findUnique({
    where: { id: session.id },
    select: {
      id: true, name: true, username: true, role: true, pharmacyId: true, isActive: true,
      tokenVersion: true, mustChangePassword: true, permissions: true, pharmacy: { select: { status: true } },
    },
  });
  if (!user || !user.isActive || user.tokenVersion !== session.tv) return null;
  return {
    id: user.id,
    name: user.name,
    username: user.username,
    role: user.role,
    tv: user.tokenVersion,
    pharmacyId: user.pharmacyId,
    pharmacyStatus: user.pharmacy?.status ?? null,
    mustChangePassword: user.mustChangePassword,
    permissions: resolvePermissions(user.role, user.permissions),
  };
}

/** Any signed-in user. Blocks everything except the password change while a change is required. */
export async function requireUser(opts: { allowPasswordChange?: boolean } = {}): Promise<CurrentUser> {
  const user = await loadCurrentUser();
  if (!user) throw httpError(401, "Unauthorized");
  if (user.mustChangePassword && !opts.allowPasswordChange) {
    throw httpError(403, "You must choose a new password before continuing", { code: "PASSWORD_CHANGE_REQUIRED" });
  }
  return user;
}

type PermissionNeed = [ModuleKey, Action];

/**
 * Route guard for every pharmacy business API. Throws 401 (not signed in / session
 * ended), 403 (Super Admin, no pharmacy, pharmacy suspended, password change required,
 * admin or permission required) and 402 (subscription expired and the request changes
 * data).
 *
 * Subscription (M3): every call is either a READ or a WRITE.
 *  - access defaults to "read" only when every permission asked for is "view";
 *    anything else (no perm, add/edit/delete, admin-only) is a WRITE — fail closed.
 *  - EXPIRED: reads allowed, writes refused (402) except allowWhenExpired (Users &
 *    Permissions only). SUSPENDED: everything refused (403).
 *  - subscriptionExempt: only the pharmacy's own Subscription API (static test).
 */
export async function requireTenant(
  opts: {
    admin?: boolean;
    perm?: PermissionNeed | PermissionNeed[];
    access?: "read" | "write";
    allowWhenExpired?: boolean;
    subscriptionExempt?: boolean;
  } = {}
): Promise<TenantContext> {
  const user = await requireUser();
  if (user.role === "SUPER_ADMIN") throw httpError(403, "Platform administrators cannot open pharmacy business data");
  if (user.pharmacyId == null) throw httpError(403, "This account does not belong to a pharmacy");
  if (user.pharmacyStatus !== "ACTIVE" && !opts.subscriptionExempt) {
    throw httpError(403, "This pharmacy is suspended. Please contact support.", { code: "PHARMACY_SUSPENDED" });
  }
  if (opts.admin && user.role !== "PHARMACY_ADMIN") throw httpError(403, "Forbidden");
  const needs = !opts.perm ? [] : Array.isArray(opts.perm[0]) ? (opts.perm as PermissionNeed[]) : [opts.perm as PermissionNeed];
  for (const [m, a] of needs) if (!allows(user.permissions, m, a)) throw httpError(403, "You do not have permission for this");
  const access = opts.access ?? (needs.length > 0 && needs.every(([, a]) => a === "view") ? "read" : "write");
  if (!opts.subscriptionExempt && access === "write" && !opts.allowWhenExpired) {
    const sub = await loadSubscriptionState(db, user.pharmacyId);
    if (sub.status === "EXPIRED" && (await enforcementState(db)).enabled) {
      throw httpError(402, "Your subscription has expired. Existing records can still be viewed, but changes are blocked until the subscription is renewed.", {
        code: "SUBSCRIPTION_EXPIRED",
      });
    }
  }
  return { ...user, pharmacyId: user.pharmacyId, db: tenantDb(user.pharmacyId) };
}

export type PlatformContext = CurrentUser & { db: PrismaClient };

/**
 * Route guard for Super Admin (platform) APIs. Platform routes may read pharmacies and
 * user accounts only — never business tables (enforced by tests/m2-guards.test.ts).
 */
export async function requireSuperAdmin(): Promise<PlatformContext> {
  const user = await requireUser();
  if (user.role !== "SUPER_ADMIN" || user.pharmacyId != null) throw httpError(403, "Forbidden");
  return { ...user, db };
}
