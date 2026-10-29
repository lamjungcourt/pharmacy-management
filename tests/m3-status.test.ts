// M3: subscription status calculation and the clock (pure, fake times).
import { describe, expect, it } from "vitest";
import { DAY, HOUR, advanceTestClock, dbNow, now, setTestClock } from "@/lib/clock";
import { daysLeft, evaluateSubscription, paidUntil, TRIAL_MS } from "@/lib/subscription";
import { subscriptionAllowsPage, canOpenPage } from "@/lib/page-access";
import { DEFAULT_CASHIER_PERMISSIONS } from "@/lib/permissions";
import { testDb } from "./db";

const T0 = new Date("2026-10-08T06:15:00.000Z"); // 12:00 Nepal time
const trial = (start = T0, end = new Date(T0.getTime() + TRIAL_MS)) => ({ trialStartsAt: start, originalTrialEndsAt: end, trialEndsAt: end });
const at = (ms: number) => new Date(T0.getTime() + ms);
const ev = (o: Partial<Parameters<typeof evaluateSubscription>[0]>, when: Date) =>
  evaluateSubscription({ pharmacyStatus: "ACTIVE", subscription: trial(), periods: [], ...o }, when);

describe("14 days = 336 hours", () => {
  it("trial length is exactly 336 hours, not rounded to midnight", () => {
    expect(TRIAL_MS).toBe(336 * HOUR);
    expect(TRIAL_MS).toBe(14 * DAY);
  });
});

describe("status precedence SUSPENDED > ACTIVE > TRIAL > EXPIRED", () => {
  const paid = [{ startsAt: at(-DAY), endsAt: at(30 * DAY) }];
  it("every combination", () => {
    // [suspended, paid running, trial running] -> expected
    const cases: [boolean, boolean, boolean, string][] = [
      [true, true, true, "SUSPENDED"], [true, true, false, "SUSPENDED"], [true, false, true, "SUSPENDED"], [true, false, false, "SUSPENDED"],
      [false, true, true, "ACTIVE"], [false, true, false, "ACTIVE"],
      [false, false, true, "TRIAL"],
      [false, false, false, "EXPIRED"],
    ];
    for (const [susp, p, t, want] of cases) {
      const when = t ? at(DAY) : at(20 * DAY);
      const periods = p ? [{ startsAt: at(-DAY), endsAt: at(40 * DAY) }] : [];
      const s = evaluateSubscription({ pharmacyStatus: susp ? "SUSPENDED" : "ACTIVE", subscription: trial(), periods }, when);
      expect(s.status, JSON.stringify({ susp, p, t })).toBe(want);
    }
    expect(ev({ periods: paid }, at(DAY)).underlying).toBe("ACTIVE");
  });
  it("a pharmacy with no subscription row is EXPIRED (fail closed), or SUSPENDED", () => {
    expect(ev({ subscription: null }, T0).status).toBe("EXPIRED");
    expect(ev({ subscription: null, pharmacyStatus: "SUSPENDED" }, T0).status).toBe("SUSPENDED");
  });
});

describe("exact boundaries", () => {
  const end = TRIAL_MS;
  it("TRIAL until the last millisecond, EXPIRED at exactly trialEndsAt", () => {
    expect(ev({}, at(0)).status).toBe("TRIAL");
    expect(ev({}, at(end - 1)).status).toBe("TRIAL");
    expect(ev({}, at(end)).status).toBe("EXPIRED");
    expect(ev({}, at(end + 1)).status).toBe("EXPIRED");
  });
  it("a paid period covers [startsAt, endsAt)", () => {
    const p = [{ startsAt: at(20 * DAY), endsAt: at(50 * DAY) }];
    expect(ev({ periods: p }, at(20 * DAY - 1)).status).toBe("EXPIRED");
    expect(ev({ periods: p }, at(20 * DAY)).status).toBe("ACTIVE");
    expect(ev({ periods: p }, at(50 * DAY - 1)).status).toBe("ACTIVE");
    expect(ev({ periods: p }, at(50 * DAY)).status).toBe("EXPIRED");
  });
  it("chained / overlapping periods give one continuous paid-until; gaps do not", () => {
    const chained = [{ startsAt: at(0), endsAt: at(30 * DAY) }, { startsAt: at(30 * DAY), endsAt: at(120 * DAY) }, { startsAt: at(100 * DAY), endsAt: at(130 * DAY) }];
    expect(paidUntil(chained, at(DAY))!.toISOString()).toBe(at(130 * DAY).toISOString());
    const gap = [{ startsAt: at(0), endsAt: at(30 * DAY) }, { startsAt: at(31 * DAY), endsAt: at(60 * DAY) }];
    expect(paidUntil(gap, at(DAY))!.toISOString()).toBe(at(30 * DAY).toISOString());
    expect(paidUntil(gap, at(30 * DAY + HOUR))).toBeNull();
    expect(paidUntil([], at(0))).toBeNull();
  });
});

describe("days left = ceil((end - now) / 24h) and warnings at 7 / 3 / 1", () => {
  it("counts", () => {
    expect(ev({}, at(0)).daysLeft).toBe(14);
    expect(ev({}, at(1)).daysLeft).toBe(14); // 13 days 23:59:59.999 -> 14
    expect(ev({}, at(DAY)).daysLeft).toBe(13);
    expect(ev({}, at(TRIAL_MS - 1)).daysLeft).toBe(1);
    expect(ev({}, at(TRIAL_MS)).daysLeft).toBe(0);
    expect(daysLeft(null, T0)).toBe(0);
  });
  it("warning levels", () => {
    const w = (left: number) => ev({}, at(TRIAL_MS - left * DAY)).warning;
    expect(w(14)).toBeNull();
    expect(w(8)).toBeNull();
    expect(w(7)).toBe(7);
    expect(w(4)).toBe(7);
    expect(w(3)).toBe(3);
    expect(w(2)).toBe(3);
    expect(w(1)).toBe(1);
    expect(ev({}, at(TRIAL_MS)).warning).toBeNull(); // expired: banner is red, not a countdown
  });
  it("EXPIRED / SUSPENDED have no end date and 0 days left", () => {
    const s = ev({}, at(TRIAL_MS + DAY));
    expect([s.endsAt, s.daysLeft]).toEqual([null, 0]);
    expect(s.trialEndsAt!.toISOString()).toBe(at(TRIAL_MS).toISOString());
  });
});

describe("fake clock", () => {
  it("replaces both the server clock and the database clock, and moves only when told", async () => {
    setTestClock(T0);
    expect(now().toISOString()).toBe(T0.toISOString());
    expect((await dbNow(testDb)).toISOString()).toBe(T0.toISOString());
    advanceTestClock(TRIAL_MS);
    expect(now().toISOString()).toBe(at(TRIAL_MS).toISOString());
    setTestClock(null);
    const real = await dbNow(testDb);
    expect(Math.abs(real.getTime() - Date.now())).toBeLessThan(60_000);
  });
  it("cannot be used outside automated tests", () => {
    const env = process.env.NODE_ENV;
    try {
      (process.env as Record<string, string>).NODE_ENV = "production";
      expect(() => setTestClock(T0)).toThrow(/automated tests/);
    } finally {
      (process.env as Record<string, string>).NODE_ENV = env!;
    }
  });
});

describe("page rules by subscription state", () => {
  it("SUSPENDED: only Subscription, Support, Change Password", () => {
    for (const p of ["/subscription", "/support", "/change-password"]) expect(subscriptionAllowsPage("SUSPENDED", p, true), p).toBe(true);
    for (const p of ["/", "/medicines", "/billing", "/billing/print/5", "/sales-history", "/suppliers/payments/1", "/suppliers/3/ledger/print", "/reports", "/users", "/settings", "/audit"]) {
      expect(subscriptionAllowsPage("SUSPENDED", p, true), p).toBe(false);
    }
  });
  it("EXPIRED: everything viewable (incl. invoice/receipt/ledger reprints) except the Billing page", () => {
    for (const p of ["/", "/medicines", "/medicines/2", "/stock", "/sales-history", "/billing/print/5", "/returns", "/purchases", "/purchases/3", "/suppliers", "/suppliers/3/ledger/print", "/suppliers/payments/1", "/customers", "/reports", "/users", "/settings", "/audit", "/subscription"]) {
      expect(subscriptionAllowsPage("EXPIRED", p, true), p).toBe(true);
    }
    expect(subscriptionAllowsPage("EXPIRED", "/billing", true)).toBe(false);
    expect(subscriptionAllowsPage("EXPIRED", "/billing/", true)).toBe(false);
    expect(subscriptionAllowsPage("EXPIRED", "/billing", false)).toBe(true); // enforcement paused
    for (const st of ["TRIAL", "ACTIVE"] as const) expect(subscriptionAllowsPage(st, "/billing", true)).toBe(true);
  });
  it("invoice reprint needs sales-history permission (same as its API)", () => {
    expect(canOpenPage({ role: "CASHIER", permissions: DEFAULT_CASHIER_PERMISSIONS }, "/billing/print/5")).toBe(true);
    expect(canOpenPage({ role: "CASHIER", permissions: { billing: ["add"] } }, "/billing/print/5")).toBe(false);
  });
});
