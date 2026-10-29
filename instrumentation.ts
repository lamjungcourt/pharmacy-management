// Startup checks (M3, approved rule R8): warn — never stop the app — when
//  - the server clock and the database clock differ by more than 60 seconds;
//  - no active Super Admin exists (subscription enforcement is then paused);
//  - SUBSCRIPTION_ENFORCEMENT=off is set (honoured only outside production).
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { db } = await import("./lib/prisma");
    const rows = await db.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
    const skew = Math.abs(new Date(rows[0].now).getTime() - Date.now());
    if (skew > 60_000) console.warn(`[startup] WARNING: server clock and database clock differ by ${Math.round(skew / 1000)} s. Trial dates are saved with the database clock.`);
    const superAdmins = await db.user.count({ where: { role: "SUPER_ADMIN", isActive: true } });
    if (superAdmins === 0) console.error("[startup] No active Super Admin exists: subscription enforcement is PAUSED. Run `npm run platform:create-superadmin`.");
    if (process.env.SUBSCRIPTION_ENFORCEMENT === "off") {
      console.warn(process.env.NODE_ENV === "production"
        ? "[startup] SUBSCRIPTION_ENFORCEMENT=off is ignored in production."
        : "[startup] SUBSCRIPTION_ENFORCEMENT=off: subscription enforcement DISABLED (test mode).");
    }
  } catch (e) {
    console.error("[startup] Startup checks could not run:", (e as Error).message);
  }
}
