import { NextRequest, NextResponse } from "next/server";
import { verifySessionToken, SESSION_COOKIE } from "@/lib/auth";

const PUBLIC_PATHS = ["/login", "/api/auth/login", "/api/auth/setup-status", "/api/auth/logout"];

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

  // Admin-only pages/APIs (/users, /settings and their API routes) are NOT gated here. This used to
  // check `session.role` from the login JWT, but that value is frozen at login time for up to 12h —
  // if an Admin is demoted to Cashier mid-session, their existing cookie still said "ADMIN" and this
  // would have let them straight through; conversely a Cashier just promoted to Admin would have been
  // wrongly blocked until their cookie refreshed. Role (and the mandatory-password-change flag) must
  // always be re-checked against the database, which middleware can't query — so that enforcement
  // lives entirely in lib/authz.ts's guardAdminPage()/requireAdminContext(), which every one of those
  // pages and API routes already calls. Middleware's job here is only "is there a session at all?".

  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
