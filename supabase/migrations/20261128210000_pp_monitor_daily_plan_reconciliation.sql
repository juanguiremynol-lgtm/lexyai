-- A negative, exactly bound PP monitor receipt may correct the aggregate gate.
-- This never certifies source/persistence, admits work, changes source clocks,
-- or reclassifies results from another provider. Existing finish_daily_update
-- remains the canonical token-fenced terminal writer.
CREATE OR REPLACE FUNCTION public.reconcile_pp_daily_plan_negative(
  _run_id uuid, _work_item_id uuid, _lease_token uuid, _result jsonb
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $function$
DECLARE
  item public.estados_monitor_run_items;
  monitor public.estados_monitor_runs;
  cycle public.daily_update_cycles;
  matter public.work_items;
  gate jsonb;
  previous_audit jsonb;
  monitor_receipt jsonb;
  receipt_at timestamptz;
  observed_at timestamptz;
  gate_started_at timestamptz;
  gate_finished_at timestamptz;
  window_from date;
  window_to date;
  token uuid;
  native_run text;
  audit jsonb;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'service only' USING ERRCODE='42501';
  END IF;
  IF _lease_token IS NULL OR jsonb_typeof(_result) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  -- The outer finisher has already validated this monitor lease. A later
  -- canonical replay must present the exact persisted terminal receipt; an
  -- old lease or a different result can never displace a newer claim.
  SELECT * INTO item FROM public.estados_monitor_run_items
    WHERE run_id=_run_id AND work_item_id=_work_item_id FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF jsonb_typeof(item.result) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF item.lease_token IS DISTINCT FROM _lease_token
     OR item.result-'_pp_daily_plan_receipt' IS DISTINCT FROM _result-'_pp_daily_plan_receipt'
     OR item.error_code IS DISTINCT FROM 'PP_DAILY_PLAN_UNVERIFIED'
     OR item.claimed_at IS NULL THEN RETURN false; END IF;
  IF item.status='FAILED' AND item.finished_at IS NOT NULL
     AND item.finished_at>=item.claimed_at
     AND item.finished_at<=item.claimed_at+interval '3 minutes' THEN
    receipt_at:=item.finished_at;
  ELSIF item.status='PENDING' THEN
    -- The hook reconstructs this reserved operational receipt only after
    -- accepting a lease. Never renew its clock from replay time or trust a
    -- caller-supplied copy. This also fences a later DONE of the same trace.
    monitor_receipt:=item.result->'_pp_daily_plan_receipt';
    IF jsonb_typeof(monitor_receipt) IS DISTINCT FROM 'object'
       OR monitor_receipt->>'result_hash' IS DISTINCT FROM md5((item.result-'_pp_daily_plan_receipt')::text)
       OR monitor_receipt->>'lease_hash' IS DISTINCT FROM md5(item.lease_token::text) THEN RETURN false; END IF;
    BEGIN
      receipt_at:=(monitor_receipt->>'accepted_at')::timestamptz;
    EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN false;
    END;
    IF receipt_at IS NULL OR receipt_at<item.claimed_at
       OR receipt_at>item.claimed_at+interval '3 minutes'
       OR receipt_at>now() THEN RETURN false; END IF;
  ELSE RETURN false;
  END IF;
  SELECT * INTO monitor FROM public.estados_monitor_runs WHERE id=_run_id;
  SELECT * INTO matter FROM public.work_items WHERE id=_work_item_id;
  IF monitor.channel IS DISTINCT FROM 'publicaciones' OR matter.id IS NULL
     OR matter.organization_id IS NULL OR matter.owner_id IS NULL
     OR coalesce(matter.radicado,'') !~ '^[0-9]{23}$'
     OR NOT EXISTS(SELECT 1 FROM public.work_item_provider_enrollment e
       WHERE e.work_item_id=matter.id AND e.organization_id=matter.organization_id
         AND e.provider_key='publicaciones' AND e.scope='PUBS' AND e.enabled IS TRUE)
     OR _result->>'work_item_id' IS DISTINCT FROM matter.id::text
     OR nullif(_result->>'daily_trace_id','') IS NULL
     OR coalesce(_result->>'source_only','')='samai_estados'
     OR _result#>'{pp_window,daily_plan_complete}' IS DISTINCT FROM 'false'::jsonb
     OR _result#>'{backend_trace,consulta_completa_plan_diario}' IS DISTINCT FROM 'false'::jsonb
     OR _result->'source_complete' IS DISTINCT FROM 'true'::jsonb
     OR _result#>'{backend_trace,consulta_completa}' IS DISTINCT FROM 'true'::jsonb THEN RETURN false; END IF;
  native_run:=_result#>>'{backend_trace,backend_run_id}';
  IF native_run IS NULL OR native_run !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR _result#>>'{backend_trace,native_daily_run_id}' IS DISTINCT FROM native_run
     OR (_result#>>'{backend_trace,followed_run_id}' IS NOT NULL
         AND _result#>>'{backend_trace,followed_run_id}'<>native_run)
     OR _result#>>'{pp_window,from}' IS DISTINCT FROM _result#>>'{backend_trace,ventana_solicitada,desde}'
     OR _result#>>'{pp_window,to}' IS DISTINCT FROM _result#>>'{backend_trace,ventana_solicitada,hasta}'
     OR coalesce(_result#>>'{pp_window,from}','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     OR coalesce(_result#>>'{pp_window,to}','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     OR _result->>'source_observed_at' IS DISTINCT FROM _result#>>'{backend_trace,intento_observado_en}'
     OR coalesce(_result->>'source_observed_at','') !~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN RETURN false; END IF;
  -- Malformed evidence is a refusal, never an exception that leaves the
  -- monitor unsealed. Database failures outside evidence parsing still fail
  -- the transaction, rather than pretending that reconciliation succeeded.
  BEGIN
    window_from:=(_result#>>'{pp_window,from}')::date;
    window_to:=(_result#>>'{pp_window,to}')::date;
    observed_at:=(_result->>'source_observed_at')::timestamptz;
  EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN false;
  END;
  IF window_to IS DISTINCT FROM monitor.run_date OR window_from>monitor.run_date-14
     OR (observed_at AT TIME ZONE 'America/Bogota')::date IS DISTINCT FROM monitor.run_date
     OR observed_at>receipt_at+interval '1 minute' THEN RETURN false; END IF;
  SELECT * INTO cycle FROM public.daily_update_cycles
    WHERE run_date=monitor.run_date AND work_item_id=matter.id FOR UPDATE;
  IF NOT FOUND OR cycle.owner_id IS DISTINCT FROM matter.owner_id
     OR cycle.organization_id IS DISTINCT FROM matter.organization_id THEN RETURN false; END IF;
  gate:=cycle.channels->'pubs';
  IF gate->>'trace_id' IS DISTINCT FROM _result->>'daily_trace_id'
     OR coalesce(gate->>'token','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RETURN false; END IF;
  previous_audit:=gate->'pp_daily_plan_reconciliation';
  IF gate->>'status'='PARTIAL' AND gate->>'error_code'='PP_DAILY_PLAN_UNVERIFIED'
     AND previous_audit->>'monitor_run_id'=_run_id::text
     AND previous_audit->>'backend_run_id'=native_run
     AND previous_audit->>'daily_trace_id'=_result->>'daily_trace_id'
     AND previous_audit->>'cycle_token_hash'=md5(gate->>'token')
     AND previous_audit->>'monitor_lease_hash'=md5(item.lease_token::text) THEN RETURN true; END IF;
  IF coalesce(gate->>'status','') NOT IN ('DONE','STARTED') THEN RETURN false; END IF;
  BEGIN
    gate_started_at:=nullif(gate->>'started_at','')::timestamptz;
    gate_finished_at:=nullif(gate->>'finished_at','')::timestamptz;
    token:=(gate->>'token')::uuid;
  EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow OR invalid_text_representation THEN RETURN false;
  END;
  -- A negative old monitor receipt must not overwrite a later completion.
  IF gate_started_at IS NULL OR gate_started_at>receipt_at
     OR gate_finished_at>receipt_at THEN RETURN false; END IF;
  audit:=jsonb_build_object('contract','pp-negative-monitor-reconciliation/v1',
    'monitor_run_id',_run_id,'backend_run_id',native_run,
    'cycle_token_hash',md5(token::text),'monitor_lease_hash',md5(item.lease_token::text),
    'daily_trace_id',_result->>'daily_trace_id','source_observed_at',_result->>'source_observed_at',
    'window',_result->'pp_window','monitor_receipt_at',receipt_at,
    'previous_status',gate->>'status','previous_error_code',gate->'error_code',
    'previous_finished_at',gate->'finished_at','reconciled_at',now(),
    'reconciliation_source_query_attempted',false,'positive_completion_certified',false);
  IF public.finish_daily_update(monitor.run_date,matter.id,'pubs',token,'PARTIAL','PP_DAILY_PLAN_UNVERIFIED') IS NOT TRUE THEN RETURN false; END IF;
  UPDATE public.daily_update_cycles SET channels=jsonb_set(channels,
    ARRAY['pubs','pp_daily_plan_reconciliation'],audit)
    WHERE run_date=monitor.run_date AND work_item_id=matter.id
      AND channels->'pubs'->>'token'=token::text;
  RETURN true;
END $function$;
REVOKE ALL ON FUNCTION public.reconcile_pp_daily_plan_negative(uuid,uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_pp_daily_plan_negative(uuid,uuid,uuid,jsonb) TO service_role;

-- Patch only the observed deployed definition. Preserve its signature, ACL,
-- security mode, lease checks and existing bounded retry/backoff behavior.
DO $install$
DECLARE definition text; patched text;
  anchor constant text := 'GET DIAGNOSTICS affected=ROW_COUNT; RETURN affected=1;';
BEGIN
  IF md5(pg_get_functiondef('public.finish_daily_update(date,uuid,text,uuid,text,text)'::regprocedure))<>'fa7790e0502736c0257ba0a1d0cbf191' THEN
    RAISE EXCEPTION 'PP_DAILY_FINISH_BASELINE_CHANGED: inspect the canonical token-fenced writer before applying';
  END IF;
  SELECT pg_get_functiondef('public.finish_public_monitor_item(uuid,uuid,uuid,boolean,boolean,text,jsonb)'::regprocedure) INTO definition;
  IF strpos(definition,'-- pp-negative-monitor-reconciliation/v1')>0 THEN
    IF md5(definition)<>'fd36c9912ed71057f58cc0f5ff8a362b' THEN
      RAISE EXCEPTION 'PP_MONITOR_FINISH_INSTALLED_CHANGED: inspect the live definition before reapplying';
    END IF;
    RETURN;
  END IF;
  IF md5(definition)<>'7effcf920323c950190ffffc4857b068' THEN
    RAISE EXCEPTION 'PP_MONITOR_FINISH_BASELINE_CHANGED: inspect the live definition before applying';
  END IF;
  patched:=replace(definition,anchor,
    'GET DIAGNOSTICS affected=ROW_COUNT;'||chr(10)||
    ' -- pp-negative-monitor-reconciliation/v1'||chr(10)||
    ' IF affected=1 THEN'||chr(10)||
    '   UPDATE public.estados_monitor_run_items i SET result=(i.result-''_pp_daily_plan_receipt'')||jsonb_build_object(''_pp_daily_plan_receipt'',jsonb_build_object(''accepted_at'',now(),''result_hash'',md5((i.result-''_pp_daily_plan_receipt'')::text),''lease_hash'',md5(_lease_token::text)))'||chr(10)||
    '     FROM public.estados_monitor_runs r WHERE r.id=i.run_id AND r.channel=''publicaciones'' AND i.run_id=_run_id AND i.work_item_id=_work_item_id AND i.lease_token=_lease_token AND i.error_code=''PP_DAILY_PLAN_UNVERIFIED'' AND jsonb_typeof(i.result)=''object'';'||chr(10)||
    '   PERFORM public.reconcile_pp_daily_plan_negative(_run_id,_work_item_id,_lease_token,_result);'||chr(10)||
    ' END IF;'||chr(10)||
    ' RETURN affected=1;');
  IF patched=definition THEN RAISE EXCEPTION 'PP_MONITOR_FINISH_ANCHOR_MISSING'; END IF;
  EXECUTE patched;
END $install$;
