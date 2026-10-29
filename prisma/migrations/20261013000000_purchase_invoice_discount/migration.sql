-- Purchase entry: one invoice-level discount, rounding to the rupee, and an optional
-- CC rate for free items. Additive only: new columns with safe defaults; no existing
-- value is changed (old purchases keep their discounts and totals exactly).
BEGIN;
ALTER TABLE "Purchase" ADD COLUMN "invoiceDiscount" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "Purchase" ADD COLUMN "discountPercent" DOUBLE PRECISION;
ALTER TABLE "Purchase" ADD COLUMN "roundOff" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Purchase" ADD COLUMN "roundingAmount" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "PurchaseItem" ADD COLUMN "ccRate" DOUBLE PRECISION;

ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_invoiceDiscount_check" CHECK ("invoiceDiscount" >= 0);
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_discountPercent_check" CHECK ("discountPercent" IS NULL OR ("discountPercent" >= 0 AND "discountPercent" <= 100));
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_roundingAmount_check" CHECK ("roundingAmount" > -1 AND "roundingAmount" < 1);
ALTER TABLE "PurchaseItem" ADD CONSTRAINT "PurchaseItem_ccRate_check" CHECK ("ccRate" IS NULL OR "ccRate" >= 0);
COMMIT;
