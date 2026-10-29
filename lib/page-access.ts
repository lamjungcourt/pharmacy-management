// Which pharmacy pages need which permission. Pure TypeScript, shared by the server
// layout (real redirect before anything renders) and the menu. The APIs behind every
// page check the same permissions again; this only decides whether a page opens.
import { allows, type Action, type ModuleKey, type Permissions } from "@/lib/permissions";

export type PageRule = { href: string; adminOnly?: boolean; need?: [ModuleKey, Action][] };

// Order matters only for readability; the longest matching prefix wins.
export const PAGE_RULES: PageRule[] = [
  { href: "/", need: [["dashboard", "view"]] },
  { href: "/billing", need: [["billing", "add"]] },
  // Invoice reprint: reading a past sale (same permission as its API, sales history).
  { href: "/billing/print", need: [["salesHistory", "view"]] },
  { href: "/medicines", need: [["medicines", "view"]] },
  { href: "/stock", need: [["stock", "view"]] },
  { href: "/purchases", need: [["purchases", "view"]] },
  { href: "/purchase-returns", need: [["purchaseReturns", "view"]] },
  { href: "/suppliers", need: [["suppliers", "view"]] },
  { href: "/suppliers/payments", need: [["supplierPayments", "view"]] },
  { href: "/customers", need: [["customers", "view"]] },
  { href: "/sales-history", need: [["salesHistory", "view"]] },
  { href: "/returns", need: [["returns", "view"]] },
  { href: "/reports", need: [["reports", "view"], ["profit", "view"]] },
  // Import is Pharmacy Admin only (checked by its API); the page also offers Export.
  { href: "/import-export", need: [["export", "view"]] },
  { href: "/settings", adminOnly: true },
  { href: "/users", adminOnly: true },
  { href: "/audit", adminOnly: true },
];

/** The rule for a path, or null when any signed-in pharmacy user may open it (support, change password). */
export function pageRule(pathname: string): PageRule | null {
  const matches = PAGE_RULES.filter((r) => (r.href === "/" ? pathname === "/" : pathname === r.href || pathname.startsWith(r.href + "/")));
  return matches.sort((a, b) => b.href.length - a.href.length)[0] ?? null;
}

type PageUser = { role: "SUPER_ADMIN" | "PHARMACY_ADMIN" | "CASHIER"; permissions: Permissions };

export function canOpenRule(user: PageUser, rule: Pick<PageRule, "adminOnly" | "need"> | null): boolean {
  if (!rule) return true;
  if (rule.adminOnly) return user.role === "PHARMACY_ADMIN";
  return (rule.need ?? []).every(([m, a]) => allows(user.permissions, m, a));
}

export const canOpenPage = (user: PageUser, pathname: string) => canOpenRule(user, pageRule(pathname));

/** First page this user may open (where a blocked request is sent). */
export function homeFor(user: PageUser): string {
  return PAGE_RULES.find((r) => canOpenRule(user, r))?.href ?? "/support";
}

// Subscription (M3) page rules, applied by the server layout on top of permissions.
//  SUSPENDED: only Subscription, Support and Change Password.
//  EXPIRED:   everything stays viewable (read-only); the page whose only purpose is to
//             create records (the Billing page itself — not invoice reprints under
//             /billing/print) goes to the Subscription page instead.
// The APIs enforce the same rules for every request; this only picks the page.
const SUSPENDED_PAGES = ["/subscription", "/support", "/change-password"];
const EXPIRED_WRITE_ONLY_PAGES = ["/billing"];
const under = (pathname: string, p: string) => pathname === p || pathname.startsWith(p + "/");

export function subscriptionAllowsPage(status: "SUSPENDED" | "ACTIVE" | "TRIAL" | "EXPIRED", pathname: string, enforced: boolean): boolean {
  if (status === "SUSPENDED") return SUSPENDED_PAGES.some((p) => under(pathname, p));
  if (status === "EXPIRED" && enforced) return !EXPIRED_WRITE_ONLY_PAGES.includes(pathname.replace(/\/+$/, "") || "/");
  return true;
}
