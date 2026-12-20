-- Shared reference data is available to the same verified account population
-- as TenantRouteGuard: a platform administrator or an organization member
-- who has completed their profile.
-- This is an invoker function. The membership query retains its existing RLS.
CREATE OR REPLACE FUNCTION public.app_catalog_access()
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT (SELECT auth.uid()) IS NOT NULL AND (
    (SELECT public.is_platform_admin()) OR EXISTS (
      SELECT 1 FROM public.organization_memberships AS membership
      JOIN public.profiles AS profile ON profile.id = membership.user_id
      WHERE membership.user_id = (SELECT auth.uid())
        AND profile.profile_completed_at IS NOT NULL
    )
  );
$$;

REVOKE ALL ON FUNCTION public.app_catalog_access() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_catalog_access() TO authenticated;

-- Run inside the current release transaction after defining public.app_catalog_access().
-- Signed-in organization members and platform admins need these two global catalogs.
ALTER POLICY "Authenticated read upstream capability"
  ON public.upstream_workflow_capability
  TO authenticated USING ((SELECT public.app_catalog_access()));

ALTER POLICY missing_rules_select_authenticated
  ON public.workflow_missing_rules
  TO authenticated USING ((SELECT public.app_catalog_access()));

-- The existing ALL policy also confers SELECT. Apply the catalog access check
-- there as well, while preserving the role check for administrative writes.
ALTER POLICY missing_rules_admin_write
  ON public.workflow_missing_rules
  TO authenticated
  USING (
    (SELECT public.app_catalog_access())
    AND (public.is_platform_admin_check(auth.uid())
      OR public.has_role(auth.uid(), 'owner'::public.app_role)
      OR public.has_role(auth.uid(), 'admin'::public.app_role))
  )
  WITH CHECK (
    (SELECT public.app_catalog_access())
    AND (public.is_platform_admin_check(auth.uid())
      OR public.has_role(auth.uid(), 'owner'::public.app_role)
      OR public.has_role(auth.uid(), 'admin'::public.app_role))
  );

-- These catalogs have no verified non-admin consumer. Keep the existing
-- platform-admin write policy on event patterns and service-role ACLs intact.
ALTER POLICY "stage code mappings readable"
  ON public.workflow_stage_code_mappings
  TO authenticated USING ((SELECT public.is_platform_admin()));

ALTER POLICY workflow_event_patterns_read
  ON public.workflow_event_stage_patterns
  TO authenticated USING ((SELECT public.is_platform_admin()));

REVOKE ALL PRIVILEGES ON TABLE
  public.upstream_workflow_capability,
  public.workflow_missing_rules,
  public.workflow_stage_code_mappings,
  public.workflow_event_stage_patterns
  FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE
  public.upstream_workflow_capability,
  public.workflow_missing_rules,
  public.workflow_stage_code_mappings,
  public.workflow_event_stage_patterns
  TO authenticated;

GRANT INSERT, UPDATE, DELETE ON TABLE
  public.workflow_missing_rules,
  public.workflow_event_stage_patterns
  TO authenticated;

-- Checks for the release test transaction:
-- anon has no table ACL on any of the four catalogs; PUBLIC has no grant.
-- Signed-in users without a membership see no rows in any table, except platform admins.
-- Organization members see upstream and missing rules; regular members cannot edit them.
-- Org admins/owners can manage missing rules under the existing role check.
-- Organization members do not see mappings/event patterns. Platform admins do.
-- Platform admins may edit missing rules/event patterns under the respective admin policies.
-- No anon/authenticated role has TRUNCATE, MAINTAIN, REFERENCES or TRIGGER.
-- Existing authenticated workflow suggestions and service-role readers keep their access.

-- Requires public.app_catalog_access(), provided by the containing migration.
-- Scope: ITER63 report, dispatcher privacy rates, coverage and its transition log.
DO $coverage_acl$
DECLARE
  v_table regclass;
  v_name text;
  v_principal text;
BEGIN
  FOREACH v_name IN ARRAY ARRAY[
    '_iter63_reclass_report', 'despacho_privacy_rate',
    'despacho_coverage', 'despacho_coverage_transitions'
  ] LOOP
    v_table := to_regclass(format('public.%I', v_name));
    IF v_table IS NULL AND v_name = '_iter63_reclass_report' THEN
      -- Production-only diagnostic left by a historical operational repair.
      CONTINUE;
    END IF;
    IF v_table IS NULL THEN
      RAISE EXCEPTION 'Missing coverage table: %', v_name;
    END IF;
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC', v_table);
    FOR v_principal IN
      SELECT DISTINCT pg_get_userbyid(a.grantee)
      FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
      WHERE c.oid = v_table AND a.grantee <> 0 AND a.grantee <> c.relowner
        AND pg_get_userbyid(a.grantee) <> 'service_role'
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE %s FROM %I', v_table, v_principal);
    END LOOP;
  END LOOP;
END $coverage_acl$;

DO $coverage_report$
BEGIN
  IF to_regclass('public._iter63_reclass_report') IS NOT NULL THEN
    DROP POLICY IF EXISTS "iter63 report readable" ON public._iter63_reclass_report;
  END IF;
END $coverage_report$;

DROP POLICY IF EXISTS "authenticated read coverage transitions" ON public.despacho_coverage_transitions;

ALTER POLICY "privacy rate readable by authenticated" ON public.despacho_privacy_rate
  TO authenticated USING ((SELECT public.is_platform_admin()));
GRANT SELECT ON TABLE public.despacho_privacy_rate TO authenticated;

ALTER POLICY "authenticated read despacho coverage" ON public.despacho_coverage
  TO authenticated USING ((SELECT public.app_catalog_access()));
-- This projection supplies the existing security-invoker classifier and its
-- window predicate. Case visibility remains enforced by work_items RLS.
GRANT SELECT (
  radicado_prefix, provider_key, publishes, publishes_from, publishes_until,
  from_confidence, until_confidence, monthly_presence
) ON TABLE public.despacho_coverage TO authenticated;

-- Keep the exact existing report implementations and expose them only through
-- the same admin/backend gate used by the existing callers.
ALTER FUNCTION public.estados_coverage_summary() RENAME TO _estados_coverage_summary_internal;
ALTER FUNCTION public.estados_coverage_reconciliation() RENAME TO _estados_coverage_reconciliation_internal;

CREATE FUNCTION public.estados_coverage_summary()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF (public.is_platform_admin() OR public._mcp_is_trusted_backend()) IS NOT TRUE THEN
    RAISE EXCEPTION 'PLATFORM_ADMIN_REQUIRED' USING ERRCODE = '42501';
  END IF;
  RETURN public._estados_coverage_summary_internal();
END $$;

CREATE FUNCTION public.estados_coverage_reconciliation()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF (public.is_platform_admin() OR public._mcp_is_trusted_backend()) IS NOT TRUE THEN
    RAISE EXCEPTION 'PLATFORM_ADMIN_REQUIRED' USING ERRCODE = '42501';
  END IF;
  RETURN public._estados_coverage_reconciliation_internal();
END $$;

DO $coverage_rpc_acl$
DECLARE
  v_name text;
  v_function regprocedure;
  v_principal text;
BEGIN
  FOREACH v_name IN ARRAY ARRAY[
    'public._estados_coverage_summary_internal()', 'public._estados_coverage_reconciliation_internal()',
    'public.estados_coverage_summary()', 'public.estados_coverage_reconciliation()'
  ] LOOP
    v_function := v_name::regprocedure;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_name);
    FOR v_principal IN
      SELECT DISTINCT pg_get_userbyid(a.grantee)
      FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
      WHERE p.oid = v_function AND a.grantee <> 0 AND a.grantee <> p.proowner
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', v_name, v_principal);
    END LOOP;
  END LOOP;
END $coverage_rpc_acl$;

GRANT EXECUTE ON FUNCTION public.estados_coverage_summary(), public.estados_coverage_reconciliation()
  TO authenticated, service_role;

-- Apply after app_catalog_access() is installed. The encompassing release owns the transaction.
REVOKE ALL PRIVILEGES ON TABLE public.courthouse_directory, public.court_emails FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.courthouse_directory, public.court_emails TO authenticated;

ALTER POLICY "Authenticated users can read courthouse directory" ON public.courthouse_directory
  USING ((SELECT public.app_catalog_access()));
ALTER POLICY "Authenticated users can read court_emails" ON public.court_emails
  USING ((SELECT public.app_catalog_access()));
ALTER POLICY "Platform admins can contribute court_emails" ON public.court_emails
  WITH CHECK ((SELECT public.app_catalog_access()) AND (SELECT public.mcp_write_allowed()) AND (SELECT public.is_platform_admin()));
ALTER POLICY "Contributors can update their court_emails" ON public.court_emails
  USING ((SELECT public.app_catalog_access()) AND (SELECT public.mcp_write_allowed()) AND
    (contributed_by = (SELECT auth.uid()) OR (SELECT public.is_platform_admin())))
  WITH CHECK ((SELECT public.app_catalog_access()) AND (SELECT public.mcp_write_allowed()) AND
    (contributed_by = (SELECT auth.uid()) OR (SELECT public.is_platform_admin())));

CREATE OR REPLACE FUNCTION public.contribute_court_email(
  p_court_name text,
  p_court_email text,
  p_court_city text DEFAULT NULL,
  p_court_code text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_id uuid;
  v_code text := nullif(btrim(p_court_code), '');
  v_name text := nullif(btrim(p_court_name), '');
  v_matches uuid[];
BEGIN
  IF v_uid IS NULL OR public.app_catalog_access() IS DISTINCT FROM TRUE OR public.mcp_write_allowed() IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'AUTH_REQUIRED' USING ERRCODE = '42501';
  END IF;
  IF p_court_email IS NULL OR position('@' in p_court_email) = 0 THEN
    RAISE EXCEPTION 'INVALID_EMAIL';
  END IF;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'INVALID_COURT_NAME';
  END IF;

  IF v_code IS NOT NULL THEN
    SELECT id INTO v_id FROM public.court_emails WHERE court_code = v_code;
  ELSE
    -- Codes have a uniqueness constraint. Serialize the name-only fallback separately.
    PERFORM pg_advisory_xact_lock(hashtextextended('court-email:name:' || lower(v_name), 0));
    SELECT array_agg(c.id) INTO v_matches FROM (
      SELECT id FROM public.court_emails
      WHERE court_code IS NULL AND lower(btrim(court_name)) = lower(v_name)
      LIMIT 2
    ) c;
    IF cardinality(v_matches) > 1 THEN
      RAISE EXCEPTION 'CONTRIBUTION_NOT_EDITABLE' USING ERRCODE = '42501';
    END IF;
    v_id := v_matches[1];
  END IF;

  IF v_id IS NULL THEN
    INSERT INTO public.court_emails (court_code, court_name, court_email, court_city, source, contributed_by)
    VALUES (v_code, v_name, p_court_email, p_court_city, 'user_contribution', v_uid)
    ON CONFLICT (court_code) DO NOTHING
    RETURNING id INTO v_id;
    IF v_id IS NOT NULL THEN
      RETURN v_id;
    END IF;
    SELECT id INTO v_id FROM public.court_emails WHERE court_code = v_code;
  END IF;

  -- Curated and verified entries remain under platform control.
  UPDATE public.court_emails
     SET court_email = p_court_email,
         court_city = COALESCE(p_court_city, court_city),
         court_name = v_name,
         updated_at = now()
   WHERE id = v_id
     AND source = 'user_contribution'
     AND (contributed_by = v_uid OR public.is_platform_admin());
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CONTRIBUTION_NOT_EDITABLE' USING ERRCODE = '42501';
  END IF;
  RETURN v_id;
END;
$function$;

REVOKE ALL PRIVILEGES ON FUNCTION public.contribute_court_email(text,text,text,text) FROM PUBLIC, anon;

NOTIFY pgrst, 'reload schema';
