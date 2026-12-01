-- Reject an unexpected implementation under the release signature. Replaying
-- this exact definition is safe; a divergent function requires its own review.
BEGIN;
DO $guard$
DECLARE f oid := to_regprocedure('public.ensure_samai_stored_continuation(uuid,uuid)');
BEGIN
  IF f IS NOT NULL AND EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid=f AND (
      md5(p.prosrc)<>'9c03fc08ed0d331512c583c101345549' OR NOT p.prosecdef OR p.proretset OR p.proisstrict
      OR p.prorettype<>'jsonb'::regtype OR p.provolatile<>'v'
      OR p.prolang<>(SELECT oid FROM pg_language WHERE lanname='plpgsql')
      OR p.proargnames IS DISTINCT FROM ARRAY['_work_item_id','_run']::text[]
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']::text[])) THEN
    RAISE EXCEPTION 'SAMAI_HANDOFF_DEFINITION_DRIFT';
  END IF;
END
$guard$;

-- A prepared inventory must have a durable executor before returning PENDING.
-- Uses the existing ACT queue; no source query, new queue, schedule, freshness
-- write, budget reset or synthetic success. Queue + manifest pointer commit
-- together. A deleted/archived continuation cannot be silently recreated.
CREATE OR REPLACE FUNCTION public.ensure_samai_stored_continuation(
  _work_item_id uuid, _run uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
AS $function$
DECLARE
  w public.work_items;
  m public.cron_state;
  c public.daily_update_cycles;
  q public.sync_retry_queue;
  p public.cron_state;
  observation timestamptz;
  prepared timestamptz;
  deadline timestamptz;
  observation_day date;
  n integer;
  pages integer;
  verified integer := 0;
  pending_seen boolean := false;
  i integer;
  pointer uuid;
  created boolean := false;
  legacy_fenced boolean := false;
  receipt jsonb;
  result jsonb;
  prefix text := 'samai_replay:' || _work_item_id::text || ':' || _run::text || ':';
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'SERVICE_ROLE_REQUIRED' USING ERRCODE='42501';
  END IF;
  -- Same direction as the finalizer: matter, manifest, cycle, then queue.
  -- finish_sync_retry reads proof under MVCC after its queue lock; it must
  -- not acquire a conflicting manifest lock in reverse order.
  SELECT * INTO w FROM public.work_items WHERE id=_work_item_id FOR SHARE;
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
  IF (SELECT count(*) FROM public.cron_state
      WHERE key LIKE 'samai_replay_active:' || w.id::text || ':%' AND value->>'run'=_run::text)<>1 THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_MANIFEST_MISSING';
  END IF;
  SELECT * INTO m FROM public.cron_state
    WHERE key LIKE 'samai_replay_active:' || w.id::text || ':%' AND value->>'run'=_run::text FOR UPDATE;
  IF NOT FOUND OR m.value->>'organization' IS DISTINCT FROM w.organization_id::text
     OR m.value->>'radicado' IS DISTINCT FROM w.radicado THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_IDENTITY_MISMATCH';
  END IF;
  IF jsonb_typeof(m.value->'finalization'->'result')='object' THEN
    RETURN jsonb_build_object('finalized',true,'result',m.value->'finalization'->'result');
  END IF;
  observation := (m.value->>'observed')::timestamptz;
  prepared := (m.value->>'prepared_at')::timestamptz;
  deadline := prepared+interval '6 hours';
  observation_day := (observation AT TIME ZONE 'America/Bogota')::date;
  n := (m.value->>'expected')::integer;
  pages := (m.value->>'pages')::integer;
  IF observation IS NULL OR observation>now() OR prepared IS NULL OR prepared>now()
     OR prepared<observation OR n IS NULL OR n NOT BETWEEN 0 AND 500
     OR pages IS DISTINCT FROM ((n+9)/10)
     OR m.key IS DISTINCT FROM 'samai_replay_active:' || w.id::text || ':' || observation_day::text
     OR m.value->'source_complete' IS DISTINCT FROM 'true'::jsonb
     OR coalesce(m.value->>'snapshot_id','') !~ '^[0-9a-f]{64}$'
     OR nullif(m.value->>'source_run_id','') IS NULL
     OR jsonb_typeof(m.value->'inventory') IS DISTINCT FROM 'array'
     OR jsonb_array_length(m.value->'inventory') IS DISTINCT FROM n
     OR (SELECT count(DISTINCT r->>'source_act_id') FROM jsonb_array_elements(m.value->'inventory') r)<>n
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(m.value->'inventory') r
       WHERE nullif(r->>'source_act_id','') IS NULL OR coalesce(r->>'row_version','') !~ '^[0-9]+$') THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_MANIFEST_INVALID';
  END IF;
  IF (SELECT count(*) FROM public.cron_state WHERE key LIKE prefix || '%')<>pages THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_PAGE_SET_MISMATCH';
  END IF;
  FOR i IN 0..pages-1 LOOP
    SELECT * INTO p FROM public.cron_state WHERE key=prefix || i::text;
    IF NOT FOUND OR p.value->>'run' IS DISTINCT FROM _run::text
       OR p.value->>'organization' IS DISTINCT FROM w.organization_id::text
       OR p.value->>'radicado' IS DISTINCT FROM w.radicado
       OR (p.value->>'observed')::timestamptz IS DISTINCT FROM observation
       OR (p.value->>'prepared_at')::timestamptz IS DISTINCT FROM prepared
       OR (p.value->>'expected')::integer IS DISTINCT FROM n
       OR (p.value->>'pages')::integer IS DISTINCT FROM pages
       OR (p.value->>'page')::integer IS DISTINCT FROM i
       OR p.value->>'snapshot_id' IS DISTINCT FROM m.value->>'snapshot_id'
       OR p.value->>'source_run_id' IS DISTINCT FROM m.value->>'source_run_id'
       OR coalesce(p.value->>'state','') NOT IN ('ready','running','done','failed') THEN
      RAISE EXCEPTION 'SAMAI_RECOVERY_PAGE_SET_MISMATCH';
    END IF;
    IF p.value->>'state'='done' THEN
      IF pending_seen THEN RAISE EXCEPTION 'SAMAI_RECOVERY_PAGE_INCOMPLETE'; END IF;
      receipt := p.value->'receipt';
      IF receipt->'ok' IS DISTINCT FROM 'true'::jsonb OR receipt->'verified' IS DISTINCT FROM 'true'::jsonb
         OR jsonb_typeof(receipt->'errors') IS DISTINCT FROM 'array' OR jsonb_array_length(receipt->'errors')<>0
         OR (receipt->>'observed')::timestamptz IS DISTINCT FROM observation
         OR (receipt->>'batch_count')::integer IS DISTINCT FROM least(10,n-i*10)
         OR jsonb_typeof(receipt->'refs') IS DISTINCT FROM 'array'
         OR jsonb_array_length(receipt->'refs') IS DISTINCT FROM least(10,n-i*10) THEN
        RAISE EXCEPTION 'SAMAI_RECOVERY_PAGE_INCOMPLETE';
      END IF;
      verified := verified+1;
    ELSE
      pending_seen := true;
    END IF;
  END LOOP;
  result := jsonb_build_object('run',_run,'prepared_at',m.value->>'prepared_at',
    'deadline',deadline,'expected_pages',pages,'verified_pages',verified);
  -- Expiration is not a new admission. Expose it without creating/resetting
  -- any task or moving the original timestamp; explicit finalize is separate.
  IF now()>=deadline THEN RETURN result || jsonb_build_object('expired',true,'queued',false); END IF;
  IF observation_day IS DISTINCT FROM (now() AT TIME ZONE 'America/Bogota')::date THEN
    RAISE EXCEPTION 'SAMAI_SOURCE_OBSERVATION_STALE';
  END IF;
  SELECT * INTO c FROM public.daily_update_cycles
    WHERE run_date=observation_day AND work_item_id=w.id FOR SHARE;
  IF NOT FOUND OR c.organization_id IS DISTINCT FROM w.organization_id OR c.owner_id IS DISTINCT FROM w.owner_id
     OR coalesce(c.channels->'acts'->>'status','') NOT IN ('STARTED','DONE','FAILED','PARTIAL','PENDING_UPSTREAM') THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_FENCED';
  END IF;
  IF nullif(c.channels->'acts'->>'token','') IS NULL THEN
    -- Preserve only the already-supported canonical stale-admission fence.
    legacy_fenced := nullif(m.value->>'cycle_token','') IS NULL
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
  ELSIF c.channels->'acts'->>'token' IS DISTINCT FROM m.value->>'cycle_token' THEN
    RAISE EXCEPTION 'SAMAI_RECOVERY_FENCED';
  END IF;
  pointer := nullif(m.value->>'continuation_task_id','')::uuid;
  SELECT * INTO q FROM public.sync_retry_queue WHERE work_item_id=w.id AND kind='ACT_SCRAPE_RETRY' FOR UPDATE;
  IF NOT FOUND THEN
    IF pointer IS NOT NULL THEN
      RAISE EXCEPTION 'SAMAI_CONTINUATION_ALREADY_TERMINAL';
    END IF;
    INSERT INTO public.sync_retry_queue(work_item_id,organization_id,radicado,stage,kind,provider,
      attempt,max_attempts,next_run_at,last_error_code,last_error_message)
      VALUES(w.id,w.organization_id,w.radicado,w.stage,'ACT_SCRAPE_RETRY','samai',0,3,
        least(now()+interval '60 seconds',deadline),'SAMAI_STORED_BATCH_PENDING',
        'Stored SAMAI run ' || _run::text)
      ON CONFLICT(work_item_id,kind) DO NOTHING RETURNING * INTO q;
    created := FOUND;
    IF NOT created THEN
      SELECT * INTO q FROM public.sync_retry_queue WHERE work_item_id=w.id AND kind='ACT_SCRAPE_RETRY' FOR UPDATE;
    END IF;
  END IF;
  -- Read terminal outcomes after acquiring/creating q. A legacy task may
  -- have been archived while SELECT FOR UPDATE waited; that archive must
  -- prevent the replacement INSERT from committing a fresh budget.
  IF EXISTS (SELECT 1 FROM public.sync_retry_outcomes o
      WHERE o.work_item_id=w.id AND o.kind='ACT_SCRAPE_RETRY'
        AND (o.task_id=pointer OR o.result->'response'->'samai_batch_recovery'->>'run'=_run::text
          OR o.result->'response'->>'recovery_run_id'=_run::text
          OR (pointer IS NULL AND o.created_at>=prepared))) THEN
    RAISE EXCEPTION 'SAMAI_CONTINUATION_ALREADY_TERMINAL';
  END IF;
  IF q.id IS NULL OR q.organization_id IS DISTINCT FROM w.organization_id OR q.radicado IS DISTINCT FROM w.radicado
     OR q.provider IS DISTINCT FROM 'samai' OR q.attempt<0 OR q.attempt>=q.max_attempts
     OR q.next_run_at>deadline
     OR (pointer IS NOT NULL AND pointer<>q.id) THEN
    RAISE EXCEPTION 'SAMAI_CONTINUATION_QUEUE_CONFLICT';
  END IF;
  -- Existing next_run_at, attempt, max_attempts and lease are deliberately
  -- untouched. In particular this cannot wake a future/backed-off task early.
  UPDATE public.cron_state SET value=jsonb_set(value,'{continuation_task_id}',to_jsonb(q.id::text)),updated_at=now()
    WHERE key=m.key AND value->>'continuation_task_id' IS DISTINCT FROM q.id::text;
  RETURN result || jsonb_build_object('queued',true,'task_id',q.id,'created',created);
END
$function$;
REVOKE ALL ON FUNCTION public.ensure_samai_stored_continuation(uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_samai_stored_continuation(uuid,uuid) TO service_role;
COMMIT;
