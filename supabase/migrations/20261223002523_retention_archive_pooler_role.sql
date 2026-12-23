-- No new login or password. The existing administrator already has ADMIN membership.
-- Permit the root-owned archiver to lower the active session identity to NOLOGIN.
DO $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='marketplace_retention_archive'
    AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb)
 THEN RAISE EXCEPTION 'Unexpected retention role configuration'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_auth_members
    WHERE roleid='marketplace_retention_archive'::regrole
      AND member='postgres'::regrole AND admin_option AND NOT inherit_option)
 THEN RAISE EXCEPTION 'Unexpected existing membership'; END IF;
END $$;
GRANT marketplace_retention_archive TO postgres WITH SET TRUE;
DO $$
BEGIN
 IF NOT pg_has_role('postgres','marketplace_retention_archive','SET')
 THEN RAISE EXCEPTION 'SET ROLE unavailable'; END IF;
END $$;
