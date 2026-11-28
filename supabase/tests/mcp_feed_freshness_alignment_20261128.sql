-- Run only on the isolated fixture created by mcp_freshness_plan_projection_20261128.py.
BEGIN;
DO $test$
DECLARE
  v_work_item constant uuid := '00000000-0000-4000-8000-000000000001';
  v_hidden constant uuid := '00000000-0000-4000-8000-000000000002';
  v_timeline constant uuid := '00000000-0000-4000-8000-000000000011';
  v_recent constant text := to_char((now() - interval '2 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
  v_history constant text := to_char((now() - interval '47 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
  c record;
  v_feed jsonb;
  v_check jsonb;
  v_issue jsonb;
  v_stats jsonb;
BEGIN
  INSERT INTO work_item_sync_timeline VALUES
    ('00000000-0000-4000-8000-000000000013', v_work_item, 'publicaciones', 'publicaciones',
      now() - interval '45 days', now() - interval '45 days', now() - interval '45 days', 'empty', NULL,
      jsonb_build_object('source_complete', true, 'source_observed_at', v_history,
        'pp_window', jsonb_build_object('daily_plan_complete', true)), 0, 0),
    ('00000000-0000-4000-8000-000000000014', v_work_item, 'publicaciones', 'publicaciones',
      now() - interval '91 days', now() - interval '91 days', now() - interval '91 days', 'success', NULL,
      jsonb_build_object('source_complete', true, 'source_observed_at', v_recent,
        'pp_window', jsonb_build_object('daily_plan_complete', true)), 0, 0);

  FOR c IN SELECT * FROM (VALUES
    ('publicaciones', 'success', true, false, NULL::text, v_recent, 'unverified', false, v_history),
    ('publicaciones', 'success', true, NULL, NULL, v_recent, 'unverified', false, v_history),
    ('publicaciones', 'success', false, true, NULL, v_recent, 'unverified', false, v_history),
    ('publicaciones', 'success', true, true, 'FIXTURE_ERROR', v_recent, 'unverified', false, v_history),
    ('publicaciones', 'success', true, true, NULL, v_recent, 'success', true, v_recent),
    ('publicaciones', 'empty', true, true, NULL, v_recent, 'empty', true, v_recent),
    ('publicaciones', 'empty', true, false, NULL, v_recent, 'unverified', false, v_history),
    ('publicaciones', 'partial', true, true, NULL, v_recent, 'partial', false, v_history),
    ('publicaciones', 'success', true, true, NULL, NULL, 'success', true, v_history),
    ('publicaciones', 'success', true, true, NULL, '2099-01-01T00:00:00Z', 'success', true, v_history),
    ('publicaciones', 'success', true, true, NULL, '2026-02-31T00:00:00Z', 'success', true, v_history),
    ('publicaciones', 'success', true, true, NULL, 'not a date', 'success', true, v_history),
    ('cpnu | publicaciones', 'success', true, false, NULL, v_recent, 'unverified', false, NULL),
    ('cpnu | publicaciones', 'empty', true, true, NULL, v_recent, 'empty', true, v_recent),
    ('unknown | publicaciones', 'success', true, true, NULL, v_recent, 'unverified', false, NULL),
    ('cpnu', 'success', NULL, NULL, NULL, v_recent, 'success', true, v_recent),
    ('cpnu', 'empty', NULL, NULL, NULL, v_recent, 'unverified', false, NULL)
  ) AS cases(provider, raw_status, complete, plan, error_code, observed_at, expected_status, expected_ok, expected_at)
  LOOP
    UPDATE work_item_sync_timeline
       SET provider = c.provider, status = c.raw_status, error_code = c.error_code,
           metadata = jsonb_build_object('source_complete', c.complete, 'source_observed_at', c.observed_at,
             'pp_window', jsonb_build_object('daily_plan_complete', c.plan))
     WHERE id = v_timeline;

    SET LOCAL ROLE mcp_plan_fixture_reader;
    PERFORM set_config('fixture.auth', 'true', true);
    SELECT public._mcp_feed_freshness(NULL, ARRAY[v_hidden]) INTO v_feed;
    SELECT check_row INTO v_check
      FROM jsonb_array_elements(v_feed #> '{items,0,sync_checks}') AS checks(check_row)
     WHERE check_row->>'provider' = c.provider AND check_row->>'operation' = 'publicaciones';
    SELECT check_row INTO v_issue
      FROM jsonb_array_elements(
             public.mcp_list_freshness_issues(NULL, 50, NULL) #> '{items,0,sync_checks}') AS checks(check_row)
     WHERE check_row->>'provider' = c.provider AND check_row->>'operation' = 'publicaciones';
    SELECT stats_row INTO v_stats FROM jsonb_array_elements(v_feed->'by_provider') AS stats(stats_row)
     WHERE stats_row->>'provider' = c.provider AND stats_row->>'operation' = 'publicaciones';
    RESET ROLE;

    IF jsonb_array_length(v_feed->'items') IS DISTINCT FROM 1
       OR (v_feed #>> '{items,0,work_item_id}')::uuid IS DISTINCT FROM v_work_item
       OR v_feed->>'monitored_items' IS DISTINCT FROM '1' THEN
      RAISE EXCEPTION 'incremental feed escaped the RLS-visible scope';
    END IF;
    IF v_check->>'status' IS DISTINCT FROM c.expected_status
       OR (v_check->>'successful_check')::boolean IS DISTINCT FROM c.expected_ok
       OR (v_check->>'last_success_at')::timestamptz IS DISTINCT FROM c.expected_at::timestamptz
       OR (v_check->>'finished_at')::timestamptz IS NULL THEN
      RAISE EXCEPTION 'wrong incremental verdict for %: %', row_to_json(c), v_check;
    END IF;
    IF v_issue->'status' IS DISTINCT FROM v_check->'status'
       OR v_issue->'successful_check' IS DISTINCT FROM v_check->'successful_check'
       OR v_issue->'last_success_at' IS DISTINCT FROM v_check->'last_success_at' THEN
      RAISE EXCEPTION 'freshness paths disagree for %: issue %, incremental %', row_to_json(c), v_issue, v_check;
    END IF;
    IF v_stats->>'items_checked' IS DISTINCT FROM '1'
       OR (v_stats->>'items_latest_success')::integer IS DISTINCT FROM c.expected_ok::integer
       OR (v_stats->>'items_latest_not_success')::integer IS DISTINCT FROM (NOT c.expected_ok)::integer
       OR v_stats->'oldest_last_success_at' IS DISTINCT FROM v_check->'last_success_at'
       OR v_stats->'newest_last_success_at' IS DISTINCT FROM v_check->'last_success_at' THEN
      RAISE EXCEPTION 'incremental counters disagree with the verdict for %: %', row_to_json(c), v_stats;
    END IF;
  END LOOP;
END
$test$;
ROLLBACK;
