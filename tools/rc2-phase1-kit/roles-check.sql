-- Proves what the RUNTIME user (pharmacy_app) can and cannot do. Run AS pharmacy_app on
-- the test database AFTER rc2-check.mjs (so audit rows exist):
--   psql -h localhost -p %TPORT% -U pharmacy_app -d pharmacy_rc2_http_test -f roles-check.sql
-- Every forbidden action is attempted inside a block that undoes it if it ever
-- succeeded and then stops with FAIL. Prints PASS lines; stops at the first FAIL.
\set ON_ERROR_STOP on
\set VERBOSITY terse
DO $$
BEGIN
  IF current_user <> 'pharmacy_app' THEN RAISE EXCEPTION 'FAIL: run this as pharmacy_app (connected as %)', current_user; END IF;
  IF (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN RAISE EXCEPTION 'FAIL: runtime user is a superuser'; END IF;
  RAISE NOTICE 'PASS connected as pharmacy_app, not a superuser';
END $$;

DO $$ BEGIN
  PERFORM count(*) FROM "Sale"; PERFORM count(*) FROM "Medicine"; PERFORM count(*) FROM "AuditLog";
  RAISE NOTICE 'PASS can read business tables';
END $$;

DO $$ BEGIN
  INSERT INTO "LoginThrottle" ("key", "failures", "windowStart", "expiresAt") VALUES ('roles-check', 1, now(), now());
  DELETE FROM "LoginThrottle" WHERE "key" = 'roles-check';
  RAISE NOTICE 'PASS can insert and delete ordinary rows';
END $$;

DO $$ BEGIN
  BEGIN EXECUTE 'CREATE TABLE pms_roles_check (x int)';
  EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'PASS cannot create tables'; RETURN; END;
  RAISE EXCEPTION 'FAIL: runtime user could create a table';
END $$;

DO $$ BEGIN
  BEGIN EXECUTE 'ALTER TABLE "Sale" ADD COLUMN pms_roles_check int';
  EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'PASS cannot alter tables'; RETURN; END;
  RAISE EXCEPTION 'FAIL: runtime user could alter a table';
END $$;

DO $$ BEGIN
  BEGIN EXECUTE 'DROP TABLE "Medicine"';
  EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'PASS cannot drop tables'; RETURN; END;
  RAISE EXCEPTION 'FAIL: runtime user could drop a table';
END $$;

DO $$ BEGIN
  BEGIN EXECUTE 'TRUNCATE "AuditLog"';
  EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'PASS cannot truncate tables'; RETURN; END;
  RAISE EXCEPTION 'FAIL: runtime user could truncate a table';
END $$;

DO $$ DECLARE n int; BEGIN
  SELECT count(*) INTO n FROM "AuditLog";
  IF n = 0 THEN RAISE EXCEPTION 'FAIL: no audit rows to test with (run rc2-check.mjs first)'; END IF;
  BEGIN DELETE FROM "AuditLog" WHERE id = (SELECT min(id) FROM "AuditLog");
  EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'PASS audit log rows cannot be deleted (append-only)'; RETURN; END;
  RAISE EXCEPTION 'FAIL: runtime user could delete an audit row';
END $$;

DO $$ BEGIN
  BEGIN UPDATE "AuditLog" SET action = action WHERE id = (SELECT min(id) FROM "AuditLog");
  EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'PASS audit log rows cannot be changed (append-only)'; RETURN; END;
  RAISE EXCEPTION 'FAIL: runtime user could change an audit row';
END $$;

DO $$ BEGIN
  BEGIN PERFORM count(*) FROM "_prisma_migrations";
  EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'PASS cannot read or change the migration history'; RETURN; END;
  RAISE EXCEPTION 'FAIL: runtime user can access _prisma_migrations';
END $$;

DO $$ BEGIN
  BEGIN EXECUTE 'CREATE FUNCTION pms_roles_check() RETURNS int LANGUAGE sql AS ''SELECT 1''';
  EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'PASS cannot create functions'; RETURN; END;
  RAISE EXCEPTION 'FAIL: runtime user could create a function';
END $$;

DO $$ BEGIN
  BEGIN EXECUTE 'CREATE ROLE pms_roles_check';
  EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'PASS cannot create roles'; RETURN; END;
  RAISE EXCEPTION 'FAIL: runtime user could create a role';
END $$;
\echo 'RESULT: runtime user permissions OK (all PASS)'
