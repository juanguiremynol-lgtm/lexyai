-- Run with psql -X -v ON_ERROR_STOP=1 -f this_file against an EMPTY LOCAL
-- disposable PostgreSQL 16+ database. Everything, including pg_cron stubs,
-- runs in a single rolled-back transaction. No network or scraper is used.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL TIME ZONE INTERVAL '+00:00' HOUR TO MINUTE;
SET LOCAL cron.timezone='GMT';
CREATE SCHEMA cron;
CREATE TABLE cron.job(jobname text primary key,schedule text,command text,active boolean default true);
CREATE FUNCTION cron.schedule(text,text,text) RETURNS bigint LANGUAGE plpgsql AS $$
BEGIN INSERT INTO cron.job VALUES ($1,$2,$3,true); RETURN 1; END $$;
INSERT INTO cron.job VALUES('andromeda-public-estados-resume','1-59/5 12-17 * * *','synthetic',true);
DO $$ BEGIN
 IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
 IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
 IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
END $$;
CREATE TABLE public.estados_monitor_runs(id uuid PRIMARY KEY,channel text,run_date date,status text,
  finished_at timestamptz,lease_expires_at timestamptz,selected_count int,attempted_count int,succeeded_count int,failed_count int,depth_remaining int);
CREATE TABLE public.estados_monitor_run_items(run_id uuid,work_item_id uuid,status text,error_code text,
  lease_token uuid,claimed_at timestamptz,finished_at timestamptz,result jsonb,attempts int,PRIMARY KEY(run_id,work_item_id));
CREATE TABLE public.daily_update_cycles(work_item_id uuid,organization_id uuid,run_date date,channels jsonb,PRIMARY KEY(work_item_id,run_date));
CREATE TABLE public.external_sync_runs(id uuid PRIMARY KEY,work_item_id uuid,organization_id uuid,trigger_source text,invoked_by text,
  status text,error_message text,started_at timestamptz,finished_at timestamptz,details jsonb,provider_attempts jsonb);
CREATE TABLE public.cron_state(key text PRIMARY KEY,value jsonb);

\ir ../migrations/20261130230000_pp_monitor_deferred_native_receipts.sql

DO $test$
DECLARE
  rid uuid:=gen_random_uuid(); wi uuid:=gen_random_uuid(); org uuid:=gen_random_uuid();
  gate_trace uuid:=gen_random_uuid(); native uuid:=gen_random_uuid(); native_trace uuid:=gen_random_uuid(); source_attempt uuid:=gen_random_uuid();
  cause text:='PP_RUN_PARCIAL: FECHA_PLANILLA_CONTRADICTORIA';
  gate jsonb; trace jsonb; deferral jsonb; stored jsonb; row_result jsonb;
  label text; mutation text; proof_count int; previous_channels jsonb; previous_attempt jsonb;
BEGIN
  gate:=jsonb_build_object('status','FAILED','error_code',cause,'trace_id',gate_trace,
     'started_at','2025-01-02T12:00:00.000Z','finished_at','2025-01-02T12:00:03.000Z');
  trace:=jsonb_build_object('backend_run_id',native,'native_daily_run_id',native,'followed_run_id',native,
    'trazabilidad_id',native_trace,'estado','PARCIAL','consulta_completa',false,'run_status_polled',true,
    'run_status_http',200,'backend_reported_admitted_at','2025-01-02T07:00:00Z',
    'intento_observado_en','2025-01-02T08:00:00Z','run_status_polled_at','2025-01-02T12:00:01Z');
  deferral:=jsonb_build_object('work_item_id',wi,'deduplicated',true,'monitor_deferred_without_read',true,
    'result_code','DAILY_UPDATE_ALREADY_STARTED','daily_update',jsonb_build_object('channel','pubs','admitted',false,
      'run_date','2025-01-02','reason','STORED_PP_READ_NOT_DUE','existing',gate));
  stored:=jsonb_build_object('endpoint','run_status','identity_match',true,'status','PARCIAL','http_status',200,
    'persistence_complete',true,'backend_run_id',native,'trace_id',native_trace,'reason',cause,
    'cause','FECHA_PLANILLA_CONTRADICTORIA','checkpoint',jsonb_build_object('until','2025-01-02'),
    'polled_at','2025-01-02T16:00:01Z');
  INSERT INTO estados_monitor_runs VALUES(rid,'publicaciones','2025-01-02','PARTIAL',NULL,now()-interval '1 day',1,0,0,0,8);
  INSERT INTO estados_monitor_run_items VALUES(rid,wi,'PENDING','DAILY_UPDATE_ALREADY_STARTED',NULL,NULL,NULL,deferral,0);
  INSERT INTO daily_update_cycles VALUES(wi,org,'2025-01-02',jsonb_build_object('pubs',gate));
  INSERT INTO external_sync_runs VALUES(source_attempt,wi,org,'sync-publicaciones-by-work-item','CRON','FAILED',cause,
    '2025-01-02T12:00:02Z','2025-01-02T12:00:02.1Z',jsonb_build_object('daily_trace_id',gate_trace),
    jsonb_build_array(jsonb_build_object('provider','publicaciones','status','ERROR','outcome','RUN_FAILED','backend_trace',trace)));
  IF has_function_privilege('anon','public.reconcile_pp_deferred_monitor_run(uuid)','EXECUTE')
     OR has_function_privilege('authenticated','public.reconcile_pp_deferred_monitor_run(uuid)','EXECUTE')
     OR has_function_privilege('service_role','public.reconcile_pp_deferred_monitor_run(uuid)','EXECUTE')
     THEN RAISE EXCEPTION 'unexpected grants'; END IF;
  IF NOT EXISTS (SELECT FROM cron.job WHERE jobname='andromeda-pp-deferred-receipts' AND schedule='5 18 * * *') THEN
    RAISE EXCEPTION 'missing scheduled reconciliation'; END IF;

  -- Each negative is isolated in its own rolled-back subtransaction.
  FOR label,mutation IN SELECT * FROM (VALUES
    ('future run',$m$UPDATE estados_monitor_runs SET run_date=current_date+1$m$),
    ('other channel',$m$UPDATE estados_monitor_runs SET channel='samai_estados'$m$),
    ('run lease',$m$UPDATE estados_monitor_runs SET lease_expires_at=now()+interval '1 minute'$m$),
    ('row lease',$m$UPDATE estados_monitor_run_items SET lease_token=gen_random_uuid(),claimed_at=now()$m$),
    ('tracked follow-up',$m$INSERT INTO cron_state SELECT 'pub_rescrape:'||work_item_id,jsonb_build_object('last_triggered_at','2025-01-02T12:00:02Z','followup_closed',false,'backend_run_id',gen_random_uuid()) FROM estados_monitor_run_items$m$),
    ('valid recovery credit',$m$INSERT INTO cron_state SELECT 'pp_ingestion_credit:'||run_id||':'||work_item_id,jsonb_build_object('authorized',true,'expires_at',now()+interval '1 day') FROM estados_monitor_run_items$m$),
    ('ordinary daily deferral',$m$UPDATE estados_monitor_run_items SET result=jsonb_set(result,'{daily_update,reason}','"LIVE_RUN_IN_PROGRESS"')$m$),
    ('different work item',$m$UPDATE external_sync_runs SET work_item_id=gen_random_uuid()$m$),
    ('different organization',$m$UPDATE external_sync_runs SET organization_id=gen_random_uuid()$m$),
    ('different gate trace',$m$UPDATE external_sync_runs SET details='{}'$m$),
    ('different native identity',$m$UPDATE external_sync_runs SET provider_attempts=jsonb_set(provider_attempts,'{0,backend_trace,followed_run_id}',to_jsonb(gen_random_uuid()))$m$),
    ('other cause',$m$UPDATE external_sync_runs SET error_message='PP_RUN_PARCIAL: TIMEOUT'$m$),
    ('other provider',$m$UPDATE external_sync_runs SET provider_attempts=jsonb_set(provider_attempts,'{0,provider}','"samai"')$m$),
    ('manual attempt',$m$UPDATE external_sync_runs SET invoked_by='USER'$m$),
    ('missing proof',$m$DELETE FROM external_sync_runs$m$),
    ('duplicate proof',$m$UPDATE external_sync_runs SET provider_attempts=provider_attempts||provider_attempts$m$),
    ('malformed time',$m$UPDATE external_sync_runs SET provider_attempts=jsonb_set(provider_attempts,'{0,backend_trace,intento_observado_en}','"broken"')$m$),
    ('prior Bogotá date',$m$UPDATE external_sync_runs SET provider_attempts=jsonb_set(provider_attempts,'{0,backend_trace,backend_reported_admitted_at}','"2025-01-02T04:59:59Z"')$m$),
    ('closed plan',$m$UPDATE external_sync_runs SET provider_attempts=jsonb_set(provider_attempts,'{0,backend_trace,consulta_completa_plan_diario}','true')$m$),
    ('newer attempt',$m$INSERT INTO external_sync_runs SELECT gen_random_uuid(),work_item_id,organization_id,trigger_source,invoked_by,'RUNNING',NULL,started_at+interval '1 minute',NULL,'{}','[]' FROM external_sync_runs$m$)
  ) cases(name,statement) LOOP
    BEGIN
      EXECUTE mutation;
      IF public.reconcile_pp_deferred_monitor_run(rid)<>0 THEN RAISE EXCEPTION 'unexpected match for %',label; END IF;
      RAISE EXCEPTION SQLSTATE 'ZX001';
    EXCEPTION WHEN SQLSTATE 'ZX001' THEN NULL; END;
  END LOOP;

  SELECT channels INTO previous_channels FROM daily_update_cycles;
  SELECT to_jsonb(e) INTO previous_attempt FROM external_sync_runs e;
  BEGIN
    IF public.reconcile_pp_deferred_monitor_run(rid)<>1 THEN RAISE EXCEPTION 'original trace did not match'; END IF;
    SELECT result INTO row_result FROM estados_monitor_run_items;
    IF row_result->'monitor_last_read_deferral' IS DISTINCT FROM deferral
       OR row_result->'source_query_attempted' IS DISTINCT FROM 'false'::jsonb
       OR row_result#>>'{monitor_terminal_receipt,original_attempt_id}' IS DISTINCT FROM source_attempt::text
       OR row_result#>>'{monitor_terminal_receipt,native_observed_at}' IS DISTINCT FROM trace->>'intento_observado_en'
       OR NOT EXISTS (SELECT FROM estados_monitor_run_items WHERE status='FAILED' AND error_code=cause AND attempts=0)
       OR NOT EXISTS (SELECT FROM estados_monitor_runs WHERE status='PARTIAL' AND attempted_count=1 AND failed_count=1
                    AND succeeded_count=0 AND finished_at IS NOT NULL AND depth_remaining=8)
       OR public.reconcile_pp_deferred_monitor_run(rid)<>0 THEN RAISE EXCEPTION 'incorrect reconciliation/replay'; END IF;
    IF (SELECT channels FROM daily_update_cycles) IS DISTINCT FROM previous_channels
       OR (SELECT to_jsonb(e) FROM external_sync_runs e) IS DISTINCT FROM previous_attempt THEN RAISE EXCEPTION 'source modified'; END IF;
    RAISE EXCEPTION SQLSTATE 'ZX001';
  EXCEPTION WHEN SQLSTATE 'ZX001' THEN NULL; END;

  -- A stored reread can bind a retry missing details.daily_trace_id only with
  -- exact native run, trace, cause, checkpoint date, and persistence.
  UPDATE external_sync_runs SET details='{}';
  UPDATE estados_monitor_run_items SET result=jsonb_set(deferral,'{daily_update,reason}','"STORED_PP_CERTIFICATE_NOT_AVAILABLE"')
    || jsonb_build_object('stored_result_read',stored);
  FOR label,mutation IN SELECT * FROM (VALUES
    ('different stored trace','{stored_result_read,trace_id}'),
    ('different stored run','{stored_result_read,backend_run_id}'),
    ('wrong stored date','{stored_result_read,checkpoint,until}'),
    ('invalid stored time','{stored_result_read,polled_at}'),
    ('different stored reason','{stored_result_read,reason}'),
    ('unconfirmed persistence','{stored_result_read,persistence_complete}')
  ) cases(name,path) LOOP
    BEGIN
      UPDATE estados_monitor_run_items SET result=jsonb_set(result,mutation::text[],'"invalid"');
      IF public.reconcile_pp_deferred_monitor_run(rid)<>0 THEN RAISE EXCEPTION 'unexpected match for %',label; END IF;
      RAISE EXCEPTION SQLSTATE 'ZX001';
    EXCEPTION WHEN SQLSTATE 'ZX001' THEN NULL; END;
  END LOOP;
  INSERT INTO estados_monitor_run_items VALUES(rid,gen_random_uuid(),'PENDING','NO_PROOF',NULL,NULL,NULL,'{}',0);
  UPDATE estados_monitor_runs SET selected_count=2;
  proof_count:=public.reconcile_pp_deferred_monitor_run(rid);
  IF proof_count<>1 OR NOT EXISTS (SELECT FROM estados_monitor_run_items WHERE status='PENDING' AND error_code='NO_PROOF')
     OR NOT EXISTS (SELECT FROM estados_monitor_runs WHERE status='PARTIAL' AND finished_at IS NULL
        AND attempted_count=1 AND failed_count=1 AND selected_count=2)
     OR public.reconcile_pp_deferred_monitor_run(rid)<>0 THEN RAISE EXCEPTION 'stored match or mixed aggregate failed'; END IF;
END $test$;
ROLLBACK;
