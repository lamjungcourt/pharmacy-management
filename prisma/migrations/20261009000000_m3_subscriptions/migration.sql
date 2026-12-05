-- M3: subscriptions and the 14-day trial.
-- One transaction. Changes no business table. Re-running the trial insert is a no-op
-- (NOT EXISTS), so a trial is never restarted or extended by re-applying this file.
-- All timestamps are stored in UTC, like every other Prisma timestamp in this database.
BEGIN;

-- CreateEnum
CREATE TYPE "SubscriptionEventType" AS ENUM ('TRIAL_STARTED', 'TRIAL_EXTENDED', 'SUSPENDED', 'REACTIVATED');

-- CreateTable
CREATE TABLE "SubscriptionPlan" (
    "id" SERIAL NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "months" INTEGER NOT NULL,
    "price" DECIMAL(12,2),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SubscriptionPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Subscription" (
    "id" SERIAL NOT NULL,
    "pharmacyId" INTEGER NOT NULL,
    "trialStartsAt" TIMESTAMP(3) NOT NULL,
    "originalTrialEndsAt" TIMESTAMP(3) NOT NULL,
    "trialEndsAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Subscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SubscriptionPeriod" (
    "id" SERIAL NOT NULL,
    "pharmacyId" INTEGER NOT NULL,
    "planId" INTEGER,
    "planName" TEXT NOT NULL,
    "months" INTEGER NOT NULL,
    "price" DECIMAL(12,2),
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "source" TEXT NOT NULL,
    "grantedById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubscriptionPeriod_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SubscriptionEvent" (
    "id" SERIAL NOT NULL,
    "pharmacyId" INTEGER NOT NULL,
    "type" "SubscriptionEventType" NOT NULL,
    "source" TEXT NOT NULL,
    "days" INTEGER,
    "reason" TEXT,
    "previousStatus" TEXT,
    "previousTrialEndsAt" TIMESTAMP(3),
    "newTrialEndsAt" TIMESTAMP(3),
    "basis" TEXT,
    "actorUserId" INTEGER,
    "actorUsername" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubscriptionEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SubscriptionPlan_code_key" ON "SubscriptionPlan"("code");

-- CreateIndex
CREATE UNIQUE INDEX "Subscription_pharmacyId_key" ON "Subscription"("pharmacyId");

-- CreateIndex
CREATE INDEX "SubscriptionPeriod_pharmacyId_endsAt_idx" ON "SubscriptionPeriod"("pharmacyId", "endsAt");

-- CreateIndex
CREATE INDEX "SubscriptionEvent_pharmacyId_createdAt_idx" ON "SubscriptionEvent"("pharmacyId", "createdAt");

-- AddForeignKey
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionPeriod" ADD CONSTRAINT "SubscriptionPeriod_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionPeriod" ADD CONSTRAINT "SubscriptionPeriod_planId_fkey" FOREIGN KEY ("planId") REFERENCES "SubscriptionPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionEvent" ADD CONSTRAINT "SubscriptionEvent_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Integrity rules Prisma cannot express ---------------------------------------------
ALTER TABLE "SubscriptionPlan" ADD CONSTRAINT "SubscriptionPlan_months_check" CHECK ("months" BETWEEN 1 AND 36);
ALTER TABLE "SubscriptionPlan" ADD CONSTRAINT "SubscriptionPlan_price_check" CHECK ("price" IS NULL OR "price" >= 0);
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_trial_dates_check"
  CHECK ("originalTrialEndsAt" > "trialStartsAt" AND "trialEndsAt" >= "originalTrialEndsAt");
ALTER TABLE "SubscriptionPeriod" ADD CONSTRAINT "SubscriptionPeriod_dates_check" CHECK ("endsAt" > "startsAt" AND "months" > 0);
ALTER TABLE "SubscriptionEvent" ADD CONSTRAINT "SubscriptionEvent_days_check" CHECK ("days" IS NULL OR "days" BETWEEN 1 AND 365);

-- Append-only history: SubscriptionPeriod and SubscriptionEvent rows can never be
-- changed or deleted.
CREATE OR REPLACE FUNCTION "append_only_row"() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP USING ERRCODE = '42501';
END
$fn$;
CREATE TRIGGER "subscription_period_append_only" BEFORE UPDATE OR DELETE ON "SubscriptionPeriod" FOR EACH ROW EXECUTE FUNCTION "append_only_row"();
CREATE TRIGGER "subscription_event_append_only" BEFORE UPDATE OR DELETE ON "SubscriptionEvent" FOR EACH ROW EXECUTE FUNCTION "append_only_row"();

-- Subscription: never deleted; the original trial and the pharmacy can never change;
-- trialEndsAt can only move forward, and only together with a TRIAL_EXTENDED history
-- row recording exactly that change (so the trial history is never silently overwritten).
CREATE OR REPLACE FUNCTION "subscription_guard"() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Subscription rows cannot be deleted' USING ERRCODE = '42501';
  END IF;
  IF NEW."pharmacyId" <> OLD."pharmacyId"
     OR NEW."trialStartsAt" <> OLD."trialStartsAt"
     OR NEW."originalTrialEndsAt" <> OLD."originalTrialEndsAt" THEN
    RAISE EXCEPTION 'The original trial of a subscription cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF NEW."trialEndsAt" <> OLD."trialEndsAt" THEN
    IF NEW."trialEndsAt" < OLD."trialEndsAt" THEN
      RAISE EXCEPTION 'A trial end can only be moved forward' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM "SubscriptionEvent" e
      WHERE e."pharmacyId" = NEW."pharmacyId" AND e."type" = 'TRIAL_EXTENDED'
        AND e."previousTrialEndsAt" = OLD."trialEndsAt" AND e."newTrialEndsAt" = NEW."trialEndsAt"
    ) THEN
      RAISE EXCEPTION 'A trial end can only change through a recorded trial extension' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER "subscription_guard" BEFORE UPDATE OR DELETE ON "Subscription" FOR EACH ROW EXECUTE FUNCTION "subscription_guard"();

-- Plans: priced later by the Super Admin (NULL = not for sale yet).
INSERT INTO "SubscriptionPlan" ("code", "name", "description", "months", "price", "isActive", "sortOrder", "updatedAt") VALUES
  ('MONTHLY',     'Monthly',     '1 month',   1,  NULL, true, 10, now() AT TIME ZONE 'UTC'),
  ('QUARTERLY',   'Quarterly',   '3 months',  3,  NULL, true, 20, now() AT TIME ZONE 'UTC'),
  ('HALF_YEARLY', 'Half-yearly', '6 months',  6,  NULL, true, 30, now() AT TIME ZONE 'UTC'),
  ('YEARLY',      'Yearly',      '12 months', 12, NULL, true, 40, now() AT TIME ZONE 'UTC');

-- Existing pharmacies (Pharmacy #1, rules R2-R5): a 14-day (336-hour) trial counted from the
-- moment this transaction runs (database clock), exactly 336 hours, not rounded.
INSERT INTO "Subscription" ("pharmacyId", "trialStartsAt", "originalTrialEndsAt", "trialEndsAt", "createdAt", "updatedAt")
SELECT p."id",
       now() AT TIME ZONE 'UTC',
       (now() + interval '336 hours') AT TIME ZONE 'UTC',
       (now() + interval '336 hours') AT TIME ZONE 'UTC',
       now() AT TIME ZONE 'UTC',
       now() AT TIME ZONE 'UTC'
FROM "Pharmacy" p
WHERE NOT EXISTS (SELECT 1 FROM "Subscription" s WHERE s."pharmacyId" = p."id");

INSERT INTO "SubscriptionEvent" ("pharmacyId", "type", "source", "days", "newTrialEndsAt", "createdAt")
SELECT s."pharmacyId", 'TRIAL_STARTED', 'migration', 14, s."trialEndsAt", s."createdAt"
FROM "Subscription" s
WHERE NOT EXISTS (SELECT 1 FROM "SubscriptionEvent" e WHERE e."pharmacyId" = s."pharmacyId" AND e."type" = 'TRIAL_STARTED');

INSERT INTO "AuditLog" ("createdAt", "pharmacyId", "category", "action", "entity", "entityId", "metadata")
SELECT s."createdAt", s."pharmacyId", 'PLATFORM', 'SUBSCRIPTION_TRIAL_STARTED', 'Subscription', s."id"::text,
       jsonb_build_object('source', 'migration', 'trialStartsAt', s."trialStartsAt", 'trialEndsAt', s."trialEndsAt", 'days', 14)
FROM "Subscription" s
WHERE NOT EXISTS (SELECT 1 FROM "AuditLog" a WHERE a."action" = 'SUBSCRIPTION_TRIAL_STARTED' AND a."pharmacyId" = s."pharmacyId");

COMMIT;
