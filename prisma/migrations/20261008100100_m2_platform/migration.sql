-- M2 step 2 of 2 — Super Admin, account security, per-user permissions, audit log.
-- Additive only: existing users keep their passwords and rights (no forced password
-- change, token version 0, active). One transaction: on any error nothing changes.
BEGIN;

CREATE TYPE "AuditCategory" AS ENUM ('SECURITY', 'PLATFORM', 'BUSINESS');

ALTER TABLE "User" ADD COLUMN     "isActive" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "lastLoginAt" TIMESTAMP(3),
ADD COLUMN     "mustChangePassword" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "passwordChangedAt" TIMESTAMP(3),
ADD COLUMN     "permissions" JSONB,
ADD COLUMN     "tokenVersion" INTEGER NOT NULL DEFAULT 0;

-- A platform administrator never belongs to a pharmacy; every other user always does.
ALTER TABLE "User" ADD CONSTRAINT "User_platform_role_has_no_pharmacy"
  CHECK (("role" = 'SUPER_ADMIN') = ("pharmacyId" IS NULL));

ALTER TABLE "Pharmacy" ADD COLUMN     "suspendReason" TEXT,
ADD COLUMN     "suspendedAt" TIMESTAMP(3);

CREATE TABLE "AuditLog" (
    "id" SERIAL NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "pharmacyId" INTEGER,
    "actorUserId" INTEGER,
    "actorUsername" TEXT,
    "actorRole" "Role",
    "category" "AuditCategory" NOT NULL,
    "action" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entityId" TEXT,
    "reason" TEXT,
    "metadata" JSONB,
    "ip" TEXT,
    "userAgent" TEXT,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AuditLog_pharmacyId_createdAt_idx" ON "AuditLog"("pharmacyId", "createdAt");
CREATE INDEX "AuditLog_category_createdAt_idx" ON "AuditLog"("category", "createdAt");
CREATE INDEX "AuditLog_action_idx" ON "AuditLog"("action");
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Audit records are append-only: no UPDATE and no DELETE, ever (not even by the app).
CREATE OR REPLACE FUNCTION "audit_append_only"() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'AuditLog is append-only: % is not allowed', TG_OP USING ERRCODE = '42501';
END
$fn$;
CREATE TRIGGER "audit_no_update" BEFORE UPDATE ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION "audit_append_only"();
CREATE TRIGGER "audit_no_delete" BEFORE DELETE ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION "audit_append_only"();

COMMIT;
