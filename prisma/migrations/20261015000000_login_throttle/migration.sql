-- Login-attempt protection (forward-only, additive): one new table, no existing row changes.
-- Failed sign-in counters keyed by the typed username and/or trusted client IP; not tenant
-- data (sign-in happens before a pharmacy is known). Rows expire on their own.

BEGIN;

-- CreateTable
CREATE TABLE "LoginThrottle" (
    "key" VARCHAR(200) NOT NULL,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "windowStart" TIMESTAMPTZ(3) NOT NULL,
    "lockedUntil" TIMESTAMPTZ(3),
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "LoginThrottle_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE INDEX "LoginThrottle_expiresAt_idx" ON "LoginThrottle"("expiresAt");

COMMIT;
