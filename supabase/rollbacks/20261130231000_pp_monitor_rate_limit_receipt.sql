-- Remove only the rate-limit hook and keep the historical source evidence.
DO $rollback$
DECLARE
  original text:=pg_get_functiondef('public.finish_public_monitor_item(uuid,uuid,uuid,boolean,boolean,text,jsonb)'::regprocedure);
  hook text:=$hook$ -- pp-preserve-verified-window-after-rate-limit/v1
 IF affected=1 AND _error_code='PROVIDER_UNRESOLVED' THEN
   PERFORM public.reconcile_pp_rate_limited_empty_window(_run_id,_work_item_id,_lease_token);
 END IF;
$hook$;
BEGIN
  IF strpos(original,hook)>0 THEN
    IF (length(original)-length(replace(original,hook,'')))<>length(hook) THEN
      RAISE EXCEPTION 'Unexpected duplicate PP rate-limit hook';
    END IF;
    EXECUTE replace(original,hook,'');
  ELSIF strpos(original,'pp-preserve-verified-window-after-rate-limit')>0 THEN
    RAISE EXCEPTION 'PP rate-limit hook has changed; review before rollback';
  END IF;
END $rollback$;
DROP FUNCTION IF EXISTS public.reconcile_pp_rate_limited_empty_window(uuid,uuid,uuid);
