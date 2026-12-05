-- Customer ledger: authorised receivable adjustments. One transaction; adds one table
-- and changes no existing table or row.
BEGIN;

CREATE TYPE "CustomerAdjustmentType" AS ENUM ('DEBIT', 'CREDIT');

CREATE TABLE "CustomerAdjustment" (
    "id" SERIAL NOT NULL,
    "pharmacyId" INTEGER NOT NULL,
    "customerId" INTEGER NOT NULL,
    "type" "CustomerAdjustmentType" NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "reason" TEXT NOT NULL,
    "adjustmentDate" TIMESTAMP(3) NOT NULL,
    "createdById" INTEGER NOT NULL,
    "createdByUsername" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "idempotencyKey" TEXT NOT NULL,

    CONSTRAINT "CustomerAdjustment_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CustomerAdjustment_pharmacyId_idempotencyKey_key" ON "CustomerAdjustment"("pharmacyId", "idempotencyKey");
CREATE INDEX "CustomerAdjustment_pharmacyId_customerId_idx" ON "CustomerAdjustment"("pharmacyId", "customerId");

ALTER TABLE "CustomerAdjustment" ADD CONSTRAINT "CustomerAdjustment_pharmacyId_fkey" FOREIGN KEY ("pharmacyId") REFERENCES "Pharmacy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomerAdjustment" ADD CONSTRAINT "CustomerAdjustment_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Rules Prisma cannot express.
ALTER TABLE "CustomerAdjustment" ADD CONSTRAINT "CustomerAdjustment_amount_check" CHECK ("amount" > 0 AND "amount" = round("amount"::numeric, 2));
ALTER TABLE "CustomerAdjustment" ADD CONSTRAINT "CustomerAdjustment_reason_check" CHECK (length(btrim("reason")) >= 3);

-- Same tenant rules as every business table: the pharmacy of a row never changes and
-- the customer must belong to the same pharmacy.
CREATE TRIGGER "tenant_lock_CustomerAdjustment" BEFORE UPDATE OF "pharmacyId" ON "CustomerAdjustment" FOR EACH ROW EXECUTE FUNCTION "tenant_lock_pharmacy"();
CREATE TRIGGER "tenant_ref_CustomerAdjustment_customerId" BEFORE INSERT OR UPDATE OF "customerId", "pharmacyId" ON "CustomerAdjustment" FOR EACH ROW EXECUTE FUNCTION "tenant_check_ref"('Customer', 'customerId');

-- Permanent: adjustments can never be edited or deleted (correct with an opposite one).
CREATE TRIGGER "customer_adjustment_append_only" BEFORE UPDATE OR DELETE ON "CustomerAdjustment" FOR EACH ROW EXECUTE FUNCTION "append_only_row"();

COMMIT;
