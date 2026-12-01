-- Reconcile a deferred monitor read only after its recovery window, using an
-- independently persisted, same-day, terminal native PP attempt. The daily
-- gate and all source/publication/document records are read-only here.
CREATE OR REPLACE FUNCTION public.pp_monitor_receipt_time(_value text)
RETURNS timestamptz LANGUAGE sql STABLE STRICT PARALLEL SAFE
SET search_path=pg_catalog
AS $$
  SELECT CASE WHEN _value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+(Z|[+-][0-9]{2}:[0-9]{2})$'
              AND pg_input_is_valid(_value,'timestamptz') THEN _value::timestamptz END
$$;

CREATE OR REPLACE FUNCTION public.reconcile_pp_deferred_monitor_run(_run_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER
SET search_path=pg_catalog,public
AS $$
DECLARE
  monitor public.estados_monitor_runs;
  local_now timestamp := now() AT TIME ZONE 'America/Bogota';
  day_start timestamptz;
  day_end timestamptz;
  changed integer;
BEGIN
  SELECT * INTO monitor FROM public.estados_monitor_runs
    WHERE id=_run_id AND channel='publicaciones'
      AND status IN ('RUNNING','PARTIAL') AND finished_at IS NULL
      AND lease_expires_at<=now() FOR UPDATE;
  IF NOT FOUND OR monitor.run_date>local_now::date THEN RETURN 0; END IF;

  -- Historical PP runs cannot be claimed. For today's run fail closed if the
  -- ordinary recovery schedule changes or still has pulses left.
  IF monitor.run_date=local_now::date AND (
    local_now::time < time '13:05'
    OR coalesce(current_setting('cron.timezone',true),'') NOT IN ('GMT','UTC','Etc/UTC')
    OR NOT EXISTS (SELECT FROM cron.job WHERE jobname='andromeda-public-estados-resume'
      AND active AND schedule='1-59/5 12-17 * * *')
  ) THEN RETURN 0; END IF;
  day_start:=monitor.run_date::timestamp AT TIME ZONE 'America/Bogota';
  day_end:=(monitor.run_date+1)::timestamp AT TIME ZONE 'America/Bogota';

  WITH deferred AS MATERIALIZED (
    SELECT i.work_item_id, i.result AS deferral, d.organization_id,
           d.channels->'pubs' AS gate, i.result->'stored_result_read' AS receipt
    FROM public.estados_monitor_run_items i
    JOIN public.daily_update_cycles d ON d.work_item_id=i.work_item_id AND d.run_date=monitor.run_date
    WHERE i.run_id=monitor.id AND i.status='PENDING' AND i.error_code='DAILY_UPDATE_ALREADY_STARTED'
      AND i.lease_token IS NULL AND i.claimed_at IS NULL AND i.finished_at IS NULL
      AND i.result->>'work_item_id'=i.work_item_id::text
      AND i.result @> '{"result_code":"DAILY_UPDATE_ALREADY_STARTED","deduplicated":true,"monitor_deferred_without_read":true,"daily_update":{"admitted":false,"channel":"pubs","existing":{"status":"FAILED"}}}'
      AND i.result#>>'{daily_update,run_date}'=monitor.run_date::text
      AND i.result#>>'{daily_update,reason}' IN ('STORED_PP_READ_NOT_DUE','STORED_PP_CERTIFICATE_NOT_AVAILABLE')
      AND (d.channels#>>'{pubs,status}')='FAILED'
      AND (d.channels#>>'{pubs,error_code}') ~ '^PP_RUN_PARCIAL: [A-Z][A-Z0-9_]*$'
      AND (d.channels#>>'{pubs,trace_id}') ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
      AND (i.result#>>'{daily_update,existing,trace_id}')=(d.channels#>>'{pubs,trace_id}')
      AND (i.result#>>'{daily_update,existing,error_code}')=(d.channels#>>'{pubs,error_code}')
      AND (i.result#>>'{daily_update,existing,started_at}')=(d.channels#>>'{pubs,started_at}')
      AND (i.result#>>'{daily_update,existing,finished_at}')=(d.channels#>>'{pubs,finished_at}')
      AND NOT EXISTS (
        SELECT FROM public.cron_state credit
        WHERE credit.key='pp_ingestion_credit:'||monitor.id::text||':'||i.work_item_id::text
          AND credit.value->>'authorized'='true'
          AND coalesce(public.pp_monitor_receipt_time(credit.value->>'expires_at'),'infinity'::timestamptz)>now()
      )
    FOR UPDATE OF i FOR SHARE OF d
  ), proof AS (
    SELECT d.*, e.id AS original_attempt_id, a->'backend_trace' AS trace,
           count(*) OVER (PARTITION BY d.work_item_id) AS matches
    FROM deferred d
    JOIN public.external_sync_runs e ON e.work_item_id=d.work_item_id AND e.organization_id=d.organization_id
      AND e.trigger_source='sync-publicaciones-by-work-item' AND e.invoked_by='CRON' AND e.status='FAILED'
      AND e.error_message=d.gate->>'error_code'
      AND e.finished_at BETWEEN public.pp_monitor_receipt_time(d.gate->>'started_at') AND public.pp_monitor_receipt_time(d.gate->>'finished_at')
      AND (e.details->>'daily_trace_id' IS NULL OR e.details->>'daily_trace_id'=d.gate->>'trace_id')
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.provider_attempts)='array' THEN e.provider_attempts ELSE '[]'::jsonb END) a
    WHERE a @> '{"provider":"publicaciones","outcome":"RUN_FAILED","status":"ERROR","backend_trace":{"estado":"PARCIAL","consulta_completa":false,"run_status_http":200,"run_status_polled":true}}'
      AND a#>'{backend_trace,consulta_completa_plan_diario}' IS DISTINCT FROM 'true'::jsonb
      AND public.pp_monitor_receipt_time(d.gate->>'started_at')>=day_start
      AND public.pp_monitor_receipt_time(d.gate->>'finished_at')<least(day_end,now())
      AND (a#>>'{backend_trace,native_daily_run_id}') ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
      AND (a#>>'{backend_trace,native_daily_run_id}')=(a#>>'{backend_trace,backend_run_id}')
      AND (a#>>'{backend_trace,followed_run_id}')=(a#>>'{backend_trace,backend_run_id}')
      AND (a#>>'{backend_trace,trazabilidad_id}') ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
      AND public.pp_monitor_receipt_time(a#>>'{backend_trace,backend_reported_admitted_at}')>=day_start
      AND public.pp_monitor_receipt_time(a#>>'{backend_trace,backend_reported_admitted_at}')<=public.pp_monitor_receipt_time(a#>>'{backend_trace,intento_observado_en}')
      AND public.pp_monitor_receipt_time(a#>>'{backend_trace,intento_observado_en}')<=public.pp_monitor_receipt_time(a#>>'{backend_trace,run_status_polled_at}')
      AND public.pp_monitor_receipt_time(a#>>'{backend_trace,run_status_polled_at}') BETWEEN public.pp_monitor_receipt_time(d.gate->>'started_at') AND public.pp_monitor_receipt_time(d.gate->>'finished_at')
      AND CASE d.deferral#>>'{daily_update,reason}'
        WHEN 'STORED_PP_READ_NOT_DUE' THEN
          d.receipt IS NULL AND e.details->>'daily_trace_id'=d.gate->>'trace_id'
        WHEN 'STORED_PP_CERTIFICATE_NOT_AVAILABLE' THEN
          d.receipt @> '{"endpoint":"run_status","identity_match":true,"status":"PARCIAL","http_status":200,"persistence_complete":true}'
          AND d.receipt->>'backend_run_id'=a#>>'{backend_trace,backend_run_id}'
          AND d.receipt->>'trace_id'=a#>>'{backend_trace,trazabilidad_id}'
          AND d.receipt->>'reason'=e.error_message AND e.error_message='PP_RUN_PARCIAL: '||(d.receipt->>'cause')
          AND d.receipt#>>'{checkpoint,until}'=monitor.run_date::text
          AND public.pp_monitor_receipt_time(d.receipt->>'polled_at')>=public.pp_monitor_receipt_time(a#>>'{backend_trace,run_status_polled_at}')
          AND public.pp_monitor_receipt_time(d.receipt->>'polled_at')<least(day_end,now())
        ELSE false END
      AND NOT EXISTS (
        SELECT FROM public.cron_state tracker
        WHERE tracker.key='pub_rescrape:'||d.work_item_id::text
          AND public.pp_monitor_receipt_time(tracker.value->>'last_triggered_at')>=day_start
          AND public.pp_monitor_receipt_time(tracker.value->>'last_triggered_at')<day_end
          AND (tracker.value->>'backend_run_id' IS DISTINCT FROM a#>>'{backend_trace,backend_run_id}'
               OR tracker.value->>'followup_closed' IS DISTINCT FROM 'true'
               OR tracker.value->>'last_poll_estado' IS DISTINCT FROM 'PARCIAL')
      )
      AND NOT EXISTS (
        SELECT FROM public.external_sync_runs later
        WHERE later.work_item_id=e.work_item_id AND later.organization_id=e.organization_id
          AND later.trigger_source=e.trigger_source AND later.id<>e.id
          AND later.started_at>=e.started_at AND later.started_at<day_end
      )
  )
  UPDATE public.estados_monitor_run_items i
  SET status='FAILED', finished_at=now(), error_code=p.gate->>'error_code',
      result=jsonb_build_object(
        'ok',false,'status','provider_unavailable','result_code','PP_RUN_PARCIAL',
        'reason',p.gate->>'error_code','error_code',p.gate->>'error_code','work_item_id',p.work_item_id,
        'provider_used','publicaciones','source_query_attempted',false,'source_complete',false,
        'daily_trace_id',p.gate->>'trace_id','backend_trace',p.trace,
        'monitor_evidence',jsonb_build_object('attributed',true,'channel','publicaciones',
          'common_error_code',p.gate->>'error_code','daily_plan_verified',false,'recent_window_verified',false),
        'monitor_last_read_deferral',p.deferral,
        'monitor_terminal_receipt',jsonb_build_object('original_attempt_id',p.original_attempt_id,
          'native_run_id',p.trace->>'native_daily_run_id','native_trace_id',p.trace->>'trazabilidad_id',
          'native_observed_at',p.trace->>'intento_observado_en','native_polled_at',p.trace->>'run_status_polled_at',
          'reconciled_at',now(),'method','stored_partial_after_recovery_window'))
  FROM proof p WHERE i.run_id=monitor.id AND i.work_item_id=p.work_item_id AND p.matches=1;
  GET DIAGNOSTICS changed=ROW_COUNT;

  IF changed>0 THEN
    WITH totals AS (
      SELECT count(*) FILTER (WHERE status='SUCCESS') AS successes,
             count(*) FILTER (WHERE status='FAILED') AS failures,
             count(*) FILTER (WHERE status IN ('PENDING','CLAIMED')) AS remaining
      FROM public.estados_monitor_run_items WHERE run_id=monitor.id
    )
    UPDATE public.estados_monitor_runs SET attempted_count=t.successes+t.failures,
      succeeded_count=t.successes, failed_count=t.failures, status='PARTIAL',
      finished_at=CASE WHEN t.remaining=0 THEN now() END
      FROM totals t WHERE id=monitor.id;
  END IF;
  RETURN changed;
END
$$;

-- Only the database owner runs this maintenance, through pg_cron or a
-- controlled backfill. No client or service RPC is exposed.
REVOKE ALL ON FUNCTION public.pp_monitor_receipt_time(text), public.reconcile_pp_deferred_monitor_run(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- Local database work at 13:05 Bogotá, following the last 12:56 resume.
-- Include the prior day to catch a delayed lease or a changed recovery schedule.
SELECT cron.schedule('andromeda-pp-deferred-receipts','5 18 * * *',
  $job$SELECT public.reconcile_pp_deferred_monitor_run(id)
       FROM public.estados_monitor_runs
       WHERE channel='publicaciones' AND status IN ('RUNNING','PARTIAL') AND finished_at IS NULL
         AND run_date BETWEEN (now() AT TIME ZONE 'America/Bogota')::date-1
                          AND (now() AT TIME ZONE 'America/Bogota')::date ORDER BY run_date$job$);
