-- READ ONLY. Seven CLOSED Bogotá days, five independent circuits.
-- This reports recorded application evidence, not an independent portal audit.
-- Missing historical manifests yield NULL denominators, never zero coverage gaps.
WITH limits AS (
  SELECT (now() AT TIME ZONE 'America/Bogota')::date-7 AS first_day,
         (now() AT TIME ZONE 'America/Bogota')::date-1 AS last_day
), days AS (
  SELECT d::date AS run_date FROM limits,
    generate_series(first_day,last_day,interval '1 day') d
), circuits(source) AS (
  VALUES ('cpnu'),('samai'),('tutelas'),('publicaciones'),('samai_estados')
), state_rows AS (
  SELECT r.run_date,r.channel AS source,r.id AS run_id,r.selected_count,
    i.work_item_id,i.status,i.attempts,i.error_code,i.finished_at,i.result,
    CASE WHEN i.result->>'source_observed_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}(:[0-9]{2})?)$'
      AND pg_catalog.pg_input_is_valid(i.result->>'source_observed_at','timestamp with time zone')
      THEN (i.result->>'source_observed_at')::timestamptz END AS observed
  FROM public.estados_monitor_runs r JOIN days d USING(run_date)
  LEFT JOIN public.estados_monitor_run_items i ON i.run_id=r.id
), state_evidence AS (
  SELECT *,COALESCE(status='SUCCESS' AND error_code IS NULL AND result->>'ok'='true'
    AND result->>'source_complete'='true' AND observed IS NOT NULL
    AND result->>'work_item_id'=work_item_id::text
    AND result->>'error_code' IS NULL AND result->>'partial' IS DISTINCT FROM 'true'
    AND CASE WHEN jsonb_typeof(result->'errors')='array' THEN jsonb_array_length(result->'errors')=0 ELSE false END
    AND result#>>'{monitor_evidence,attributed}'='true'
    AND EXISTS (SELECT 1 FROM regexp_split_to_table(lower(coalesce(result->>'provider_used','')),'[+,/|]') token WHERE btrim(token)=source)
    AND (observed AT TIME ZONE 'America/Bogota')::date=run_date
    AND finished_at>=observed AND finished_at<=now()
    AND (source<>'publicaciones' OR (result#>>'{pp_window,daily_plan_complete}'='true'
      AND result#>>'{backend_trace,consulta_completa_plan_diario}'='true')),false) AS complete
  FROM state_rows
), state_stats AS (
  SELECT run_date,source,count(DISTINCT run_id) AS run_count,max(selected_count) AS declared_items,
    count(work_item_id) AS snapshot_items,
    md5(string_agg(work_item_id::text,',' ORDER BY work_item_id)) AS cohort_hash,
    count(*) FILTER (WHERE attempts>0) AS recorded_attempts,
    count(*) FILTER (WHERE status='SUCCESS') AS recorded_successes,
    count(*) FILTER (WHERE complete) AS complete_with_evidence,
    count(*) FILTER (WHERE status='FAILED') AS failed,
    count(*) FILTER (WHERE status IN ('PENDING','CLAIMED','RUNNING')) AS pending
  FROM state_evidence GROUP BY run_date,source
), act_stats AS (
  SELECT a.run_date,a.source,count(*) AS recorded_items,
    count(*) FILTER (WHERE attempts>0) AS recorded_attempts,
    count(*) FILTER (WHERE status='SUCCESS') AS recorded_successes,
    count(*) FILTER (WHERE status IN ('FAILED','ERROR')) AS failed,
    count(*) FILTER (WHERE status NOT IN ('SUCCESS','FAILED','ERROR','SKIPPED')) AS pending
  FROM public.daily_source_attempts a JOIN days d USING(run_date)
  GROUP BY a.run_date,a.source
), assembled AS (
  SELECT d.run_date,c.source,
    CASE WHEN c.source IN ('publicaciones','samai_estados') AND s.run_count=1 AND s.declared_items=s.snapshot_items
      THEN s.declared_items ELSE NULL END AS denominator,
    CASE WHEN c.source IN ('cpnu','samai','tutelas') THEN 'ACTS_SOURCE_MANIFEST_NOT_PERSISTED'
      WHEN s.run_count IS NULL THEN 'STATES_MANIFEST_MISSING'
      WHEN s.run_count<>1 THEN 'STATES_MANIFEST_AMBIGUOUS'
      WHEN s.declared_items<>s.snapshot_items THEN 'STATES_MANIFEST_COUNT_MISMATCH'
      ELSE NULL END AS manifest_issue,
    CASE WHEN c.source IN ('publicaciones','samai_estados') THEN s.cohort_hash END AS cohort_hash,
    COALESCE(s.snapshot_items,a.recorded_items,0) AS recorded_items,
    COALESCE(s.recorded_attempts,a.recorded_attempts,0) AS recorded_attempts,
    COALESCE(s.recorded_successes,a.recorded_successes,0) AS recorded_successes,
    CASE WHEN c.source IN ('publicaciones','samai_estados') THEN COALESCE(s.complete_with_evidence,0) ELSE NULL END AS complete_with_evidence,
    COALESCE(s.failed,a.failed,0) AS failed,COALESCE(s.pending,a.pending,0) AS pending
  FROM days d CROSS JOIN circuits c
  LEFT JOIN state_stats s ON s.run_date=d.run_date AND s.source=c.source
  LEFT JOIN act_stats a ON a.run_date=d.run_date AND a.source=c.source
)
SELECT *,CASE WHEN denominator>0 AND manifest_issue IS NULL
  THEN round(100.0*complete_with_evidence/denominator,2) ELSE NULL END AS application_evidence_percent,
  COALESCE(denominator>0 AND manifest_issue IS NULL AND complete_with_evidence=denominator,false) AS all_manifest_items_complete,
  false AS independently_reconciled_with_origin_receipts
FROM assembled ORDER BY run_date,source;
