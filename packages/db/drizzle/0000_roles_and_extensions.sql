-- The roles themselves are created by packages/db/src/migrate.ts, before any migration runs.
-- This migration runs as onebrain_owner, so the default privileges below cover every table it
-- creates later. Row-level security then limits each role to what its policies allow.
-- migrate.ts creates vector as the admin before this runs. Azure Database for PostgreSQL refuses
-- CREATE EXTENSION vector from a role outside azure_pg_admin even when the extension exists, IF NOT
-- EXISTS included (42501), so the statement runs only where vector is missing.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_extension WHERE extname = 'vector') THEN
    CREATE EXTENSION vector;
  END IF;
END $$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO onebrain_app, onebrain_worker;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES FOR ROLE onebrain_owner IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO onebrain_app, onebrain_worker;
--> statement-breakpoint
-- No function the owner creates is callable by everyone. Each file in packages/db/sql grants its
-- functions by name to the role that calls them.
ALTER DEFAULT PRIVILEGES FOR ROLE onebrain_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
