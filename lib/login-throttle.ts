// Login-attempt protection: failed sign-ins are counted in the database and lead to a
// TEMPORARY lockout. While a counter is locked, the password is not even checked, so
// guessing is impossible during the lockout. Counters are keyed by the TYPED username
// (whether it exists or not, so responses never reveal which usernames exist) and, when
// a trusted proxy reports the client address, by IP as well:
//
//   account        any IP, one username       LOGIN_MAX_FAILURES_PER_ACCOUNT     (10)
//   account + IP   one username from one IP   LOGIN_MAX_FAILURES_PER_ACCOUNT_IP  (5)
//   IP             one IP, all usernames      LOGIN_MAX_FAILURES_PER_IP          (20)
//
// within LOGIN_FAILURE_WINDOW_MINUTES (15); a reached limit locks that counter for
// LOGIN_LOCKOUT_MINUTES (15). A successful sign-in clears the account counters (not the
// IP counter, so one valid account cannot be used to keep guessing others). Invalid
// settings fall back to the defaults. Times use the database clock.
import type { Prisma, PrismaClient } from "@prisma/client";

type Client = PrismaClient | Prisma.TransactionClient;

export type ThrottleConfig = {
  maxPerAccount: number;
  maxPerAccountIp: number;
  maxPerIp: number;
  windowMinutes: number;
  lockMinutes: number;
};

function intSetting(name: string, def: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return def;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : def;
}

export function loginThrottleConfig(): ThrottleConfig {
  return {
    maxPerAccount: intSetting("LOGIN_MAX_FAILURES_PER_ACCOUNT", 10, 3, 1000),
    maxPerAccountIp: intSetting("LOGIN_MAX_FAILURES_PER_ACCOUNT_IP", 5, 3, 1000),
    maxPerIp: intSetting("LOGIN_MAX_FAILURES_PER_IP", 20, 3, 10000),
    windowMinutes: intSetting("LOGIN_FAILURE_WINDOW_MINUTES", 15, 1, 1440),
    lockMinutes: intSetting("LOGIN_LOCKOUT_MINUTES", 15, 1, 1440),
  };
}

type Counter = { key: string; scope: "ACCOUNT" | "ACCOUNT_IP" | "IP"; max: number };

export function throttleCounters(username: string, ip: string | null, cfg = loginThrottleConfig()): Counter[] {
  const u = username.trim().toLowerCase().slice(0, 100);
  const list: Counter[] = [{ key: `acct:${u}`, scope: "ACCOUNT", max: cfg.maxPerAccount }];
  if (ip) {
    list.push({ key: `acctip:${u}|${ip}`, scope: "ACCOUNT_IP", max: cfg.maxPerAccountIp });
    list.push({ key: `ip:${ip}`, scope: "IP", max: cfg.maxPerIp });
  }
  return list;
}

/** Seconds until the longest active lock of these counters ends, or 0 when none is locked. */
export async function lockedSeconds(db: Client, counters: Counter[]): Promise<number> {
  const keys = counters.map((c) => c.key);
  const rows = await db.$queryRaw<{ s: number | null }[]>`
    SELECT CEIL(EXTRACT(EPOCH FROM (MAX("lockedUntil") - now())))::int AS s
    FROM "LoginThrottle" WHERE "key" = ANY(${keys}::text[]) AND "lockedUntil" > now()`;
  return Math.max(0, Number(rows[0]?.s ?? 0));
}

/** Count one failed sign-in on every counter. Returns the scopes that became locked now. */
export async function recordLoginFailure(db: Client, counters: Counter[], cfg = loginThrottleConfig()): Promise<Counter["scope"][]> {
  const win = cfg.windowMinutes;
  const lock = cfg.lockMinutes;
  const keep = Math.max(win, lock) + 1;
  const newlyLocked: Counter["scope"][] = [];
  for (const c of counters) {
    // One atomic statement per counter: a new window starts when the old one has passed.
    const rows = await db.$queryRaw<{ failures: number; locked: boolean }[]>`
      INSERT INTO "LoginThrottle" ("key", "failures", "windowStart", "lockedUntil", "expiresAt")
      VALUES (${c.key}, 1, now(),
              CASE WHEN 1 >= ${c.max}::int THEN now() + make_interval(mins => ${lock}::int) END,
              now() + make_interval(mins => ${keep}::int))
      ON CONFLICT ("key") DO UPDATE SET
        "failures" = CASE WHEN "LoginThrottle"."windowStart" <= now() - make_interval(mins => ${win}::int)
                          THEN 1 ELSE "LoginThrottle"."failures" + 1 END,
        "windowStart" = CASE WHEN "LoginThrottle"."windowStart" <= now() - make_interval(mins => ${win}::int)
                             THEN now() ELSE "LoginThrottle"."windowStart" END,
        "lockedUntil" = CASE WHEN (CASE WHEN "LoginThrottle"."windowStart" <= now() - make_interval(mins => ${win}::int)
                                        THEN 1 ELSE "LoginThrottle"."failures" + 1 END) >= ${c.max}::int
                             THEN now() + make_interval(mins => ${lock}::int) ELSE "LoginThrottle"."lockedUntil" END,
        "expiresAt" = GREATEST(now() + make_interval(mins => ${keep}::int),
                               COALESCE("LoginThrottle"."lockedUntil", now()) + make_interval(mins => 1))
      RETURNING "failures", COALESCE("lockedUntil" > now(), false) AS locked`;
    // Exactly one request reaches the limit (the increment is atomic), so a burst of
    // simultaneous attempts records one lock, not one per request.
    if (rows[0]?.locked && rows[0].failures === c.max) newlyLocked.push(c.scope);
  }
  // Housekeeping: expired counters are removed (indexed, cheap).
  await db.$executeRaw`DELETE FROM "LoginThrottle" WHERE "expiresAt" < now()`;
  return newlyLocked;
}

/** After a successful sign-in: clear that username's counters (the IP counter stays). */
export async function clearAccountFailures(db: Client, counters: Counter[]) {
  const keys = counters.filter((c) => c.scope !== "IP").map((c) => c.key);
  await db.$executeRaw`DELETE FROM "LoginThrottle" WHERE "key" = ANY(${keys}::text[])`;
}

export function lockoutMessage(seconds: number): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return `Too many failed sign-in attempts. Please wait ${minutes} minute${minutes === 1 ? "" : "s"} and try again.`;
}
