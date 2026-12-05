-- RC3.1: medicine VAT classification without guessing.
--  * Medicine.vatExempt becomes three-way: true = VAT exempt, false = VAT applicable,
--    NULL = not classified yet. No default any more: a new medicine is unclassified unless
--    someone chooses.
--  * RC3 (1.3.0-rc3) set every existing medicine to "applicable" (false) by default. Those
--    values were not a verified decision, so they become NULL (not classified) — EXCEPT
--    medicines an admin explicitly classified in RC3 (audit action
--    MEDICINE_VAT_STATUS_CHANGED). Medicines marked exempt (true) were always an explicit
--    choice and are kept.
--  * Sales, returns and purchases are NOT touched: every bill keeps the VAT it was made with.
--  * Pharmacy.unclassifiedVatRule: BLOCK (default) refuses to charge a VAT bill for an
--    unclassified medicine until it is classified; TAXABLE / EXEMPT are explicit admin choices.
--  * ReturnItem.vatAmount: the VAT reversed for each returned medicine.
BEGIN;

CREATE TYPE "UnclassifiedVatRule" AS ENUM ('BLOCK', 'TAXABLE', 'EXEMPT');

ALTER TABLE "Pharmacy" ADD COLUMN     "unclassifiedVatRule" "UnclassifiedVatRule" NOT NULL DEFAULT 'BLOCK';

ALTER TABLE "Medicine" ALTER COLUMN "vatExempt" DROP NOT NULL,
ALTER COLUMN "vatExempt" DROP DEFAULT;

UPDATE "Medicine" m SET "vatExempt" = NULL
WHERE m."vatExempt" = false
  AND NOT EXISTS (
    SELECT 1 FROM "AuditLog" a
    WHERE a."action" = 'MEDICINE_VAT_STATUS_CHANGED' AND a."entity" = 'Medicine'
      AND a."entityId" = m."id"::text AND a."pharmacyId" = m."pharmacyId"
  );

ALTER TABLE "ReturnItem" ADD COLUMN     "vatAmount" DOUBLE PRECISION;

COMMIT;
