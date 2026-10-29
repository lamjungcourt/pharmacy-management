import "./globals.css";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { canOpenPage, homeFor, subscriptionAllowsPage } from "@/lib/page-access";
import { enforcementState, loadSubscriptionState, summarize, type SubscriptionSummary } from "@/lib/subscription";
import { getSession } from "@/lib/auth";
import { loadCurrentUser } from "@/lib/tenant";
import { db } from "@/lib/prisma";
import Shell from "@/components/Shell";
import SupportFooter from "@/components/SupportFooter";
import SessionEnded from "@/components/SessionEnded";

export const metadata = {
  title: "Pharmacy Management",
  description: "Pharmacy / Medical Shop Management System",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const token = await getSession();
  // Re-checked against the database: a reset password, changed role/permissions or a
  // deactivated account ends the session here too, not only in the APIs.
  const user = token ? await loadCurrentUser() : null;

  if (!user) {
    // Unauthenticated pages (login) render without the app shell.
    return (
      <html lang="en">
        <body>
          {token ? <SessionEnded /> : children}
          <SupportFooter />
        </body>
      </html>
    );
  }

  // Subscription state of the user's own pharmacy (banner + page rules).
  let subscription: SubscriptionSummary | null = null;
  let enforcement: Awaited<ReturnType<typeof enforcementState>> | null = null;
  if (user.pharmacyId) {
    subscription = summarize(await loadSubscriptionState(db, user.pharmacyId));
    enforcement = await enforcementState(db);
  }

  // Server-side page access: forced password change first, then the subscription state
  // (suspended / expired), then per-user permissions.
  const pathname = (await headers()).get("x-pathname");
  if (pathname && user.role !== "SUPER_ADMIN") {
    if (user.mustChangePassword) {
      if (pathname !== "/change-password" && pathname !== "/support") redirect("/change-password");
    } else if (subscription && !subscriptionAllowsPage(subscription.status, pathname, !!enforcement?.enabled)) {
      redirect("/subscription");
    } else if (!canOpenPage(user, pathname)) {
      redirect(homeFor(user));
    }
  }

  const pharmacy = user.pharmacyId ? await db.pharmacy.findUnique({ where: { id: user.pharmacyId }, select: { name: true } }) : null;
  return (
    <html lang="en">
      <body>
        <Shell user={{ name: user.name, role: user.role, pharmacyName: pharmacy?.name ?? null, mustChangePassword: user.mustChangePassword, permissions: user.permissions, subscription, enforcement }}>
          {children}
        </Shell>
      </body>
    </html>
  );
}
