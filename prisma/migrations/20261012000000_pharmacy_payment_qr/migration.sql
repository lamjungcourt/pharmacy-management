-- Pharmacy payment QR code (printed on bills). Additive only: two nullable columns on
-- "Pharmacy"; no existing row or column is changed.
BEGIN;
ALTER TABLE "Pharmacy" ADD COLUMN "paymentQr" TEXT;
ALTER TABLE "Pharmacy" ADD COLUMN "paymentQrUpdatedAt" TIMESTAMP(3);
-- Defence in depth: only image data URLs of a bounded size can be stored.
ALTER TABLE "Pharmacy" ADD CONSTRAINT "Pharmacy_paymentQr_check"
  CHECK ("paymentQr" IS NULL OR ("paymentQr" ~ '^data:image/(png|jpeg|webp);base64,' AND length("paymentQr") <= 3000000));
COMMIT;
