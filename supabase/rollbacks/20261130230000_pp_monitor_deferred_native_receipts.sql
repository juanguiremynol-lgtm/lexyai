-- Stop further reconciliations. Preserve already attributed historical
-- receipts, source clocks, and original deferrals for audit.
SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname='andromeda-pp-deferred-receipts';
DROP FUNCTION IF EXISTS public.reconcile_pp_deferred_monitor_run(uuid);
DROP FUNCTION IF EXISTS public.pp_monitor_receipt_time(text);
