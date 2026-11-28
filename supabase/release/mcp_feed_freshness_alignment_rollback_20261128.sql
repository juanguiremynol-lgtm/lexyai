-- Restore the exact previously deployed incremental freshness definition.
BEGIN;
DO $patch$
DECLARE
  v_feed oid := to_regprocedure('public._mcp_feed_freshness(uuid,uuid[])');
  v_before text;
  v_acl aclitem[];
  v_owner oid;
  v_config text[];
  v_baseline constant text := '3346ab1372c56a8460dda7dca31bedd1';
  v_target constant text := 'a691ef49547c2166c43a3f9d2fe1882c';
BEGIN
  IF v_feed IS NULL THEN
    RAISE EXCEPTION 'incremental freshness function missing';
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
  IF v_before = v_baseline THEN
    RAISE NOTICE 'incremental freshness baseline is already installed'; RETURN;
  END IF;
  IF v_before <> v_target THEN
    RAISE EXCEPTION 'unknown incremental freshness definition %', v_before;
  END IF;

  -- The original stored body contains both LF and CRLF lines. Rebuild those bytes
  -- consistently regardless of the checkout's line endings.
  EXECUTE replace(replace($baseline$CREATE OR REPLACE FUNCTION public._mcp_feed_freshness(p_work_item_id uuid, p_page_items uuid[])
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$~CR~
  WITH scope AS (~CR~
    SELECT w.id, w.last_synced_at, w.scrape_status, w.monitoring_enabled FROM public.work_items w~CR~
     WHERE w.deleted_at IS NULL AND (p_work_item_id IS NULL OR w.id = p_work_item_id)~CR~
  ), shown AS (~CR~
    SELECT s.* FROM scope s~CR~
     WHERE s.monitoring_enabled OR s.id = p_work_item_id OR s.id = ANY (COALESCE(p_page_items, ARRAY[]::uuid[])) OR EXISTS (SELECT 1 FROM public.work_item_sync_timeline evidence WHERE evidence.work_item_id = s.id AND evidence.created_at > now() - interval '30 days')~CR~
     ORDER BY (s.id = ANY (COALESCE(p_page_items, ARRAY[]::uuid[]))) DESC, s.id LIMIT 200~CR~
  ), latest AS (~CR~
    SELECT DISTINCT ON (t.work_item_id, t.provider, t.operation) t.work_item_id, t.provider, t.operation, t.status,~CR~
           t.error_code, t.started_at, t.finished_at, t.records_inserted, t.records_skipped~CR~
      FROM public.work_item_sync_timeline t JOIN scope s ON s.id = t.work_item_id~CR~
     WHERE t.created_at > now() - interval '30 days'~CR~
     ORDER BY t.work_item_id, t.provider, t.operation, COALESCE(t.finished_at, t.started_at, t.created_at) DESC, t.id DESC~CR~
  ), last_ok AS (~CR~
    SELECT t.work_item_id, t.provider, t.operation, max(COALESCE(t.finished_at, t.started_at)) AS at~CR~
      FROM public.work_item_sync_timeline t JOIN scope s ON s.id = t.work_item_id~CR~
     WHERE (t.status = 'success' AND t.error_code IS NULL AND btrim(COALESCE(t.provider,'')) <> '' AND NOT EXISTS (SELECT 1 FROM regexp_split_to_table(lower(t.provider), '[+,/|]') tok WHERE btrim(tok) IN ('','unknown','none'))) AND t.created_at > now() - interval '90 days'~CR~
     GROUP BY 1, 2, 3~CR~
  )~CR~
  SELECT jsonb_build_object(~CR~
    'issues', public.mcp_list_freshness_issues(NULL,50,p_work_item_id), 'window', jsonb_build_object('latest_check', '30 days', 'last_success', '90 days'),~CR~
    'scope', CASE WHEN p_work_item_id IS NULL THEN 'portfolio' ELSE 'work_item' END,~CR~
    'monitored_items', (SELECT count(*) FROM scope WHERE monitoring_enabled),~CR~
    'monitored_items_without_check', (SELECT count(*) FROM scope s WHERE s.monitoring_enabled~CR~
                                      AND NOT EXISTS (SELECT 1 FROM latest l WHERE l.work_item_id = s.id)),~CR~
    'items_listed', (SELECT count(*) FROM shown),~CR~
    'items_truncated', (SELECT count(*) FROM scope s WHERE s.monitoring_enabled OR s.id = p_work_item_id OR s.id = ANY (COALESCE(p_page_items, ARRAY[]::uuid[])) OR EXISTS (SELECT 1 FROM public.work_item_sync_timeline evidence WHERE evidence.work_item_id = s.id AND evidence.created_at > now() - interval '30 days')) > 200,~CR~
    'by_provider', COALESCE((SELECT jsonb_agg(jsonb_build_object('provider', provider, 'operation', operation,~CR~
        'items_checked', n, 'items_latest_success', n_ok, 'items_latest_not_success', n - n_ok,~CR~
        'oldest_last_success_at', oldest_ok, 'newest_last_success_at', newest_ok) ORDER BY provider, operation)~CR~
      FROM (SELECT l.provider, l.operation, count(*) n, count(*) FILTER (WHERE (l.status = 'success' AND l.error_code IS NULL AND btrim(COALESCE(l.provider,'')) <> '' AND NOT EXISTS (SELECT 1 FROM regexp_split_to_table(lower(l.provider), '[+,/|]') tok WHERE btrim(tok) IN ('','unknown','none')))) n_ok,~CR~
                   min(o.at) oldest_ok, max(o.at) newest_ok~CR~
              FROM latest l LEFT JOIN last_ok o USING (work_item_id, provider, operation)~CR~
             GROUP BY 1, 2) g), '[]'::jsonb),~CR~
    'items', COALESCE((SELECT jsonb_agg(jsonb_build_object('work_item_id', s.id, 'monitoring_enabled', s.monitoring_enabled,~CR~
        'cache_summary', jsonb_build_object('last_synced_at', s.last_synced_at, 'scrape_status', s.scrape_status),~CR~
        'sync_checks', COALESCE((SELECT jsonb_agg(jsonb_build_object('provider', l.provider, 'operation', l.operation,~CR~
             'status', CASE
    WHEN lower(btrim(coalesce(l.status, ''))) IN ('success', 'success_empty', 'empty')
      AND NOT (
        l.status = 'success'
        AND l.error_code IS NULL
        AND btrim(coalesce(l.provider, '')) <> ''
        AND NOT EXISTS (
          SELECT 1 FROM regexp_split_to_table(lower(coalesce(l.provider, '')), '[+,/|]') tok
          WHERE btrim(tok) IN ('', 'unknown', 'none')
        )
      )
    THEN 'unverified'
    ELSE l.status
  END, 'successful_check', (l.status = 'success' AND l.error_code IS NULL AND btrim(COALESCE(l.provider,'')) <> '' AND NOT EXISTS (SELECT 1 FROM regexp_split_to_table(lower(l.provider), '[+,/|]') tok WHERE btrim(tok) IN ('','unknown','none'))), 'error_code', l.error_code,~CR~
             'started_at', l.started_at, 'finished_at', l.finished_at, 'records_inserted', l.records_inserted,~CR~
             'records_skipped', l.records_skipped, 'last_success_at', o.at) ORDER BY l.provider, l.operation)~CR~
           FROM latest l LEFT JOIN last_ok o USING (work_item_id, provider, operation) WHERE l.work_item_id = s.id), '[]'::jsonb))~CR~
        ORDER BY s.id)~CR~
      FROM shown s), '[]'::jsonb))~CR~
$function$
$baseline$, chr(13), ''), '~CR~', chr(13));
  IF md5(pg_get_functiondef(v_feed)) <> v_baseline OR (
    SELECT prosecdef OR proowner <> v_owner OR proacl IS DISTINCT FROM v_acl
           OR proconfig IS DISTINCT FROM v_config FROM pg_proc WHERE oid = v_feed
  ) THEN
    RAISE EXCEPTION 'incremental freshness definition or execution context changed unexpectedly';
  END IF;
END
$patch$;
COMMIT;
