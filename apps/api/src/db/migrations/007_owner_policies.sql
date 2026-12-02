-- FleetMatch Ω — 007 owner policies for managed PostgreSQL
-- On managed hosts (Render, RDS, Cloud SQL…) the schema owner is not a superuser and has no BYPASSRLS, so
-- FORCE ROW LEVEL SECURITY applies to it too. Migrations, background workers, SECURITY DEFINER functions and
-- system transactions run as the owner and must see every row. Give the owner role an explicit full-access
-- policy on each RLS table. Tenant requests are unaffected: they run as fm_app, which is not a member of
-- the owner role, so this policy never applies to them. On a superuser owner the policy is simply redundant.
-- Any table that enables RLS in a later migration must call app.owner_policy() as well.

CREATE OR REPLACE FUNCTION app.owner_policy(tbl regclass) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('DROP POLICY IF EXISTS system_owner ON %s', tbl);
  EXECUTE format('CREATE POLICY system_owner ON %s AS PERMISSIVE FOR ALL TO %I USING (true) WITH CHECK (true)', tbl, current_user);
END $$;

DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.oid::regclass AS tbl
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND c.relrowsecurity
       AND n.nspname IN ('core', 'fleet', 'trust', 'freight', 'exec', 'compliance', 'ledger', 'market', 'care', 'risk', 'intel', 'support')
  LOOP
    PERFORM app.owner_policy(r.tbl);
  END LOOP;
END $$;
