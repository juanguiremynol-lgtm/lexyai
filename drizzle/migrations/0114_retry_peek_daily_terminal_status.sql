DO $guard$
BEGIN
  IF md5(pg_get_functiondef('public.peek_daily_update(uuid,text)'::regprocedure)) IS DISTINCT FROM '09c62925b898d862ff06b6d987aca550' THEN
    RAISE EXCEPTION 'unknown peek_daily_update version';
  END IF;
END
$guard$;
CREATE OR REPLACE FUNCTION public.peek_daily_update(_work_item_id uuid, _channel text)
RETURNS jsonb
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT COALESCE((
    SELECT jsonb_build_object(
      'started', true,
      'next_eligible_at', bogota_next_midnight((now() AT TIME ZONE 'America/Bogota')::date),
      'status', (channels -> _channel) ->> 'status')
    FROM daily_update_cycles
    WHERE run_date=(now() AT TIME ZONE 'America/Bogota')::date AND work_item_id=_work_item_id
  ), jsonb_build_object(
    'started', false,
    'next_eligible_at', bogota_next_midnight((now() AT TIME ZONE 'America/Bogota')::date),
    'status', null))
$function$;
COMMENT ON FUNCTION public.peek_daily_update(uuid,text) IS 'PP_STORED_RETRY_20261206: exposes terminal channel status for stored-only retry recovery; active/unknown states remain deferred.';