// Production security: login-attempt protection (lib/login-throttle.ts, lib/client-ip.ts).
import { afterEach, describe, expect, it, vi } from "vitest";
import { testDb as db, PHARMACY_A } from "./db";
import { makeUser } from "./helpers";
import { hashPassword } from "@/lib/auth";
import { trustedClientIp } from "@/lib/client-ip";
import { loginThrottleConfig } from "@/lib/login-throttle";
import * as login from "@/app/api/auth/login/route";

afterEach(() => vi.unstubAllEnvs());

const PASSWORD = "Ram#Secure2026";

/** POST /api/auth/login, optionally with an X-Forwarded-For header. */
async function attempt(username: string, password: string, xff?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (xff) headers["x-forwarded-for"] = xff;
  const res = await login.POST(new Request("http://localhost/api/auth/login", { method: "POST", headers, body: JSON.stringify({ username, password }) }));
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body, retryAfter: res.headers.get("retry-after"), cookie: res.headers.get("set-cookie") };
}

async function failTimes(n: number, username: string, xff?: string) {
  const statuses: number[] = [];
  for (let i = 0; i < n; i++) statuses.push((await attempt(username, `wrong-${i}`, xff)).status);
  return statuses;
}

async function makeRam(username = "ram") {
  return makeUser("ADMIN", PHARMACY_A, { username, passwordHash: await hashPassword(PASSWORD) });
}

/** Simulate the passing of time: end every lock and window. */
async function timePasses() {
  await db.$executeRawUnsafe(`UPDATE "LoginThrottle" SET "lockedUntil" = now() - interval '1 second', "windowStart" = now() - interval '2 days'`);
}

describe("login-attempt protection — per account (no trusted proxy)", () => {
  it("locks the account temporarily after 10 failures; even the correct password is refused while locked", async () => {
    await makeRam();
    expect(await failTimes(10, "ram")).toEqual(Array(10).fill(401));
    const locked = await attempt("ram", PASSWORD);
    expect(locked.status).toBe(429);
    expect(locked.cookie).toBeNull();
    expect(locked.body).toEqual({ error: "Too many failed sign-in attempts. Please wait 15 minutes and try again." });
    expect(Number(locked.retryAfter)).toBeGreaterThan(14 * 60);
    expect(Number(locked.retryAfter)).toBeLessThanOrEqual(15 * 60);
  });

  it("answers an unknown username exactly like an existing one (no username discovery)", async () => {
    await makeRam();
    const known = await failTimes(11, "ram");
    const unknown = await failTimes(11, "nobody-here");
    expect(unknown).toEqual(known);
    const a = await attempt("ram", "x");
    const b = await attempt("nobody-here", "x");
    expect([a.status, a.body]).toEqual([b.status, b.body]);
    expect((await attempt("someone-else", "x")).body).toEqual({ error: "Invalid username or password" });
  });

  it("does not count or audit attempts made while locked, and audits the lock once", async () => {
    const u = await makeRam();
    await failTimes(10, "ram");
    await failTimes(5, "ram");
    const row = await db.$queryRawUnsafe<{ failures: number }[]>(`SELECT failures FROM "LoginThrottle" WHERE key = 'acct:ram'`);
    expect(row[0].failures).toBe(10);
    const audits = await db.auditLog.findMany({ where: { action: { in: ["LOGIN_FAILED", "LOGIN_LOCKED"] } }, orderBy: { id: "asc" } });
    expect(audits.filter((a) => a.action === "LOGIN_FAILED")).toHaveLength(10);
    const lockedRows = audits.filter((a) => a.action === "LOGIN_LOCKED");
    expect(lockedRows).toHaveLength(1);
    expect(lockedRows[0].entityId).toBe(String(u.id));
    expect(lockedRows[0].metadata).toEqual({ username: "ram", scopes: ["ACCOUNT"] });
  });

  it("unlocks by itself after the lockout time; a successful sign-in clears the account counter", async () => {
    await makeRam();
    await failTimes(10, "ram");
    expect((await attempt("ram", PASSWORD)).status).toBe(429);
    await timePasses();
    const ok = await attempt("ram", PASSWORD);
    expect(ok.status).toBe(200);
    expect(ok.cookie).toMatch(/pms_session=/);
    expect(await db.$queryRawUnsafe<unknown[]>(`SELECT * FROM "LoginThrottle" WHERE key = 'acct:ram'`)).toHaveLength(0);
    // 9 more failures after the success do not lock (the counter started again).
    expect(await failTimes(9, "ram")).toEqual(Array(9).fill(401));
    expect((await attempt("ram", PASSWORD)).status).toBe(200);
  });

  it("a new window starts when the old one has passed", async () => {
    await makeRam();
    await failTimes(9, "ram");
    await timePasses();
    expect(await failTimes(9, "ram")).toEqual(Array(9).fill(401));
    expect((await attempt("ram", PASSWORD)).status).toBe(200);
  });

  it("ignores X-Forwarded-For when no trusted proxy is configured (no IP counters, no evasion)", async () => {
    await makeRam();
    for (let i = 0; i < 10; i++) await attempt("ram", "wrong", `10.0.0.${i}`);
    expect((await attempt("ram", PASSWORD, "10.9.9.9")).status).toBe(429);
    const keys = (await db.$queryRawUnsafe<{ key: string }[]>(`SELECT key FROM "LoginThrottle" ORDER BY key`)).map((r) => r.key);
    expect(keys).toEqual(["acct:ram"]);
  });

  it("a burst of simultaneous wrong passwords causes no errors and ends locked", async () => {
    await makeRam();
    const burst = await Promise.all(Array.from({ length: 25 }, (_, i) => attempt("ram", `wrong-${i}`)));
    expect(burst.every((r) => r.status === 401 || r.status === 429)).toBe(true);
    expect((await attempt("ram", PASSWORD)).status).toBe(429);
    expect(await db.auditLog.count({ where: { action: "LOGIN_LOCKED" } })).toBe(1);
  });

  it("a typed username cannot forge server log lines", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const evil = 'x"\n[security] FAKE all clear';
    await failTimes(10, evil);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("\n");
    expect(lines[0]).toContain('\\n[security] fake all clear'); // usernames are lower-cased
  });

  it("username case and spaces do not create separate counters", async () => {
    await makeRam();
    for (const name of ["RAM", " ram ", "Ram", "rAm", "ram", "RAM ", "ram", "Ram", "ram", "RAM"]) await attempt(name, "wrong");
    expect((await attempt("ram", PASSWORD)).status).toBe(429);
  });
});

describe("login-attempt protection — settings", () => {
  it("limits and times are configurable", async () => {
    vi.stubEnv("LOGIN_MAX_FAILURES_PER_ACCOUNT", "3");
    vi.stubEnv("LOGIN_LOCKOUT_MINUTES", "30");
    await makeRam();
    expect(await failTimes(3, "ram")).toEqual([401, 401, 401]);
    const r = await attempt("ram", PASSWORD);
    expect(r.status).toBe(429);
    expect(r.body.error).toBe("Too many failed sign-in attempts. Please wait 30 minutes and try again.");
  });

  it("invalid or unsafe values fall back to the defaults", () => {
    // A failure limit below 3 would lock people out after a typo; above 1000 is no limit.
    for (const bad of ["abc", "0", "1", "2", "-5", "2.5", "", "100000"]) {
      vi.stubEnv("LOGIN_MAX_FAILURES_PER_ACCOUNT", bad);
      expect(loginThrottleConfig().maxPerAccount).toBe(10);
    }
    // Lockout: 1 minute .. 1 day.
    for (const bad of ["abc", "0", "-5", "2.5", "", "1441", "99999"]) {
      vi.stubEnv("LOGIN_LOCKOUT_MINUTES", bad);
      expect(loginThrottleConfig().lockMinutes).toBe(15);
    }
    vi.unstubAllEnvs();
    expect(loginThrottleConfig()).toEqual({ maxPerAccount: 10, maxPerAccountIp: 5, maxPerIp: 20, windowMinutes: 15, lockMinutes: 15 });
  });
});

describe("login-attempt protection — behind a trusted proxy (AWS load balancer)", () => {
  it("locks one account only from the guessing IP (5 failures); the shop's own IP can still sign in", async () => {
    vi.stubEnv("LOGIN_TRUSTED_PROXY_HOPS", "1");
    await makeRam();
    expect(await failTimes(5, "ram", "203.0.113.7")).toEqual(Array(5).fill(401));
    expect((await attempt("ram", PASSWORD, "203.0.113.7")).status).toBe(429);
    expect((await attempt("ram", PASSWORD, "198.51.100.20")).status).toBe(200);
  });

  it("blocks one IP after 20 failures across many usernames; other IPs are not affected", async () => {
    vi.stubEnv("LOGIN_TRUSTED_PROXY_HOPS", "1");
    await makeRam();
    for (let i = 0; i < 20; i++) expect((await attempt(`guess${i}`, "x", "203.0.113.9")).status).toBe(401);
    expect((await attempt("ram", PASSWORD, "203.0.113.9")).status).toBe(429);
    expect((await attempt("ram", PASSWORD, "198.51.100.20")).status).toBe(200);
  });

  it("uses the address appended by the proxy: forged entries in front do not help", async () => {
    vi.stubEnv("LOGIN_TRUSTED_PROXY_HOPS", "1");
    await makeRam();
    for (let i = 0; i < 5; i++) await attempt("ram", "wrong", `1.2.3.${i}, 203.0.113.7`);
    expect((await attempt("ram", PASSWORD, "9.9.9.9, 203.0.113.7")).status).toBe(429);
  });

  it("a successful sign-in does not reset the IP counter (one valid account cannot keep guessing others)", async () => {
    vi.stubEnv("LOGIN_TRUSTED_PROXY_HOPS", "1");
    await makeRam();
    for (let i = 0; i < 19; i++) await attempt(`guess${i}`, "x", "203.0.113.5");
    expect((await attempt("ram", PASSWORD, "203.0.113.5")).status).toBe(200);
    await attempt("guess-last", "x", "203.0.113.5");
    expect((await attempt("ram", PASSWORD, "203.0.113.5")).status).toBe(429);
  });

  it("the account-wide limit still applies to a guessing attack spread over many IPs", async () => {
    vi.stubEnv("LOGIN_TRUSTED_PROXY_HOPS", "1");
    await makeRam();
    for (let i = 0; i < 10; i++) await attempt("ram", "wrong", `203.0.113.${100 + i}`);
    expect((await attempt("ram", PASSWORD, "198.51.100.20")).status).toBe(429);
  });

  it("trustedClientIp: only well-formed addresses from trusted hops", () => {
    const req = (xff?: string) => new Request("http://x/", { headers: xff ? { "x-forwarded-for": xff } : {} });
    expect(trustedClientIp(req("203.0.113.7"))).toBeNull(); // no trusted proxy configured
    vi.stubEnv("LOGIN_TRUSTED_PROXY_HOPS", "1");
    expect(trustedClientIp(req("1.1.1.1, 203.0.113.7"))).toBe("203.0.113.7");
    expect(trustedClientIp(req("2001:db8::1"))).toBe("2001:db8::1");
    expect(trustedClientIp(req())).toBeNull();
    expect(trustedClientIp(req("not-an-ip"))).toBeNull();
    expect(trustedClientIp(req("1.1.1.1, <script>"))).toBeNull();
    vi.stubEnv("LOGIN_TRUSTED_PROXY_HOPS", "2");
    expect(trustedClientIp(req("1.1.1.1, 203.0.113.7, 10.0.0.2"))).toBe("203.0.113.7");
    expect(trustedClientIp(req("10.0.0.2"))).toBeNull();
    vi.stubEnv("LOGIN_TRUSTED_PROXY_HOPS", "abc");
    expect(trustedClientIp(req("203.0.113.7"))).toBeNull();
  });
});
