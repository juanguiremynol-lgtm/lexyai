-- Align the historical feed with certified empty CPNU and SAMAI checks after 0113.
-- Only the verdict predicate and the response text change. No case, timeline, grant or cursor writes.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $patch$
DECLARE
  v record;
  body text;
  owner_id oid;
  permissions aclitem[];
  config text[];
BEGIN
  IF md5(pg_get_functiondef('public.mcp_list_freshness_issues(uuid,integer,uuid)'::regprocedure))
       IS DISTINCT FROM 'e569aee1d778cb2d792c92457f41d294' THEN
    RAISE EXCEPTION 'Expected freshness issue reader from migration 0113';
  END IF;
  FOR v IN SELECT * FROM (VALUES
    ('public._mcp_feed_freshness(uuid,uuid[])'::regprocedure,
     'a691ef49547c2166c43a3f9d2fe1882c', 'd99efb1cd8b9bfdb861bb29719d987e6',
     replace($predicate$t.status = 'success' OR (provider.is_pp AND t.status = 'empty')$predicate$, chr(13), ''),
     replace($predicate$t.status IN ('success', 'empty')
               AND (t.provider, t.operation) IN (
                 ('cpnu', 'acts'), ('samai', 'acts'),
                 ('publicaciones', 'publicaciones'), ('samai_estados', 'publicaciones')
               )
               AND t.providers = ARRAY[t.provider]
               AND (NOT (t.metadata ? 'source_only') OR t.metadata->>'source_only' = t.provider) IS TRUE
               AND (
                 NOT (t.metadata ? 'aggregate_scope_complete')
                 OR t.metadata->'aggregate_scope_complete' = 'true'::jsonb
                 OR (t.metadata->'aggregate_scope_complete' = 'false'::jsonb AND (
                   t.metadata->>'source_only' = t.provider
                   OR (
                     -- Older PP delta receipts omitted source_only on a single-provider tutela read.
                     NOT (t.metadata ? 'source_only')
                     AND t.function_name = 'sync-publicaciones-by-work-item'
                     AND t.provider = 'publicaciones' AND t.status = 'empty'
                     AND t.metadata @> '{"source_query_attempted":false,"pp_window":{"outcome":"SUCCESS_EMPTY"}}'::jsonb
                     AND t.metadata#>>'{pp_window,to}' = to_char(t.finished_at AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD')
                   )
                 ))
               ) IS TRUE
               AND t.metadata @> '{"source_complete":true,"persistencia_completa":true,"commit_uncertain":false,"persistence_uncertain":false}'::jsonb
               AND (NOT provider.is_pp OR t.metadata @> '{"pp_window":{"daily_plan_complete":true}}'::jsonb)
               AND (t.status <> 'empty' OR (t.records_inserted = 0 AND t.records_skipped = 0))
               AND NOT EXISTS (
                 SELECT 1 FROM unnest(ARRAY['partial','pending_upstream','stale','snapshot_stale','conflict','persistence_conflict']) AS f(key)
                  WHERE t.metadata ? f.key AND t.metadata->f.key IS DISTINCT FROM 'false'::jsonb
               )
               AND COALESCE(t.metadata->'persistence_unknown', '[]'::jsonb) = '[]'::jsonb
               AND COALESCE(t.metadata->'errors', '[]'::jsonb) = '[]'::jsonb
               AND COALESCE(t.metadata#>'{stored_result_read,identity_match}', 'true'::jsonb) = 'true'::jsonb
               AND COALESCE(t.metadata#>'{stored_result_read,persistence_complete}', 'true'::jsonb) = 'true'::jsonb
               AND COALESCE(jsonb_typeof(t.metadata->'persistence_summary'), 'object') IN ('object','null')
               AND NOT EXISTS (
                 SELECT 1 FROM unnest(ARRAY['errored','error_count','rejected','unaccounted','unaccounted_count','not_processed','conflicts']) AS f(key)
                  WHERE (t.metadata->'persistence_summary') ? f.key
                    AND t.metadata->'persistence_summary'->f.key IS DISTINCT FROM '0'::jsonb
               )
               AND t.created_at <= now() AND t.finished_at BETWEEN t.started_at AND now()
               AND CASE
                 WHEN t.metadata->>'source_observed_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-][0-9]{2}:[0-5][0-9])$'
                  AND pg_catalog.pg_input_is_valid(t.metadata->>'source_observed_at', 'timestamp with time zone')
                 THEN (t.metadata->>'source_observed_at')::timestamptz <= t.finished_at
                  AND (t.provider <> 'samai_estados'
                       OR (t.metadata->>'source_observed_at')::timestamptz >= t.finished_at - interval '20 hours')
                  AND (NOT provider.is_pp OR t.metadata#>>'{pp_window,to}' IS NULL
                       OR t.metadata#>>'{pp_window,to}' = to_char((t.metadata->>'source_observed_at')::timestamptz AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD'))
                 ELSE false
               END$predicate$, chr(13), '')),
    ('public._mcp_feed_step(uuid,uuid,text,timestamptz,text,uuid,timestamptz,timestamptz,integer)'::regprocedure,
     '38789dbb2a7f0f75ee26bb1fa6e01cbb', 'cb988e0cc96056fbeaea3c278dcff53e',
     $note$Frescura: solo status=success cuenta como consulta exitosa (empty, error, skipped, rejected, pending_upstream y partial no); los intentos diarios internos no son visibles para el usuario.$note$,
     $note$El resumen histórico admite consultas exitosas y resultados vacíos certificados. Publicaciones Procesales exige además el plan diario completo. Consulte verified_success en get_work_item para confirmar la cobertura de hoy por fuente. La recuperación de anexos se verifica por separado.$note$)
  ) AS changes(fn, baseline, target, old_text, new_text)
  LOOP
    SELECT pg_get_functiondef(p.oid), p.proowner, p.proacl, p.proconfig
      INTO STRICT body, owner_id, permissions, config
      FROM pg_proc p WHERE p.oid = v.fn AND NOT p.prosecdef;
    IF has_function_privilege('anon', v.fn, 'EXECUTE')
       OR NOT has_function_privilege('mcp_feed_executor', v.fn, 'EXECUTE')
       OR (v.fn::oid = 'public._mcp_feed_step(uuid,uuid,text,timestamptz,text,uuid,timestamptz,timestamptz,integer)'::regprocedure
           AND has_function_privilege('authenticated', v.fn, 'EXECUTE')) THEN
      RAISE EXCEPTION 'Unexpected feed privileges for %', v.fn;
    END IF;
    -- A Windows checkout can add CR characters. Preserve the actual definition on disk.
    IF md5(replace(body, chr(13), '')) = v.target THEN CONTINUE; END IF;
    IF md5(replace(body, chr(13), '')) <> v.baseline
       OR cardinality(string_to_array(body, v.old_text)) <> 2 THEN
      RAISE EXCEPTION 'Unexpected feed definition for %', v.fn;
    END IF;
    EXECUTE replace(body, v.old_text, v.new_text);
    IF md5(replace(pg_get_functiondef(v.fn), chr(13), '')) <> v.target
       OR EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v.fn AND
            (p.prosecdef OR p.proowner <> owner_id OR p.proacl IS DISTINCT FROM permissions
             OR p.proconfig IS DISTINCT FROM config)) THEN
      RAISE EXCEPTION 'Feed definition or execution context mismatch for %', v.fn;
    END IF;
  END LOOP;
END
$patch$;
COMMIT;
