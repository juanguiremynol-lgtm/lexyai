-- A transport-only final retry must not erase a previously verified empty
-- recent window. The full daily plan remains failed/partial. Legal rows,
-- source times, attempt counters and original monitor completion never move.
CREATE OR REPLACE FUNCTION public.reconcile_pp_rate_limited_empty_window(
  _run_id uuid, _work_item_id uuid, _lease_token uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER
SET search_path=pg_catalog,public
AS $$
DECLARE
  item public.estados_monitor_run_items;
  monitor public.estados_monitor_runs;
  daily public.daily_update_cycles;
  gate jsonb;
  first_attempt uuid;
  repeat_attempt uuid;
  attempt jsonb;
  native_trace jsonb;
  gate_start timestamptz;
  gate_finish timestamptz;
  start_of_day timestamptz;
  end_of_day timestamptz;
BEGIN
  SELECT * INTO item FROM public.estados_monitor_run_items
    WHERE run_id=_run_id AND work_item_id=_work_item_id AND lease_token=_lease_token
      AND status='FAILED' AND error_code='PROVIDER_UNRESOLVED' AND attempts>=3
      AND finished_at BETWEEN claimed_at AND claimed_at+interval '3 minutes'
      AND finished_at<=now()
      AND result#>'{monitor_evidence,attributed}'='false'::jsonb
      AND result#>>'{monitor_evidence,channel}'='publicaciones'
      AND result#>>'{monitor_evidence,common_error_code}' ~ '^Rate limit exceeded for trace [0-9a-fA-F]+[.] Retry after [0-9]+ms[.]$'
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO monitor FROM public.estados_monitor_runs WHERE id=_run_id AND channel='publicaciones';
  IF NOT FOUND OR (item.finished_at AT TIME ZONE 'America/Bogota')::date<>monitor.run_date THEN RETURN false; END IF;
  SELECT d.* INTO daily FROM public.daily_update_cycles d
    JOIN public.work_items w ON w.id=d.work_item_id AND w.organization_id=d.organization_id
    WHERE d.run_date=monitor.run_date AND d.work_item_id=_work_item_id
      AND d.channels#>>'{pubs,status}'='PARTIAL' AND d.channels#>>'{pubs,error_code}'='PP_DAILY_PLAN_UNVERIFIED'
      AND d.channels#>>'{pubs,trace_id}' ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
    FOR SHARE OF d;
  IF NOT FOUND THEN RETURN false; END IF;
  gate:=daily.channels->'pubs';
  gate_start:=public.pp_monitor_receipt_time(gate->>'started_at');
  gate_finish:=public.pp_monitor_receipt_time(gate->>'finished_at');
  start_of_day:=monitor.run_date::timestamp AT TIME ZONE 'America/Bogota';
  end_of_day:=(monitor.run_date+1)::timestamp AT TIME ZONE 'America/Bogota';
  IF gate_start IS NULL OR gate_finish IS NULL OR gate_start<start_of_day OR gate_finish<gate_start
      OR gate_finish>item.claimed_at OR gate_finish>=end_of_day THEN RETURN false; END IF;

  -- One original within the exact non-overlapping daily admission and an
  -- independent reread between that admission and the final monitor retry.
  -- Every PP ledger row that day must agree; any later/ongoing attempt,
  -- changed native identity, conflicting outcome or ambiguous gate declines.
  WITH ledger AS MATERIALIZED (
    SELECT e.id,e.started_at,e.finished_at,e.invoked_by,e.status,e.total_inserted_pubs,e.total_skipped_pubs,
      e.details->>'daily_trace_id' AS trace_id,
      CASE WHEN jsonb_typeof(e.provider_attempts)='array' THEN e.provider_attempts ELSE '[]'::jsonb END AS attempts
    FROM public.external_sync_runs e
    WHERE e.work_item_id=daily.work_item_id AND e.organization_id=daily.organization_id
      AND e.trigger_source='sync-publicaciones-by-work-item' AND e.started_at>=start_of_day AND e.started_at<end_of_day
  ), evaluated AS (
    SELECT l.*,a.pp,a.pp->'backend_trace' AS native,a.pp->'pp_window' AS win,a.provider_count
    FROM ledger l CROSS JOIN LATERAL (
      SELECT count(*) AS provider_count,(jsonb_agg(val)->0) AS pp
      FROM jsonb_array_elements(l.attempts) val WHERE val->>'provider'='publicaciones'
    ) a
  ), verified AS (
    SELECT v.*,(v.started_at>=gate_start AND v.finished_at<=gate_finish) AS original,
      (v.started_at>gate_finish AND v.finished_at<=item.claimed_at) AS reread,
      (v.provider_count=1 AND v.status='SUCCESS' AND v.invoked_by='CRON'
       AND v.finished_at BETWEEN v.started_at AND item.claimed_at
       AND (v.trace_id IS NULL OR v.trace_id=gate->>'trace_id')
       AND v.total_inserted_pubs=0 AND v.total_skipped_pubs=0
       AND v.pp @> '{"provider":"publicaciones","data_kind":"ESTADOS","status":"EMPTY","outcome":"RUN_SUCCESS_EMPTY","result_code":"SUCCESS_EMPTY","inserted_count":0,"skipped_count":0}'
       AND v.win @> '{"daily_plan_complete":false,"outcome":"SUCCESS_EMPTY"}'
       AND v.win->>'from'=(monitor.run_date-14)::text AND v.win->>'to'=monitor.run_date::text
       AND nullif(v.win->>'daily_plan_reason','') IS NOT NULL
       AND v.native @> '{"alcance_consulta_completa":"VENTANA_PUBLICA","consulta_completa":true,"consulta_completa_plan_diario":false,"run_status":"SUCCESS_EMPTY","ventana_solicitada":{"articulos_en_progreso":0}}'
       AND v.native->>'backend_run_id' ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
       AND v.native->>'native_daily_run_id'=v.native->>'backend_run_id'
       AND v.native->>'trazabilidad_id' ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
       AND (v.native->>'followed_run_id' IS NULL OR v.native->>'followed_run_id'=v.native->>'backend_run_id')
       AND v.native#>>'{ventana_solicitada,desde}'=v.win->>'from' AND v.native#>>'{ventana_solicitada,hasta}'=v.win->>'to'
       AND v.native#>>'{ventana_solicitada,siguiente_desde}'=(monitor.run_date+1)::text
       AND public.pp_monitor_receipt_time(v.native->>'intento_observado_en') BETWEEN start_of_day AND v.started_at
      ) AS valid
    FROM evaluated v
  )
  SELECT (array_agg(id ORDER BY started_at) FILTER (WHERE original))[1],
         (array_agg(id ORDER BY started_at DESC) FILTER (WHERE reread))[1],
         (jsonb_agg(pp ORDER BY started_at) FILTER (WHERE original))->0
  INTO first_attempt, repeat_attempt, attempt
  FROM verified
  HAVING bool_and(coalesce(valid AND (original OR reread),false))
     AND count(*) FILTER (WHERE original)=1 AND count(*) FILTER (WHERE reread)>=1
     AND count(DISTINCT jsonb_build_array(native->>'backend_run_id',native->>'trazabilidad_id',
         native->>'intento_observado_en',native->'ventana_solicitada',win))=1;
  IF first_attempt IS NULL OR repeat_attempt IS NULL OR attempt IS NULL THEN RETURN false; END IF;
  native_trace:=attempt->'backend_trace';
  UPDATE public.estados_monitor_run_items
    SET error_code='PP_DAILY_PLAN_UNVERIFIED',
        result=jsonb_build_object('work_item_id',item.work_item_id,'provider_used','publicaciones',
          'status','EMPTY','ok',true,'result_code','SUCCESS_EMPTY','source_complete',true,
          'source_query_attempted',false,'reused_completed_read',true,'inserted_count',0,'skipped_count',0,
          'source_observed_at',native_trace->>'intento_observado_en','daily_trace_id',gate->>'trace_id',
          'backend_trace',native_trace,'pp_window',attempt->'pp_window',
          'monitor_evidence',jsonb_build_object('channel','publicaciones','attributed',true,
             'common_error_code',null,'daily_plan_verified',false,'recent_window_verified',true),
          'monitor_terminal_rate_limit',jsonb_build_object('error_code',item.error_code,'result',item.result,
            'attempts',item.attempts,'finished_at',item.finished_at),
          'monitor_recovered_window',jsonb_build_object('original_attempt_id',first_attempt,
            'repeat_attempt_id',repeat_attempt,'native_run_id',native_trace->>'native_daily_run_id',
            'native_trace_id',native_trace->>'trazabilidad_id','reconciled_at',now()))
    WHERE run_id=_run_id AND work_item_id=_work_item_id AND lease_token=_lease_token;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION public.reconcile_pp_rate_limited_empty_window(uuid,uuid,uuid)
  FROM PUBLIC,anon,authenticated,service_role;

-- Install only after the existing canonical finisher accepted the lease and
-- completed its own daily-plan reconciliation. Retain its body and grants.
DO $install$
DECLARE
  original text:=pg_get_functiondef('public.finish_public_monitor_item(uuid,uuid,uuid,boolean,boolean,text,jsonb)'::regprocedure);
  anchor text:=' RETURN affected=1;';
  hook text:=$hook$ -- pp-preserve-verified-window-after-rate-limit/v1
 IF affected=1 AND _error_code='PROVIDER_UNRESOLVED' THEN
   PERFORM public.reconcile_pp_rate_limited_empty_window(_run_id,_work_item_id,_lease_token);
 END IF;
$hook$;
BEGIN
  IF strpos(original,hook)>0 THEN RETURN; END IF;
  IF strpos(original,'-- pp-negative-monitor-reconciliation/v1')=0 OR
     (length(original)-length(replace(original,anchor,'')))<>length(anchor) THEN
    RAISE EXCEPTION 'Unexpected PP monitor finisher; review the integration point';
  END IF;
  EXECUTE replace(original,anchor,hook||anchor);
END $install$;
