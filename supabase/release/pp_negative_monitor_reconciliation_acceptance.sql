-- Execute inside the SAME reviewed REPEATABLE READ transaction as installation
-- and migration registration. No identifiers or fencing values are exported.
-- Default is dry-run. An explicit apply requires service-role authority plus:
--   SET LOCAL andromeda.pp_reconcile_apply='true';
--   SET LOCAL andromeda.pp_reconcile_expected='<reviewed exact count>';
-- Optional day override: andromeda.pp_reconcile_day (YYYY-MM-DD).
CREATE TEMP TABLE pp_negative_targets ON COMMIT DROP AS
SELECT i.run_id,i.work_item_id,i.lease_token,i.result,r.run_date,
       false AS first_result,false AS replay_result
FROM public.estados_monitor_run_items i
JOIN public.estados_monitor_runs r ON r.id=i.run_id
JOIN public.daily_update_cycles c ON c.work_item_id=i.work_item_id AND c.run_date=r.run_date
WHERE r.channel='publicaciones'
 AND r.run_date=coalesce(nullif(current_setting('andromeda.pp_reconcile_day',true),''),
                        ((now() AT TIME ZONE 'America/Bogota')::date)::text)::date
 AND i.status='FAILED' AND i.error_code='PP_DAILY_PLAN_UNVERIFIED'
 AND c.channels->'pubs'->>'status'='DONE'
 AND nullif(i.result->>'daily_trace_id','') IS NOT NULL
 AND i.result->>'daily_trace_id'=c.channels->'pubs'->>'trace_id';

CREATE TEMP VIEW pp_negative_invariants AS
SELECT jsonb_build_object(
 'finish_daily_md5',md5(pg_get_functiondef('public.finish_daily_update(date,uuid,text,uuid,text,text)'::regprocedure)),
 'work_item_identity_legal_clocks',(
   SELECT md5(coalesce(jsonb_agg(jsonb_build_array(w.id,w.owner_id,w.organization_id,
      to_jsonb(w)->'radicado',to_jsonb(w)->'workflow_type',to_jsonb(w)->'stage',
      to_jsonb(w)->'lifecycle_state',to_jsonb(w)->'monitoring_enabled',to_jsonb(w)->'scraping_enabled',
      to_jsonb(w)->'last_synced_at',to_jsonb(w)->'last_successful_sync_at',to_jsonb(w)->'last_sync_attempt_at',
      to_jsonb(w)->'last_scrape_at',to_jsonb(w)->'latest_estado_at',to_jsonb(w)->'latest_estado_fingerprint')
      ORDER BY w.id)::text,'[]')) FROM public.work_items w
   WHERE w.id IN(SELECT work_item_id FROM pp_negative_targets)),
 'acts_identity_legal',(
   SELECT md5(coalesce(jsonb_agg(jsonb_build_array(a.id,a.work_item_id,
      a.hash_fingerprint,a.act_date,a.source,a.is_archived,a.created_at,a.updated_at,
      md5(coalesce(a.description,'')))
      ORDER BY a.id)::text,'[]')) FROM public.work_item_acts a
   WHERE a.work_item_id IN(SELECT work_item_id FROM pp_negative_targets)),
 'publications_identity_legal',(
   SELECT md5(coalesce(jsonb_agg(jsonb_build_array(p.id,p.work_item_id,
      p.hash_fingerprint,p.published_at,p.fecha_providencia,p.fecha_fijacion,
      p.fecha_desfijacion,p.source_radicado,p.is_archived,p.source,p.pdf_storage_path,
      p.created_at,p.updated_at,md5(coalesce(p.title,''))) ORDER BY p.id)::text,'[]'))
   FROM public.work_item_publicaciones p
   WHERE p.work_item_id IN(SELECT work_item_id FROM pp_negative_targets)),
 'other_cycle_channels',(
   SELECT md5(coalesce(jsonb_agg(jsonb_build_array(c.run_date,c.work_item_id,c.channels-'pubs')
      ORDER BY c.run_date,c.work_item_id)::text,'[]')) FROM public.daily_update_cycles c
   JOIN pp_negative_targets t ON t.work_item_id=c.work_item_id AND t.run_date=c.run_date),
 'cycle_fences_and_original_observation',(
   SELECT md5(coalesce(jsonb_agg(jsonb_build_array(c.run_date,c.work_item_id,
      md5(c.channels->'pubs'->>'token'),c.channels->'pubs'->'trace_id',
      c.channels->'pubs'->'started_at',c.channels->'pubs'->'source_observed_at')
      ORDER BY c.run_date,c.work_item_id)::text,'[]')) FROM public.daily_update_cycles c
   JOIN pp_negative_targets t ON t.work_item_id=c.work_item_id AND t.run_date=c.run_date),
 'monitor_results_attempts',(
   SELECT md5(coalesce(jsonb_agg(jsonb_build_array(i.run_id,i.work_item_id,i.status,i.attempts,
      i.result,i.claimed_at,i.finished_at,i.next_attempt_at,md5(i.lease_token::text))
      ORDER BY i.run_id,i.work_item_id)::text,'[]')) FROM public.estados_monitor_run_items i
   JOIN pp_negative_targets t ON t.run_id=i.run_id AND t.work_item_id=i.work_item_id),
 'cycle_state',(
   SELECT md5(coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.run_date,c.work_item_id)::text,'[]'))
   FROM public.daily_update_cycles c
   JOIN pp_negative_targets t ON t.work_item_id=c.work_item_id AND t.run_date=c.run_date)) AS value;

CREATE TEMP TABLE pp_negative_snapshots(label text PRIMARY KEY,value jsonb) ON COMMIT DROP;
INSERT INTO pp_negative_snapshots SELECT 'before',value FROM pp_negative_invariants;
DO $accept$
DECLARE apply boolean:=coalesce(current_setting('andromeda.pp_reconcile_apply',true),'false')='true';
 expected integer; target_count integer;
BEGIN
 SELECT count(*) INTO target_count FROM pp_negative_targets;
 IF NOT apply THEN RETURN; END IF;
 expected:=nullif(current_setting('andromeda.pp_reconcile_expected',true),'')::integer;
 IF auth.role() IS DISTINCT FROM 'service_role' OR expected IS NULL OR expected<=0 OR expected<>target_count THEN
   RAISE EXCEPTION 'PP_NEGATIVE_REPLAY_SCOPE_OR_AUTH_CHANGED';
 END IF;
 UPDATE pp_negative_targets SET first_result=public.reconcile_pp_daily_plan_negative(run_id,work_item_id,lease_token,result);
 IF (SELECT count(*) FROM pp_negative_targets WHERE first_result)<>expected THEN
   RAISE EXCEPTION 'PP_NEGATIVE_REPLAY_NOT_ALL_PROVEN';
 END IF;
 INSERT INTO pp_negative_snapshots SELECT 'after',value FROM pp_negative_invariants;
 IF (SELECT value-'cycle_state' FROM pp_negative_snapshots WHERE label='before') IS DISTINCT FROM
    (SELECT value-'cycle_state' FROM pp_negative_snapshots WHERE label='after') THEN
   RAISE EXCEPTION 'PP_NEGATIVE_REPLAY_PROTECTED_EVIDENCE_CHANGED';
 END IF;
 UPDATE pp_negative_targets SET replay_result=public.reconcile_pp_daily_plan_negative(run_id,work_item_id,lease_token,result);
 INSERT INTO pp_negative_snapshots SELECT 'replay',value FROM pp_negative_invariants;
 IF (SELECT count(*) FROM pp_negative_targets WHERE replay_result)<>expected
    OR (SELECT value FROM pp_negative_snapshots WHERE label='after') IS DISTINCT FROM
       (SELECT value FROM pp_negative_snapshots WHERE label='replay') THEN
   RAISE EXCEPTION 'PP_NEGATIVE_REPLAY_NOT_IDEMPOTENT';
 END IF;
END $accept$;

-- A session-private aggregate receipt survives COMMIT, unlike the targets
-- containing fence values. The release caller can COMMIT, then SELECT receipt
-- FROM pp_negative_receipt to confirm that the transaction actually committed.
CREATE TEMP TABLE pp_negative_receipt ON COMMIT PRESERVE ROWS AS
SELECT jsonb_build_object(
 'mode',CASE WHEN coalesce(current_setting('andromeda.pp_reconcile_apply',true),'false')='true' THEN 'applied' ELSE 'dry_run' END,
 'target_count',(SELECT count(*) FROM pp_negative_targets),
 'reconciled_count',(SELECT count(*) FROM pp_negative_targets WHERE first_result),
 'idempotent_replay_count',(SELECT count(*) FROM pp_negative_targets WHERE replay_result),
 'cycle_partial_count',(SELECT count(*) FROM pp_negative_targets t JOIN public.daily_update_cycles c
    ON c.work_item_id=t.work_item_id AND c.run_date=t.run_date
    WHERE c.channels->'pubs'->>'status'='PARTIAL' AND c.channels->'pubs'->>'error_code'='PP_DAILY_PLAN_UNVERIFIED'),
 'snapshots',(SELECT jsonb_object_agg(label,value) FROM pp_negative_snapshots),
 'tokens_exported',false,'source_queries',0,'monitor_results_rewritten',false) AS receipt;
