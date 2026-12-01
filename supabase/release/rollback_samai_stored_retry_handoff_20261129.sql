-- Roll back the matching consumer release before removing this dependency.
-- Does not delete prepared inventories, task pointers, queue rows or outcomes.
-- RESTRICT preserves any database dependencies; a different body is not ours.
DO $rollback$
DECLARE f oid := to_regprocedure('public.ensure_samai_stored_continuation(uuid,uuid)');
BEGIN
  IF f IS NULL THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid=f AND (
      md5(p.prosrc)<>'9c03fc08ed0d331512c583c101345549' OR NOT p.prosecdef OR p.proretset OR p.proisstrict
      OR p.prorettype<>'jsonb'::regtype OR p.provolatile<>'v'
      OR p.prolang<>(SELECT oid FROM pg_language WHERE lanname='plpgsql')
      OR p.proargnames IS DISTINCT FROM ARRAY['_work_item_id','_run']::text[]
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']::text[])) THEN
    RAISE EXCEPTION 'SAMAI_HANDOFF_ROLLBACK_DEFINITION_DRIFT';
  END IF;
  DROP FUNCTION public.ensure_samai_stored_continuation(uuid,uuid) RESTRICT;
END
$rollback$;
