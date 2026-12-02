-- FleetMatch Ω — 009 managed-PostgreSQL role membership
-- On PostgreSQL 16+ a role created by a non-superuser (the case on managed hosts) is granted back to its creator
-- with ADMIN OPTION but without SET, so `SET LOCAL ROLE fm_app` would be refused. Grant SET explicitly; INHERIT stays
-- off so the owner never silently picks up tenant-role behaviour. Harmless on superusers and older servers.
DO $$
BEGIN
  BEGIN
    EXECUTE format('GRANT fm_app TO %I WITH INHERIT FALSE, SET TRUE', current_user);
  EXCEPTION WHEN OTHERS THEN
    BEGIN
      EXECUTE format('GRANT fm_app TO %I', current_user);
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
  END;
END $$;
