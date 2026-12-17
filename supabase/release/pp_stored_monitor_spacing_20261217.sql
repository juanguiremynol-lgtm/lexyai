-- Apply only after confirming the existing daily resume job (UTC), the strict
-- stored monitor and the canonical finisher. No job, receipt or budget reset.
BEGIN;
SET LOCAL lock_timeout = '3s';
DO $patch$
DECLARE
  target regprocedure := 'public.finish_public_monitor_item(uuid,uuid,uuid,boolean,boolean,text,jsonb)'::regprocedure;
  original text := pg_get_functiondef(target);
  anchor constant text := $old$next_attempt_at=now()+CASE WHEN _error_code='PP_DAILY_PLAN_UNVERIFIED' THEN interval '70 minutes'$old$;
  replacement constant text := $new$next_attempt_at=now()+CASE WHEN _error_code='PP_DAILY_PLAN_UNVERIFIED' THEN interval '70 minutes'
       -- pp-stored-monitor-spacing/v1. Reuse the two existing rechecks.
       WHEN NOT _success AND _retryable AND i.attempts IN (1,2)
         AND _error_code='PP_DAILY_WINDOW_UNVERIFIED'
         AND _result->>'work_item_id'=i.work_item_id::text
         AND _result @> '{"provider_used":"publicaciones","delta":true,"source_query_attempted":false,
           "ok":false,"partial":true,"source_complete":false,"persistencia_completa":true,
           "pp_window_confirmed":false,"code":"PP_DAILY_WINDOW_UNVERIFIED",
           "error_code":"PP_DAILY_WINDOW_UNVERIFIED","result_code":"PENDING_UPSTREAM",
           "inserted_count":0,"changed_rows":0,"verified_count":0,"withheld_count":0,
           "monitor_evidence":{"channel":"publicaciones","attributed":true,"daily_plan_verified":false,
           "recent_window_verified":false}}'
         AND _result->'errors'='[]'::jsonb
         AND NOT (_result ?| ARRAY['backend_trace','trace_source','commit_uncertain','persistence_uncertain'])
         AND EXISTS (SELECT FROM public.estados_monitor_runs r
           WHERE r.id=i.run_id AND r.channel='publicaciones'
           AND r.run_date=(now() AT TIME ZONE 'America/Bogota')::date)
         AND (now() AT TIME ZONE 'America/Bogota')::time BETWEEN time '07:00' AND time '12:30'
       THEN least(CASE WHEN i.attempts=1 THEN interval '20 minutes' ELSE interval '120 minutes' END,
         time '12:45' - (now() AT TIME ZONE 'America/Bogota')::time)$new$;
BEGIN
  IF md5(original)='890fa62597b3e71b1532c99df7dd7755' THEN RETURN; END IF;
  IF md5(original)<>'6234dc63b1ccee44f8d569f29eb07216' OR strpos(original,anchor)=0 THEN
    RAISE EXCEPTION 'PP_SPACING_UNRECOGNIZED_FINISHER';
  END IF;
  IF NOT EXISTS (SELECT FROM cron.job WHERE jobname='andromeda-public-estados-resume'
      AND active AND schedule='1-59/5 12-17 * * *')
    OR coalesce(current_setting('cron.timezone',true),'') NOT IN ('GMT','UTC','Etc/UTC') THEN
    RAISE EXCEPTION 'PP_SPACING_VERIFY_RESUME_WINDOW';
  END IF;
  EXECUTE replace(original,anchor,replacement);
  IF md5(pg_get_functiondef(target))<>'890fa62597b3e71b1532c99df7dd7755' THEN
    RAISE EXCEPTION 'PP_SPACING_INSTALL_MISMATCH';
  END IF;
END $patch$;
COMMIT;
