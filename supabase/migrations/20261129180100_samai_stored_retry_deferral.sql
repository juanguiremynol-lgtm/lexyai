-- Accept fenced, bounded SAMAI stored-page continuation without consuming attempts.
-- No table, queue, scheduler, evidence or permission changes.
-- SAMAI continuation requires the original manifest's continuation_task_id.
BEGIN;
DO $patch$
DECLARE
 v_fn oid := to_regprocedure('public.finish_sync_retry(uuid,uuid,text,text,jsonb,integer)');
 v_before text; v_acl aclitem[]; v_owner oid; v_config text[]; v_definer boolean;
 v_baseline constant text := '9c2ff989e42d88feacfacf149ae33d4a';
 v_target constant text := '2d70345dbab3bfc51f14fed704f1238c';
BEGIN
 IF v_fn IS NULL THEN RAISE EXCEPTION 'finish_sync_retry missing'; END IF;
 SELECT md5(pg_get_functiondef(oid)),proacl,proowner,proconfig,prosecdef
   INTO v_before,v_acl,v_owner,v_config,v_definer FROM pg_proc WHERE oid=v_fn;
 IF NOT v_definer OR v_config IS DISTINCT FROM ARRAY['search_path=pg_catalog']::text[]
    OR EXISTS(SELECT 1 FROM aclexplode(coalesce(v_acl,acldefault('f',v_owner))) p
              WHERE p.grantee=0 AND p.privilege_type='EXECUTE') THEN
  RAISE EXCEPTION 'unexpected finish_sync_retry execution context';
 END IF;
 IF v_before=v_target THEN RETURN; END IF;
 IF v_before<>v_baseline THEN RAISE EXCEPTION 'unknown finish_sync_retry definition %',v_before; END IF;
 EXECUTE $definition$CREATE OR REPLACE FUNCTION public.finish_sync_retry(p_id uuid, p_token uuid, p_outcome text, p_error text, p_result jsonb, p_delay_seconds integer DEFAULT 900)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE q public.sync_retry_queue%ROWTYPE; adm timestamptz;
 samai_work_item record; samai_manifest record; samai_page record;
 samai_recovery jsonb; samai_receipt jsonb; samai_run text; samai_prefix text;
 samai_prepared timestamptz; samai_deadline timestamptz; samai_observed timestamptz;
 samai_expected integer; samai_pages integer; samai_reported integer;
 samai_i integer; samai_batch integer; samai_verified integer:=0;
 samai_non_done boolean:=false;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'service only' USING ERRCODE='42501'; END IF;
 IF p_outcome NOT IN ('SUCCESS','RETRY','EXHAUSTED','INELIGIBLE','DEFERRED') OR p_delay_seconds<0 OR p_delay_seconds>86400 THEN RAISE EXCEPTION 'invalid outcome'; END IF;
 SELECT * INTO q FROM public.sync_retry_queue WHERE id=p_id AND lease_token=p_token FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 IF p_outcome='DEFERRED' THEN
  IF p_error IS NULL OR p_error NOT IN ('PROVIDER_BREAKER_OPEN','PROVIDER_BREAKER_UNAVAILABLE','PROVIDER_BREAKER_LEASE_LOST','SOURCE_ENROLLMENT_UNAVAILABLE','MONITORING_PAUSED','PP_RUN_PENDING','PP_RUN_OVERDUE','DAILY_UPDATE_ALREADY_STARTED','DAILY_ADMISSION_UNAVAILABLE','SAMAI_STORED_BATCH_PENDING') THEN RAISE EXCEPTION 'invalid deferral'; END IF;
  IF p_error='SAMAI_STORED_BATCH_PENDING' THEN
   -- Only the immutable admitted replay linked to this fenced task may defer.
   -- Read manifest/pages with MVCC: the handoff locks manifest before queue.
   IF q.kind IS DISTINCT FROM 'ACT_SCRAPE_RETRY' OR q.provider IS DISTINCT FROM 'samai'
    OR q.organization_id IS NULL
    OR jsonb_typeof(p_result->'response') IS DISTINCT FROM 'object'
    OR p_result#>'{response,pending_upstream}' IS DISTINCT FROM 'true'::jsonb
    OR p_result#>>'{response,code}' IS DISTINCT FROM 'SAMAI_STORED_BATCH_PENDING'
    OR p_result#>>'{response,provider_used}' IS DISTINCT FROM 'samai'
    OR jsonb_typeof(p_result#>'{response,samai_batch_recovery}') IS DISTINCT FROM 'object'
   THEN RAISE EXCEPTION 'invalid SAMAI durable deferral'; END IF;
   samai_recovery := p_result#>'{response,samai_batch_recovery}';
   samai_run := samai_recovery->>'run';
   IF coalesce(samai_run,'') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    OR coalesce(samai_recovery->>'expected_pages','') !~ '^(0|[1-9][0-9]?)$'
    OR coalesce(samai_recovery->>'verified_pages','') !~ '^(0|[1-9][0-9]?)$'
   THEN RAISE EXCEPTION 'invalid SAMAI recovery envelope'; END IF;
   samai_run := samai_run::uuid::text;
   SELECT id,organization_id,radicado,deleted_at,lifecycle_state,workflow_type,
          monitoring_enabled,scraping_enabled
     INTO samai_work_item FROM public.work_items WHERE id=q.work_item_id;
   IF NOT FOUND OR samai_work_item.organization_id IS DISTINCT FROM q.organization_id
    OR samai_work_item.radicado IS DISTINCT FROM q.radicado
    OR coalesce(q.radicado,'') !~ '^[0-9]{23}$'
    OR samai_work_item.deleted_at IS NOT NULL
    OR samai_work_item.lifecycle_state IS DISTINCT FROM 'ACTIVE'
    OR samai_work_item.workflow_type IS DISTINCT FROM 'CPACA'
    OR NOT coalesce(samai_work_item.monitoring_enabled,false)
    OR NOT coalesce(samai_work_item.scraping_enabled,false)
   THEN RAISE EXCEPTION 'SAMAI recovery task identity mismatch'; END IF;
   IF (SELECT count(*) FROM public.cron_state
       WHERE key LIKE 'samai_replay_active:'||q.work_item_id::text||':%'
         AND value->>'run'=samai_run)<>1
   THEN RAISE EXCEPTION 'SAMAI recovery manifest missing or ambiguous'; END IF;
   SELECT key,value INTO samai_manifest FROM public.cron_state
    WHERE key LIKE 'samai_replay_active:'||q.work_item_id::text||':%'
      AND value->>'run'=samai_run;
   IF jsonb_typeof(samai_manifest.value) IS DISTINCT FROM 'object'
    OR samai_manifest.value->>'organization' IS DISTINCT FROM q.organization_id::text
    OR samai_manifest.value->>'radicado' IS DISTINCT FROM q.radicado
    OR samai_manifest.value->>'continuation_task_id' IS DISTINCT FROM q.id::text
    OR samai_manifest.value ? 'finalization'
   THEN RAISE EXCEPTION 'SAMAI recovery manifest identity mismatch'; END IF;
   -- Neither updated_at, queue age nor the response clock renews the budget.
   IF coalesce(samai_manifest.value->>'prepared_at','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}(:[0-9]{2})?)$'
    OR NOT pg_catalog.pg_input_is_valid(samai_manifest.value->>'prepared_at','timestamp with time zone')
    OR samai_recovery->>'prepared_at' IS DISTINCT FROM samai_manifest.value->>'prepared_at'
    OR coalesce(samai_manifest.value->>'observed','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}(:[0-9]{2})?)$'
    OR NOT pg_catalog.pg_input_is_valid(samai_manifest.value->>'observed','timestamp with time zone')
   THEN RAISE EXCEPTION 'SAMAI recovery original clock invalid'; END IF;
   samai_prepared := (samai_manifest.value->>'prepared_at')::timestamptz;
   samai_observed := (samai_manifest.value->>'observed')::timestamptz;
   samai_deadline := samai_prepared+interval '6 hours';
   IF samai_prepared>now() OR samai_observed>now() OR samai_deadline<=now()
   THEN RAISE EXCEPTION 'expired SAMAI durable deferral'; END IF;
   IF samai_manifest.key IS DISTINCT FROM
      'samai_replay_active:'||q.work_item_id::text||':'||(samai_observed AT TIME ZONE 'America/Bogota')::date::text
    OR coalesce(samai_manifest.value->>'expected','') !~ '^(0|[1-9][0-9]{0,2})$'
    OR coalesce(samai_manifest.value->>'pages','') !~ '^(0|[1-9][0-9]?)$'
   THEN RAISE EXCEPTION 'SAMAI recovery manifest scope invalid'; END IF;
   samai_expected := (samai_manifest.value->>'expected')::integer;
   samai_pages := (samai_manifest.value->>'pages')::integer;
   samai_reported := (samai_recovery->>'verified_pages')::integer;
   IF samai_expected>500 OR samai_pages IS DISTINCT FROM ((samai_expected+9)/10)
    OR (samai_recovery->>'expected_pages')::integer IS DISTINCT FROM samai_pages
    OR samai_reported>samai_pages
    OR (samai_manifest.value ? 'source_complete' AND samai_manifest.value->'source_complete' IS DISTINCT FROM 'true'::jsonb)
   THEN RAISE EXCEPTION 'SAMAI recovery page totals invalid'; END IF;
   IF samai_manifest.value ? 'inventory' THEN
    IF jsonb_typeof(samai_manifest.value->'inventory') IS DISTINCT FROM 'array'
    THEN RAISE EXCEPTION 'SAMAI recovery inventory invalid'; END IF;
    IF jsonb_array_length(samai_manifest.value->'inventory')<>samai_expected
    THEN RAISE EXCEPTION 'SAMAI recovery inventory invalid'; END IF;
   END IF;
   samai_prefix := 'samai_replay:'||q.work_item_id::text||':'||samai_run||':';
   IF (SELECT count(*) FROM public.cron_state WHERE key LIKE samai_prefix||'%')<>samai_pages
   THEN RAISE EXCEPTION 'SAMAI recovery page set mismatch'; END IF;
   FOR samai_i IN 0..samai_pages-1 LOOP
    SELECT value INTO samai_page FROM public.cron_state WHERE key=samai_prefix||samai_i::text;
    IF NOT FOUND OR jsonb_typeof(samai_page.value) IS DISTINCT FROM 'object'
     OR samai_page.value->>'run' IS DISTINCT FROM samai_run
     OR samai_page.value->>'organization' IS DISTINCT FROM q.organization_id::text
     OR samai_page.value->>'radicado' IS DISTINCT FROM q.radicado
     OR samai_page.value->>'page' IS DISTINCT FROM samai_i::text
     OR samai_page.value->>'pages' IS DISTINCT FROM samai_pages::text
     OR samai_page.value->>'expected' IS DISTINCT FROM samai_expected::text
     OR samai_page.value->>'observed' IS DISTINCT FROM samai_manifest.value->>'observed'
     OR coalesce(samai_page.value->>'state','') NOT IN ('ready','running','done','failed')
     OR (samai_manifest.value ? 'snapshot_id' AND
         samai_page.value->>'snapshot_id' IS DISTINCT FROM samai_manifest.value->>'snapshot_id')
    THEN RAISE EXCEPTION 'SAMAI recovery page identity mismatch'; END IF;
    IF samai_page.value->>'state'='done' THEN
     IF samai_non_done THEN RAISE EXCEPTION 'SAMAI recovery verified prefix is not contiguous'; END IF;
     samai_receipt := samai_page.value->'receipt';
     samai_batch := least(10,samai_expected-samai_i*10);
     IF jsonb_typeof(samai_receipt) IS DISTINCT FROM 'object'
      OR samai_receipt->'ok' IS DISTINCT FROM 'true'::jsonb
      OR samai_receipt->'verified' IS DISTINCT FROM 'true'::jsonb
      OR samai_receipt->>'observed' IS DISTINCT FROM samai_manifest.value->>'observed'
      OR jsonb_typeof(samai_receipt->'refs') IS DISTINCT FROM 'array'
      OR jsonb_typeof(samai_receipt->'errors') IS DISTINCT FROM 'array'
      OR samai_receipt->>'batch_count' IS DISTINCT FROM samai_batch::text
      OR coalesce(samai_receipt->>'inserted','') !~ '^(0|[1-9][0-9]?)$'
      OR coalesce(samai_receipt->>'skipped','') !~ '^(0|[1-9][0-9]?)$'
     THEN RAISE EXCEPTION 'SAMAI recovery page receipt unverified'; END IF;
     IF jsonb_array_length(samai_receipt->'errors')<>0
      OR jsonb_array_length(samai_receipt->'refs')<>samai_batch
      OR (samai_receipt->>'inserted')::integer+(samai_receipt->>'skipped')::integer<>samai_batch
     THEN RAISE EXCEPTION 'SAMAI recovery page receipt count mismatch'; END IF;
     IF samai_manifest.value ? 'inventory' THEN
      IF jsonb_typeof(samai_receipt->'native_refs') IS DISTINCT FROM 'array'
      THEN RAISE EXCEPTION 'SAMAI recovery native receipt missing'; END IF;
      IF jsonb_array_length(samai_receipt->'native_refs')<>samai_batch
      THEN RAISE EXCEPTION 'SAMAI recovery native receipt count mismatch'; END IF;
     END IF;
     samai_verified := samai_verified+1;
    ELSE
     samai_non_done := true;
    END IF;
   END LOOP;
   -- Concurrent workers may advance the same run, never invent its progress.
   IF samai_reported>samai_verified
   THEN RAISE EXCEPTION 'SAMAI recovery reported progress not verified'; END IF;
  END IF;
  IF p_error IN ('PP_RUN_PENDING','PP_RUN_OVERDUE') THEN
   IF q.kind <> 'PUB_RETRY'
    OR COALESCE(p_result#>>'{response,pending_upstream}','') <> 'true'
    OR COALESCE(p_result#>>'{response,backend_trace,backend_run_id}','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    OR NOT (COALESCE(p_result#>>'{response,backend_trace,estado}','') IN ('ADMITIDA','EN_CURSO') OR COALESCE(p_result#>>'{response,backend_trace,run_status}','') = 'PENDING')
    OR COALESCE(p_result#>>'{response,backend_trace,backend_admitted_at}','') = ''
   THEN RAISE EXCEPTION 'invalid PP durable deferral'; END IF;
   adm := (p_result#>>'{response,backend_trace,backend_admitted_at}')::timestamptz;
   IF adm > now()+interval '1 minute'
    OR (p_error='PP_RUN_PENDING' AND adm <= now()-interval '24 hours')
    OR (p_error='PP_RUN_OVERDUE' AND (adm > now()-interval '24 hours' OR adm <= now()-interval '72 hours'))
   THEN RAISE EXCEPTION 'expired PP durable deferral'; END IF;
  END IF;
  UPDATE public.sync_retry_queue SET claimed_at=NULL,lease_token=NULL,
   next_run_at=CASE WHEN p_error='SAMAI_STORED_BATCH_PENDING' THEN least(samai_deadline,now()+make_interval(secs=>greatest(5,least(p_delay_seconds,CASE WHEN p_error IN ('MONITORING_PAUSED','DAILY_UPDATE_ALREADY_STARTED') THEN 86400 WHEN p_error='PP_RUN_OVERDUE' THEN 21600 ELSE 1800 END)))) ELSE now()+make_interval(secs=>greatest(5,least(p_delay_seconds,CASE WHEN p_error IN ('MONITORING_PAUSED','DAILY_UPDATE_ALREADY_STARTED') THEN 86400 WHEN p_error='PP_RUN_OVERDUE' THEN 21600 ELSE 1800 END))) END,
   last_error_code=p_error,last_error_message=left(p_result::text,1000) WHERE id=q.id;
 ELSIF p_outcome='RETRY' AND q.attempt+1<q.max_attempts THEN
  UPDATE public.sync_retry_queue SET attempt=attempt+1,claimed_at=NULL,lease_token=NULL,next_run_at=now()+make_interval(secs=>p_delay_seconds),last_error_code=p_error,last_error_message=left(p_result::text,1000) WHERE id=q.id;
 ELSE
  INSERT INTO public.sync_retry_outcomes(task_id,work_item_id,kind,attempt,outcome,error_code,result)
   VALUES(q.id,q.work_item_id,q.kind,CASE WHEN p_outcome='INELIGIBLE' THEN q.attempt ELSE q.attempt+1 END,CASE WHEN p_outcome='RETRY' THEN 'EXHAUSTED' ELSE p_outcome END,p_error,COALESCE(p_result,'{}'::jsonb)) ON CONFLICT(task_id) DO NOTHING;
  DELETE FROM public.sync_retry_queue WHERE id=q.id AND lease_token=p_token;
 END IF;
 RETURN true;
END $function$
$definition$;
 IF md5(pg_get_functiondef(v_fn))<>v_target OR (SELECT
     proowner<>v_owner OR proacl IS DISTINCT FROM v_acl
     OR proconfig IS DISTINCT FROM v_config OR prosecdef IS DISTINCT FROM v_definer
     FROM pg_proc WHERE oid=v_fn) THEN
  RAISE EXCEPTION 'finish_sync_retry definition or execution context changed unexpectedly';
 END IF;
END
$patch$;
COMMIT;
