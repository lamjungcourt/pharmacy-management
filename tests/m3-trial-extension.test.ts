// M3: trial on pharmacy creation, trial extension, history, plans and Super Admin
// subscription management. All dates use the fake clock.
import { describe, expect, it } from "vitest";
import { testDb as db, PHARMACY_A, makePharmacy } from "./db";
import { call, loginAs, makeUser } from "./helpers";
import { DAY, HOUR, setTestClock } from "@/lib/clock";
import { extendTrial, loadSubscriptionState, TRIAL_MS } from "@/lib/subscription";
import * as pharmacies from "@/app/api/platform/pharmacies/route";
import * as pharmacyDetail from "@/app/api/platform/pharmacies/[id]/route";
import * as extend from "@/app/api/platform/pharmacies/[id]/extend-trial/route";
import * as suspend from "@/app/api/platform/pharmacies/[id]/suspend/route";
import * as reactivate from "@/app/api/platform/pharmacies/[id]/reactivate/route";
import * as summary from "@/app/api/platform/summary/route";
import * as plans from "@/app/api/platform/plans/route";
import * as planDetail from "@/app/api/platform/plans/[id]/route";
import * as subscription from "@/app/api/subscription/route";

const T0 = new Date("2026-11-01T04:15:00.000Z"); // 10:00 Nepal time
const pid = (id: number) => ({ id: String(id) });
const asSuper = async () => { const u = await makeUser("SUPER_ADMIN"); await loginAs(u); return u; };
const iso = (ms: number) => new Date(T0.getTime() + ms).toISOString();

/** A pharmacy created through the Super Admin API at T0 (trial = T0 .. T0+336h). */
async function newPharmacyAtT0(name = "Trial Pharmacy") {
  setTestClock(T0);
  await asSuper();
  const r = await call(pharmacies.POST, { body: { name, admin: { name: "Owner", username: `owner${Math.random().toString(36).slice(2, 8)}` } } });
  expect(r.status).toBe(201);
  return r.body.pharmacy.id as number;
}
const ext = (id: number, days: unknown, reason: unknown = "Customer asked for more time") => call(extend.POST, { params: pid(id), body: { days, reason } });

describe("trial on pharmacy creation", () => {
  it("a new pharmacy gets exactly 14 days (336 h) from its creation time, in the same transaction, audited", async () => {
    const id = await newPharmacyAtT0();
    const sub = await db.subscription.findUniqueOrThrow({ where: { pharmacyId: id } });
    expect(sub.trialStartsAt.toISOString()).toBe(T0.toISOString());
    expect(sub.trialEndsAt.getTime() - sub.trialStartsAt.getTime()).toBe(336 * HOUR);
    expect(sub.originalTrialEndsAt.toISOString()).toBe(sub.trialEndsAt.toISOString());
    const ev = await db.subscriptionEvent.findMany({ where: { pharmacyId: id } });
    expect(ev.map((e) => [e.type, e.source, e.days])).toEqual([["TRIAL_STARTED", "platform", 14]]);
    expect(await db.auditLog.count({ where: { pharmacyId: id, action: "SUBSCRIPTION_TRIAL_STARTED" } })).toBe(1);
    const d = await call(pharmacyDetail.GET, { params: pid(id) });
    expect(d.body.subscription).toMatchObject({ status: "TRIAL", daysLeft: 14, endsAt: iso(TRIAL_MS), trialStartsAt: T0.toISOString() });
  });

  it("a failed pharmacy creation leaves no subscription, history or audit behind", async () => {
    setTestClock(T0);
    await asSuper();
    await makeUser("CASHIER", PHARMACY_A, { username: "taken" });
    const subs = await db.subscription.count();
    const r = await call(pharmacies.POST, { body: { name: "Will Fail", admin: { name: "x", username: "taken" } } });
    expect(r.status).toBe(409);
    expect(await db.subscription.count()).toBe(subs);
    expect(await db.subscriptionEvent.count({ where: { pharmacyId: { not: PHARMACY_A } } })).toBe(0);
  });

  it("status moves TRIAL -> EXPIRED exactly at the end, with days left counting down", async () => {
    const id = await newPharmacyAtT0();
    const at = async (ms: number) => { setTestClock(new Date(T0.getTime() + ms)); return loadSubscriptionState(db, id); };
    expect((await at(0)).daysLeft).toBe(14);
    expect((await at(7 * DAY)).warning).toBe(7);
    expect((await at(TRIAL_MS - 1)).status).toBe("TRIAL");
    expect((await at(TRIAL_MS)).status).toBe("EXPIRED");
  });
});

describe("trial extension rules", () => {
  it("running trial: added to the current end (not to now)", async () => {
    const id = await newPharmacyAtT0();
    setTestClock(new Date(T0.getTime() + 5 * DAY));
    const r = await ext(id, 10);
    expect(r.status).toBe(200);
    expect(r.body.subscription.trialEndsAt).toBe(iso(TRIAL_MS + 10 * DAY));
    const e = await db.subscriptionEvent.findFirstOrThrow({ where: { pharmacyId: id, type: "TRIAL_EXTENDED" } });
    expect(e).toMatchObject({ days: 10, basis: "EXTENDED_RUNNING_TRIAL", previousStatus: "TRIAL", source: "platform", reason: "Customer asked for more time" });
    expect(e.previousTrialEndsAt!.toISOString()).toBe(iso(TRIAL_MS));
    expect(e.newTrialEndsAt!.toISOString()).toBe(iso(TRIAL_MS + 10 * DAY));
  });

  it("after expiry: counted from the current time", async () => {
    const id = await newPharmacyAtT0();
    const later = TRIAL_MS + 20 * DAY + 3 * HOUR;
    setTestClock(new Date(T0.getTime() + later));
    expect((await loadSubscriptionState(db, id)).status).toBe("EXPIRED");
    const r = await ext(id, 7);
    expect(r.body.subscription).toMatchObject({ status: "TRIAL", trialEndsAt: iso(later + 7 * DAY), daysLeft: 7 });
    const e = await db.subscriptionEvent.findFirstOrThrow({ where: { pharmacyId: id, type: "TRIAL_EXTENDED" } });
    expect(e).toMatchObject({ basis: "RESTARTED_AFTER_EXPIRY", previousStatus: "EXPIRED" });
  });

  it("the original trial start/end are never changed; every extension stays in history", async () => {
    const id = await newPharmacyAtT0();
    await ext(id, 3);
    setTestClock(new Date(T0.getTime() + 40 * DAY));
    await ext(id, 5, "Second chance");
    const sub = await db.subscription.findUniqueOrThrow({ where: { pharmacyId: id } });
    expect(sub.trialStartsAt.toISOString()).toBe(T0.toISOString());
    expect(sub.originalTrialEndsAt.toISOString()).toBe(iso(TRIAL_MS));
    expect(sub.trialEndsAt.toISOString()).toBe(iso(40 * DAY + 5 * DAY));
    const ev = await db.subscriptionEvent.findMany({ where: { pharmacyId: id }, orderBy: { id: "asc" } });
    expect(ev.map((e) => [e.type, e.days, e.basis])).toEqual([
      ["TRIAL_STARTED", 14, null],
      ["TRIAL_EXTENDED", 3, "EXTENDED_RUNNING_TRIAL"],
      ["TRIAL_EXTENDED", 5, "RESTARTED_AFTER_EXPIRY"],
    ]);
    expect(await db.auditLog.count({ where: { pharmacyId: id, action: "SUBSCRIPTION_TRIAL_EXTENDED" } })).toBe(2);
  });

  it("refused during a paid period (paid time is never touched)", async () => {
    const id = await newPharmacyAtT0();
    // Test fixture only: paid periods are created by payment approval in M4.
    await db.subscriptionPeriod.create({ data: { pharmacyId: id, planName: "Monthly", months: 1, startsAt: new Date(T0.getTime() + DAY), endsAt: new Date(T0.getTime() + 31 * DAY), source: "TEST_FIXTURE" } });
    setTestClock(new Date(T0.getTime() + 2 * DAY));
    expect((await loadSubscriptionState(db, id)).status).toBe("ACTIVE");
    const before = await db.subscription.findUniqueOrThrow({ where: { pharmacyId: id } });
    const r = await ext(id, 5);
    expect(r.status).toBe(409);
    expect(await db.subscription.findUniqueOrThrow({ where: { pharmacyId: id } })).toEqual(before);
    expect(await db.subscriptionEvent.count({ where: { pharmacyId: id, type: "TRIAL_EXTENDED" } })).toBe(0);
    // once the paid period is over it can be extended again (from now)
    setTestClock(new Date(T0.getTime() + 31 * DAY));
    expect((await ext(id, 5)).status).toBe(200);
  });

  it("days must be 1-365 (whole) and a reason is mandatory; nothing is saved on refusal", async () => {
    const id = await newPharmacyAtT0();
    for (const [days, reason] of [[0, "ok reason"], [366, "ok reason"], [1.5, "ok reason"], ["abc", "ok reason"], [-3, "ok reason"], [null, "ok reason"], [5, ""], [5, "  "], [5, "no"], [5, null]] as const) {
      const r = await ext(id, days, reason);
      expect(r.status, JSON.stringify([days, reason])).toBe(400);
    }
    expect((await ext(id, 1)).status).toBe(200);
    expect((await ext(id, 365)).status).toBe(200);
    expect(await db.subscriptionEvent.count({ where: { pharmacyId: id, type: "TRIAL_EXTENDED" } })).toBe(2);
  });

  it("a suspended pharmacy can be extended but stays SUSPENDED until reactivated", async () => {
    const id = await newPharmacyAtT0();
    await call(suspend.POST, { params: pid(id), body: { reason: "Testing suspension" } });
    const r = await ext(id, 4);
    expect(r.status).toBe(200);
    expect(r.body.subscription.status).toBe("SUSPENDED");
    expect((await db.subscriptionEvent.findFirstOrThrow({ where: { pharmacyId: id, type: "TRIAL_EXTENDED" } })).previousStatus).toBe("SUSPENDED");
    await call(reactivate.POST, { params: pid(id), body: { reason: "Sorted out" } });
    expect((await loadSubscriptionState(db, id)).status).toBe("TRIAL");
    const types = (await db.subscriptionEvent.findMany({ where: { pharmacyId: id }, orderBy: { id: "asc" } })).map((e) => e.type);
    expect(types).toEqual(["TRIAL_STARTED", "SUSPENDED", "TRIAL_EXTENDED", "REACTIVATED"]);
  });

  it("simultaneous extensions are applied one after the other (none lost)", async () => {
    const id = await newPharmacyAtT0();
    const rs = await Promise.all([1, 2, 3, 4].map(() => ext(id, 2)));
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const sub = await db.subscription.findUniqueOrThrow({ where: { pharmacyId: id } });
    expect(sub.trialEndsAt.toISOString()).toBe(iso(TRIAL_MS + 8 * DAY));
    const ev = await db.subscriptionEvent.findMany({ where: { pharmacyId: id, type: "TRIAL_EXTENDED" }, orderBy: { id: "asc" } });
    // each one starts where the previous one ended: an unbroken chain
    for (let i = 1; i < ev.length; i++) expect(ev[i].previousTrialEndsAt!.toISOString()).toBe(ev[i - 1].newTrialEndsAt!.toISOString());
  });

  it("is atomic: if the audit write fails, nothing changes", async () => {
    const id = await newPharmacyAtT0();
    const before = await db.subscription.findUniqueOrThrow({ where: { pharmacyId: id } });
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_fail_audit() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(`CREATE TRIGGER test_fail_audit BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION test_fail_audit()`);
    try {
      expect((await ext(id, 5)).status).toBeGreaterThanOrEqual(400);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER test_fail_audit ON "AuditLog"`);
      await db.$executeRawUnsafe(`DROP FUNCTION test_fail_audit()`);
    }
    expect(await db.subscription.findUniqueOrThrow({ where: { pharmacyId: id } })).toEqual(before);
    expect(await db.subscriptionEvent.count({ where: { pharmacyId: id, type: "TRIAL_EXTENDED" } })).toBe(0);
  });

  it("recovery tool path (no signed-in user): same rules, recorded as recovery-cli", async () => {
    const id = await newPharmacyAtT0();
    await db.$transaction((tx) => extendTrial(tx, { pharmacyId: id, days: 7, reason: "Locked out of platform", actor: null, source: "recovery-cli" }));
    const e = await db.subscriptionEvent.findFirstOrThrow({ where: { pharmacyId: id, type: "TRIAL_EXTENDED" } });
    expect(e).toMatchObject({ source: "recovery-cli", actorUserId: null, days: 7 });
    const a = await db.auditLog.findFirstOrThrow({ where: { pharmacyId: id, action: "SUBSCRIPTION_TRIAL_EXTENDED" } });
    expect(a.metadata).toMatchObject({ source: "recovery-cli" });
    await expect(db.$transaction((tx) => extendTrial(tx, { pharmacyId: id, days: 0, reason: "x y z", actor: null, source: "recovery-cli" }))).rejects.toThrow(/1 to 365/);
  });

  it("only a Super Admin can extend; pharmacy users have no route to do it", async () => {
    const id = await newPharmacyAtT0();
    for (const u of [await makeUser("ADMIN", id), await makeUser("CASHIER", id), await makeUser("ADMIN", PHARMACY_A)]) {
      await loginAs(u);
      expect((await ext(id, 5)).status).toBe(403);
      expect((await ext(PHARMACY_A, 5)).status).toBe(403);
    }
    expect(await db.subscriptionEvent.count({ where: { type: "TRIAL_EXTENDED" } })).toBe(0);
  });
});

describe("Super Admin subscription screens", () => {
  it("list, detail and dashboard show the calculated status (never blocked by any pharmacy's state)", async () => {
    setTestClock(T0);
    const b = await makePharmacy("PH-B"); // trial from T0
    const c = await makePharmacy("PH-C");
    await asSuper();
    await call(suspend.POST, { params: pid(c.id), body: { reason: "Testing suspension" } });
    setTestClock(new Date(T0.getTime() + 10 * DAY)); // B on day 10 -> 4 days left
    await db.subscriptionPeriod.create({ data: { pharmacyId: PHARMACY_A, planName: "Yearly", months: 12, startsAt: new Date(T0.getTime() + 9 * DAY), endsAt: new Date(T0.getTime() + 400 * DAY), source: "TEST_FIXTURE" } });
    const list = await call(pharmacies.GET);
    const by = Object.fromEntries(list.body.map((p: any) => [p.code, p.subscription]));
    expect(by["PH-A"]).toMatchObject({ status: "ACTIVE", paidUntil: iso(400 * DAY) });
    expect(by["PH-B"]).toMatchObject({ status: "TRIAL", daysLeft: 4, warning: 7 });
    expect(by["PH-C"]).toMatchObject({ status: "SUSPENDED" });
    setTestClock(new Date(T0.getTime() + 15 * DAY)); // B expired
    const s = await call(summary.GET);
    expect(s.body.subscriptions).toEqual({ trial: 0, active: 1, expired: 1, suspended: 1, trialEndingIn7Days: 0 });
    const d = await call(pharmacyDetail.GET, { params: pid(c.id) });
    expect(d.body.subscriptionHistory.events.map((e: any) => e.type)).toEqual(["TRIAL_STARTED", "SUSPENDED"]);
  });

  it("plans: list, create, edit price/months, deactivate (never delete), validated and audited", async () => {
    await asSuper();
    const l = await call(plans.GET);
    expect(l.body.map((p: any) => [p.code, p.months, p.price])).toEqual([["MONTHLY", 1, null], ["QUARTERLY", 3, null], ["HALF_YEARLY", 6, null], ["YEARLY", 12, null]]);
    const c = await call(plans.POST, { body: { code: "two_years", name: "Two years", months: 24, price: 24000.5, sortOrder: 50 } });
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ code: "TWO_YEARS", months: 24, price: "24000.5" });
    expect((await call(plans.POST, { body: { code: "TWO_YEARS", name: "Dup", months: 1 } })).status).toBe(409);
    for (const bad of [{ code: "X1", name: "Bad", months: 0 }, { code: "X2", name: "Bad", months: 37 }, { code: "X3", name: "Bad", months: 1, price: -1 }, { code: "X4", name: "Bad", months: 1, price: 1.234 }, { code: "!", name: "Bad", months: 1 }]) {
      expect((await call(plans.POST, { body: bad })).status, JSON.stringify(bad)).toBe(400);
    }
    const monthly = l.body[0];
    const e = await call(planDetail.PUT, { method: "PUT", params: pid(monthly.id), body: { price: 1500 } });
    expect(e.body.price).toBe("1500");
    expect((await call(planDetail.PUT, { method: "PUT", params: pid(monthly.id), body: { isActive: false } })).body.isActive).toBe(false);
    expect(Object.keys(planDetail)).not.toContain("DELETE");
    const actions = (await db.auditLog.findMany({ where: { entity: "SubscriptionPlan" }, orderBy: { id: "asc" } })).map((a) => a.action);
    expect(actions).toEqual(["PLAN_CREATED", "PLAN_UPDATED", "PLAN_UPDATED"]);
    // pharmacy admins only see active plans, read-only
    await loginAs(await makeUser("ADMIN"));
    const mine = await call(subscription.GET);
    expect(mine.body.plans.map((p: any) => p.code)).toEqual(["QUARTERLY", "HALF_YEARLY", "YEARLY", "TWO_YEARS"]);
    expect((await call(plans.GET)).status).toBe(403);
    expect((await call(plans.POST, { body: { code: "HACK", name: "Hack", months: 1 } })).status).toBe(403);
  });
});
