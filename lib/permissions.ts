// Per-user permissions inside a pharmacy. Pure TypeScript (no server-only imports) so
// API routes, the Users page and the menu all use the same rules.
//
// * PHARMACY_ADMIN: always everything in their own pharmacy (stored value ignored).
// * CASHIER: what the pharmacy admin ticks. A cashier with no saved permissions gets
//   DEFAULT_CASHIER_PERMISSIONS: billing, sales history / reprint, customer returns,
//   customers, medicine view/add and stock VIEW. Stock adjustment is OFF by default and
//   must be granted explicitly by the Pharmacy Admin ("Stock adjustment" tick).
// * SUPER_ADMIN: no pharmacy permissions at all (platform only).
// Some things are never grantable to a cashier and stay admin-only: users, pharmacy
// settings, audit log, voids, reconciliation, reset and demo data.

export type Action = "view" | "add" | "edit" | "delete";

export const PERMISSION_MODULES = {
  dashboard: ["view"],
  billing: ["add"],
  salesHistory: ["view"],
  returns: ["view", "add"],
  customers: ["view", "add", "edit", "delete"],
  medicines: ["view", "add", "edit", "delete"],
  stock: ["view", "edit"],
  purchases: ["view", "add"],
  purchaseReturns: ["view", "add"],
  suppliers: ["view", "add", "edit", "delete"],
  supplierPayments: ["view", "add"],
  reports: ["view"],
  profit: ["view"],
  export: ["view"],
} as const satisfies Record<string, readonly Action[]>;

export type ModuleKey = keyof typeof PERMISSION_MODULES;
export type Permissions = Partial<Record<ModuleKey, Action[]>>;
export const MODULE_KEYS = Object.keys(PERMISSION_MODULES) as ModuleKey[];

/** Labels shown on the Users page (visible names, no guessing). */
export const MODULE_LABELS: Record<ModuleKey, string> = {
  dashboard: "Dashboard",
  billing: "Billing (new sale)",
  salesHistory: "Sales history / reprint",
  returns: "Customer returns",
  customers: "Customers (edit includes receiving payments)",
  medicines: "Medicines",
  stock: "Stock (edit = stock adjustment, reason required)",
  purchases: "Purchases",
  purchaseReturns: "Purchase returns",
  suppliers: "Suppliers (Party)",
  supplierPayments: "Supplier payments",
  reports: "Reports",
  profit: "Cost price & profit",
  export: "Export to Excel / CSV (only data this user may view)",
};

/** Default cashier access. Stock adjustment (stock: edit) is deliberately not included. */
export const DEFAULT_CASHIER_PERMISSIONS: Permissions = {
  dashboard: ["view"],
  billing: ["add"],
  salesHistory: ["view"],
  returns: ["view", "add"],
  customers: ["view", "add", "edit", "delete"],
  medicines: ["view", "add"],
  stock: ["view"],
};

export function fullPermissions(): Permissions {
  const out: Permissions = {};
  for (const m of MODULE_KEYS) out[m] = [...PERMISSION_MODULES[m]];
  return out;
}

/** Keep only known modules/actions (anything else is dropped, never trusted). */
export function sanitizePermissions(input: unknown): Permissions {
  const out: Permissions = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  for (const m of MODULE_KEYS) {
    const raw = (input as Record<string, unknown>)[m];
    if (!Array.isArray(raw)) continue;
    const allowed = PERMISSION_MODULES[m] as readonly string[];
    const acts = [...new Set(raw.filter((a): a is Action => typeof a === "string" && allowed.includes(a)))];
    // "add/edit/delete" without "view" would be meaningless: viewing is implied.
    if (acts.length && allowed.includes("view") && !acts.includes("view")) acts.unshift("view");
    if (acts.length) out[m] = acts;
  }
  return out;
}

export type Role = "SUPER_ADMIN" | "PHARMACY_ADMIN" | "CASHIER";

export function resolvePermissions(role: Role, stored: unknown): Permissions {
  if (role === "PHARMACY_ADMIN") return fullPermissions();
  if (role !== "CASHIER") return {};
  return stored == null ? { ...DEFAULT_CASHIER_PERMISSIONS } : sanitizePermissions(stored);
}

export function allows(perms: Permissions, module: ModuleKey, action: Action): boolean {
  return !!perms[module]?.includes(action);
}
