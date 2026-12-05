-- Phase 1 / staging: separate MIGRATION (owner) and RUNTIME (data only) database users,
-- and a NEW EMPTY test database owned by the migration user.
-- Run as the superuser of the TEMPORARY test server only:
--   psql -h localhost -p %TPORT% -U postgres -d postgres -v tport=%TPORT% -v owner_pw=... -v app_pw=... -v dbname=pharmacy_rc2_http_test -f roles-setup.sql
-- Refuses to run on any other port, and refuses a database name without "test".
\set ON_ERROR_STOP on
SELECT set_config('pms.expected_port', :'tport', false);
SELECT set_config('pms.dbname', :'dbname', false);
DO $$
BEGIN
  IF inet_server_port()::text <> current_setting('pms.expected_port') THEN
    RAISE EXCEPTION 'REFUSED: connected to port %, expected the temporary test server on port %',
      inet_server_port(), current_setting('pms.expected_port');
  END IF;
  IF current_setting('pms.dbname') !~ '(^|_)test(_|$)' THEN
    RAISE EXCEPTION 'REFUSED: database name % must contain the word test', current_setting('pms.dbname');
  END IF;
  IF EXISTS (SELECT 1 FROM pg_database WHERE datname = current_setting('pms.dbname')) THEN
    RAISE EXCEPTION 'REFUSED: database % already exists (never reused)', current_setting('pms.dbname');
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('pharmacy_owner', 'pharmacy_app')) THEN
    RAISE EXCEPTION 'REFUSED: roles pharmacy_owner / pharmacy_app already exist on this server';
  END IF;
END $$;

CREATE ROLE pharmacy_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'owner_pw';
CREATE ROLE pharmacy_app   LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'app_pw';
CREATE DATABASE :"dbname" OWNER pharmacy_owner ENCODING 'UTF8' TEMPLATE template0;
REVOKE ALL ON DATABASE :"dbname" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"dbname" TO pharmacy_owner, pharmacy_app;

\connect :"dbname"
-- Only the owner may create objects; the runtime user only uses them.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO pharmacy_owner;
GRANT USAGE ON SCHEMA public TO pharmacy_app;
-- Everything the owner creates later (the migrations) is usable by the runtime user:
-- rows only (no DDL, no TRUNCATE, no ownership).
ALTER DEFAULT PRIVILEGES FOR ROLE pharmacy_owner IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO pharmacy_app;
ALTER DEFAULT PRIVILEGES FOR ROLE pharmacy_owner IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO pharmacy_app;
ALTER DEFAULT PRIVILEGES FOR ROLE pharmacy_owner IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO pharmacy_app;
\echo 'OK: roles pharmacy_owner (migrations) and pharmacy_app (runtime) and the empty test database are ready.'
