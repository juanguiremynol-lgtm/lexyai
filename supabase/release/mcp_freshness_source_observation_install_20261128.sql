-- Prepared only. Last successful SOURCE observation, never ingestion time.
BEGIN;
DO $patch$
DECLARE v_oid oid:=to_regprocedure('public.mcp_list_freshness_issues(uuid,integer,uuid)');
  v_before text;v_after text;v_acl aclitem[];v_owner oid;v_config text[];
  v_old text:='max(COALESCE(t.finished_at,t.started_at)) at';
  v_new text:=$observation$max(/* SOURCE_OBSERVATION_ONLY_20261128 */ CASE
   WHEN t.metadata->>'source_observed_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}(:[0-9]{2})?)$'
    AND pg_catalog.pg_input_is_valid(t.metadata->>'source_observed_at','timestamp with time zone')
   THEN CASE WHEN (t.metadata->>'source_observed_at')::timestamptz<=now()
     THEN (t.metadata->>'source_observed_at')::timestamptz END END) at$observation$;
BEGIN
  IF v_oid IS NULL THEN RAISE EXCEPTION 'function missing'; END IF;
  SELECT pg_get_functiondef(p.oid),p.proacl,p.proowner,p.proconfig INTO v_before,v_acl,v_owner,v_config FROM pg_proc p WHERE p.oid=v_oid;
  IF (SELECT prosecdef FROM pg_proc WHERE oid=v_oid) THEN RAISE EXCEPTION 'must remain SECURITY INVOKER'; END IF;
  IF md5(v_before)='a0d73e5dab9bf4a2440b30a5b0ec9a59' THEN RAISE NOTICE 'source observation already installed'; RETURN; END IF;
  IF md5(v_before)<>'81b5ecf77f67fdf29bce7f85a982d3a9' THEN RAISE EXCEPTION 'unknown definition %',md5(v_before); END IF;
  IF (length(v_before)-length(replace(v_before,v_old,'')))/length(v_old)<>1 THEN RAISE EXCEPTION 'unexpected last-success clock'; END IF;
  v_after:=replace(v_before,v_old,v_new);
  EXECUTE v_after;
  IF md5(pg_get_functiondef(v_oid))<>'a0d73e5dab9bf4a2440b30a5b0ec9a59' THEN RAISE EXCEPTION 'unexpected target definition'; END IF;
  IF (SELECT prosecdef OR proowner<>v_owner OR proacl IS DISTINCT FROM v_acl OR proconfig IS DISTINCT FROM v_config FROM pg_proc WHERE oid=v_oid) THEN RAISE EXCEPTION 'function permissions changed'; END IF;
END
$patch$;
COMMIT;
