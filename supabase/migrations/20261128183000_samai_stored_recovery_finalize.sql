-- Service-only reconciliation of a certified stored observation. No source
-- request, act write, legal effect, retry-budget reset or historical re-key.
-- Existing cron_state receipts are the durable input and idempotency record.
CREATE OR REPLACE FUNCTION public.finalize_samai_stored_recovery(
  _work_item_id uuid, _run uuid, _cycle_token uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp
AS $function$
DECLARE
  w public.work_items;
  c public.daily_update_cycles;
  a public.daily_source_attempts;
  manifest public.cron_state;
  part public.cron_state;
  prefix text := 'samai_replay:' || _work_item_id::text || ':' || _run::text || ':';
  observation timestamptz;
  observation_day date;
  n integer;
  pages integer;
  i integer;
  received integer := 0;
  inserted integer := 0;
  skipped integer := 0;
  reviews jsonb := '[]'::jsonb;
  refs jsonb := '[]'::jsonb;
  native_refs jsonb := '[]'::jsonb;
  receipt jsonb;
  summary jsonb;
  timeline_id uuid := gen_random_uuid();
  lock_key text;
  legacy_fenced boolean := false;
BEGIN
  -- SQL executor privilege is restricted below. Never trust a request body or
  -- the definer's current_user as evidence of caller authority.
  IF current_setting('request.jwt.claims',true) IS NOT NULL
     AND current_setting('request.jwt.claims',true) <> ''
     AND coalesce(current_setting('request.jwt.claims',true)::jsonb->>'role','') <> 'service_role' THEN
    RAISE EXCEPTION 'SERVICE_ROLE_REQUIRED' USING ERRCODE='42501';
  END IF;
  -- Serialize finalizers before taking manifest locks: two shared matter
  -- locks followed by UPDATE would create a lock-upgrade deadlock.
  SELECT * INTO w FROM public.work_items WHERE id=_work_item_id FOR UPDATE;
  IF NOT FOUND OR w.deleted_at IS NOT NULL OR w.lifecycle_state IS DISTINCT FROM 'ACTIVE'
     OR NOT coalesce(w.monitoring_enabled,false) OR NOT coalesce(w.scraping_enabled,false)
     OR w.workflow_type IS DISTINCT FROM 'CPACA' OR coalesce(w.radicado,'') !~ '^[0-9]{23}$'
     OR w.organization_id IS NULL OR w.owner_id IS NULL THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_INELIGIBLE';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.work_item_provider_enrollment
      WHERE work_item_id=w.id AND provider_key='samai' AND scope='ACTS' AND enabled) THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_INELIGIBLE';
  END IF;

  -- The run is unique for a matter/day in the existing preparer's lock row.
  IF (SELECT count(*) FROM public.cron_state WHERE key LIKE 'samai_replay_active:' || w.id::text || ':%'
      AND value->>'run'=_run::text)<>1 THEN RAISE EXCEPTION 'SAMAI_RECOVERY_MANIFEST_MISSING'; END IF;
  SELECT * INTO manifest FROM public.cron_state
    WHERE key LIKE 'samai_replay_active:' || w.id::text || ':%'
      AND value->>'run'=_run::text FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'SAMAI_RECOVERY_MANIFEST_MISSING'; END IF;
  IF manifest.value->>'organization' IS DISTINCT FROM w.organization_id::text
     OR manifest.value->>'radicado' IS DISTINCT FROM w.radicado THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_IDENTITY_MISMATCH';
  END IF;
  IF manifest.value ? 'finalization' THEN
    RETURN (manifest.value->'finalization'->'result') || jsonb_build_object('cached',true);
  END IF;
  observation := (manifest.value->>'observed')::timestamptz;
  observation_day := (observation AT TIME ZONE 'America/Bogota')::date;
  n := (manifest.value->>'expected')::integer;
  pages := (manifest.value->>'pages')::integer;
  lock_key := 'samai_replay_active:' || w.id::text || ':' || observation_day::text;
  IF observation IS NULL OR observation>now() OR n IS NULL OR n NOT BETWEEN 0 AND 500
     OR pages IS DISTINCT FROM ((n+9)/10) OR manifest.key<>lock_key
     OR (manifest.value ? 'source_complete' AND manifest.value->'source_complete'<>'true'::jsonb) THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_MANIFEST_INVALID';
  END IF;

  SELECT * INTO c FROM public.daily_update_cycles
    WHERE run_date=observation_day AND work_item_id=w.id FOR UPDATE;
  IF NOT FOUND OR c.organization_id IS DISTINCT FROM w.organization_id
     OR c.owner_id IS DISTINCT FROM w.owner_id
     OR coalesce(c.channels->'acts'->>'status','') NOT IN ('DONE','FAILED','PARTIAL','PENDING_UPSTREAM') THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_FENCED';
  END IF;
  IF nullif(c.channels->'acts'->>'token','') IS NULL THEN
    -- _admit_daily_update_at invalidates a stale STARTED admission by
    -- REMOVING its token. That already fences finish_daily_update. Accept
    -- only this precise canonical invalidation, not a missing arbitrary
    -- token, a trace ID pretending to be one, or an active admission.
    legacy_fenced := _cycle_token IS NULL
      AND nullif(manifest.value->>'cycle_token','') IS NULL
      AND c.channels->'acts'->>'status'='FAILED'
      AND c.channels->'acts'->>'error_code'='DAILY_ADMISSION_STALE_RECOVERED'
      AND jsonb_typeof(c.channels->'acts'->'stale_recovery')='object'
      AND nullif(c.channels->'acts'->>'trace_id','') IS NOT NULL
      AND nullif(c.channels->'acts'->'stale_recovery'->>'trace_id','') IS NOT NULL
      AND c.channels->'acts'->'stale_recovery'->>'previous_trace_id'=c.channels->'acts'->>'trace_id'
      AND (c.channels->'acts'->'stale_recovery'->>'at')::timestamptz=(c.channels->'acts'->>'finished_at')::timestamptz
      AND (c.channels->'acts'->'stale_recovery'->>'at')::timestamptz<=now()
      AND (c.channels->'acts'->'stale_recovery'->>'at')::timestamptz>(c.channels->'acts'->>'started_at')::timestamptz+interval '15 minutes';
    IF legacy_fenced IS NOT TRUE THEN RAISE EXCEPTION 'SAMAI_RECOVERY_FENCED'; END IF;
  ELSIF _cycle_token IS NULL OR c.channels->'acts'->>'token' IS DISTINCT FROM _cycle_token::text THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_FENCED';
  END IF;
  IF manifest.value ? 'cycle_token'
     AND manifest.value->>'cycle_token' IS DISTINCT FROM _cycle_token::text THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_FENCED';
  END IF;
  SELECT * INTO a FROM public.daily_source_attempts
    WHERE run_date=observation_day AND work_item_id=w.id AND source='samai' FOR UPDATE;
  IF NOT FOUND OR a.organization_id IS DISTINCT FROM w.organization_id THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_ATTEMPT_MISSING';
  END IF;
  IF a.status='CLAIMED' AND a.lease_expires_at>now() THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_ACTIVE_ATTEMPT';
  END IF;
  IF nullif(a.result->>'source_observed_at','')::timestamptz>observation
     OR nullif(c.channels->'acts'->>'source_observed_at','')::timestamptz>observation THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_SUPERSEDED';
  END IF;
  -- Reject extra, missing or reused pages, not only a matching total count.
  IF (SELECT count(*) FROM public.cron_state WHERE key LIKE prefix || '%')<>pages THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_PAGE_SET_MISMATCH';
  END IF;
  FOR i IN 0..pages-1 LOOP
    SELECT * INTO part FROM public.cron_state WHERE key=prefix || i::text FOR UPDATE;
    receipt := part.value->'receipt';
    IF NOT FOUND OR part.value->>'run' IS DISTINCT FROM _run::text
       OR part.value->>'organization' IS DISTINCT FROM w.organization_id::text
       OR part.value->>'radicado' IS DISTINCT FROM w.radicado
       OR (part.value->>'observed')::timestamptz IS DISTINCT FROM observation
       OR (part.value->>'page')::integer IS DISTINCT FROM i
       OR (part.value->>'pages')::integer IS DISTINCT FROM pages
       OR (part.value->>'expected')::integer IS DISTINCT FROM n
       OR part.value->>'state' IS DISTINCT FROM 'done'
       OR receipt->'ok' IS DISTINCT FROM 'true'::jsonb
       OR receipt->'verified' IS DISTINCT FROM 'true'::jsonb
       OR (receipt->>'observed')::timestamptz IS DISTINCT FROM observation
       OR jsonb_typeof(receipt->'refs') IS DISTINCT FROM 'array'
       OR jsonb_typeof(receipt->'errors') IS DISTINCT FROM 'array'
       OR jsonb_array_length(receipt->'errors')<>0
       OR (receipt->>'batch_count')::integer IS DISTINCT FROM least(10,n-i*10)
       OR jsonb_array_length(receipt->'refs') IS DISTINCT FROM least(10,n-i*10)
       OR (receipt->>'inserted')::integer<0 OR (receipt->>'skipped')::integer<0
       OR (receipt->>'inserted')::integer+(receipt->>'skipped')::integer IS DISTINCT FROM least(10,n-i*10)
       OR (manifest.value ? 'snapshot_id' AND part.value->>'snapshot_id' IS DISTINCT FROM manifest.value->>'snapshot_id') THEN
      RAISE EXCEPTION 'SAMAI_RECOVERY_PAGE_INCOMPLETE';
    END IF;
    received := received + (receipt->>'batch_count')::integer;
    inserted := inserted + (receipt->>'inserted')::integer;
    skipped := skipped + (receipt->>'skipped')::integer;
    refs := refs || (receipt->'refs');
    IF manifest.value ? 'inventory' THEN
      IF jsonb_typeof(receipt->'native_refs') IS DISTINCT FROM 'array'
         OR jsonb_array_length(receipt->'native_refs') IS DISTINCT FROM least(10,n-i*10) THEN
        RAISE EXCEPTION 'SAMAI_RECOVERY_NATIVE_INVENTORY_MISMATCH';
      END IF;
      native_refs := native_refs || (receipt->'native_refs');
    END IF;
    IF receipt ? 'hearing_reviews' THEN
      IF jsonb_typeof(receipt->'hearing_reviews') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'SAMAI_RECOVERY_EFFECTS_INVALID';
      END IF;
      reviews := reviews || (receipt->'hearing_reviews');
    END IF;
  END LOOP;
  IF manifest.value ? 'inventory' AND (
      jsonb_typeof(manifest.value->'inventory') IS DISTINCT FROM 'array'
      OR jsonb_array_length(manifest.value->'inventory')<>n
      OR (SELECT count(DISTINCT x#>>'{}') FROM jsonb_array_elements(native_refs) x)<>n
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(manifest.value->'inventory') inv
        WHERE NOT native_refs ? (inv->>'source_act_id'))) THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_NATIVE_INVENTORY_MISMATCH';
  END IF;
  IF received<>n OR (SELECT count(DISTINCT r->>'id') FROM jsonb_array_elements(refs) r)<>n
     OR (SELECT count(DISTINCT r->>'fingerprint') FROM jsonb_array_elements(refs) r)<>n THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_REFERENCE_DUPLICATE';
  END IF;
  -- Lock the actual persisted rows through commit. An archived/moved/changed
  -- row invalidates the receipt; no title/date approximation is allowed.
  PERFORM 1 FROM public.work_item_acts act JOIN jsonb_array_elements(refs) r ON act.id=(r->>'id')::uuid
    WHERE act.work_item_id=w.id AND act.organization_id=w.organization_id
      AND NOT act.is_archived AND act.hash_fingerprint=r->>'fingerprint'
      AND (act.source='samai' OR 'samai'=ANY(act.sources)) FOR SHARE OF act;
  GET DIAGNOSTICS received=ROW_COUNT;
  IF received<>n THEN RAISE EXCEPTION 'SAMAI_RECOVERY_PERSISTENCE_MISMATCH'; END IF;

  summary := jsonb_build_object('ok',jsonb_array_length(reviews)=0,
    'partial',jsonb_array_length(reviews)>0,
    'code',CASE WHEN jsonb_array_length(reviews)>0 THEN 'POST_INGEST_EFFECTS_PENDING' ELSE 'STORED_RECOVERY_FINALIZED' END,
    'stored_recovery_finalized',true,'timeline_recorded',true,'provider_used','samai',
    'result_code',CASE WHEN n=0 THEN 'SUCCESS_EMPTY' ELSE 'SUCCESS_WITH_DATA' END,
    'recovery_run_id',_run,'source_run_id',manifest.value->>'source_run_id','snapshot_id',manifest.value->>'snapshot_id',
    'source_complete',true,'persistencia_completa',true,
    'source_observed_at',observation,'source_query_attempted',false,
    'ingested_at',now(),'run_date',observation_day,'expected_count',n,'verified_count',received,
    'expected_pages',pages,'verified_pages',pages,'inserted_count',inserted,'skipped_count',skipped,
    'effects_status',CASE WHEN jsonb_array_length(reviews)>0 THEN 'REVIEW_REQUIRED' ELSE 'COMPLETE' END,
    'hearing_review_count',jsonb_array_length(reviews),'timeline_id',timeline_id)
    || CASE WHEN jsonb_array_length(reviews)>0 THEN jsonb_build_object('hearing_document_review',
      jsonb_build_object('count',jsonb_array_length(reviews),'only_unresolved_effect',true,'references',reviews)) ELSE '{}'::jsonb END;
  -- All projections and the idempotency receipt commit together. Replaced
  -- tokens fence any delayed completion from the original failed request.
  UPDATE public.daily_source_attempts SET status=CASE WHEN jsonb_array_length(reviews)>0 THEN 'FAILED' ELSE 'SUCCESS' END,
    error_code=CASE WHEN jsonb_array_length(reviews)>0 THEN 'POST_INGEST_EFFECTS_PENDING' ELSE NULL END,
    result=summary,lease_token=gen_random_uuid(),lease_expires_at=NULL,updated_at=now()
    WHERE run_date=observation_day AND work_item_id=w.id AND source='samai';
  UPDATE public.daily_update_cycles SET channels=jsonb_set(channels,'{acts}',
    (channels->'acts') || jsonb_build_object('status',CASE WHEN jsonb_array_length(reviews)>0 THEN 'PARTIAL' ELSE 'DONE' END,
      'error_code',CASE WHEN jsonb_array_length(reviews)>0 THEN 'POST_INGEST_EFFECTS_PENDING' ELSE NULL END,
      'finished_at',now(),'source_observed_at',observation,'recovery_run_id',_run,
      'source_complete',true,'persistencia_completa',true,'effects_status',summary->>'effects_status',
      'hearing_review_count',jsonb_array_length(reviews))
      || CASE WHEN legacy_fenced THEN '{}'::jsonb ELSE jsonb_build_object('token',gen_random_uuid()) END),updated_at=now()
    WHERE run_date=observation_day AND work_item_id=w.id;
  UPDATE public.work_items SET last_successful_sync_at=greatest(last_successful_sync_at,observation),
    last_synced_at=greatest(last_synced_at,observation),updated_at=now() WHERE id=w.id;
  INSERT INTO public.work_item_sync_timeline(id,work_item_id,organization_id,sync_run_id,
    provider,providers,operation,function_name,adapter_version,status,error_code,records_inserted,
    records_skipped,started_at,finished_at,metadata)
    VALUES(timeline_id,w.id,w.organization_id,_run,'samai',ARRAY['samai'],'acts','sync-by-work-item',
      'stored-recovery-finalizer-v1',CASE WHEN jsonb_array_length(reviews)>0 THEN 'partial' WHEN n=0 THEN 'empty' ELSE 'success' END,
      CASE WHEN jsonb_array_length(reviews)>0 THEN 'POST_INGEST_EFFECTS_PENDING' ELSE NULL END,inserted,skipped,observation,now(),
      summary || jsonb_build_object('hearing_reviews',reviews,'historical_recovery',
        observation_day<>(now() AT TIME ZONE 'America/Bogota')::date));
  UPDATE public.cron_state SET value=value || jsonb_build_object('finalization',jsonb_build_object(
    'result',summary,'prior_attempt',to_jsonb(a),'prior_cycle_acts',c.channels->'acts',
    'hearing_reviews',reviews,'finalized_at',now())),updated_at=now() WHERE key=manifest.key;
  RETURN summary || jsonb_build_object('cached',false);
END
$function$;
REVOKE ALL ON FUNCTION public.finalize_samai_stored_recovery(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_samai_stored_recovery(uuid,uuid,uuid) TO service_role;
