-- Supply the owning organization UUID in __ORG__ before executing. DML only.
SELECT cron.schedule('vigilancia-entrega-estados-v1','8-59/5 12-16 * * *',$work$WITH scope AS MATERIALIZED (
  SELECT w.id,w.owner_id,w.organization_id,w.radicado,w.workflow_type,
    (now() AT TIME ZONE 'America/Bogota')::date AS today
  FROM public.work_items w
  WHERE w.organization_id='__ORG__'::uuid AND w.lifecycle_state='ACTIVE'
    AND w.deleted_at IS NULL AND w.monitoring_enabled AND w.scraping_enabled
    AND w.radicado ~ '^[0-9]{23}$'
    AND w.workflow_type IN ('CGP','CPACA','TUTELA','LABORAL','PENAL_906','EJECUTIVO')
    AND coalesce(w.stage::text,'') NOT IN ('ARCHIVADO','FINALIZADO','EJECUTORIADO','PRECLUIDO_ARCHIVADO','FINALIZADO_ABSUELTO','FINALIZADO_CONDENADO')
),
candidates AS MATERIALIZED (
  SELECT w.id,w.organization_id,e.provider_key AS channel,
    concat_ws(':','judicial_read_v1',w.today::text,e.provider_key,w.id::text) AS handle,
    'sync-publicaciones-by-work-item' AS fn,
    jsonb_build_object('work_item_id',w.id,'_scheduled',true) ||
    CASE WHEN e.provider_key='publicaciones' THEN jsonb_build_object('_pp_reconcile_day',w.today::text,'_pp_changes',true)
        ELSE jsonb_build_object('_samai_stored_only',true) END AS payload,
    CASE WHEN e.provider_key='publicaciones' THEN 0 ELSE 1 END AS priority,
    coalesce(r.finished_at,r.claimed_at,c.updated_at) AS observed
  FROM scope w JOIN public.work_item_provider_enrollment e
    ON e.work_item_id=w.id AND e.organization_id=w.organization_id AND e.enabled AND e.scope='PUBS'
  JOIN public.daily_update_cycles c ON c.work_item_id=w.id AND c.organization_id=w.organization_id
    AND c.owner_id=w.owner_id AND c.run_date=w.today
  JOIN public.estados_monitor_runs m ON m.channel=e.provider_key AND m.run_date=w.today
  JOIN public.estados_monitor_run_items r ON r.run_id=m.id AND r.work_item_id=w.id
  WHERE ((e.provider_key='publicaciones' AND w.workflow_type<>'CPACA') OR
    (e.provider_key='samai_estados' AND w.workflow_type IN ('TUTELA','CPACA')))
    AND c.channels#>>'{pubs,status}' IN ('FAILED','PARTIAL','PENDING_UPSTREAM','DONE')
    AND r.status IN ('FAILED','PENDING') AND (r.lease_token IS NULL OR r.finished_at IS NOT NULL)
    AND coalesce(r.finished_at,r.claimed_at,c.updated_at)<now()-interval '15 minutes'
    AND coalesce(r.error_code,'') !~* 'PERSISTENCE_UNKNOWN|COMMIT|UNCERTAIN|PERSISTENCE_FAILED'
    AND coalesce(c.channels#>>'{pubs,error_code}','') !~* 'PERSISTENCE_UNKNOWN|COMMIT|UNCERTAIN|PERSISTENCE_FAILED'
    AND NOT EXISTS (SELECT 1 FROM public.sync_retry_queue q WHERE q.work_item_id=w.id AND q.kind='PUB_RETRY'
      AND (q.lease_token IS NOT NULL OR q.next_run_at BETWEEN now()-interval '10 minutes' AND now()+interval '3 minutes'))
    AND NOT EXISTS (SELECT 1 FROM public.cron_state cr WHERE cr.key='pub_rescrape:'||w.id::text
      AND nullif(cr.value->>'backend_run_id','') IS NOT NULL AND coalesce(cr.value->>'followup_closed','false')<>'true')
    AND NOT EXISTS (
      SELECT 1 FROM public.cron_state pe
      LEFT JOIN public.cron_state n ON n.key=pe.key||':net'
      LEFT JOIN net.http_request_queue queued ON queued.id=(n.value->>'request_id')::bigint
      WHERE pe.key LIKE 'judicial_read_v1:'||w.today::text||':%:'||w.id::text
        AND (pe.updated_at>now()-interval '3 minutes' OR queued.id IS NOT NULL))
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
  coalesce(jsonb_agg(value),'[]'::jsonb) AS receipts FROM recorded;$work$) AS job_id WHERE NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname='vigilancia-entrega-estados-v1') AND EXISTS(SELECT 1 FROM public.work_items WHERE organization_id='__ORG__'::uuid AND lifecycle_state='ACTIVE' AND monitoring_enabled AND scraping_enabled);
