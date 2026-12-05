-- M4: import history. One transaction; adds one table and changes no existing table.
BEGIN;

CREATE TYPE "ImportStatus" AS ENUM ('PREVIEW', 'COMMITTED', 'CANCELLED', 'FAILED');

CREATE TABLE "ImportJob" (
    "id" SERIAL NOT NULL,
    "pharmacyId" INTEGER NOT NULL,
    "dataset" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "fileType" TEXT NOT NULL,
    "fileHash" TEXT NOT NULL,
    "status" "ImportStatus" NOT NULL DEFAULT 'PREVIEW',
    "options" JSONB,
    "rows" JSONB NOT NULL,
    "summary" JSONB NOT NULL,
    "result" JSONB,
    "failureReason" TEXT,
    "createdById" INTEGER NOT NULL,
    "createdByUsername" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "committedById" INTEGER,
    "committedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ImportJob_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ImportJob_pharmacyId_createdAt_idx" ON "ImportJob"("pharmacyId", "createdAt");
CREATE INDEX "ImportJob_pharmacyId_fileHash_idx" ON "ImportJob"("pharmacyId", "fileHash");

ALTER TABLE "ImportJob" ADD CONSTRAINT "ImportJob_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Same tenant rule as every business table: a row's pharmacy can never change.
CREATE TRIGGER "tenant_lock_ImportJob" BEFORE UPDATE OF "pharmacyId" ON "ImportJob" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();

-- A finished import (committed, cancelled or failed) is history: it can never change
-- again, and import history is never deleted.
CREATE OR REPLACE FUNCTION "import_job_guard"() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Import history cannot be deleted' USING ERRCODE = '42501';
  END IF;
  IF OLD."status" <> 'PREVIEW' THEN
    RAISE EXCEPTION 'A finished import (%) cannot be changed', OLD."status" USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER "import_job_guard" BEFORE UPDATE OR DELETE ON "ImportJob" FOR EACH ROW EXECUTE FUNCTION "import_job_guard"();

COMMIT;
