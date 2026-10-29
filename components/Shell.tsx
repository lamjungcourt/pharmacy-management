"use client";
import { useEffect, useRef } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { LanguageProvider, LanguageSwitcher, useI18n } from "@/lib/i18n";
import LogoutButton from "@/components/LogoutButton";
import SupportFooter from "@/components/SupportFooter";
import { allows, type Action, type ModuleKey, type Permissions } from "@/lib/permissions";
import { canOpenPage, homeFor, subscriptionAllowsPage } from "@/lib/page-access";
import { nepalDateTime } from "@/lib/nepal-time";
import type { SubscriptionSummary } from "@/lib/subscription";

export type ShellUser = {
  name: string;
  role: "SUPER_ADMIN" | "PHARMACY_ADMIN" | "CASHIER";
  pharmacyName: string | null;
  mustChangePassword: boolean;
  permissions: Permissions;
  subscription?: SubscriptionSummary | null;
  enforcement?: { enabled: boolean; reason: "TEST_MODE" | "NO_SUPER_ADMIN" | null } | null;
};

type NavItem = { key: string; label: string; href: string; icon: string; adminOnly?: boolean; need?: [ModuleKey, Action][] };

// The menu only mirrors the rules: every API checks role, pharmacy and permissions itself.
const PHARMACY_NAV: NavItem[] = [
  { key: "dashboard", label: "Dashboard", href: "/", icon: "📊", need: [["dashboard", "view"]] },
  { key: "billing", label: "Billing", href: "/billing", icon: "🧾", need: [["billing", "add"]] },
  { key: "medicines", label: "Medicines", href: "/medicines", icon: "💊", need: [["medicines", "view"]] },
  { key: "stock", label: "Stock", href: "/stock", icon: "📦", need: [["stock", "view"]] },
  { key: "stockLedger", label: "Stock Ledger", href: "/stock/ledger", icon: "📑", need: [["stock", "view"]] },
  { key: "purchases", label: "Purchases", href: "/purchases", icon: "🛒", need: [["purchases", "view"]] },
  { key: "purchaseReturns", label: "Purchase Returns", href: "/purchase-returns", icon: "↪️", need: [["purchaseReturns", "view"]] },
  { key: "suppliersParty", label: "Suppliers (Party)", href: "/suppliers", icon: "🚚", need: [["suppliers", "view"]] },
  { key: "customers", label: "Customers", href: "/customers", icon: "🧑‍🤝‍🧑", need: [["customers", "view"]] },
  { key: "customerLedger", label: "Customer Ledger", href: "/customers/ledger", icon: "📒", need: [["customers", "view"]] },
  { key: "salesHistory", label: "Sales History", href: "/sales-history", icon: "🕑", need: [["salesHistory", "view"]] },
  { key: "returns", label: "Returns", href: "/returns", icon: "↩️", need: [["returns", "view"]] },
  { key: "reports", label: "Reports", href: "/reports", icon: "📈", need: [["reports", "view"], ["profit", "view"]] },
  { key: "importExport", label: "Import / Export", href: "/import-export", icon: "📥", need: [["export", "view"]] },
  { key: "pharmacyProfile", label: "Pharmacy Profile", href: "/settings", icon: "🏥", adminOnly: true },
  { key: "users", label: "Users & Permissions", href: "/users", icon: "👤", adminOnly: true },
  { key: "auditLog", label: "Audit Log", href: "/audit", icon: "🛡️", adminOnly: true },
  // Menu entry for the Pharmacy Admin only; a cashier is sent to the status-only view
  // when the pharmacy is suspended (Q4: no subscription management for cashiers).
  { key: "subscription", label: "Subscription", href: "/subscription", icon: "💳", adminOnly: true },
  { key: "changePassword", label: "Change Password", href: "/change-password", icon: "🔑" },
  { key: "support", label: "Support", href: "/support", icon: "🛟" },
];

const PLATFORM_NAV: NavItem[] = [
  { key: "platformDashboard", label: "Platform Dashboard", href: "/platform", icon: "🌐" },
  { key: "pharmacies", label: "Pharmacies", href: "/platform/pharmacies", icon: "🏥" },
  { key: "plans", label: "Plans", href: "/platform/plans", icon: "🏷️" },
  { key: "superAdmins", label: "Super Admins", href: "/platform/super-admins", icon: "🛡️" },
  { key: "platformAudit", label: "Audit Log", href: "/platform/audit", icon: "📜" },
  { key: "changePassword", label: "Change Password", href: "/change-password", icon: "🔑" },
  { key: "support", label: "Support", href: "/support", icon: "🛟" },
];

/** Status banner for pharmacy users (trial / paid / expired / suspended / enforcement off). */
function SubscriptionBanner({ user }: { user: ShellUser }) {
  const s = user.subscription;
  const enf = user.enforcement;
  if (!s) return null;
  const admin = user.role === "PHARMACY_ADMIN";
  const contact = admin ? "" : " Please contact your Pharmacy Admin.";
  const notes: React.ReactNode[] = [];
  if (enf && !enf.enabled && enf.reason === "TEST_MODE") {
    notes.push(<p key="t" className="subBanner danger">Subscription enforcement disabled (test mode). This setting is ignored in production.</p>);
  }
  if (enf && !enf.enabled && enf.reason === "NO_SUPER_ADMIN" && admin) {
    notes.push(<p key="n" className="subBanner warn">Subscription enforcement is paused because no Super Admin account exists.</p>);
  }
  let main: React.ReactNode = null;
  const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
  if (s.status === "SUSPENDED") {
    main = <p className="subBanner danger" data-status="SUSPENDED">This pharmacy is suspended. Only the Subscription and Support pages are available. No data has been deleted.{contact}</p>;
  } else if (s.status === "EXPIRED") {
    main = (
      <p className="subBanner danger" data-status="EXPIRED">
        Subscription expired{s.trialEndsAt ? ` (free trial ended ${nepalDateTime(s.trialEndsAt)})` : ""}. Existing records can still be viewed and printed, but changes are blocked.{contact}
        {admin && <> <a href="/subscription">View subscription</a></>}
      </p>
    );
  } else if (s.status === "TRIAL") {
    main = (
      <p className={`subBanner ${s.warning ? (s.warning <= 3 ? "urgent" : "warn") : "info"}`} data-status="TRIAL">
        Free trial: {days(s.daysLeft)} left — ends {nepalDateTime(s.endsAt)}.
      </p>
    );
  } else if (s.status === "ACTIVE") {
    main = (
      <p className={`subBanner ${s.warning ? (s.warning <= 3 ? "urgent" : "warn") : "info"}`} data-status="ACTIVE">
        Subscription active until {nepalDateTime(s.endsAt)} ({days(s.daysLeft)} left).
      </p>
    );
  }
  return <>{notes}{main}</>;
}

const ROLE_LABEL = { SUPER_ADMIN: "Super Admin", PHARMACY_ADMIN: "Pharmacy Admin", CASHIER: "Cashier" } as const;

function ShellInner({ children, user }: { children: React.ReactNode; user: ShellUser }) {
  const { t } = useI18n();
  const pathname = usePathname();
  const router = useRouter();
  const platform = user.role === "SUPER_ADMIN";

  // Forced password change: nothing else is usable until a new password is chosen.
  useEffect(() => {
    if (user.mustChangePassword && pathname !== "/change-password") router.replace("/change-password");
  }, [user.mustChangePassword, pathname, router]);

  const nav = platform ? PLATFORM_NAV : PHARMACY_NAV;
  const canOpen = (r: { adminOnly?: boolean; need?: [ModuleKey, Action][] }) =>
    r.adminOnly ? user.role === "PHARMACY_ADMIN" : (r.need ?? []).every(([m, a]) => allows(user.permissions, m, a));
  const enforced = user.enforcement?.enabled ?? true;
  const subStatus = user.subscription?.status ?? null;
  const links = user.mustChangePassword
    ? nav.filter((n) => n.href === "/change-password" || n.href === "/support")
    : nav.filter((n) => canOpen(n) && (!subStatus || subscriptionAllowsPage(subStatus, n.href, enforced)));

  // The server layout already redirects pages this user may not open; this covers
  // client-side navigation. (The APIs refuse the data anyway.)
  const subBlocked = !platform && !user.mustChangePassword && !!subStatus && !subscriptionAllowsPage(subStatus, pathname, enforced);
  const blocked = subBlocked || (!platform && !user.mustChangePassword && !canOpenPage(user, pathname));
  const home = subBlocked ? "/subscription" : homeFor(user);
  // At most one redirect per page, never to the page we are on, and as a full page load
  // so the server layout decides with fresh data (no client-router redirect loops).
  const redirectedFrom = useRef<string | null>(null);
  useEffect(() => {
    if (!blocked || pathname === home || redirectedFrom.current === pathname) return;
    redirectedFrom.current = pathname;
    window.location.replace(home);
  }, [blocked, home, pathname]);

  return (
    <div className="shell">
      <aside>
        <h2>💊 {t("pharmacy")}</h2>
        <LanguageSwitcher />
        <nav>
          {links.map((x) => (
            <Link key={x.href} href={x.href}>
              <span className="navicon">{x.icon}</span>
              {t(x.key, x.label)}
            </Link>
          ))}
        </nav>
      </aside>
      <main>
        <header className="appHeader">
          <b>{platform ? "Platform Administration" : user.pharmacyName ?? t("appTitle")}</b>
          <div className="userbox">
            <span className="who">
              {user.name} <em>({ROLE_LABEL[user.role]})</em>
            </span>
            <LogoutButton label={t("logout")} />
          </div>
        </header>
        {!platform && <SubscriptionBanner user={user} />}
        {user.mustChangePassword && pathname !== "/change-password" ? <section><p>Redirecting to Change Password…</p></section> : blocked ? <section><p>You do not have permission to open this page.</p></section> : children}
        <SupportFooter />
      </main>
    </div>
  );
}

export default function Shell({ children, user }: { children: React.ReactNode; user: ShellUser }) {
  return (
    <LanguageProvider>
      <ShellInner user={user}>{children}</ShellInner>
    </LanguageProvider>
  );
}
