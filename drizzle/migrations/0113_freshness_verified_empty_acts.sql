DO $guard$
DECLARE
  d text;
  old_t text := $$t.status = 'success' OR (t.status = 'empty' AND EXISTS (SELECT 1 FROM regexp_split_to_table(lower(coalesce(t.provider,'')), '[+,/|]') pp_token WHERE btrim(pp_token)='publicaciones'))$$;
  old_l text := $$l.status = 'success' OR (l.status = 'empty' AND EXISTS (SELECT 1 FROM regexp_split_to_table(lower(coalesce(l.provider,'')), '[+,/|]') pp_token WHERE btrim(pp_token)='publicaciones'))$$;
BEGIN
  IF md5(pg_get_functiondef('public.mcp_list_freshness_issues(uuid,integer,uuid)'::regprocedure)) IS DISTINCT FROM 'a0d73e5dab9bf4a2440b30a5b0ec9a59' THEN
    RAISE EXCEPTION 'unknown mcp_list_freshness_issues version';
  END IF;
  d := pg_get_functiondef('public.mcp_list_freshness_issues(uuid,integer,uuid)'::regprocedure);
  IF array_length(string_to_array(d, old_t), 1) - 1 <> 1 OR array_length(string_to_array(d, old_l), 1) - 1 <> 4 THEN
    RAISE EXCEPTION 'unexpected verified-empty predicate layout';
  END IF;
  d := replace(d, old_t, $$t.status IN ('success','empty')$$);
  d := replace(d, old_l, $$l.status IN ('success','empty')$$);
  EXECUTE d;
END
$guard$;
COMMENT ON FUNCTION public.mcp_list_freshness_issues(uuid,integer,uuid) IS 'VERIFIED_EMPTY_ACTS_20261206: verified empty and successful reads; PP daily-plan guards preserved.';