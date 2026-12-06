DO $guard$
BEGIN
  IF md5(pg_get_functiondef('public.claim_sync_retry_pp_poll(uuid)'::regprocedure)) IS DISTINCT FROM '6e54bb7c57c79e19a670eae98e664387' THEN
    RAISE EXCEPTION 'unknown claim_sync_retry_pp_poll version';
  END IF;
  IF md5(pg_get_functiondef('public.finish_sync_retry(uuid,uuid,text,text,jsonb,integer)'::regprocedure)) IS DISTINCT FROM '2d70345dbab3bfc51f14fed704f1238c' THEN
    RAISE EXCEPTION 'unknown finish_sync_retry version';
  END IF;
END
$guard$;
CREATE OR REPLACE FUNCTION public.claim_sync_retry_pp_poll(p_task_id uuid DEFAULT NULL::uuid)
RETURNS SETOF sync_retry_queue
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog'
AS $function$
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'service only' USING ERRCODE='42501'; END IF;
 RETURN QUERY WITH candidate AS (
  SELECT q.id FROM public.sync_retry_queue q
  JOIN public.cron_state c ON c.key = 'pub_rescrape:' || q.work_item_id::text
  LEFT JOIN public.daily_update_cycles d ON d.work_item_id=q.work_item_id
    AND d.run_date=(now() AT TIME ZONE 'America/Bogota')::date
  WHERE q.kind='PUB_RETRY' AND q.next_run_at<=now()
    AND (q.claimed_at IS NULL OR q.claimed_at<now()-interval '10 minutes')
    AND (p_task_id IS NULL OR q.id=p_task_id)
    AND ((
      COALESCE(c.value->>'backend_run_id','') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      AND COALESCE(c.value->>'followup_closed','false') <> 'true'
      AND COALESCE(NULLIF(c.value->>'poll_count','')::int,0) < 96
      AND CASE WHEN COALESCE(c.value->>'backend_admitted_at','') ~ '^\d{4}-\d{2}-\d{2}T'
               THEN (c.value->>'backend_admitted_at')::timestamptz > now()-interval '72 hours' ELSE false END
    ) OR (d.channels -> 'pubs' ->> 'status') IN ('DONE','PARTIAL','FAILED','PENDING_UPSTREAM'))
  ORDER BY CASE WHEN
      COALESCE(c.value->>'backend_run_id','') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      AND COALESCE(c.value->>'followup_closed','false') <> 'true'
      AND COALESCE(NULLIF(c.value->>'poll_count','')::int,0) < 96
      AND CASE WHEN COALESCE(c.value->>'backend_admitted_at','') ~ '^\d{4}-\d{2}-\d{2}T'
               THEN (c.value->>'backend_admitted_at')::timestamptz > now()-interval '72 hours' ELSE false END
    THEN 0 ELSE 1 END, q.next_run_at, q.created_at, q.id
  FOR UPDATE OF q SKIP LOCKED LIMIT 1
 ) UPDATE public.sync_retry_queue q SET claimed_at=now(),lease_token=gen_random_uuid() FROM candidate c WHERE q.id=c.id RETURNING q.*;
END $function$;
DO $finish_guard$
DECLARE d text;
BEGIN
  d := pg_get_functiondef('public.finish_sync_retry(uuid,uuid,text,text,jsonb,integer)'::regprocedure);
  IF position('''DAILY_UPDATE_ALREADY_STARTED'',''DAILY_ADMISSION_UNAVAILABLE'',''SAMAI_STORED_BATCH_PENDING''' in d) = 0 THEN
    RAISE EXCEPTION 'unexpected finish_sync_retry deferral layout';
  END IF;
  d := replace(d,
    '''DAILY_UPDATE_ALREADY_STARTED'',''DAILY_ADMISSION_UNAVAILABLE'',''SAMAI_STORED_BATCH_PENDING''',
    '''DAILY_UPDATE_ALREADY_STARTED'',''DAILY_ADMISSION_UNAVAILABLE'',''PP_STORED_READ_INCOMPLETE'',''SAMAI_STORED_BATCH_PENDING''');
  EXECUTE d;
END
$finish_guard$;
COMMENT ON FUNCTION public.claim_sync_retry_pp_poll(uuid) IS 'PP_STORED_RETRY_20261206: active admitted runs first, then terminal stored reads; never a new POST.';
COMMENT ON FUNCTION public.finish_sync_retry(uuid,uuid,text,text,jsonb,integer) IS 'PP_STORED_RETRY_20261206: PP_STORED_READ_INCOMPLETE remains a bounded deferred cause.';