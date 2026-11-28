-- Prepared from the read-only live definition 2026-11-28. NOT APPLIED.
-- No data rows are changed. Preserve invoker mode, owner, ACL and config.
BEGIN;
DO $patch$
DECLARE
  v_oid oid := to_regprocedure('public.mcp_list_freshness_issues(uuid,integer,uuid)');
  v_before text; v_after text; v_old text; v_new text;
  v_acl aclitem[]; v_owner oid; v_config text[];
  v_pp_l text := $predicate$EXISTS (SELECT 1 FROM regexp_split_to_table(lower(coalesce(l.provider,'')), '[+,/|]') pp_token WHERE btrim(pp_token)='publicaciones')$predicate$;
  v_guard_l text; v_guard_t text; v_success_l text; v_success_t text;
BEGIN
  IF v_oid IS NULL THEN RAISE EXCEPTION 'mcp_list_freshness_issues missing'; END IF;
  SELECT pg_get_functiondef(p.oid),p.proacl,p.proowner,p.proconfig
    INTO v_before,v_acl,v_owner,v_config FROM pg_proc p WHERE p.oid=v_oid;
  IF (SELECT prosecdef FROM pg_proc WHERE oid=v_oid) THEN RAISE EXCEPTION 'must remain SECURITY INVOKER'; END IF;
  IF md5(v_before)='81b5ecf77f67fdf29bce7f85a982d3a9' THEN
    RAISE NOTICE 'PP daily-plan projection already installed'; RETURN;
  END IF;
  IF md5(v_before)<>'91452c517bfcb222155553f7db4d5129' THEN
    RAISE EXCEPTION 'unknown mcp_list_freshness_issues definition %',md5(v_before);
  END IF;
  v_after:=v_before;
  v_guard_l:='(NOT '||v_pp_l||' OR COALESCE((l.metadata->>''source_complete''=''true'' AND l.metadata#>>''{pp_window,daily_plan_complete}''=''true''),false))';
  v_guard_t:=replace(v_guard_l,'l.','t.');
  v_success_l:='(l.status = ''success'' OR (l.status = ''empty'' AND '||v_pp_l||'))';
  v_success_t:=replace(v_success_l,'l.','t.');

  -- A partial PP daily plan cannot become the reported last successful check.
  v_old:='WHERE (t.status = ''success'' AND t.error_code IS NULL';
  v_new:='WHERE ('||v_guard_t||' AND '||v_success_t||' AND t.error_code IS NULL';
  IF (length(v_after)-length(replace(v_after,v_old,'')))/length(v_old)<>1 THEN RAISE EXCEPTION 'unexpected last-success projection'; END IF;
  v_after:=replace(v_after,v_old,v_new);

  -- Preserve raw scope fields, but remove the success-shaped public status.
  v_old:=E'WHERE btrim(tok) IN ('''', ''unknown'', ''none'')\n        )';
  v_new:=v_old||E'\n        AND '||v_guard_l;
  IF (length(v_after)-length(replace(v_after,v_old,'')))/length(v_old)<>1 THEN RAISE EXCEPTION 'unexpected public status projection'; END IF;
  v_after:=replace(v_after,v_old,v_new);
  v_old:=E'l.status = ''success''\n        AND l.error_code IS NULL';
  v_new:=v_success_l||E'\n        AND l.error_code IS NULL';
  IF (length(v_after)-length(replace(v_after,v_old,'')))/length(v_old)<>1 THEN RAISE EXCEPTION 'unexpected success-shaped status'; END IF;
  v_after:=replace(v_after,v_old,v_new);

  v_old:='''successful_check'',(l.status = ''success''';
  v_new:='''successful_check'',(/* PP_DAILY_PLAN_CANONICAL_20261128 */ '||v_guard_l||' AND '||v_success_l;
  IF (length(v_after)-length(replace(v_after,v_old,'')))/length(v_old)<>1 THEN RAISE EXCEPTION 'unexpected successful-check projection'; END IF;
  v_after:=replace(v_after,v_old,v_new);

  -- A fully certified PP empty result is valid, not an issue by itself.
  v_old:='OR EXISTS(SELECT 1 FROM latest l WHERE l.work_item_id=s.id AND NOT (l.status = ''success'' AND l.error_code IS NULL';
  v_new:='OR EXISTS(SELECT 1 FROM latest l WHERE l.work_item_id=s.id AND NOT ('||v_guard_l||' AND '||v_success_l||' AND l.error_code IS NULL';
  IF (length(v_after)-length(replace(v_after,v_old,'')))/length(v_old)<>1 THEN RAISE EXCEPTION 'unexpected candidate projection'; END IF;
  v_after:=replace(v_after,v_old,v_new);
  v_old:='''verified_source_complete'', (l.status=''success''';
  v_new:='''verified_source_complete'', ('||v_success_l;
  IF (length(v_after)-length(replace(v_after,v_old,'')))/length(v_old)<>1 THEN RAISE EXCEPTION 'unexpected source projection'; END IF;
  v_after:=replace(v_after,v_old,v_new);
  v_old:='''verified_full_daily_plan'', CASE WHEN l.provider=''publicaciones'' THEN (l.status=''success''';
  v_new:='''verified_full_daily_plan'', CASE WHEN l.provider=''publicaciones'' THEN (l.status IN (''success'',''empty'')';
  IF (length(v_after)-length(replace(v_after,v_old,'')))/length(v_old)<>1 THEN RAISE EXCEPTION 'unexpected complete-plan projection'; END IF;
  v_after:=replace(v_after,v_old,v_new);

  -- Keep the native plan blocker visible even if an older row said success.
  v_old:='''publicaciones_blocker'',CASE WHEN l.provider=''publicaciones'' AND l.status IS DISTINCT FROM ''success'' THEN';
  v_new:='''publicaciones_blocker'',CASE WHEN l.provider=''publicaciones'' AND (l.status NOT IN (''success'',''empty'') OR NOT '||v_guard_l||') THEN';
  IF (length(v_after)-length(replace(v_after,v_old,'')))/length(v_old)<>1 THEN RAISE EXCEPTION 'unexpected blocker projection'; END IF;
  v_after:=replace(v_after,v_old,v_new);
  v_old:='''daily_plan_complete'',CASE WHEN jsonb_typeof(l.metadata->''pp_window''->''daily_plan_complete'')=''boolean'' THEN l.metadata->''pp_window''->''daily_plan_complete'' ELSE NULL END';
  v_new:=v_old||E',\n ''daily_plan_reason'',CASE WHEN l.metadata#>>''{pp_window,daily_plan_reason}'' ~ ''^[A-Z][A-Z0-9_]{0,99}$'' THEN l.metadata#>>''{pp_window,daily_plan_reason}'' ELSE NULL END';
  IF (length(v_after)-length(replace(v_after,v_old,'')))/length(v_old)<>1 THEN RAISE EXCEPTION 'unexpected plan blocker detail'; END IF;
  v_after:=replace(v_after,v_old,v_new);

  EXECUTE v_after;
  IF (SELECT prosecdef OR proowner<>v_owner OR proacl IS DISTINCT FROM v_acl OR proconfig IS DISTINCT FROM v_config
      FROM pg_proc WHERE oid=v_oid) THEN RAISE EXCEPTION 'function permissions or execution mode changed'; END IF;
  IF md5(pg_get_functiondef(v_oid))<>'81b5ecf77f67fdf29bce7f85a982d3a9' THEN RAISE EXCEPTION 'projection post-check failed'; END IF;
END
$patch$;
COMMIT;
