-- M1 step 3 of 3 — tenant CONTRACT. Run only after step 2 (every row has a pharmacy).
-- * "pharmacyId" becomes required on every business table (User stays nullable for
--   future platform accounts) and references Pharmacy;
-- * SKU, barcode, sale invoice no., SPR/PRN numbers and idempotency keys become unique
--   per pharmacy (existing values are unchanged);
-- * same-pharmacy triggers: a row can only reference rows of its own pharmacy, and a
--   row's pharmacy can never be changed. (Triggers are invisible to Prisma; they are
--   tested in tests/tenant-isolation.test.ts.)
-- If any row still has no pharmacy, SET NOT NULL fails and the whole step is rolled back.
BEGIN;

DROP INDEX "Medicine_sku_key";
DROP INDEX "Medicine_barcode_key";
DROP INDEX "SupplierPayment_paymentNo_key";
DROP INDEX "SupplierPayment_idempotencyKey_key";
DROP INDEX "Purchase_idempotencyKey_key";
DROP INDEX "Purchase_supplierId_invoiceNo_key";
DROP INDEX "PurchaseReturn_returnNo_key";
DROP INDEX "Sale_invoiceNo_key";

ALTER TABLE "Medicine" ALTER COLUMN "pharmacyId" SET NOT NULL;
ALTER TABLE "MedicineBatch" ALTER COLUMN "pharmacyId" SET NOT NULL;
ALTER TABLE "Supplier" ALTER COLUMN "pharmacyId" SET NOT NULL;
ALTER TABLE "Customer" ALTER COLUMN "pharmacyId" SET NOT NULL;
ALTER TABLE "SupplierPayment" ALTER COLUMN "pharmacyId" SET NOT NULL;
ALTER TABLE "SupplierPaymentAllocation" ALTER COLUMN "pharmacyId" SET NOT NULL;
ALTER TABLE "CustomerPayment" ALTER COLUMN "pharmacyId" SET NOT NULL;
ALTER TABLE "Purchase" ALTER COLUMN "pharmacyId" SET NOT NULL;
ALTER TABLE "PurchaseReturn" ALTER COLUMN "pharmacyId" SET NOT NULL;
ALTER TABLE "PurchaseReturnItem" ALTER COLUMN "pharmacyId" SET NOT NULL;
ALTER TABLE "PurchaseItem" ALTER COLUMN "pharmacyId" SET NOT NULL;
ALTER TABLE "Sale" ALTER COLUMN "pharmacyId" SET NOT NULL;
ALTER TABLE "SaleItem" ALTER COLUMN "pharmacyId" SET NOT NULL;
ALTER TABLE "Return" ALTER COLUMN "pharmacyId" SET NOT NULL;
ALTER TABLE "ReturnItem" ALTER COLUMN "pharmacyId" SET NOT NULL;
ALTER TABLE "StockTransaction" ALTER COLUMN "pharmacyId" SET NOT NULL;

CREATE INDEX "User_pharmacyId_idx" ON "User"("pharmacyId");
CREATE INDEX "Medicine_pharmacyId_idx" ON "Medicine"("pharmacyId");
CREATE UNIQUE INDEX "Medicine_pharmacyId_sku_key" ON "Medicine"("pharmacyId", "sku");
CREATE UNIQUE INDEX "Medicine_pharmacyId_barcode_key" ON "Medicine"("pharmacyId", "barcode");
CREATE INDEX "MedicineBatch_pharmacyId_idx" ON "MedicineBatch"("pharmacyId");
CREATE INDEX "Supplier_pharmacyId_idx" ON "Supplier"("pharmacyId");
CREATE INDEX "Customer_pharmacyId_idx" ON "Customer"("pharmacyId");
CREATE INDEX "SupplierPayment_pharmacyId_idx" ON "SupplierPayment"("pharmacyId");
CREATE UNIQUE INDEX "SupplierPayment_pharmacyId_paymentNo_key" ON "SupplierPayment"("pharmacyId", "paymentNo");
CREATE UNIQUE INDEX "SupplierPayment_pharmacyId_idempotencyKey_key" ON "SupplierPayment"("pharmacyId", "idempotencyKey");
CREATE INDEX "SupplierPaymentAllocation_pharmacyId_idx" ON "SupplierPaymentAllocation"("pharmacyId");
CREATE INDEX "CustomerPayment_pharmacyId_idx" ON "CustomerPayment"("pharmacyId");
CREATE INDEX "Purchase_pharmacyId_idx" ON "Purchase"("pharmacyId");
CREATE UNIQUE INDEX "Purchase_pharmacyId_supplierId_invoiceNo_key" ON "Purchase"("pharmacyId", "supplierId", "invoiceNo");
CREATE UNIQUE INDEX "Purchase_pharmacyId_idempotencyKey_key" ON "Purchase"("pharmacyId", "idempotencyKey");
CREATE INDEX "PurchaseReturn_pharmacyId_idx" ON "PurchaseReturn"("pharmacyId");
CREATE UNIQUE INDEX "PurchaseReturn_pharmacyId_returnNo_key" ON "PurchaseReturn"("pharmacyId", "returnNo");
CREATE INDEX "PurchaseReturnItem_pharmacyId_idx" ON "PurchaseReturnItem"("pharmacyId");
CREATE INDEX "PurchaseItem_pharmacyId_idx" ON "PurchaseItem"("pharmacyId");
CREATE INDEX "Sale_pharmacyId_idx" ON "Sale"("pharmacyId");
CREATE UNIQUE INDEX "Sale_pharmacyId_invoiceNo_key" ON "Sale"("pharmacyId", "invoiceNo");
CREATE INDEX "SaleItem_pharmacyId_idx" ON "SaleItem"("pharmacyId");
CREATE INDEX "Return_pharmacyId_idx" ON "Return"("pharmacyId");
CREATE INDEX "ReturnItem_pharmacyId_idx" ON "ReturnItem"("pharmacyId");
CREATE INDEX "StockTransaction_pharmacyId_idx" ON "StockTransaction"("pharmacyId");

ALTER TABLE "User" ADD CONSTRAINT "User_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Medicine" ADD CONSTRAINT "Medicine_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MedicineBatch" ADD CONSTRAINT "MedicineBatch_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Supplier" ADD CONSTRAINT "Supplier_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Customer" ADD CONSTRAINT "Customer_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SupplierPayment" ADD CONSTRAINT "SupplierPayment_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SupplierPaymentAllocation" ADD CONSTRAINT "SupplierPaymentAllocation_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomerPayment" ADD CONSTRAINT "CustomerPayment_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PurchaseReturn" ADD CONSTRAINT "PurchaseReturn_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PurchaseReturnItem" ADD CONSTRAINT "PurchaseReturnItem_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PurchaseItem" ADD CONSTRAINT "PurchaseItem_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Sale" ADD CONSTRAINT "Sale_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SaleItem" ADD CONSTRAINT "SaleItem_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Return" ADD CONSTRAINT "Return_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ReturnItem" ADD CONSTRAINT "ReturnItem_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "StockTransaction" ADD CONSTRAINT "StockTransaction_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A row may only point at rows of the same pharmacy.
CREATE OR REPLACE FUNCTION "tenant_check_ref"() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  parent_table text := TG_ARGV[0];
  fk_col text := TG_ARGV[1];
  ref_id integer;
  parent_pharmacy integer;
  parent_found boolean;
BEGIN
  EXECUTE format('SELECT ($1).%I', fk_col) INTO ref_id USING NEW;
  IF ref_id IS NULL THEN
    RETURN NEW;
  END IF;
  EXECUTE format('SELECT true, "pharmacyId" FROM %I WHERE "id" = $1', parent_table) INTO parent_found, parent_pharmacy USING ref_id;
  -- A missing parent is reported by the foreign key itself.
  IF parent_found AND parent_pharmacy IS DISTINCT FROM NEW."pharmacyId" THEN
    RAISE EXCEPTION 'Cross-pharmacy reference rejected: %.% = % belongs to pharmacy %, row belongs to pharmacy %',
      TG_TABLE_NAME, fk_col, ref_id, parent_pharmacy, NEW."pharmacyId"
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;

-- A row's pharmacy is permanent (only a not-yet-assigned NULL may be set).
CREATE OR REPLACE FUNCTION "tenant_lock_pharmacy"() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF OLD."pharmacyId" IS NOT NULL AND NEW."pharmacyId" IS DISTINCT FROM OLD."pharmacyId" THEN
    RAISE EXCEPTION 'The pharmacy of a % row cannot be changed (id %)', TG_TABLE_NAME, OLD."id" USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER "tenant_lock_User" BEFORE UPDATE OF "pharmacyId" ON "User" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_lock_Medicine" BEFORE UPDATE OF "pharmacyId" ON "Medicine" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_lock_MedicineBatch" BEFORE UPDATE OF "pharmacyId" ON "MedicineBatch" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_lock_Supplier" BEFORE UPDATE OF "pharmacyId" ON "Supplier" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_lock_Customer" BEFORE UPDATE OF "pharmacyId" ON "Customer" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_lock_SupplierPayment" BEFORE UPDATE OF "pharmacyId" ON "SupplierPayment" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_lock_SupplierPaymentAllocation" BEFORE UPDATE OF "pharmacyId" ON "SupplierPaymentAllocation" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_lock_CustomerPayment" BEFORE UPDATE OF "pharmacyId" ON "CustomerPayment" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_lock_Purchase" BEFORE UPDATE OF "pharmacyId" ON "Purchase" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_lock_PurchaseReturn" BEFORE UPDATE OF "pharmacyId" ON "PurchaseReturn" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_lock_PurchaseReturnItem" BEFORE UPDATE OF "pharmacyId" ON "PurchaseReturnItem" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_lock_PurchaseItem" BEFORE UPDATE OF "pharmacyId" ON "PurchaseItem" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_lock_Sale" BEFORE UPDATE OF "pharmacyId" ON "Sale" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_lock_SaleItem" BEFORE UPDATE OF "pharmacyId" ON "SaleItem" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_lock_Return" BEFORE UPDATE OF "pharmacyId" ON "Return" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_lock_ReturnItem" BEFORE UPDATE OF "pharmacyId" ON "ReturnItem" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_lock_StockTransaction" BEFORE UPDATE OF "pharmacyId" ON "StockTransaction" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();

CREATE TRIGGER "tenant_ref_MedicineBatch_medicineId" BEFORE INSERT OR UPDATE OF "medicineId", "pharmacyId" ON "MedicineBatch" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Medicine', 'medicineId');
CREATE TRIGGER "tenant_ref_MedicineBatch_supplierId" BEFORE INSERT OR UPDATE OF "supplierId", "pharmacyId" ON "MedicineBatch" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Supplier', 'supplierId');
CREATE TRIGGER "tenant_ref_StockTransaction_medicineId" BEFORE INSERT OR UPDATE OF "medicineId", "pharmacyId" ON "StockTransaction" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Medicine', 'medicineId');
CREATE TRIGGER "tenant_ref_StockTransaction_batchId" BEFORE INSERT OR UPDATE OF "batchId", "pharmacyId" ON "StockTransaction" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('MedicineBatch', 'batchId');
CREATE TRIGGER "tenant_ref_StockTransaction_supplierId" BEFORE INSERT OR UPDATE OF "supplierId", "pharmacyId" ON "StockTransaction" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Supplier', 'supplierId');
CREATE TRIGGER "tenant_ref_StockTransaction_customerId" BEFORE INSERT OR UPDATE OF "customerId", "pharmacyId" ON "StockTransaction" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Customer', 'customerId');
CREATE TRIGGER "tenant_ref_StockTransaction_purchaseId" BEFORE INSERT OR UPDATE OF "purchaseId", "pharmacyId" ON "StockTransaction" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Purchase', 'purchaseId');
CREATE TRIGGER "tenant_ref_StockTransaction_saleId" BEFORE INSERT OR UPDATE OF "saleId", "pharmacyId" ON "StockTransaction" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Sale', 'saleId');
CREATE TRIGGER "tenant_ref_StockTransaction_userId" BEFORE INSERT OR UPDATE OF "userId", "pharmacyId" ON "StockTransaction" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('User', 'userId');
CREATE TRIGGER "tenant_ref_Purchase_supplierId" BEFORE INSERT OR UPDATE OF "supplierId", "pharmacyId" ON "Purchase" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Supplier', 'supplierId');
CREATE TRIGGER "tenant_ref_Purchase_createdById" BEFORE INSERT OR UPDATE OF "createdById", "pharmacyId" ON "Purchase" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('User', 'createdById');
CREATE TRIGGER "tenant_ref_Purchase_cancelledById" BEFORE INSERT OR UPDATE OF "cancelledById", "pharmacyId" ON "Purchase" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('User', 'cancelledById');
CREATE TRIGGER "tenant_ref_PurchaseItem_purchaseId" BEFORE INSERT OR UPDATE OF "purchaseId", "pharmacyId" ON "PurchaseItem" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Purchase', 'purchaseId');
CREATE TRIGGER "tenant_ref_PurchaseItem_medicineId" BEFORE INSERT OR UPDATE OF "medicineId", "pharmacyId" ON "PurchaseItem" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Medicine', 'medicineId');
CREATE TRIGGER "tenant_ref_PurchaseItem_batchId" BEFORE INSERT OR UPDATE OF "batchId", "pharmacyId" ON "PurchaseItem" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('MedicineBatch', 'batchId');
CREATE TRIGGER "tenant_ref_PurchaseReturn_supplierId" BEFORE INSERT OR UPDATE OF "supplierId", "pharmacyId" ON "PurchaseReturn" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Supplier', 'supplierId');
CREATE TRIGGER "tenant_ref_PurchaseReturn_purchaseId" BEFORE INSERT OR UPDATE OF "purchaseId", "pharmacyId" ON "PurchaseReturn" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Purchase', 'purchaseId');
CREATE TRIGGER "tenant_ref_PurchaseReturn_createdById" BEFORE INSERT OR UPDATE OF "createdById", "pharmacyId" ON "PurchaseReturn" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('User', 'createdById');
CREATE TRIGGER "tenant_ref_PurchaseReturnItem_returnId" BEFORE INSERT OR UPDATE OF "returnId", "pharmacyId" ON "PurchaseReturnItem" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('PurchaseReturn', 'returnId');
CREATE TRIGGER "tenant_ref_PurchaseReturnItem_medicineId" BEFORE INSERT OR UPDATE OF "medicineId", "pharmacyId" ON "PurchaseReturnItem" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Medicine', 'medicineId');
CREATE TRIGGER "tenant_ref_PurchaseReturnItem_batchId" BEFORE INSERT OR UPDATE OF "batchId", "pharmacyId" ON "PurchaseReturnItem" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('MedicineBatch', 'batchId');
CREATE TRIGGER "tenant_ref_PurchaseReturnItem_purchaseItemId" BEFORE INSERT OR UPDATE OF "purchaseItemId", "pharmacyId" ON "PurchaseReturnItem" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('PurchaseItem', 'purchaseItemId');
CREATE TRIGGER "tenant_ref_SupplierPayment_supplierId" BEFORE INSERT OR UPDATE OF "supplierId", "pharmacyId" ON "SupplierPayment" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Supplier', 'supplierId');
CREATE TRIGGER "tenant_ref_SupplierPayment_purchaseId" BEFORE INSERT OR UPDATE OF "purchaseId", "pharmacyId" ON "SupplierPayment" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Purchase', 'purchaseId');
CREATE TRIGGER "tenant_ref_SupplierPayment_createdById" BEFORE INSERT OR UPDATE OF "createdById", "pharmacyId" ON "SupplierPayment" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('User', 'createdById');
CREATE TRIGGER "tenant_ref_SupplierPayment_voidedById" BEFORE INSERT OR UPDATE OF "voidedById", "pharmacyId" ON "SupplierPayment" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('User', 'voidedById');
CREATE TRIGGER "tenant_ref_SupplierPaymentAllocation_supplierId" BEFORE INSERT OR UPDATE OF "supplierId", "pharmacyId" ON "SupplierPaymentAllocation" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Supplier', 'supplierId');
CREATE TRIGGER "tenant_ref_SupplierPaymentAllocation_paymentId" BEFORE INSERT OR UPDATE OF "paymentId", "pharmacyId" ON "SupplierPaymentAllocation" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('SupplierPayment', 'paymentId');
CREATE TRIGGER "tenant_ref_SupplierPaymentAllocation_purchaseReturnId" BEFORE INSERT OR UPDATE OF "purchaseReturnId", "pharmacyId" ON "SupplierPaymentAllocation" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('PurchaseReturn', 'purchaseReturnId');
CREATE TRIGGER "tenant_ref_SupplierPaymentAllocation_purchaseId" BEFORE INSERT OR UPDATE OF "purchaseId", "pharmacyId" ON "SupplierPaymentAllocation" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Purchase', 'purchaseId');
CREATE TRIGGER "tenant_ref_CustomerPayment_customerId" BEFORE INSERT OR UPDATE OF "customerId", "pharmacyId" ON "CustomerPayment" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Customer', 'customerId');
CREATE TRIGGER "tenant_ref_CustomerPayment_saleId" BEFORE INSERT OR UPDATE OF "saleId", "pharmacyId" ON "CustomerPayment" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Sale', 'saleId');
CREATE TRIGGER "tenant_ref_Sale_customerId" BEFORE INSERT OR UPDATE OF "customerId", "pharmacyId" ON "Sale" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Customer', 'customerId');
CREATE TRIGGER "tenant_ref_Sale_cashierId" BEFORE INSERT OR UPDATE OF "cashierId", "pharmacyId" ON "Sale" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('User', 'cashierId');
CREATE TRIGGER "tenant_ref_SaleItem_saleId" BEFORE INSERT OR UPDATE OF "saleId", "pharmacyId" ON "SaleItem" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Sale', 'saleId');
CREATE TRIGGER "tenant_ref_SaleItem_medicineId" BEFORE INSERT OR UPDATE OF "medicineId", "pharmacyId" ON "SaleItem" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Medicine', 'medicineId');
CREATE TRIGGER "tenant_ref_SaleItem_batchId" BEFORE INSERT OR UPDATE OF "batchId", "pharmacyId" ON "SaleItem" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('MedicineBatch', 'batchId');
CREATE TRIGGER "tenant_ref_Return_saleId" BEFORE INSERT OR UPDATE OF "saleId", "pharmacyId" ON "Return" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Sale', 'saleId');
CREATE TRIGGER "tenant_ref_ReturnItem_returnId" BEFORE INSERT OR UPDATE OF "returnId", "pharmacyId" ON "ReturnItem" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Return', 'returnId');
CREATE TRIGGER "tenant_ref_ReturnItem_saleItemId" BEFORE INSERT OR UPDATE OF "saleItemId", "pharmacyId" ON "ReturnItem" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('SaleItem', 'saleItemId');

COMMIT;
