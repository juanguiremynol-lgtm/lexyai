DO $guard$
DECLARE d text;
BEGIN
  IF md5(pg_get_functiondef('public.claim_sync_retry_pp_poll(uuid)'::regprocedure)) IS DISTINCT FROM '2d5bab28569942f9626a543857e486f9' THEN
    RAISE EXCEPTION 'unknown claim_sync_retry_pp_poll version';
  END IF;
  d := pg_get_functiondef('public.claim_sync_retry_pp_poll(uuid)'::regprocedure);
  IF array_length(string_to_array(d, 'JOIN public.cron_state c ON c.key ='), 1) - 1 <> 1 THEN
    RAISE EXCEPTION 'unexpected PP claim join layout';
  END IF;
  d := replace(d, 'JOIN public.cron_state c ON c.key =', 'LEFT JOIN public.cron_state c ON c.key =');
  EXECUTE d;
END
$guard$;
COMMENT ON FUNCTION public.claim_sync_retry_pp_poll(uuid) IS 'PP_STORED_RETRY_20261206: active admitted runs first, then terminal stored reads even without a legacy gate; never a new POST.';