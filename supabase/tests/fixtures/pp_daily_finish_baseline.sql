CREATE OR REPLACE FUNCTION public.finish_daily_update(_run_date date, _work_item_id uuid, _channel text, _token uuid, _status text, _error_code text DEFAULT NULL::text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE n int;
BEGIN
  UPDATE daily_update_cycles SET updated_at=now(), channels = jsonb_set(channels, ARRAY[_channel],
    (channels->_channel) || jsonb_build_object('status', upper(_status), 'error_code', _error_code, 'finished_at', now()))
  WHERE run_date=_run_date AND work_item_id=_work_item_id AND channels->_channel->>'token' = _token::text;
  GET DIAGNOSTICS n = ROW_COUNT; RETURN n = 1;
END $function$;
