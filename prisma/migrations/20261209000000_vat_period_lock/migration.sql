-- RC3.2: VAT period lock (Option A). Additive and nullable: NULL means "no lock", so every
-- existing pharmacy behaves exactly as before until an admin sets a lock date.
-- No data is changed, nothing is dropped. The legacy PurchaseItem."ccRate" column is kept.
ALTER TABLE "Pharmacy" ADD COLUMN "vatLockedThrough" DATE;
