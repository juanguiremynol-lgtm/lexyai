-- Additive: keep the initial daily source membership immutable in its ledger.
-- No backfill: a historical day with no manifest stays uncertifiable.
CREATE OR REPLACE FUNCTION public.protect_daily_source_manifest_20261128()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE m jsonb:=NEW.metadata->'source_manifest';
BEGIN
  IF TG_OP='UPDATE' AND OLD.metadata ? 'source_manifest'
     AND OLD.metadata->'source_manifest' IS DISTINCT FROM m THEN
    RAISE EXCEPTION 'DAILY_SOURCE_MANIFEST_IMMUTABLE';
  END IF;
  IF m IS NOT NULL AND (
    jsonb_typeof(m) IS DISTINCT FROM 'object' OR m->>'version' IS DISTINCT FROM '1' OR m->>'channel' IS DISTINCT FROM 'acts'
    OR m->>'organization_id' IS DISTINCT FROM NEW.organization_id::text
    OR m->>'run_date' IS DISTINCT FROM NEW.run_date::text
    OR m->>'chain_id' IS DISTINCT FROM NEW.chain_id
    OR m->>'run_cutoff_time' IS NULL
    OR jsonb_typeof(m->'entries') IS DISTINCT FROM 'array'
    OR m->>'sha256' IS NULL OR m->>'sha256' !~ '^[a-f0-9]{64}$'
    OR COALESCE(NEW.is_continuation,false)
  ) THEN RAISE EXCEPTION 'DAILY_SOURCE_MANIFEST_INVALID'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.protect_daily_source_manifest_20261128() FROM PUBLIC,anon,authenticated;
CREATE OR REPLACE TRIGGER preserve_daily_source_manifest_20261128
BEFORE INSERT OR UPDATE ON public.auto_sync_daily_ledger
FOR EACH ROW EXECUTE FUNCTION public.protect_daily_source_manifest_20261128();

-- One read-only MVCC snapshot avoids mixing pages from changing application
-- state. Only the existing privileged digest may request another org's report.
CREATE OR REPLACE FUNCTION public.vigilance_certification_snapshot_20261128(_organization_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
WITH bounds AS (
  SELECT now() AS as_of,(now() AT TIME ZONE 'America/Bogota')::date AS today
), ledgers AS (
  SELECT l.id,l.run_date,l.chain_id,l.metadata->'source_manifest' AS manifest
  FROM public.auto_sync_daily_ledger l,bounds b
  WHERE l.organization_id=_organization_id AND l.run_date>=b.today-7 AND l.run_date<b.today
    AND NOT COALESCE(l.is_continuation,false) AND l.created_at<=b.as_of
), attempts AS (
  SELECT a.run_date,a.work_item_id,a.source,a.status,a.attempts,a.error_code
  FROM public.daily_source_attempts a,bounds b
  WHERE a.organization_id=_organization_id AND a.run_date>=b.today-7 AND a.run_date<b.today
), timelines AS (
  SELECT t.work_item_id,t.provider,t.providers,t.operation,t.status,t.error_code,t.finished_at,
    t.metadata->'source_observed_at' AS source_observed_at,
    t.metadata->'source_complete' AS source_complete,
    t.metadata->'persistencia_completa' AS persistencia_completa,
    t.metadata->'persistence_uncertain' AS persistence_uncertain,
    t.metadata->'commit_uncertain' AS commit_uncertain,
    t.metadata->'persistence_summary' AS persistence_summary
  FROM public.work_item_sync_timeline t JOIN public.work_items w ON w.id=t.work_item_id CROSS JOIN bounds b
  WHERE w.organization_id=_organization_id AND (t.organization_id IS NULL OR t.organization_id=_organization_id)
    AND t.finished_at>=(b.today-7)::timestamp AT TIME ZONE 'America/Bogota'
    AND t.finished_at<=b.as_of AND t.operation='acts'
), state_runs AS (
  SELECT r.id,r.run_date,r.channel,r.selected_count,
    (SELECT count(*) FROM public.estados_monitor_run_items i WHERE i.run_id=r.id) AS global_snapshot_count,
    (SELECT count(*) FROM public.estados_monitor_run_items i LEFT JOIN public.work_items w ON w.id=i.work_item_id
      WHERE i.run_id=r.id AND w.organization_id IS NULL) AS unresolved_organization_count,
    COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'work_item_id',i.work_item_id,'status',i.status,'attempts',i.attempts,'error_code',i.error_code,
      'finished_at',i.finished_at,'result',jsonb_build_object(
        'ok',i.result->'ok','work_item_id',i.result->'work_item_id','provider_used',i.result->'provider_used',
        'source_complete',i.result->'source_complete','source_observed_at',i.result->'source_observed_at',
        'persistencia_completa',i.result->'persistencia_completa',
        'persistence_uncertain',i.result->'persistence_uncertain','commit_uncertain',i.result->'commit_uncertain',
        'persistence_summary',i.result->'persistence_summary',
        'partial',i.result->'partial','errors',i.result->'errors','error_code',i.result->'error_code',
        'attributed',i.result#>'{monitor_evidence,attributed}',
        'daily_plan_complete',i.result#>'{pp_window,daily_plan_complete}',
        'native_daily_plan_complete',i.result#>'{backend_trace,consulta_completa_plan_diario}'
      )) ORDER BY i.work_item_id)
      FROM public.estados_monitor_run_items i JOIN public.work_items w ON w.id=i.work_item_id
      WHERE i.run_id=r.id AND w.organization_id=_organization_id),'[]'::jsonb) AS items
  FROM public.estados_monitor_runs r,bounds b
  WHERE r.run_date>=b.today-7 AND r.run_date<b.today AND r.channel IN ('publicaciones','samai_estados')
)
SELECT jsonb_build_object('version',1,'organization_id',_organization_id,'as_of',b.as_of,'today',b.today,
  'ledgers',COALESCE((SELECT jsonb_agg(to_jsonb(l) ORDER BY l.run_date,l.id) FROM ledgers l),'[]'::jsonb),
  'attempts',COALESCE((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.run_date,a.work_item_id,a.source) FROM attempts a),'[]'::jsonb),
  'timelines',COALESCE((SELECT jsonb_agg(to_jsonb(t) ORDER BY t.finished_at,t.work_item_id) FROM timelines t),'[]'::jsonb),
  'states',COALESCE((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.run_date,r.channel,r.id) FROM state_runs r),'[]'::jsonb)
) FROM bounds b
$$;
REVOKE ALL ON FUNCTION public.vigilance_certification_snapshot_20261128(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.vigilance_certification_snapshot_20261128(uuid) TO service_role;
COMMENT ON FUNCTION public.vigilance_certification_snapshot_20261128(uuid)
IS 'Read-only, compact application evidence for seven closed Bogota days; no provider calls or historical manifest reconstruction.';
