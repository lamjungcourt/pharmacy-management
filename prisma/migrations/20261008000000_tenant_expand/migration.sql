-- M1 step 1 of 3 — tenant EXPAND (additive only; the previous app build keeps working).
-- * creates the Pharmacy table and DocumentSequence table;
-- * creates Pharmacy #1 (code PH-0001) from the single ShopSettings row, ONLY if this
--   database already has settings or any business data (an empty database gets none);
-- * adds a NULLABLE "pharmacyId" column to every tenant table (filled in step 2).
-- Runs in one transaction: on any error nothing is changed.
BEGIN;

CREATE TYPE "PharmacyStatus" AS ENUM ('ACTIVE', 'DEACTIVATED');

CREATE TABLE "Pharmacy" (
    "id" SERIAL NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "panVat" TEXT,
    "regNo" TEXT,
    "email" TEXT,
    "address" TEXT,
    "phone" TEXT,
    "logoUrl" TEXT,
    "allowExpiredSales" BOOLEAN NOT NULL DEFAULT false,
    "vatRate" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "status" "PharmacyStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Pharmacy_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Pharmacy_code_key" ON "Pharmacy"("code");

CREATE TABLE "DocumentSequence" (
    "pharmacyId" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "next" INTEGER NOT NULL,
    CONSTRAINT "DocumentSequence_pkey" PRIMARY KEY ("pharmacyId","type")
);
ALTER TABLE "DocumentSequence" ADD CONSTRAINT "DocumentSequence_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Pharmacy #1 = the existing single pharmacy (rule R1). Profile copied 1:1 from ShopSettings id 1.
INSERT INTO "Pharmacy" ("id", "code", "name", "panVat", "regNo", "email", "address", "phone", "logoUrl", "allowExpiredSales", "vatRate", "status", "createdAt", "updatedAt")
SELECT 1, 'PH-0001', COALESCE(s."name", 'My Pharmacy'), s."panVat", s."regNo", s."email", s."address", s."phone", s."logoUrl",
       COALESCE(s."allowExpiredSales", false), COALESCE(s."vatRate", 0), 'ACTIVE', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM (SELECT 1) AS one
LEFT JOIN "ShopSettings" s ON s."id" = 1
WHERE EXISTS (SELECT 1 FROM "ShopSettings")
   OR EXISTS (SELECT 1 FROM "User") OR EXISTS (SELECT 1 FROM "Medicine") OR EXISTS (SELECT 1 FROM "Supplier")
   OR EXISTS (SELECT 1 FROM "Customer") OR EXISTS (SELECT 1 FROM "Purchase") OR EXISTS (SELECT 1 FROM "Sale");
SELECT setval(pg_get_serial_sequence('"Pharmacy"', 'id'), COALESCE((SELECT MAX("id") FROM "Pharmacy"), 1), (SELECT COUNT(*) > 0 FROM "Pharmacy"));

ALTER TABLE "User" ADD COLUMN "pharmacyId" INTEGER;
ALTER TABLE "Medicine" ADD COLUMN "pharmacyId" INTEGER;
ALTER TABLE "MedicineBatch" ADD COLUMN "pharmacyId" INTEGER;
ALTER TABLE "Supplier" ADD COLUMN "pharmacyId" INTEGER;
ALTER TABLE "Customer" ADD COLUMN "pharmacyId" INTEGER;
ALTER TABLE "SupplierPayment" ADD COLUMN "pharmacyId" INTEGER;
ALTER TABLE "SupplierPaymentAllocation" ADD COLUMN "pharmacyId" INTEGER;
ALTER TABLE "CustomerPayment" ADD COLUMN "pharmacyId" INTEGER;
ALTER TABLE "Purchase" ADD COLUMN "pharmacyId" INTEGER;
ALTER TABLE "PurchaseReturn" ADD COLUMN "pharmacyId" INTEGER;
ALTER TABLE "PurchaseReturnItem" ADD COLUMN "pharmacyId" INTEGER;
ALTER TABLE "PurchaseItem" ADD COLUMN "pharmacyId" INTEGER;
ALTER TABLE "Sale" ADD COLUMN "pharmacyId" INTEGER;
ALTER TABLE "SaleItem" ADD COLUMN "pharmacyId" INTEGER;
ALTER TABLE "Return" ADD COLUMN "pharmacyId" INTEGER;
ALTER TABLE "ReturnItem" ADD COLUMN "pharmacyId" INTEGER;
ALTER TABLE "StockTransaction" ADD COLUMN "pharmacyId" INTEGER;

COMMIT;
