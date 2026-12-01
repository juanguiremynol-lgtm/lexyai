-- Production trigger body 44cae0c98a94f8742119865490419fc9. The test
-- supplies a synthetic job command and stores requests only in its local DB.
CREATE OR REPLACE FUNCTION public.kick_existing_lifecycle_broadcaster()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE cmd text; BEGIN
 INSERT INTO public.lifecycle_delivery_kicks_20261101(transaction_id)
 VALUES(txid_current()) ON CONFLICT DO NOTHING;
 IF NOT FOUND THEN RETURN NULL; END IF;
 BEGIN
  SELECT command INTO STRICT cmd FROM cron.job WHERE jobid=75
   AND jobname='gcp-lifecycle-broadcaster' AND active
   AND command LIKE '%/functions/v1/gcp-lifecycle-broadcaster%';
  EXECUTE cmd;
  UPDATE public.lifecycle_delivery_kicks_20261101 SET queued=true WHERE transaction_id=txid_current();
 EXCEPTION WHEN OTHERS THEN
  -- Preserve the durable event and retry via the ordinary job. Never log a
  -- command or SQLERRM that might contain its existing technical credential.
  UPDATE public.lifecycle_delivery_kicks_20261101 SET error_state=SQLSTATE WHERE transaction_id=txid_current();
 END;
 RETURN NULL;
END $function$
;
CREATE TRIGGER kick_existing_lifecycle_broadcaster AFTER INSERT ON public.gcp_lifecycle_outbox FOR EACH STATEMENT EXECUTE FUNCTION kick_existing_lifecycle_broadcaster();
