BEGIN;

-- Exercise the installed checks without creating a real sync run or attempt.
CREATE TEMP TABLE attempt_fixture (
  LIKE public.external_sync_run_attempts INCLUDING DEFAULTS INCLUDING CONSTRAINTS
) ON COMMIT DROP;

DO $test$
DECLARE
  attempt_status text;
  run_id uuid := gen_random_uuid();
BEGIN
  FOREACH attempt_status IN ARRAY ARRAY[
    'success', 'not_found', 'empty', 'error', 'timeout', 'skipped',
    'pending_upstream', 'restricted'
  ] LOOP
    INSERT INTO attempt_fixture (sync_run_id, provider, data_kind, role, status)
    VALUES (run_id, 'cpnu', 'ACTUACIONES', 'PRIMARY', attempt_status);
  END LOOP;

  FOREACH attempt_status IN ARRAY ARRAY['RESTRICTED', 'unknown'] LOOP
    BEGIN
      INSERT INTO attempt_fixture (sync_run_id, provider, data_kind, role, status)
      VALUES (run_id, 'cpnu', 'ACTUACIONES', 'PRIMARY', attempt_status);
      RAISE EXCEPTION 'Unexpectedly accepted attempt status %', attempt_status;
    EXCEPTION WHEN check_violation THEN
      NULL;
    END;
  END LOOP;
END;
$test$;

ROLLBACK;
