-- Input for the managed migrator. No historical backfill.
-- deltaGate.ts identifies the newest active row by updated_at DESC, id DESC.
-- A touch moves that signature even when no judicial field changed. Preserve
-- the real updated_at for MCP, and rebind only the already verified cursor.
CREATE OR REPLACE FUNCTION public.guard_act_delta_clock_20261217()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog
AS $guard$
DECLARE
  prior public.work_item_acts%ROWTYPE;
  saved public.cron_state%ROWTYPE;
  previous_signature text;
  next_signature text;
BEGIN
  -- This optional maintenance must never need elevated privileges on behalf
  -- of a client, or derive a count from an RLS-filtered subset.
  IF current_user NOT IN ('postgres','service_role')
     OR NOT has_table_privilege(current_user,'public.cron_state','SELECT')
     OR NOT has_table_privilege(current_user,'public.cron_state','UPDATE')
     OR NOT has_table_privilege(current_user,'public.work_item_acts','SELECT')
     OR NOT has_table_privilege(current_user,'public.work_items','SELECT')
     OR row_security_active('public.cron_state'::regclass)
     OR row_security_active('public.work_item_acts'::regclass)
     OR row_security_active('public.work_items'::regclass) THEN
    RETURN NULL;
  END IF;

  -- Typed comparison includes raw evidence, documents, fingerprints, dates,
  -- scope and future columns. Do not build a JSON copy of a large case.
  prior := OLD;
  prior.updated_at := NEW.updated_at;
  prior.last_seen_at := NEW.last_seen_at;
  IF prior IS DISTINCT FROM NEW THEN RETURN NULL; END IF;

  -- The trigger is deferred. Refuse a subsequent edit, a second touched
  -- active row or an unsettled writer. A busy/stale baseline stays pending.
  SELECT c.* INTO saved
  FROM public.cron_state c
  JOIN public.work_items w ON w.id=NEW.work_item_id AND w.organization_id=NEW.organization_id
  WHERE c.key='delta_verified_v1:'||w.id::text||':'||NEW.source
    AND c.value @> jsonb_build_object('organization_id',w.organization_id,'radicado',w.radicado,
                                      'source',NEW.source,'verified',true)
    AND jsonb_typeof(c.value->'revision')='string'
    AND c.value->>'revision' ~ '^(0|[1-9][0-9]{0,63})$'
    AND w.radicado ~ '^[0-9]{23}$'
    AND w.lifecycle_state='ACTIVE' AND w.deleted_at IS NULL
    AND w.scraping_enabled AND w.monitoring_enabled
    AND (NEW.source_radicado IS NULL OR NEW.source_radicado=w.radicado)
  FOR NO KEY UPDATE OF c SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF NOT EXISTS (SELECT FROM public.work_item_acts a WHERE a.id=NEW.id
                 AND a IS NOT DISTINCT FROM NEW) THEN RETURN NULL; END IF;

  -- Do not sign over another transaction's in-flight judicial edit.
  -- Hold shared row locks only until the deferred trigger commits. Check
  -- the full scope count in this same snapshot in case SKIP LOCKED skipped.
  WITH scope AS MATERIALIZED (
    SELECT a.id,a.updated_at,
      CASE WHEN a.id=NEW.id THEN OLD.updated_at ELSE a.updated_at END AS old_stamp
    FROM public.work_item_acts a
    WHERE a.organization_id=NEW.organization_id AND a.work_item_id=NEW.work_item_id
      AND a.source=NEW.source AND a.is_archived=false
    FOR SHARE OF a SKIP LOCKED
  )
  SELECT count(*)||'/'||(array_agg(id ORDER BY old_stamp DESC,id DESC))[1]||'/'||
           floor(extract(epoch FROM max(old_stamp))*1000)::bigint,
         count(*)||'/'||NEW.id||'/'||floor(extract(epoch FROM NEW.updated_at)*1000)::bigint
  INTO previous_signature,next_signature
  FROM scope
  HAVING count(*)=count(old_stamp)
    AND count(*)=(SELECT count(*) FROM public.work_item_acts a
      WHERE a.organization_id=NEW.organization_id AND a.work_item_id=NEW.work_item_id
      AND a.source=NEW.source AND a.is_archived=false)
    AND max(old_stamp)<date_trunc('milliseconds',NEW.updated_at);

  IF previous_signature IS NOT NULL AND saved.value->>'signature'=previous_signature THEN
    UPDATE public.cron_state c
      SET value=jsonb_set(c.value,'{signature}',to_jsonb(next_signature),false)
    WHERE c.key=saved.key AND c.value=saved.value AND c.updated_at=saved.updated_at;
  END IF;
  RETURN NULL;
EXCEPTION WHEN insufficient_privilege THEN
  RETURN NULL;
END
$guard$;

REVOKE EXECUTE ON FUNCTION public.guard_act_delta_clock_20261217() FROM PUBLIC,anon,authenticated,service_role;
CREATE CONSTRAINT TRIGGER guard_act_delta_clock_20261217
AFTER UPDATE ON public.work_item_acts
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (
  OLD.source IN ('cpnu','samai') AND OLD.is_archived=false AND NEW.is_archived=false
  AND NEW.id=OLD.id AND NEW.updated_at=transaction_timestamp()
  AND OLD.updated_at<NEW.updated_at
)
EXECUTE FUNCTION public.guard_act_delta_clock_20261217();
-- Apply only after confirming the existing daily resume job (UTC), the strict
-- stored monitor and the canonical finisher. No job, receipt or budget reset.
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