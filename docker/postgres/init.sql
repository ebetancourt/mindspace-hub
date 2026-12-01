-- The app connects as mindspace_app: not a superuser, not the table owner and
-- without BYPASSRLS, so row-level security applies to every query it runs.
-- Migrations run as the owner role (mindspace).
CREATE ROLE mindspace_app LOGIN PASSWORD 'mindspace_app' NOSUPERUSER NOBYPASSRLS;
GRANT USAGE ON SCHEMA public TO mindspace_app;
ALTER DEFAULT PRIVILEGES FOR ROLE mindspace IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO mindspace_app;
ALTER DEFAULT PRIVILEGES FOR ROLE mindspace IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO mindspace_app;
