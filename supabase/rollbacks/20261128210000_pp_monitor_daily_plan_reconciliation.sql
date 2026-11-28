-- Remove only this hook. Keep every monitor result, cycle audit and source
-- clock. Do not turn previously corrected PARTIAL evidence back into DONE.
DO $rollback$
DECLARE definition text; restored text;
  hook constant text := 'GET DIAGNOSTICS affected=ROW_COUNT;'||chr(10)||
    ' -- pp-negative-monitor-reconciliation/v1'||chr(10)||
    ' IF affected=1 THEN'||chr(10)||
    '   UPDATE public.estados_monitor_run_items i SET result=(i.result-''_pp_daily_plan_receipt'')||jsonb_build_object(''_pp_daily_plan_receipt'',jsonb_build_object(''accepted_at'',now(),''result_hash'',md5((i.result-''_pp_daily_plan_receipt'')::text),''lease_hash'',md5(_lease_token::text)))'||chr(10)||
    '     FROM public.estados_monitor_runs r WHERE r.id=i.run_id AND r.channel=''publicaciones'' AND i.run_id=_run_id AND i.work_item_id=_work_item_id AND i.lease_token=_lease_token AND i.error_code=''PP_DAILY_PLAN_UNVERIFIED'' AND jsonb_typeof(i.result)=''object'';'||chr(10)||
    '   PERFORM public.reconcile_pp_daily_plan_negative(_run_id,_work_item_id,_lease_token,_result);'||chr(10)||
    ' END IF;'||chr(10)||
    ' RETURN affected=1;';
BEGIN
  SELECT pg_get_functiondef('public.finish_public_monitor_item(uuid,uuid,uuid,boolean,boolean,text,jsonb)'::regprocedure) INTO definition;
  IF md5(definition)='7effcf920323c950190ffffc4857b068' THEN RETURN; END IF;
  restored:=replace(definition,hook,'GET DIAGNOSTICS affected=ROW_COUNT; RETURN affected=1;');
  IF restored=definition OR md5(restored)<>'7effcf920323c950190ffffc4857b068' THEN
    RAISE EXCEPTION 'PP_MONITOR_FINISH_ROLLBACK_BASELINE_CHANGED: inspect the live definition before reverting';
  END IF;
  EXECUTE restored;
END $rollback$;
-- The unused helper remains service-only so historical audit evidence and
-- reviewed explicit replays remain inspectable. No rows are removed.
