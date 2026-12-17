-- Preserve the existing monitor and all work, including scheduled attempts.
BEGIN;
SET LOCAL lock_timeout = '3s';
DO $rollback$
DECLARE
  target regprocedure := 'public.finish_public_monitor_item(uuid,uuid,uuid,boolean,boolean,text,jsonb)'::regprocedure;
  original text := pg_get_functiondef(target);
BEGIN
  IF md5(original)='6234dc63b1ccee44f8d569f29eb07216' THEN RETURN; END IF;
  IF md5(original)<>'890fa62597b3e71b1532c99df7dd7755' THEN RAISE EXCEPTION 'PP_SPACING_ROLLBACK_UNKNOWN'; END IF;
  EXECUTE overlay(original placing '' from strpos(original,E'\n       -- pp-stored-monitor-spacing/v1')
    for strpos(original,E'\n       ELSE make_interval(secs=>30*i.attempts)')-strpos(original,E'\n       -- pp-stored-monitor-spacing/v1'));
  IF md5(pg_get_functiondef(target))<>'6234dc63b1ccee44f8d569f29eb07216' THEN
    RAISE EXCEPTION 'PP_SPACING_ROLLBACK_MISMATCH';
  END IF;
END $rollback$;
COMMIT;
