-- Supply the owning organization UUID in __ORG__ before executing. DML only.
SELECT cron.schedule('vigilancia-entrega-samai-v1','5-59/5 12-15 * * *',$work$WITH scope AS MATERIALIZED (
  SELECT w.id,w.owner_id,w.organization_id,w.radicado,w.workflow_type,
    (now() AT TIME ZONE 'America/Bogota')::date AS today
  FROM public.work_items w
  WHERE w.organization_id='__ORG__'::uuid AND w.lifecycle_state='ACTIVE'
    AND w.deleted_at IS NULL AND w.monitoring_enabled AND w.scraping_enabled
    AND w.radicado ~ '^[0-9]{23}$'
    AND w.workflow_type IN ('CGP','CPACA','TUTELA','LABORAL','PENAL_906','EJECUTIVO')
    AND coalesce(w.stage::text,'') NOT IN ('ARCHIVADO','FINALIZADO','EJECUTORIADO','PRECLUIDO_ARCHIVADO','FINALIZADO_ABSUELTO','FINALIZADO_CONDENADO')
),
manifests AS MATERIALIZED (
  SELECT w.id,w.organization_id,w.today,m.value AS v, c.run_date AS day, m.key,
    m.value->>'run' AS run, (m.value->>'prepared_at')::timestamptz AS prepared
  FROM scope w JOIN public.work_item_provider_enrollment e
    ON e.work_item_id=w.id AND e.organization_id=w.organization_id AND e.enabled AND e.scope='ACTS' AND e.provider_key='samai'
  JOIN public.daily_update_cycles c ON c.work_item_id=w.id AND c.organization_id=w.organization_id AND c.owner_id=w.owner_id
  JOIN public.cron_state m ON m.key='samai_replay_active:'||w.id::text||':'||c.run_date::text
  JOIN public.daily_source_attempts a ON a.work_item_id=w.id AND a.organization_id=w.organization_id AND a.run_date=c.run_date AND a.source='samai'
  WHERE w.workflow_type='CPACA' AND c.run_date<=w.today
    AND m.value->>'organization'=w.organization_id::text AND m.value->>'radicado'=w.radicado
    AND m.value->>'cycle_token'=c.channels#>>'{acts,token}' AND m.value->>'source_complete'='true'
    AND m.value->>'snapshot_id' ~ '^[a-f0-9]{64}$' AND nullif(m.value->>'source_run_id','') IS NOT NULL
    AND c.channels#>>'{acts,status}' IN ('FAILED','PARTIAL','PENDING_UPSTREAM','DONE')
    AND m.value->'finalization' IS NULL AND a.status NOT IN ('CLAIMED','SUCCESS')
    AND coalesce(a.error_code,'') !~* 'UNCERTAIN|COMMIT|PERSISTENCE|POST_INGEST'
    AND NOT EXISTS (SELECT 1 FROM public.sync_retry_queue q WHERE q.work_item_id=w.id AND q.kind='ACT_SCRAPE_RETRY'
      AND (q.lease_token IS NOT NULL OR q.next_run_at BETWEEN now()-interval '10 minutes' AND now()+interval '3 minutes'))
    AND NOT EXISTS (SELECT 1 FROM public.daily_source_attempts b WHERE b.work_item_id=w.id AND b.run_date=w.today AND b.status='CLAIMED')
    AND NOT EXISTS (SELECT 1 FROM public.cron_state newer WHERE newer.key LIKE 'samai_replay_active:'||w.id::text||':%'
      AND newer.key>m.key AND newer.value->>'organization'=w.organization_id::text
      AND newer.value->>'radicado'=w.radicado AND newer.value->>'source_complete'='true'
      AND newer.value->'finalization'->'result' IS NOT NULL
      AND NOT EXISTS (SELECT elem->>'source_act_id' FROM jsonb_array_elements(m.value->'inventory') elem
                      EXCEPT SELECT elem->>'source_act_id' FROM jsonb_array_elements(newer.value->'inventory') elem))
),
-- Historical delivery is independent of the daily attempt. A network
-- reservation alone never proves completion of its page. A new daily run
-- can proceed even if an older run still needs its own recovery.
reservations AS MATERIALIZED (
  SELECT split_part(s.key,':',3) AS wi,split_part(s.key,':',4) AS run,
    split_part(s.key,':',5) AS page,s.updated_at,
    queued.id IS NOT NULL AS in_queue,
    (h.status_code BETWEEN 200 AND 299 AND h.timed_out IS NOT TRUE
      AND nullif(h.error_msg,'') IS NULL) IS TRUE AS delivered,
    (p.value->>'run'=split_part(s.key,':',4) AND p.value->>'page'=split_part(s.key,':',5)
      AND p.value->>'state'='done' AND p.value#>'{receipt,verified}'='true'::jsonb
      AND p.value->>'organization'=s.value->>'org'
      AND CASE split_part(s.key,':',2) WHEN 'apply' THEN p.value#>'{receipt,ok}'='true'::jsonb
        WHEN 'recover' THEN p.value#>'{receipt,error_count}'='0'::jsonb ELSE false END
    ) IS TRUE AS verified
  FROM public.cron_state s
  LEFT JOIN public.cron_state n ON n.key=s.key||':net'
  LEFT JOIN net.http_request_queue queued ON queued.id=(n.value->>'request_id')::bigint
  LEFT JOIN net._http_response h ON h.id=(n.value->>'request_id')::bigint
  LEFT JOIN public.cron_state p ON p.key=(
    CASE split_part(s.key,':',2) WHEN 'apply' THEN 'samai_replay:' ELSE 'samai_delivery:' END
    ||split_part(s.key,':',3)||':'||split_part(s.key,':',4)||':'||split_part(s.key,':',5))
  WHERE s.key LIKE 'samai_work_v1:%' AND s.key NOT LIKE '%:net' AND s.value->>'org'='__ORG__'
),
parts AS MATERIALIZED (
  SELECT m.*,i.n AS page,p.value->>'state' AS state,
     CASE WHEN day=today THEN 'apply' ELSE 'recover' END AS action
  FROM manifests m CROSS JOIN LATERAL generate_series(0,(m.v->>'pages')::int-1) AS i(n)
  JOIN public.cron_state p ON p.key='samai_replay:'||m.id::text||':'||m.run||':'||i.n::text
  WHERE p.value->>'state'='ready' AND p.value->>'snapshot_id'=m.v->>'snapshot_id'
    AND p.value->>'cycle_token'=m.v->>'cycle_token' AND p.value->>'run'=m.run
    AND NOT EXISTS (SELECT 1 FROM public.cron_state d WHERE d.key='samai_delivery:'||m.id::text||':'||m.run||':'||i.n::text)
    AND NOT EXISTS (
      SELECT 1 FROM reservations r WHERE r.wi=m.id::text AND (
        r.updated_at>now()-interval '3 minutes' OR r.in_queue
        OR ((r.updated_at AT TIME ZONE 'America/Bogota')::date=m.today AND (NOT r.delivered OR NOT r.verified))
        OR (r.run=m.run AND r.page<>i.n::text AND NOT r.verified)
      ))
    AND (m.day<m.today OR (m.prepared<now()-interval '3 minutes' AND NOT EXISTS(
      SELECT 1 FROM public.cron_state prev WHERE prev.key LIKE 'samai_replay:'||m.id::text||':'||m.run||':%'
       AND (prev.value->>'page')::int<i.n AND prev.value->>'state'<>'done')))
),
candidates AS MATERIALIZED (
 SELECT id,organization_id,'samai_'||action AS channel,
   concat_ws(':','samai_work_v1',action,id::text,run,page::text) AS handle,
   'sync-by-work-item' AS fn,
   jsonb_build_object('work_item_id',id,'_scheduled',true,'allow_buscar',false,'_stored_acts_only',true,
     '_samai_stored_batch',jsonb_build_object('mode',action,'page',page,'run',run,'observed_day',day::text)) AS payload,
   CASE WHEN day=today THEN 0 ELSE 1000-page END AS priority,
   prepared AS observed
 FROM parts
),
ranked AS MATERIALIZED (
  SELECT c.*,row_number() OVER(PARTITION BY c.id ORDER BY priority,observed,handle) AS pos
  FROM candidates c WHERE NOT EXISTS(SELECT 1 FROM public.cron_state s WHERE s.key=c.handle)
),
picked AS MATERIALIZED (
  SELECT r.* FROM ranked r JOIN public.work_items w ON w.id=r.id AND w.organization_id=r.organization_id
  WHERE r.pos=1 ORDER BY r.priority,r.observed,r.id LIMIT 2 FOR UPDATE OF w SKIP LOCKED
),
credentials AS MATERIALIZED (
  SELECT max(decrypted_secret) FILTER (WHERE name='SUPABASE_URL') AS base,
    max(decrypted_secret) FILTER (WHERE name='CRON_SERVICE_KEY') AS secret
  FROM vault.decrypted_secrets
  WHERE EXISTS (SELECT 1 FROM picked) AND name IN ('SUPABASE_URL','CRON_SERVICE_KEY')
  HAVING count(*)=2 AND count(DISTINCT name)=2
),
reserved AS (
  INSERT INTO public.cron_state(key,value,updated_at)
  SELECT handle,jsonb_build_object('channel',channel,'work_item_id',id,'org',organization_id,'observation',observed),now()
  FROM picked WHERE EXISTS (SELECT 1 FROM credentials WHERE base ~ '^https://[A-Za-z0-9.-]+/?$' AND length(secret)>0)
  ON CONFLICT(key) DO NOTHING RETURNING key
),
posted AS MATERIALIZED (
  SELECT p.handle,p.channel,net.http_post(
    url:=rtrim(v.base,'/')||'/functions/v1/'||p.fn,
    headers:=jsonb_build_object('Content-Type','application/json','x-cron-key',v.secret),
    body:=p.payload,timeout_milliseconds:=135000) request_id
  FROM reserved r JOIN picked p ON p.handle=r.key CROSS JOIN credentials v
),
recorded AS (
  INSERT INTO public.cron_state(key,value,updated_at)
  SELECT handle||':net',jsonb_build_object('request_id',request_id,'source',channel),now()
  FROM posted RETURNING value
)
SELECT (SELECT count(*) FROM ranked) AS eligible,count(*) AS submitted,
  coalesce(jsonb_agg(value),'[]'::jsonb) AS receipts FROM recorded;$work$) AS job_id WHERE NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname='vigilancia-entrega-samai-v1') AND EXISTS(SELECT 1 FROM public.work_items WHERE organization_id='__ORG__'::uuid AND lifecycle_state='ACTIVE' AND monitoring_enabled AND scraping_enabled);
