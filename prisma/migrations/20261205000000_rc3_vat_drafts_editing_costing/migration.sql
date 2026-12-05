-- RC3: VAT snapshot on sales and returns, VAT-exempt items, VAT-inclusive pricing mode,
-- MRP ceiling switch, purchase VAT %, landed costing, purchase drafts, sale revisions.
-- Forward-only and additive: only new nullable / defaulted columns and two new tables.
-- No existing value is changed — sales, returns and purchases recorded before RC3 keep
-- exactly their stored amounts (their new VAT snapshot columns stay NULL).
BEGIN;

-- CreateEnum
CREATE TYPE "VatPricingMode" AS ENUM ('EXCLUSIVE', 'INCLUSIVE');

-- CreateEnum
CREATE TYPE "PurchaseDraftStatus" AS ENUM ('DRAFT', 'FINALIZED', 'DELETED');

-- AlterTable
ALTER TABLE "Pharmacy" ADD COLUMN     "enforceMrpCeiling" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "vatPricingMode" "VatPricingMode" NOT NULL DEFAULT 'EXCLUSIVE';

-- AlterTable
ALTER TABLE "Medicine" ADD COLUMN     "vatExempt" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "MedicineBatch" ADD COLUMN     "landedCost" DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "Purchase" ADD COLUMN     "landedCharges" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "PurchaseItem" ADD COLUMN     "landedUnitCost" DOUBLE PRECISION,
ADD COLUMN     "vatRate" DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "Sale" ADD COLUMN     "editCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "editedAt" TIMESTAMP(3),
ADD COLUMN     "exemptAmount" DOUBLE PRECISION,
ADD COLUMN     "taxableAmount" DOUBLE PRECISION,
ADD COLUMN     "vatMode" "VatPricingMode",
ADD COLUMN     "vatRate" DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "SaleItem" ADD COLUMN     "vatAmount" DOUBLE PRECISION,
ADD COLUMN     "vatExempt" BOOLEAN;

-- AlterTable
ALTER TABLE "Return" ADD COLUMN     "vatAmount" DOUBLE PRECISION;

-- CreateTable
CREATE TABLE "PurchaseDraft" (
    "id" SERIAL NOT NULL,
    "pharmacyId" INTEGER NOT NULL,
    "status" "PurchaseDraftStatus" NOT NULL DEFAULT 'DRAFT',
    "supplierId" INTEGER,
    "invoiceNo" TEXT,
    "data" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "purchaseId" INTEGER,
    "createdById" INTEGER,
    "updatedById" INTEGER,
    "finalizedById" INTEGER,
    "finalizedAt" TIMESTAMP(3),
    "deletedById" INTEGER,
    "deletedAt" TIMESTAMP(3),
    "deleteReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PurchaseDraft_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SaleRevision" (
    "id" SERIAL NOT NULL,
    "pharmacyId" INTEGER NOT NULL,
    "saleId" INTEGER NOT NULL,
    "revisionNo" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "reason" TEXT NOT NULL,
    "editedById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SaleRevision_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseDraft_purchaseId_key" ON "PurchaseDraft"("purchaseId");

-- CreateIndex
CREATE INDEX "PurchaseDraft_pharmacyId_status_idx" ON "PurchaseDraft"("pharmacyId", "status");

-- CreateIndex
CREATE INDEX "SaleRevision_pharmacyId_idx" ON "SaleRevision"("pharmacyId");

-- CreateIndex
CREATE UNIQUE INDEX "SaleRevision_saleId_revisionNo_key" ON "SaleRevision"("saleId", "revisionNo");

-- AddForeignKey
ALTER TABLE "PurchaseDraft" ADD CONSTRAINT "PurchaseDraft_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseDraft" ADD CONSTRAINT "PurchaseDraft_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleRevision" ADD CONSTRAINT "SaleRevision_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleRevision" ADD CONSTRAINT "SaleRevision_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Same tenant rules as every business table.
CREATE TRIGGER "tenant_lock_PurchaseDraft" BEFORE UPDATE OF "pharmacyId" ON "PurchaseDraft" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_ref_PurchaseDraft_purchaseId" BEFORE INSERT OR UPDATE OF "purchaseId", "pharmacyId" ON "PurchaseDraft" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Purchase', 'purchaseId');
CREATE TRIGGER "tenant_lock_SaleRevision" BEFORE UPDATE OF "pharmacyId" ON "SaleRevision" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_ref_SaleRevision_saleId" BEFORE INSERT OR UPDATE OF "saleId", "pharmacyId" ON "SaleRevision" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Sale', 'saleId');

-- Sale history before each edit is permanent.
CREATE TRIGGER "sale_revision_append_only" BEFORE UPDATE OR DELETE ON "SaleRevision" FOR EACH ROW EXECUTE FUNCTION "append_only_row"();
ALTER TABLE "SaleRevision" ADD CONSTRAINT "SaleRevision_reason_check" CHECK (length(btrim("reason")) >= 3);

-- Sane VAT rates.
ALTER TABLE "Sale" ADD CONSTRAINT "Sale_vatRate_check" CHECK ("vatRate" IS NULL OR ("vatRate" >= 0 AND "vatRate" <= 100));
ALTER TABLE "PurchaseItem" ADD CONSTRAINT "PurchaseItem_vatRate_check" CHECK ("vatRate" IS NULL OR ("vatRate" >= 0 AND "vatRate" <= 100));
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_landedCharges_check" CHECK ("landedCharges" >= 0);

COMMIT;
