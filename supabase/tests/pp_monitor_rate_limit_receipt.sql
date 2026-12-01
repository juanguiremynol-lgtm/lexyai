-- Run in an empty local disposable PostgreSQL database with psql -f.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL TIME ZONE INTERVAL '+00:00' HOUR TO MINUTE;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
END $$;
CREATE TABLE public.work_items(id uuid,organization_id uuid);
CREATE TABLE public.estados_monitor_run_items(run_id uuid,work_item_id uuid,lease_token uuid,status text,error_code text,
  attempts int,claimed_at timestamptz,finished_at timestamptz,result jsonb,PRIMARY KEY(run_id,work_item_id));
CREATE TABLE public.estados_monitor_runs(id uuid PRIMARY KEY,channel text,run_date date);
CREATE TABLE public.daily_update_cycles(run_date date,work_item_id uuid,organization_id uuid,channels jsonb);
CREATE TABLE public.external_sync_runs(id uuid PRIMARY KEY,work_item_id uuid,organization_id uuid,
  trigger_source text,invoked_by text,status text,started_at timestamptz,finished_at timestamptz,
  total_inserted_pubs int,total_skipped_pubs int,details jsonb,provider_attempts jsonb);
CREATE FUNCTION public.pp_monitor_receipt_time(_value text) RETURNS timestamptz LANGUAGE sql STABLE STRICT AS $$
  SELECT CASE WHEN pg_input_is_valid(_value,'timestamptz') THEN _value::timestamptz END $$;
-- A minimal lease-accepting finisher, using the production integration point.
CREATE FUNCTION public.finish_public_monitor_item(_run_id uuid,_work_item_id uuid,_lease_token uuid,
  _success boolean,_retryable boolean,_error_code text,_result jsonb) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE affected integer;
BEGIN
 UPDATE public.estados_monitor_run_items SET status='FAILED',error_code=_error_code,result=_result
   WHERE run_id=_run_id AND work_item_id=_work_item_id AND lease_token=_lease_token AND status='CLAIMED';
 GET DIAGNOSTICS affected=ROW_COUNT;
 -- pp-negative-monitor-reconciliation/v1
 RETURN affected=1;
END $$;
CREATE TEMP TABLE original_finisher AS SELECT pg_get_functiondef('public.finish_public_monitor_item(uuid,uuid,uuid,boolean,boolean,text,jsonb)'::regprocedure) body;
\ir ../migrations/20261130231000_pp_monitor_rate_limit_receipt.sql
\ir ../migrations/20261130231000_pp_monitor_rate_limit_receipt.sql

DO $t$
DECLARE
 rid uuid:=gen_random_uuid(); wi uuid:=gen_random_uuid(); org uuid:=gen_random_uuid();
 native uuid:=gen_random_uuid(); native_trace uuid:=gen_random_uuid(); gate_trace uuid:=gen_random_uuid(); lease uuid:=gen_random_uuid();
 original_id uuid:=gen_random_uuid(); replay_id uuid:=gen_random_uuid(); pp jsonb; deferral jsonb;
 sql_text text; label text; result_row public.estados_monitor_run_items; before_gate jsonb;
BEGIN
 deferral:='{"monitor_evidence":{"channel":"publicaciones","attributed":false,"daily_plan_verified":false,"recent_window_verified":false,"common_error_code":"Rate limit exceeded for trace abcdef. Retry after 24820ms."}}';
 pp:=jsonb_build_object('provider','publicaciones','data_kind','ESTADOS','status','EMPTY','outcome','RUN_SUCCESS_EMPTY',
   'result_code','SUCCESS_EMPTY','inserted_count',0,'skipped_count',0,
   'pp_window',jsonb_build_object('from','2025-04-01','to','2025-04-15','daily_plan_complete',false,
      'outcome','SUCCESS_EMPTY','daily_plan_reason','CENTRO_AUTOR_NO_IDENTIFICADO'),
   'backend_trace',jsonb_build_object('native_daily_run_id',native,'backend_run_id',native,'trazabilidad_id',native_trace,
      'alcance_consulta_completa','VENTANA_PUBLICA','consulta_completa',true,'consulta_completa_plan_diario',false,
      'run_status','SUCCESS_EMPTY','intento_observado_en','2025-04-15T08:00:00Z',
      'ventana_solicitada',jsonb_build_object('desde','2025-04-01','hasta','2025-04-15','siguiente_desde','2025-04-16','articulos_en_progreso',0)));
 INSERT INTO work_items VALUES(wi,org);
 INSERT INTO estados_monitor_runs VALUES(rid,'publicaciones','2025-04-15');
 INSERT INTO estados_monitor_run_items VALUES(rid,wi,lease,'FAILED','PROVIDER_UNRESOLVED',3,'2025-04-15T15:00:00Z','2025-04-15T15:00:01Z',deferral);
 INSERT INTO daily_update_cycles VALUES('2025-04-15',wi,org,jsonb_build_object('pubs',jsonb_build_object(
   'status','PARTIAL','error_code','PP_DAILY_PLAN_UNVERIFIED','trace_id',gate_trace,
   'started_at','2025-04-15T12:00:00Z','finished_at','2025-04-15T12:00:03Z')));
 INSERT INTO external_sync_runs VALUES(original_id,wi,org,'sync-publicaciones-by-work-item','CRON','SUCCESS',
   '2025-04-15T12:00:01Z','2025-04-15T12:00:02Z',0,0,'{}',jsonb_build_array(pp)),(replay_id,wi,org,
   'sync-publicaciones-by-work-item','CRON','SUCCESS','2025-04-15T13:00:01Z','2025-04-15T13:00:02Z',0,0,'{}',jsonb_build_array(pp));
 IF has_function_privilege('service_role','public.reconcile_pp_rate_limited_empty_window(uuid,uuid,uuid)','execute')
   OR has_function_privilege('authenticated','public.reconcile_pp_rate_limited_empty_window(uuid,uuid,uuid)','execute')
   OR public.reconcile_pp_rate_limited_empty_window(rid,wi,gen_random_uuid()) THEN RAISE EXCEPTION 'RPC or lease bypass'; END IF;
 FOR label,sql_text IN SELECT * FROM (VALUES
   ('partial native recent window',$s$UPDATE external_sync_runs SET provider_attempts=jsonb_set(provider_attempts,'{0,backend_trace,consulta_completa}','false')$s$),
   ('insufficient receipt',$s$DELETE FROM external_sync_runs WHERE started_at>'2025-04-15T12:10Z'$s$),
   ('different tenant',$s$UPDATE external_sync_runs SET organization_id=gen_random_uuid() WHERE started_at>'2025-04-15T12:10Z'$s$),
   ('different case',$s$UPDATE external_sync_runs SET work_item_id=gen_random_uuid() WHERE started_at>'2025-04-15T12:10Z'$s$),
   ('conflicting native identity',$s$UPDATE external_sync_runs SET provider_attempts=jsonb_set(provider_attempts,'{0,backend_trace,native_daily_run_id}',to_jsonb(gen_random_uuid())) WHERE started_at>'2025-04-15T12:10Z'$s$),
   ('different native trace',$s$UPDATE external_sync_runs SET provider_attempts=jsonb_set(provider_attempts,'{0,backend_trace,trazabilidad_id}',to_jsonb(gen_random_uuid())) WHERE started_at>'2025-04-15T12:10Z'$s$),
   ('wrong window',$s$UPDATE external_sync_runs SET provider_attempts=jsonb_set(provider_attempts,'{0,pp_window,to}','"2025-04-14"')$s$),
   ('open checkpoint',$s$UPDATE external_sync_runs SET provider_attempts=jsonb_set(provider_attempts,'{0,backend_trace,ventana_solicitada,articulos_en_progreso}','1')$s$),
   ('prior Bogotá day',$s$UPDATE external_sync_runs SET provider_attempts=jsonb_set(provider_attempts,'{0,backend_trace,intento_observado_en}','"2025-04-15T04:45:00Z"')$s$),
   ('plan already complete',$s$UPDATE external_sync_runs SET provider_attempts=jsonb_set(provider_attempts,'{0,pp_window,daily_plan_complete}','true')$s$),
   ('positive without document proof',$s$UPDATE external_sync_runs SET provider_attempts=jsonb_set(provider_attempts,'{0,result_code}','"SUCCESS_WITH_DATA"')$s$),
   ('additional newer failure',$s$INSERT INTO external_sync_runs SELECT gen_random_uuid(),work_item_id,organization_id,trigger_source,invoked_by,'FAILED',started_at+interval '1 hour',finished_at+interval '1 hour',0,0,'{}','[]' FROM external_sync_runs LIMIT 1$s$),
   ('ambiguous original',$s$INSERT INTO external_sync_runs SELECT gen_random_uuid(),work_item_id,organization_id,trigger_source,invoked_by,status,started_at,finished_at,0,0,details,provider_attempts FROM external_sync_runs WHERE started_at<'2025-04-15T12:10Z'$s$),
   ('not a rate limit',$s$UPDATE estados_monitor_run_items SET result=jsonb_set(result,'{monitor_evidence,common_error_code}','"TIMEOUT"')$s$),
   ('daily gate newer',$s$UPDATE daily_update_cycles SET channels=jsonb_set(channels,'{pubs,started_at}','"2025-04-15T15:10:00Z"')$s$),
   ('lease expired',$s$UPDATE estados_monitor_run_items SET finished_at=claimed_at+interval '4 minutes'$s$),
   ('still retryable',$s$UPDATE estados_monitor_run_items SET status='PENDING',attempts=2$s$)
 ) cases(name,statement) LOOP
   BEGIN EXECUTE sql_text;
    IF public.reconcile_pp_rate_limited_empty_window(rid,wi,lease) THEN RAISE EXCEPTION 'unexpected recovery for %',label; END IF;
    RAISE EXCEPTION SQLSTATE 'ZX001';
   EXCEPTION WHEN SQLSTATE 'ZX001' THEN NULL; END;
 END LOOP;
 SELECT channels INTO before_gate FROM daily_update_cycles;
 UPDATE estados_monitor_run_items SET status='CLAIMED',error_code=NULL,result='{}';
 IF public.finish_public_monitor_item(rid,wi,gen_random_uuid(),false,false,'PROVIDER_UNRESOLVED',deferral) THEN RAISE EXCEPTION 'stale lease'; END IF;
 IF NOT public.finish_public_monitor_item(rid,wi,lease,false,false,'PROVIDER_UNRESOLVED',deferral) THEN RAISE EXCEPTION 'canonical lease failed'; END IF;
 SELECT * INTO result_row FROM estados_monitor_run_items;
 IF result_row.status IS DISTINCT FROM 'FAILED' OR result_row.error_code IS DISTINCT FROM 'PP_DAILY_PLAN_UNVERIFIED'
   OR result_row.result#>'{monitor_terminal_rate_limit,result}' IS DISTINCT FROM deferral OR result_row.attempts<>3
   OR result_row.finished_at<>'2025-04-15T15:00:01Z'::timestamptz OR result_row.lease_token<>lease
   OR result_row.result#>>'{monitor_recovered_window,original_attempt_id}' IS DISTINCT FROM original_id::text
   OR result_row.result#>>'{monitor_recovered_window,repeat_attempt_id}' IS DISTINCT FROM replay_id::text
   OR result_row.result#>'{monitor_evidence,recent_window_verified}' IS DISTINCT FROM 'true'::jsonb
   OR result_row.result#>'{monitor_evidence,daily_plan_verified}' IS DISTINCT FROM 'false'::jsonb
   OR result_row.result->'source_query_attempted' IS DISTINCT FROM 'false'::jsonb
   OR result_row.result->>'source_observed_at'<>'2025-04-15T08:00:00Z'
   OR (SELECT channels FROM daily_update_cycles) IS DISTINCT FROM before_gate
   OR public.reconcile_pp_rate_limited_empty_window(rid,wi,lease) THEN RAISE EXCEPTION 'incorrect terminal result'; END IF;
END $t$;
\ir ../rollbacks/20261130231000_pp_monitor_rate_limit_receipt.sql
DO $$ BEGIN IF (SELECT body FROM original_finisher) IS DISTINCT FROM pg_get_functiondef('public.finish_public_monitor_item(uuid,uuid,uuid,boolean,boolean,text,jsonb)'::regprocedure)
  THEN RAISE EXCEPTION 'canonical finisher changed after rollback'; END IF; END $$;
ROLLBACK;
