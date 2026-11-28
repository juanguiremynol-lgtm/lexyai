-- Align the incremental MCP feed with the deployed freshness issue reader.
-- Only the feed's read-only projection changes. Keep its RLS and execution context.
BEGIN;
DO $patch$
DECLARE
  v_feed oid := to_regprocedure('public._mcp_feed_freshness(uuid,uuid[])');
  v_issues oid := to_regprocedure('public.mcp_list_freshness_issues(uuid,integer,uuid)');
  v_before text;
  v_acl aclitem[];
  v_owner oid;
  v_config text[];
  v_baseline constant text := '3346ab1372c56a8460dda7dca31bedd1';
  v_target constant text := 'a691ef49547c2166c43a3f9d2fe1882c';
BEGIN
  IF v_feed IS NULL OR v_issues IS NULL THEN
    RAISE EXCEPTION 'required freshness functions missing';
  END IF;
  IF md5(pg_get_functiondef(v_issues)) <> 'a0d73e5dab9bf4a2440b30a5b0ec9a59'
     OR (SELECT prosecdef FROM pg_proc WHERE oid = v_issues) THEN
    RAISE EXCEPTION 'deployed freshness issue reader differs from the verified reference';
  END IF;
  SELECT md5(pg_get_functiondef(p.oid)), p.proacl, p.proowner, p.proconfig
    INTO v_before, v_acl, v_owner, v_config
    FROM pg_proc p WHERE p.oid = v_feed;
  IF (SELECT prosecdef FROM pg_proc WHERE oid = v_feed) OR EXISTS (
    SELECT FROM aclexplode(coalesce(v_acl, acldefault('f', v_owner))) privileges
    WHERE privileges.grantee = 0 AND privileges.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'freshness feed must remain invoker with no public execute grant';
  END IF;
  IF v_before = v_target THEN
    RAISE NOTICE 'incremental freshness is already aligned'; RETURN;
  END IF;
  IF v_before <> v_baseline THEN
    RAISE EXCEPTION 'unknown incremental freshness definition %', v_before;
  END IF;

  EXECUTE replace($definition$CREATE OR REPLACE FUNCTION public._mcp_feed_freshness(p_work_item_id uuid, p_page_items uuid[])
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  WITH scope AS (
    SELECT w.id, w.last_synced_at, w.scrape_status, w.monitoring_enabled FROM public.work_items w
     WHERE w.deleted_at IS NULL AND (p_work_item_id IS NULL OR w.id = p_work_item_id)
  ), shown AS (
    SELECT s.* FROM scope s
     WHERE s.monitoring_enabled OR s.id = p_work_item_id OR s.id = ANY (COALESCE(p_page_items, ARRAY[]::uuid[])) OR EXISTS (SELECT 1 FROM public.work_item_sync_timeline evidence WHERE evidence.work_item_id = s.id AND evidence.created_at > now() - interval '30 days')
     ORDER BY (s.id = ANY (COALESCE(p_page_items, ARRAY[]::uuid[]))) DESC, s.id LIMIT 200
  ), timeline AS NOT MATERIALIZED (
    SELECT t.work_item_id, t.provider, t.operation, t.status, t.error_code, t.started_at,
           t.finished_at, t.created_at, t.id, t.records_inserted, t.records_skipped,
           t.metadata->>'source_observed_at' AS source_observed_at,
           COALESCE(
             provider.known
             AND t.error_code IS NULL
             AND (t.status = 'success' OR (provider.is_pp AND t.status = 'empty'))
             AND (
               NOT provider.is_pp
               OR (
                 t.metadata->>'source_complete' = 'true'
                 AND t.metadata#>>'{pp_window,daily_plan_complete}' = 'true'
               )
             ),
             false
           ) AS successful_check
      FROM public.work_item_sync_timeline t
      JOIN scope s ON s.id = t.work_item_id
      CROSS JOIN LATERAL (
        SELECT bool_and(btrim(token) NOT IN ('', 'unknown', 'none')) AS known,
               bool_or(btrim(token) = 'publicaciones') AS is_pp
          FROM regexp_split_to_table(lower(coalesce(t.provider, '')), '[+,/|]') AS parts(token)
      ) provider
     WHERE t.created_at > now() - interval '90 days'
  ), latest AS (
    SELECT DISTINCT ON (t.work_item_id, t.provider, t.operation)
           t.work_item_id, t.provider, t.operation, t.status, t.error_code, t.started_at,
           t.finished_at, t.records_inserted, t.records_skipped, t.successful_check
      FROM timeline t
     WHERE t.created_at > now() - interval '30 days'
     ORDER BY t.work_item_id, t.provider, t.operation, COALESCE(t.finished_at, t.started_at, t.created_at) DESC, t.id DESC
  ), last_ok AS (
    SELECT t.work_item_id, t.provider, t.operation,
           max(CASE
             WHEN t.source_observed_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}(:[0-9]{2})?)$'
              AND pg_catalog.pg_input_is_valid(t.source_observed_at, 'timestamp with time zone')
             THEN CASE WHEN t.source_observed_at::timestamptz <= now()
               THEN t.source_observed_at::timestamptz END
           END) AS at
      FROM timeline t
     WHERE t.successful_check
     GROUP BY 1, 2, 3
  )
  SELECT jsonb_build_object(
    'issues', public.mcp_list_freshness_issues(NULL,50,p_work_item_id), 'window', jsonb_build_object('latest_check', '30 days', 'last_success', '90 days'),
    'scope', CASE WHEN p_work_item_id IS NULL THEN 'portfolio' ELSE 'work_item' END,
    'monitored_items', (SELECT count(*) FROM scope WHERE monitoring_enabled),
    'monitored_items_without_check', (SELECT count(*) FROM scope s WHERE s.monitoring_enabled
                                      AND NOT EXISTS (SELECT 1 FROM latest l WHERE l.work_item_id = s.id)),
    'items_listed', (SELECT count(*) FROM shown),
    'items_truncated', (SELECT count(*) FROM scope s WHERE s.monitoring_enabled OR s.id = p_work_item_id OR s.id = ANY (COALESCE(p_page_items, ARRAY[]::uuid[])) OR EXISTS (SELECT 1 FROM public.work_item_sync_timeline evidence WHERE evidence.work_item_id = s.id AND evidence.created_at > now() - interval '30 days')) > 200,
    'by_provider', COALESCE((SELECT jsonb_agg(jsonb_build_object('provider', provider, 'operation', operation,
        'items_checked', n, 'items_latest_success', n_ok, 'items_latest_not_success', n - n_ok,
        'oldest_last_success_at', oldest_ok, 'newest_last_success_at', newest_ok) ORDER BY provider, operation)
      FROM (SELECT l.provider, l.operation, count(*) n, count(*) FILTER (WHERE l.successful_check) n_ok,
                   min(o.at) oldest_ok, max(o.at) newest_ok
              FROM latest l LEFT JOIN last_ok o USING (work_item_id, provider, operation)
             GROUP BY 1, 2) g), '[]'::jsonb),
    'items', COALESCE((SELECT jsonb_agg(jsonb_build_object('work_item_id', s.id, 'monitoring_enabled', s.monitoring_enabled,
        'cache_summary', jsonb_build_object('last_synced_at', s.last_synced_at, 'scrape_status', s.scrape_status),
        'sync_checks', COALESCE((SELECT jsonb_agg(jsonb_build_object('provider', l.provider, 'operation', l.operation,
             'status', CASE
               WHEN lower(btrim(coalesce(l.status, ''))) IN ('success', 'success_empty', 'empty')
                 AND NOT l.successful_check THEN 'unverified'
               ELSE l.status
             END, 'successful_check', l.successful_check, 'error_code', l.error_code,
             'started_at', l.started_at, 'finished_at', l.finished_at, 'records_inserted', l.records_inserted,
             'records_skipped', l.records_skipped, 'last_success_at', o.at) ORDER BY l.provider, l.operation)
           FROM latest l LEFT JOIN last_ok o USING (work_item_id, provider, operation) WHERE l.work_item_id = s.id), '[]'::jsonb))
        ORDER BY s.id)
      FROM shown s), '[]'::jsonb))
$function$
$definition$, chr(13), '');
  IF md5(pg_get_functiondef(v_feed)) <> v_target OR (
    SELECT prosecdef OR proowner <> v_owner OR proacl IS DISTINCT FROM v_acl
           OR proconfig IS DISTINCT FROM v_config FROM pg_proc WHERE oid = v_feed
  ) THEN
    RAISE EXCEPTION 'incremental freshness definition or execution context changed unexpectedly';
  END IF;
END
$patch$;
COMMIT;
