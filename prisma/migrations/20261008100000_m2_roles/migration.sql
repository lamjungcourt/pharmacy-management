-- M2 step 1 of 2 — role names (enum changes only).
-- * ADMIN is renamed PHARMACY_ADMIN: every existing admin keeps the same account,
--   password and rights (RENAME VALUE rewrites no rows).
-- * SUPER_ADMIN is added for platform administrators (used from step 2 on; PostgreSQL
--   cannot use a new enum value inside the transaction that adds it).
-- * Pharmacy status DEACTIVATED is renamed SUSPENDED (no pharmacy uses it yet).
BEGIN;
ALTER TYPE "Role" RENAME VALUE 'ADMIN' TO 'PHARMACY_ADMIN';
ALTER TYPE "Role" ADD VALUE 'SUPER_ADMIN';
ALTER TYPE "PharmacyStatus" RENAME VALUE 'DEACTIVATED' TO 'SUSPENDED';
COMMIT;
