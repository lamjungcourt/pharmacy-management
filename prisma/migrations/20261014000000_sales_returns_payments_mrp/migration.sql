-- Consolidated release: sale returns with refund/credit, audited sale void, customer
-- payment receipts with FIFO allocation, MRP. Forward-only and additive: new nullable or
-- defaulted columns and one new table. No existing value is changed; older rows keep
-- their data exactly (e.g. older returns stay "settled = false" and are valued by the
-- ledger as before; MRP stays empty for existing stock — it is never copied from the
-- selling price).
BEGIN;

-- MRP
ALTER TABLE "MedicineBatch" ADD COLUMN "mrp" DOUBLE PRECISION;
ALTER TABLE "PurchaseItem" ADD COLUMN "mrp" DOUBLE PRECISION;
ALTER TABLE "MedicineBatch" ADD CONSTRAINT "MedicineBatch_mrp_check" CHECK ("mrp" IS NULL OR "mrp" >= 0);
ALTER TABLE "PurchaseItem" ADD CONSTRAINT "PurchaseItem_mrp_check" CHECK ("mrp" IS NULL OR "mrp" >= 0);

-- Sale: audited void + double-submit protection
ALTER TABLE "Sale" ADD COLUMN "cancelledAt" TIMESTAMP(3);
ALTER TABLE "Sale" ADD COLUMN "cancelledById" INTEGER;
ALTER TABLE "Sale" ADD COLUMN "cancelReason" TEXT;
ALTER TABLE "Sale" ADD COLUMN "voidRefund" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "Sale" ADD COLUMN "idempotencyKey" TEXT;
CREATE UNIQUE INDEX "Sale_pharmacyId_idempotencyKey_key" ON "Sale"("pharmacyId", "idempotencyKey");
ALTER TABLE "Sale" ADD CONSTRAINT "Sale_voidRefund_check" CHECK ("voidRefund" >= 0);

-- Return: recorded settlement (credit to the customer's balance and/or cash refund)
ALTER TABLE "Return" ADD COLUMN "returnNo" TEXT;
ALTER TABLE "Return" ADD COLUMN "settled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Return" ADD COLUMN "creditAmount" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "Return" ADD COLUMN "refundAmount" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "Return" ADD COLUMN "refundMethod" "PaymentMethod";
ALTER TABLE "Return" ADD COLUMN "createdById" INTEGER;
ALTER TABLE "Return" ADD COLUMN "idempotencyKey" TEXT;
CREATE UNIQUE INDEX "Return_pharmacyId_idempotencyKey_key" ON "Return"("pharmacyId", "idempotencyKey");
ALTER TABLE "Return" ADD CONSTRAINT "Return_settlement_check" CHECK (
  "creditAmount" >= 0 AND "refundAmount" >= 0 AND
  (NOT "settled" OR abs(("creditAmount" + "refundAmount") - "totalAmount") < 0.005)
);

-- Customer payment receipts
ALTER TABLE "CustomerPayment" ADD COLUMN "paymentNo" TEXT;
ALTER TABLE "CustomerPayment" ADD COLUMN "method" "PaymentMethod";
ALTER TABLE "CustomerPayment" ADD COLUMN "reference" TEXT;
ALTER TABLE "CustomerPayment" ADD COLUMN "idempotencyKey" TEXT;
ALTER TABLE "CustomerPayment" ADD COLUMN "createdById" INTEGER;
CREATE UNIQUE INDEX "CustomerPayment_pharmacyId_idempotencyKey_key" ON "CustomerPayment"("pharmacyId", "idempotencyKey");

-- Customer payment allocations (FIFO: which invoice / opening balance each payment paid)
CREATE TABLE "CustomerPaymentAllocation" (
    "id" SERIAL NOT NULL,
    "pharmacyId" INTEGER NOT NULL,
    "paymentId" INTEGER NOT NULL,
    "saleId" INTEGER,
    "amount" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CustomerPaymentAllocation_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CustomerPaymentAllocation_pharmacyId_idx" ON "CustomerPaymentAllocation"("pharmacyId");
CREATE INDEX "CustomerPaymentAllocation_paymentId_idx" ON "CustomerPaymentAllocation"("paymentId");
CREATE INDEX "CustomerPaymentAllocation_saleId_idx" ON "CustomerPaymentAllocation"("saleId");
ALTER TABLE "CustomerPaymentAllocation" ADD CONSTRAINT "CustomerPaymentAllocation_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomerPaymentAllocation" ADD CONSTRAINT "CustomerPaymentAllocation_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "CustomerPayment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomerPaymentAllocation" ADD CONSTRAINT "CustomerPaymentAllocation_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomerPaymentAllocation" ADD CONSTRAINT "CustomerPaymentAllocation_amount_check" CHECK ("amount" > 0 AND "amount" = round("amount"::numeric, 2));
CREATE TRIGGER "tenant_lock_CustomerPaymentAllocation" BEFORE UPDATE OF "pharmacyId" ON "CustomerPaymentAllocation" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_ref_CustomerPaymentAllocation_paymentId" BEFORE INSERT OR UPDATE OF "paymentId", "pharmacyId" ON "CustomerPaymentAllocation" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('CustomerPayment', 'paymentId');
CREATE TRIGGER "tenant_ref_CustomerPaymentAllocation_saleId" BEFORE INSERT OR UPDATE OF "saleId", "pharmacyId" ON "CustomerPaymentAllocation" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Sale', 'saleId');
CREATE TRIGGER "customer_payment_allocation_append_only" BEFORE UPDATE OR DELETE ON "CustomerPaymentAllocation" FOR EACH ROW EXECUTE FUNCTION "append_only_row"();

-- Append-only rows stay undeletable. Only customer adjustments and payment allocations
-- may be deleted, and only inside the Pharmacy Admin's "Clear demo data" transaction
-- (typed RESET), which sets this flag with SET LOCAL (ends with that transaction).
-- Subscription history can never be deleted. This guards against app bugs; it is not a
-- barrier against someone with direct database access.
CREATE OR REPLACE FUNCTION "append_only_row"() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('pms.allow_demo_reset', true) = 'on'
     AND TG_TABLE_NAME IN ('CustomerAdjustment', 'CustomerPaymentAllocation') THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP USING ERRCODE = '42501';
END
$fn$;

COMMIT;
