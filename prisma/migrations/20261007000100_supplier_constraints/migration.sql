-- Supplier ledger (phase 2): constraints that existing data must satisfy first.
-- Apply ONLY after the backfill has been applied and its report shows:
--   * no duplicate (supplierId, invoiceNo) purchases
--   * no SupplierPayment with amount <= 0
--   * no Supplier with openingBalance < 0
-- (`npm run db:backfill-supplier-ledger` lists all three under "blocking issues".)

-- All-or-nothing: a failure part-way leaves the database exactly as it was.
BEGIN;

-- DropForeignKey
ALTER TABLE "SupplierPayment" DROP CONSTRAINT "SupplierPayment_supplierId_fkey";

-- DropIndex
DROP INDEX "Purchase_supplierId_invoiceNo_idx";

-- CreateIndex
CREATE UNIQUE INDEX "Purchase_supplierId_invoiceNo_key" ON "Purchase"("supplierId", "invoiceNo");

-- AddForeignKey
ALTER TABLE "SupplierPayment" ADD CONSTRAINT "SupplierPayment_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "SupplierPayment" ADD CONSTRAINT "SupplierPayment_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "Supplier" ADD CONSTRAINT "Supplier_openingBalance_nonnegative" CHECK ("openingBalance" >= 0);

COMMIT;
