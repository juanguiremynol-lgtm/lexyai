-- A global native scraper key can be shared by several matters/organizations.
-- Only the trusted bridge may evaluate this aggregate. User-facing/RLS readers
-- are unchanged; no lifecycle, evidence or enrollment row is modified.
CREATE OR REPLACE FUNCTION public.gcp_provider_eligibility_snapshot(p_radicado text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE result jsonb;
BEGIN
  IF p_radicado IS NULL OR p_radicado !~ '^[0-9]{23}$' THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='PROVIDER_ELIGIBILITY_CASE_INVALID';
  END IF;
  WITH candidates AS (
    SELECT w.id,w.organization_id,w.lifecycle_state,w.monitoring_enabled,w.scraping_enabled,w.deleted_at
    FROM public.work_items w WHERE w.radicado=p_radicado
  ), eligible AS (
    SELECT DISTINCT e.provider_key
    FROM candidates w JOIN public.work_item_provider_enrollment e ON e.work_item_id=w.id
    WHERE w.lifecycle_state='ACTIVE' AND w.monitoring_enabled IS TRUE
      AND w.scraping_enabled IS TRUE AND w.deleted_at IS NULL AND e.enabled IS TRUE
      AND e.provider_key IN ('cpnu','publicaciones','samai','samai_estados')
  )
  SELECT jsonb_build_object('version',1,'scope','GLOBAL_RADICADO','radicado',p_radicado,
    'observed_at',statement_timestamp(),'evaluated_work_items',(SELECT count(*) FROM candidates),
    'providers',jsonb_build_object(
      'cpnu',EXISTS(SELECT 1 FROM eligible WHERE provider_key='cpnu'),
      'publicaciones',EXISTS(SELECT 1 FROM eligible WHERE provider_key='publicaciones'),
      'samai',EXISTS(SELECT 1 FROM eligible WHERE provider_key='samai'),
      'samai_estados',EXISTS(SELECT 1 FROM eligible WHERE provider_key='samai_estados')))
    INTO result;
  RETURN result;
END;
$function$;
REVOKE ALL ON FUNCTION public.gcp_provider_eligibility_snapshot(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gcp_provider_eligibility_snapshot(text) TO service_role;
