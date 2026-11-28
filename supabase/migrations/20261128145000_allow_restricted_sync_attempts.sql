-- The provider can confirm that access is restricted without returning a record.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5s';

ALTER TABLE public.external_sync_run_attempts
  DROP CONSTRAINT external_sync_run_attempts_status_check,
  ADD CONSTRAINT external_sync_run_attempts_status_check
    CHECK (status IN (
      'success', 'not_found', 'empty', 'error', 'timeout', 'skipped',
      'pending_upstream', 'restricted'
    ));

COMMIT;
