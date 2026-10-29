// Subscriptions and the 14-day trial (M3).
//
// Status is never stored: evaluateSubscription() calculates it from the dates every
// time, with the precedence SUSPENDED > ACTIVE > TRIAL > EXPIRED.
//   SUSPENDED  pharmacy suspended by a Super Admin
//   ACTIVE     a paid period covers now (paid periods are created in M4)
//   TRIAL      now < trialEndsAt
//   EXPIRED    otherwise (also when a pharmacy has no subscription row at all)
// Saved timestamps use the database clock (dbNow); evaluation uses the server clock
// (now). Tests replace both with a fake clock (lib/clock.ts).
import type { Prisma, PrismaClient } from "@prisma/client";
import { DAY, HOUR, dbNow, now as clockNow } from "@/lib/clock";
import { audit, type AuditActor } from "@/lib/audit";
import { httpError } from "@/lib/api-error";

export const TRIAL_HOURS = 336; // exactly 14 days
export const TRIAL_MS = TRIAL_HOURS * HOUR;
export const MAX_EXTENSION_DAYS = 365;

export type SubscriptionStatus = "SUSPENDED" | "ACTIVE" | "TRIAL" | "EXPIRED";

type Client = PrismaClient | Prisma.TransactionClient;

export type SubscriptionRow = { trialStartsAt: Date; originalTrialEndsAt: Date; trialEndsAt: Date };
export type PeriodRow = { startsAt: Date; endsAt: Date; planName?: string };

export type SubscriptionState = {
  status: SubscriptionStatus;
  /** Status ignoring suspension (what the dates alone say). */
  underlying: Exclude<SubscriptionStatus, "SUSPENDED">;
  hasSubscription: boolean;
  trialStartsAt: Date | null;
  originalTrialEndsAt: Date | null;
  trialEndsAt: Date | null;
  /** End of the paid time that covers now (chained periods), if ACTIVE. */
  paidUntil: Date | null;
  /** End of the current TRIAL or ACTIVE time; null when EXPIRED/SUSPENDED. */
  endsAt: Date | null;
  /** ceil((endsAt - now) / 24h); 0 when not running. */
  daysLeft: number;
  /** Highlight level for banners: 7, 3 or 1 days left (null = no warning). */
  warning: 7 | 3 | 1 | null;
};

/** End of continuous paid time covering `at`, or null. Periods may chain back to back. */
export function paidUntil(periods: PeriodRow[], at: Date): Date | null {
  const t = at.getTime();
  const sorted = [...periods].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  let end: number | null = null;
  for (const p of sorted) {
    const s = p.startsAt.getTime();
    const e = p.endsAt.getTime();
    if (end == null) {
      if (s <= t && t < e) end = e;
    } else if (s <= end && e > end) {
      end = e;
    }
  }
  return end == null ? null : new Date(end);
}

export function daysLeft(end: Date | null, at: Date): number {
  if (!end) return 0;
  const ms = end.getTime() - at.getTime();
  return ms > 0 ? Math.ceil(ms / DAY) : 0;
}

/** Pure status calculation. */
export function evaluateSubscription(
  input: { pharmacyStatus: "ACTIVE" | "SUSPENDED"; subscription: SubscriptionRow | null; periods: PeriodRow[] },
  at: Date
): SubscriptionState {
  const sub = input.subscription;
  const paid = paidUntil(input.periods, at);
  let underlying: SubscriptionState["underlying"];
  let endsAt: Date | null = null;
  if (paid) {
    underlying = "ACTIVE";
    endsAt = paid;
  } else if (sub && at.getTime() < sub.trialEndsAt.getTime()) {
    underlying = "TRIAL";
    endsAt = sub.trialEndsAt;
  } else {
    underlying = "EXPIRED";
  }
  const status: SubscriptionStatus = input.pharmacyStatus === "SUSPENDED" ? "SUSPENDED" : underlying;
  const running = status === "ACTIVE" || status === "TRIAL";
  const left = running ? daysLeft(endsAt, at) : 0;
  return {
    status,
    underlying,
    hasSubscription: !!sub,
    trialStartsAt: sub?.trialStartsAt ?? null,
    originalTrialEndsAt: sub?.originalTrialEndsAt ?? null,
    trialEndsAt: sub?.trialEndsAt ?? null,
    paidUntil: paid,
    endsAt: running ? endsAt : null,
    daysLeft: left,
    warning: !running ? null : left <= 1 ? 1 : left <= 3 ? 3 : left <= 7 ? 7 : null,
  };
}

/** Read and evaluate one pharmacy's subscription. */
export async function loadSubscriptionState(client: Client, pharmacyId: number, at: Date = clockNow()): Promise<SubscriptionState> {
  const p = await client.pharmacy.findUnique({
    where: { id: pharmacyId },
    select: {
      status: true,
      subscription: { select: { trialStartsAt: true, originalTrialEndsAt: true, trialEndsAt: true } },
      subscriptionPeriods: { where: { endsAt: { gt: at } }, select: { startsAt: true, endsAt: true, planName: true } },
    },
  });
  if (!p) throw httpError(404, "Not found");
  return evaluateSubscription({ pharmacyStatus: p.status, subscription: p.subscription, periods: p.subscriptionPeriods }, at);
}

/** JSON-friendly summary for banners, the dashboard and APIs. */
export function summarize(s: SubscriptionState) {
  return {
    status: s.status,
    underlying: s.underlying,
    hasSubscription: s.hasSubscription,
    trialStartsAt: s.trialStartsAt?.toISOString() ?? null,
    originalTrialEndsAt: s.originalTrialEndsAt?.toISOString() ?? null,
    trialEndsAt: s.trialEndsAt?.toISOString() ?? null,
    paidUntil: s.paidUntil?.toISOString() ?? null,
    endsAt: s.endsAt?.toISOString() ?? null,
    daysLeft: s.daysLeft,
    warning: s.warning,
  };
}
export type SubscriptionSummary = ReturnType<typeof summarize>;

/**
 * Whether subscription enforcement is on. It is off only in two approved cases (M0 R8):
 *  - SUBSCRIPTION_ENFORCEMENT=off outside production (test installations; ignored in production);
 *  - no active Super Admin exists (nobody could extend a trial — avoids an unrecoverable lock).
 */
export async function enforcementState(client: Client): Promise<{ enabled: boolean; reason: "TEST_MODE" | "NO_SUPER_ADMIN" | null }> {
  if (process.env.SUBSCRIPTION_ENFORCEMENT === "off" && process.env.NODE_ENV !== "production") return { enabled: false, reason: "TEST_MODE" };
  const superAdmins = await client.user.count({ where: { role: "SUPER_ADMIN", isActive: true } });
  if (superAdmins === 0) return { enabled: false, reason: "NO_SUPER_ADMIN" };
  return { enabled: true, reason: null };
}

const actorFields = (actor: AuditActor) => ({ actorUserId: actor?.id ?? null, actorUsername: actor?.username ?? null });

/** New pharmacy: a 14-day (336 h) trial from the database clock, in the caller's transaction. */
export async function startTrial(tx: Prisma.TransactionClient, pharmacyId: number, actor: AuditActor, req?: Request | null) {
  const start = await dbNow(tx);
  const end = new Date(start.getTime() + TRIAL_MS);
  const sub = await tx.subscription.create({ data: { pharmacyId, trialStartsAt: start, originalTrialEndsAt: end, trialEndsAt: end } });
  await tx.subscriptionEvent.create({
    data: { pharmacyId, type: "TRIAL_STARTED", source: "platform", days: 14, newTrialEndsAt: end, createdAt: start, ...actorFields(actor) },
  });
  await audit(tx, {
    pharmacyId, actor, category: "PLATFORM", action: "SUBSCRIPTION_TRIAL_STARTED", entity: "Subscription", entityId: sub.id,
    metadata: { source: "platform", trialStartsAt: start.toISOString(), trialEndsAt: end.toISOString(), days: 14 }, request: req,
  });
  return sub;
}

/**
 * Trial extension (Super Admin or the recovery CLI only). 1–365 days, reason required.
 *  - trial still running  -> current trial end + days
 *  - trial/paid time over -> now + days
 *  - paid period running  -> refused (paid time is never touched)
 * A suspended pharmacy can be extended; it stays suspended until reactivated.
 * The subscription row is locked, so simultaneous extensions apply one after another.
 */
export async function extendTrial(
  tx: Prisma.TransactionClient,
  input: { pharmacyId: number; days: unknown; reason: unknown; actor: AuditActor; source: "platform" | "recovery-cli"; request?: Request | null }
) {
  const days = Number(input.days);
  if (!Number.isInteger(days) || days < 1 || days > MAX_EXTENSION_DAYS) throw httpError(400, `Days must be a whole number from 1 to ${MAX_EXTENSION_DAYS}`);
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (reason.length < 3) throw httpError(400, "A reason (at least 3 characters) is required");
  if (reason.length > 500) throw httpError(400, "Reason is too long (max 500 characters)");

  const locked = await tx.$queryRaw<{ id: number }[]>`SELECT "id" FROM "Subscription" WHERE "pharmacyId" = ${input.pharmacyId} FOR UPDATE`;
  if (locked.length === 0) throw httpError(404, "This pharmacy has no subscription record");
  const at = await dbNow(tx);
  const state = await loadSubscriptionState(tx, input.pharmacyId, at);
  if (state.underlying === "ACTIVE") throw httpError(409, "This pharmacy has a paid period running; a trial cannot be extended during paid time");
  const previous = state.trialEndsAt!;
  const running = state.underlying === "TRIAL";
  const base = running ? previous : at;
  const next = new Date(base.getTime() + days * DAY);

  await tx.subscriptionEvent.create({
    data: {
      pharmacyId: input.pharmacyId, type: "TRIAL_EXTENDED", source: input.source, days, reason,
      previousStatus: state.status, previousTrialEndsAt: previous, newTrialEndsAt: next,
      basis: running ? "EXTENDED_RUNNING_TRIAL" : "RESTARTED_AFTER_EXPIRY", createdAt: at, ...actorFields(input.actor),
    },
  });
  const sub = await tx.subscription.update({ where: { pharmacyId: input.pharmacyId }, data: { trialEndsAt: next } });
  await audit(tx, {
    pharmacyId: input.pharmacyId, actor: input.actor, category: "PLATFORM", action: "SUBSCRIPTION_TRIAL_EXTENDED", entity: "Subscription",
    entityId: sub.id, reason,
    metadata: {
      source: input.source, days, previousStatus: state.status, previousTrialEndsAt: previous.toISOString(),
      newTrialEndsAt: next.toISOString(), basis: running ? "EXTENDED_RUNNING_TRIAL" : "RESTARTED_AFTER_EXPIRY",
    },
    request: input.request,
  });
  return { subscription: sub, state: await loadSubscriptionState(tx, input.pharmacyId, at) };
}

/** History row for suspend / reactivate (called inside the pharmacy status transaction). */
export async function recordStatusEvent(
  tx: Prisma.TransactionClient,
  pharmacyId: number,
  type: "SUSPENDED" | "REACTIVATED",
  previousStatus: SubscriptionStatus,
  reason: string,
  actor: AuditActor
) {
  const at = await dbNow(tx);
  await tx.subscriptionEvent.create({ data: { pharmacyId, type, source: "platform", reason, previousStatus, createdAt: at, ...actorFields(actor) } });
}

/** Full history for display (oldest first) plus paid periods. */
export async function subscriptionHistory(client: Client, pharmacyId: number) {
  const [events, periods] = await Promise.all([
    client.subscriptionEvent.findMany({ where: { pharmacyId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    client.subscriptionPeriod.findMany({ where: { pharmacyId }, orderBy: { startsAt: "asc" } }),
  ]);
  return {
    events: events.map((e) => ({
      id: e.id, type: e.type, source: e.source, days: e.days, reason: e.reason, previousStatus: e.previousStatus,
      previousTrialEndsAt: e.previousTrialEndsAt?.toISOString() ?? null, newTrialEndsAt: e.newTrialEndsAt?.toISOString() ?? null,
      basis: e.basis, actorUsername: e.actorUsername, createdAt: e.createdAt.toISOString(),
    })),
    periods: periods.map((p) => ({
      id: p.id, planName: p.planName, months: p.months, price: p.price?.toString() ?? null,
      startsAt: p.startsAt.toISOString(), endsAt: p.endsAt.toISOString(), source: p.source, createdAt: p.createdAt.toISOString(),
    })),
  };
}

export function planJson(p: { id: number; code: string; name: string; description: string | null; months: number; price: Prisma.Decimal | null; isActive: boolean; sortOrder: number }) {
  return { id: p.id, code: p.code, name: p.name, description: p.description, months: p.months, price: p.price?.toString() ?? null, isActive: p.isActive, sortOrder: p.sortOrder };
}

/** Status of every pharmacy (platform screens). */
export async function loadAllSubscriptionStates(client: Client, at: Date = clockNow()): Promise<Map<number, SubscriptionState>> {
  const rows = await client.pharmacy.findMany({
    select: {
      id: true,
      status: true,
      subscription: { select: { trialStartsAt: true, originalTrialEndsAt: true, trialEndsAt: true } },
      subscriptionPeriods: { where: { endsAt: { gt: at } }, select: { startsAt: true, endsAt: true } },
    },
  });
  return new Map(rows.map((p) => [p.id, evaluateSubscription({ pharmacyStatus: p.status, subscription: p.subscription, periods: p.subscriptionPeriods }, at)]));
}
