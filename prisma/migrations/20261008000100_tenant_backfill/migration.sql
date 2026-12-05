-- M1 step 2 of 3 — tenant BACKFILL.
-- * every existing business row and user belongs to Pharmacy #1;
-- * Pharmacy #1's document-number sequences continue from the highest existing numbers,
--   so no INV / SPR / PRN number is ever reused and existing numbers are unchanged.
-- Only changes the new pharmacyId column. Runs in one transaction.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "Pharmacy" WHERE "id" = 1) THEN
    UPDATE "User" SET "pharmacyId" = 1 WHERE "pharmacyId" IS NULL;
    UPDATE "Medicine" SET "pharmacyId" = 1 WHERE "pharmacyId" IS NULL;
    UPDATE "MedicineBatch" SET "pharmacyId" = 1 WHERE "pharmacyId" IS NULL;
    UPDATE "Supplier" SET "pharmacyId" = 1 WHERE "pharmacyId" IS NULL;
    UPDATE "Customer" SET "pharmacyId" = 1 WHERE "pharmacyId" IS NULL;
    UPDATE "SupplierPayment" SET "pharmacyId" = 1 WHERE "pharmacyId" IS NULL;
    UPDATE "SupplierPaymentAllocation" SET "pharmacyId" = 1 WHERE "pharmacyId" IS NULL;
    UPDATE "CustomerPayment" SET "pharmacyId" = 1 WHERE "pharmacyId" IS NULL;
    UPDATE "Purchase" SET "pharmacyId" = 1 WHERE "pharmacyId" IS NULL;
    UPDATE "PurchaseReturn" SET "pharmacyId" = 1 WHERE "pharmacyId" IS NULL;
    UPDATE "PurchaseReturnItem" SET "pharmacyId" = 1 WHERE "pharmacyId" IS NULL;
    UPDATE "PurchaseItem" SET "pharmacyId" = 1 WHERE "pharmacyId" IS NULL;
    UPDATE "Sale" SET "pharmacyId" = 1 WHERE "pharmacyId" IS NULL;
    UPDATE "SaleItem" SET "pharmacyId" = 1 WHERE "pharmacyId" IS NULL;
    UPDATE "Return" SET "pharmacyId" = 1 WHERE "pharmacyId" IS NULL;
    UPDATE "ReturnItem" SET "pharmacyId" = 1 WHERE "pharmacyId" IS NULL;
    UPDATE "StockTransaction" SET "pharmacyId" = 1 WHERE "pharmacyId" IS NULL;

    INSERT INTO "DocumentSequence" ("pharmacyId", "type", "next")
    SELECT 1, 'SPR', COALESCE(MAX(substring("paymentNo" FROM '^SPR-([0-9]+)$')::INTEGER), 0) + 1 FROM "SupplierPayment"
    ON CONFLICT DO NOTHING;
    INSERT INTO "DocumentSequence" ("pharmacyId", "type", "next")
    SELECT 1, 'PRN', COALESCE(MAX(substring("returnNo" FROM '^PRN-([0-9]+)$')::INTEGER), 0) + 1 FROM "PurchaseReturn"
    ON CONFLICT DO NOTHING;
    INSERT INTO "DocumentSequence" ("pharmacyId", "type", "next")
    SELECT 1, 'INV', COALESCE(MAX(substring("invoiceNo" FROM '^INV-([0-9]+)$')::INTEGER), 0) + 1 FROM "Sale"
    ON CONFLICT DO NOTHING;
    -- Automatic SKUs (MED-00001) used to come from the medicine id; continue after it.
    INSERT INTO "DocumentSequence" ("pharmacyId", "type", "next")
    SELECT 1, 'MED', COALESCE(MAX("id"), 0) + 1 FROM "Medicine"
    ON CONFLICT DO NOTHING;
  END IF;
END $$;

COMMIT;
