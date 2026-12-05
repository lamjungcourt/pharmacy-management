import { NextRequest, NextResponse } from "next/server";
import { verifySessionToken, SESSION_COOKIE } from "@/lib/session";

const PUBLIC_PATHS = ["/login", "/api/auth/login"];

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  if (
    PUBLIC_PATHS.some((p) => pathname === p) ||
    pathname.startsWith("/_next") ||
    pathname === "/favicon.ico"
  ) {
    return NextResponse.next();
  }

  const token = req.cookies.get(SESSION_COOKIE)?.value;
  const session = token ? await verifySessionToken(token) : null;

  if (!session) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const loginUrl = new URL("/login", req.url);
    loginUrl.searchParams.set("next", pathname);
    return NextResponse.redirect(loginUrl);
  }

  const deny = (to: string) =>
    pathname.startsWith("/api/") ? NextResponse.json({ error: "Forbidden" }, { status: 403 }) : NextResponse.redirect(new URL(to, req.url));
  const under = (paths: string[]) => paths.some((p) => pathname === p || pathname.startsWith(p + "/"));

  // Routing only — every API re-checks role, pharmacy, permissions and session version
  // against the database (lib/tenant.ts). Token role here just sends people to the right
  // area early.
  // Platform (Super Admin) area.
  if (under(["/platform", "/api/platform"])) {
    return session.role === "SUPER_ADMIN" ? NextResponse.next() : deny("/");
  }
  // A Super Admin has no pharmacy: keep them in the platform area.
  if (session.role === "SUPER_ADMIN") {
    if (under(["/api"]) || under(["/support", "/change-password"])) return NextResponse.next();
    return NextResponse.redirect(new URL("/platform", req.url));
  }
  // Pharmacy-admin-only areas. Module pages (purchases, suppliers, reports...) are
  // permission-based and checked by their APIs, so they are not listed here.
  const adminOnly = ["/users", "/api/users", "/api/seed", "/api/reset", "/settings", "/api/admin", "/audit", "/api/audit"];
  if (under(adminOnly) && session.role !== "PHARMACY_ADMIN") return deny("/");

  // Pages: hand the path to the root layout, which checks the user's live permissions
  // (from the database) and redirects before rendering (lib/page-access.ts).
  if (!pathname.startsWith("/api/")) {
    const headers = new Headers(req.headers);
    headers.set("x-pathname", pathname);
    return NextResponse.next({ request: { headers } });
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
