-- After "migrate deploy" (run as the OWNER pharmacy_owner): the runtime user may not
-- touch the migration history. Safe to run more than once.
\set ON_ERROR_STOP on
DO $$
BEGIN
  IF current_user <> 'pharmacy_owner' THEN
    RAISE EXCEPTION 'REFUSED: run this as pharmacy_owner (connected as %)', current_user;
  END IF;
END $$;
REVOKE ALL ON TABLE "_prisma_migrations" FROM pharmacy_app;
\echo 'OK: runtime user has no access to _prisma_migrations.'
