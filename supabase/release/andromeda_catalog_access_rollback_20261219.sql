-- Restore the policies and grants in the pre-release catalog. Roll back the encompassing release in one transaction.
GRANT ALL PRIVILEGES ON TABLE public.court_emails, public.courthouse_directory TO anon, authenticated;

ALTER POLICY "Authenticated users can read courthouse directory" ON public.courthouse_directory USING (true);
ALTER POLICY "Authenticated users can read court_emails" ON public.court_emails USING (true);
ALTER POLICY "Platform admins can contribute court_emails" ON public.court_emails
  WITH CHECK (EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = auth.uid()));
-- Recreate to restore the implicit WITH CHECK inherited from USING.
DROP POLICY "Contributors can update their court_emails" ON public.court_emails;
CREATE POLICY "Contributors can update their court_emails" ON public.court_emails
  FOR UPDATE TO authenticated USING (contributed_by = auth.uid() OR EXISTS (
    SELECT 1 FROM public.platform_admins WHERE user_id = auth.uid()
  ));

CREATE OR REPLACE FUNCTION public.contribute_court_email(
  p_court_name text,
  p_court_email text,
  p_court_city text DEFAULT NULL,
  p_court_code text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_id uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTH_REQUIRED';
  END IF;
  IF p_court_email IS NULL OR position('@' in p_court_email) = 0 THEN
    RAISE EXCEPTION 'INVALID_EMAIL';
  END IF;
  IF p_court_name IS NULL OR length(btrim(p_court_name)) = 0 THEN
    RAISE EXCEPTION 'INVALID_COURT_NAME';
  END IF;

  IF p_court_code IS NOT NULL AND length(btrim(p_court_code)) > 0 THEN
    SELECT id INTO v_id FROM public.court_emails WHERE court_code = p_court_code LIMIT 1;
  ELSE
    SELECT id INTO v_id FROM public.court_emails
     WHERE court_code IS NULL AND lower(btrim(court_name)) = lower(btrim(p_court_name))
     LIMIT 1;
  END IF;

  IF v_id IS NULL THEN
    INSERT INTO public.court_emails (court_code, court_name, court_email, court_city, source, contributed_by)
    VALUES (nullif(btrim(coalesce(p_court_code,'')),''), p_court_name, p_court_email, p_court_city, 'user_contribution', v_uid)
    RETURNING id INTO v_id;
  ELSE
    -- never overwrite entries curated/verified by the platform
    UPDATE public.court_emails
       SET court_email = p_court_email,
           court_city = COALESCE(p_court_city, court_city),
           court_name = COALESCE(NULLIF(btrim(p_court_name), ''), court_name),
           source = 'user_contribution',
           contributed_by = v_uid,
           updated_at = now()
     WHERE id = v_id
       AND COALESCE(source, 'user_contribution') = 'user_contribution';
  END IF;

  RETURN v_id;
END;
$function$;

GRANT EXECUTE ON FUNCTION public.contribute_court_email(text,text,text,text) TO anon;

-- Restore the policies and ACLs previously observed on the four objects.
-- The containing migration owns the lifetime of public.app_catalog_access().
DROP FUNCTION public.estados_coverage_summary();
DROP FUNCTION public.estados_coverage_reconciliation();
ALTER FUNCTION public._estados_coverage_summary_internal() RENAME TO estados_coverage_summary;
ALTER FUNCTION public._estados_coverage_reconciliation_internal() RENAME TO estados_coverage_reconciliation;
GRANT EXECUTE ON FUNCTION public.estados_coverage_summary(), public.estados_coverage_reconciliation()
  TO PUBLIC, anon, authenticated, service_role;

ALTER POLICY "privacy rate readable by authenticated" ON public.despacho_privacy_rate
  TO authenticated USING (true);
REVOKE SELECT (
  radicado_prefix, provider_key, publishes, publishes_from, publishes_until,
  from_confidence, until_confidence, monthly_presence
) ON TABLE public.despacho_coverage FROM authenticated;
ALTER POLICY "authenticated read despacho coverage" ON public.despacho_coverage
  TO authenticated USING (true);
CREATE POLICY "authenticated read coverage transitions" ON public.despacho_coverage_transitions
  FOR SELECT TO authenticated USING (true);

DO $coverage_rollback_acl$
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
      CONTINUE;
    END IF;
    IF v_table IS NULL THEN
      RAISE EXCEPTION 'Missing coverage table in rollback: %', v_name;
    END IF;
    EXECUTE format('GRANT ALL ON TABLE %s TO anon, authenticated, service_role', v_table);
    FOR v_principal IN
      SELECT rolname FROM pg_roles
      WHERE rolname IN ('sandbox_exec', 'sandbox_exec_qvuukbqcvlnvmcvcruji')
    LOOP
      EXECUTE format('GRANT SELECT, INSERT ON TABLE %s TO %I', v_table, v_principal);
    END LOOP;
  END LOOP;

  IF to_regclass('public._iter63_reclass_report') IS NOT NULL THEN
    CREATE POLICY "iter63 report readable" ON public._iter63_reclass_report
      FOR SELECT TO authenticated USING (true);
  END IF;
  IF to_regrole('sandbox_exec_qvuukbqcvlnvmcvcruji') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.estados_coverage_summary(), public.estados_coverage_reconciliation()
      TO sandbox_exec_qvuukbqcvlnvmcvcruji;
  END IF;
END $coverage_rollback_acl$;

-- Restore the exact pre-release table policies and ACLs. Run this fragment
-- before removing public.app_catalog_access() in the encompassing rollback.
ALTER POLICY "Authenticated read upstream capability"
  ON public.upstream_workflow_capability
  TO authenticated USING (true);

ALTER POLICY missing_rules_select_authenticated
  ON public.workflow_missing_rules
  TO authenticated USING (true);

ALTER POLICY missing_rules_admin_write
  ON public.workflow_missing_rules
  TO authenticated
  USING (public.is_platform_admin_check(auth.uid())
    OR public.has_role(auth.uid(), 'owner'::public.app_role)
    OR public.has_role(auth.uid(), 'admin'::public.app_role))
  WITH CHECK (public.is_platform_admin_check(auth.uid())
    OR public.has_role(auth.uid(), 'owner'::public.app_role)
    OR public.has_role(auth.uid(), 'admin'::public.app_role));

ALTER POLICY "stage code mappings readable"
  ON public.workflow_stage_code_mappings
  TO PUBLIC USING (true);

ALTER POLICY workflow_event_patterns_read
  ON public.workflow_event_stage_patterns
  TO PUBLIC USING (true);

-- PostgreSQL 17 reported all eight table privileges for both roles, without
-- grant option. PUBLIC had no grant. Service-role and managed sandbox ACLs
-- were not changed in the release and need no adjustment here.
GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON TABLE
  public.upstream_workflow_capability,
  public.workflow_missing_rules,
  public.workflow_stage_code_mappings,
  public.workflow_event_stage_patterns
  TO anon, authenticated;

DROP FUNCTION public.app_catalog_access();
NOTIFY pgrst, 'reload schema';
