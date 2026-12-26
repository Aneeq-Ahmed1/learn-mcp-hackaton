-- 0005_row_level_security.sql
-- Production data-access guardrails for Step 06:
--   1. A least-privilege connector role for the Worker. It can read and write
--      business rows but cannot change the schema, truncate a table, read
--      schema_migrations or bypass row-level security.
--   2. Row-level security enabled and FORCED on every business table, so the
--      policies apply to the table owner too (including seed and test setup).
--   3. One policy for all roles, using and checking the company set for the
--      current transaction as app.tenant_id. A missing setting fails closed:
--      current_setting(..., true) is null, so no row matches.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector
      LOGIN
      NOINHERIT
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION
      NOBYPASSRLS;
  END IF;
END
$$;

-- Re-assert the attributes even if the role already existed, so a role with
-- drifted privileges (for example BYPASSRLS) cannot survive a migration.
ALTER ROLE stockroom_connector WITH
  LOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- Set the connector role's password outside committed SQL, for example with
-- ALTER ROLE stockroom_connector WITH PASSWORD '<connector-role-password>';
-- run by the owner role in the Neon SQL editor or psql.

REVOKE ALL ON SCHEMA public, staging FROM stockroom_connector;
REVOKE ALL ON ALL TABLES IN SCHEMA public, staging FROM stockroom_connector;
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC, stockroom_connector;

GRANT USAGE ON SCHEMA public, staging TO stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items,
  staging.flat_sales
TO stockroom_connector;

-- No TRUNCATE, REFERENCES, TRIGGER or schema CREATE grants: the role can only
-- work with rows, and row-level security filters every one of those reads and
-- writes. The migration owner keeps schema-change rights.

ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.customers;
CREATE POLICY tenant_isolation ON public.customers
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.categories;
CREATE POLICY tenant_isolation ON public.categories
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.products;
CREATE POLICY tenant_isolation ON public.products
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.orders;
CREATE POLICY tenant_isolation ON public.orders
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.order_items;
CREATE POLICY tenant_isolation ON public.order_items
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON staging.flat_sales;
CREATE POLICY tenant_isolation ON staging.flat_sales
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Row-level security does not govern TRUNCATE, and a table's owner always has
-- TRUNCATE implicitly, so revoking grants alone cannot stop the owner from
-- wiping a table. A BEFORE TRUNCATE trigger refuses it for every role. The
-- function is SECURITY INVOKER (the default) and is only needed by the
-- triggers, so its EXECUTE privilege is revoked from PUBLIC and the connector.
CREATE OR REPLACE FUNCTION public.prevent_truncate()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'TRUNCATE is not allowed on %', TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_truncate() FROM PUBLIC, stockroom_connector;

DROP TRIGGER IF EXISTS prevent_truncate ON public.customers;
CREATE TRIGGER prevent_truncate BEFORE TRUNCATE ON public.customers
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_truncate();

DROP TRIGGER IF EXISTS prevent_truncate ON public.categories;
CREATE TRIGGER prevent_truncate BEFORE TRUNCATE ON public.categories
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_truncate();

DROP TRIGGER IF EXISTS prevent_truncate ON public.products;
CREATE TRIGGER prevent_truncate BEFORE TRUNCATE ON public.products
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_truncate();

DROP TRIGGER IF EXISTS prevent_truncate ON public.orders;
CREATE TRIGGER prevent_truncate BEFORE TRUNCATE ON public.orders
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_truncate();

DROP TRIGGER IF EXISTS prevent_truncate ON public.order_items;
CREATE TRIGGER prevent_truncate BEFORE TRUNCATE ON public.order_items
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_truncate();

DROP TRIGGER IF EXISTS prevent_truncate ON staging.flat_sales;
CREATE TRIGGER prevent_truncate BEFORE TRUNCATE ON staging.flat_sales
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_truncate();
