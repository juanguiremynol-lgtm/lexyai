-- Supply the owning organization UUID in __ORG__ before executing. DML only.
SELECT cron.schedule('vigilancia-entrega-actuaciones-v1','4-59/5 12-15 * * *',$work$-- For the bounded post-dispatch recovery window, after deploying daily-retry-delta-20261212.
-- The authoritative daily lease, success and attempt counter stay with the Edge function.
WITH
clock AS MATERIALIZED (
  SELECT now() AS ts, (now() AT TIME ZONE 'America/Bogota')::date AS day
),
due AS MATERIALIZED (
  SELECT c.* FROM clock c WHERE EXISTS (
    SELECT 1 FROM public.daily_source_attempts a
    WHERE a.run_date=c.day AND a.status='PENDING' AND a.error_code IN
      ('NETWORK_ERROR','SOURCE_INCOMPLETE','DELTA_SOURCE_INCOMPLETE','DELTA_CONFIRMATION_PENDING','PENDING_UPSTREAM')
      AND a.attempts IN (1,2) AND a.next_attempt_at<=c.ts AND a.updated_at<=c.ts-interval '3 minutes'
  )
),
eligible AS MATERIALIZED (
  SELECT a.run_date, a.organization_id, a.work_item_id, a.source, a.attempts, a.updated_at, a.error_code,
    c.ts, l.chain_id, l.metadata#>>'{source_manifest,sha256}' AS manifest_sha256,
    concat_ws(':','stored_retry_20261211',a.run_date::text,a.work_item_id::text,a.attempts::text) AS prefix
  FROM due c JOIN public.daily_source_attempts a ON a.run_date=c.day
  JOIN public.work_items w ON w.id=a.work_item_id AND w.organization_id=a.organization_id
  JOIN public.auto_sync_daily_ledger l ON l.run_date=a.run_date AND l.organization_id=a.organization_id
    AND l.is_continuation IS FALSE
  LEFT JOIN public.daily_update_cycles u ON u.work_item_id=a.work_item_id AND u.run_date=a.run_date
  LEFT JOIN public.cron_state d ON d.key=concat_ws(':','delta_verified_v1',a.work_item_id::text,a.source)
  WHERE a.organization_id='__ORG__'::uuid AND a.status='PENDING' AND a.attempts IN (1,2)
    AND (a.error_code='NETWORK_ERROR' OR (
      a.source IN ('cpnu','samai')
      AND d.value @> jsonb_build_object('organization_id',w.organization_id,'radicado',w.radicado,'source',a.source)
      AND (d.value @> '{"verified":true}'::jsonb OR d.value @> '{"verified":false,"mode":"pending_history"}'::jsonb)
      AND jsonb_typeof(d.value->'revision')='string' AND d.value->>'revision' ~ '^(0|[1-9][0-9]{0,18})$'
      AND jsonb_typeof(d.value->'signature')='string' AND d.value->>'signature'<>''
      AND a.result @> jsonb_build_object('work_item_id',a.work_item_id,'provider_used',a.source,'ok',false,
        'partial',true,'source_complete',false,'source_query_attempted',false)
      AND coalesce(a.result->>'error_code',a.result->>'error','')=''
      AND coalesce(a.result->'errors','[]'::jsonb)='[]'::jsonb
      AND ((a.result @> '{"inserted_count":0,"skipped_count":0}'::jsonb AND (
        (a.error_code IN ('SOURCE_INCOMPLETE','DELTA_SOURCE_INCOMPLETE') AND a.result->>'code'='DELTA_SOURCE_INCOMPLETE')
        OR (a.error_code='DELTA_CONFIRMATION_PENDING' AND a.result->>'code'=a.error_code)))
        OR (a.error_code='PENDING_UPSTREAM' AND a.result->>'code'='DELTA_MORE_CHANGES'
          AND a.result->>'result_code'='PENDING_UPSTREAM' AND d.value @> '{"verified":true}'::jsonb
          AND d.value->'revision'=a.result->'delta_revision' AND d.value->>'revision'<>'0'
          AND d.value->'run'=a.result->'source_run_id' AND d.value->>'observed'=a.result->>'source_observed_at'
          AND a.result->>'changed_rows' ~ '^[1-9][0-9]*$'
          AND (NOT (a.result ? 'delta_page_persisted') OR a.result->'delta_page_persisted'='true'::jsonb)))
    ))
    AND a.next_attempt_at<=c.ts AND a.updated_at<=c.ts-interval '3 minutes'
    AND a.lease_expires_at IS NULL
    AND w.deleted_at IS NULL AND w.lifecycle_state='ACTIVE' AND w.monitoring_enabled AND w.scraping_enabled
    AND (w.stage IS NULL OR w.stage::text NOT IN
      ('ARCHIVADO','FINALIZADO','EJECUTORIADO','PRECLUIDO_ARCHIVADO','FINALIZADO_ABSUELTO','FINALIZADO_CONDENADO'))
    AND w.workflow_type::text IN ('CGP','LABORAL','PENAL_906','EJECUTIVO','CPACA','TUTELA')
    AND regexp_replace(w.radicado,'[^0-9]','','g') ~ '^[0-9]{23}$'
    AND a.source=CASE w.workflow_type::text WHEN 'CPACA' THEN 'samai' WHEN 'TUTELA' THEN 'tutelas' ELSE 'cpnu' END
    AND l.metadata#>>'{source_manifest,organization_id}'=a.organization_id::text
    AND l.metadata#>>'{source_manifest,run_date}'=a.run_date::text
    AND l.metadata#>>'{source_manifest,chain_id}'=l.chain_id::text
    AND l.metadata#>>'{source_manifest,channel}'='acts'
    AND l.metadata#>>'{source_manifest,sha256}' ~ '^[0-9a-f]{64}$'
    AND EXISTS (
      SELECT 1 FROM public.work_item_provider_enrollment e
      WHERE e.work_item_id=w.id AND e.organization_id=w.organization_id AND e.scope='ACTS' AND e.enabled
        AND e.provider_key=CASE WHEN a.source='samai' THEN 'samai' ELSE 'cpnu' END
        AND l.metadata#>'{source_manifest,entries}' @> jsonb_build_array(jsonb_build_object(
          'work_item_id',w.id,'radicado',regexp_replace(w.radicado,'[^0-9]','','g'),
          'workflow_type',w.workflow_type,'source',e.provider_key,'circuit',a.source,
          'required',true,'enrollment','enabled'))
    )
    AND (u.work_item_id IS NULL OR (u.organization_id=w.organization_id AND u.owner_id=w.owner_id))
    AND (u.channels->'acts' IS NULL OR u.channels#>>'{acts,status}' IN ('PARTIAL','FAILED')
      OR (a.error_code<>'NETWORK_ERROR' AND u.channels#>>'{acts,status}'='PENDING_UPSTREAM'))
    AND NOT EXISTS (
      SELECT 1 FROM (VALUES(a.result,true),(u.channels->'acts',false)) o(v,attempt_result)
      WHERE coalesce(v->>'commit_uncertain','false')<>'false'
        OR coalesce(v->>'persistence_uncertain','false')<>'false'
        OR (coalesce(v->>'persistencia_completa','true')<>'true' AND NOT
            (attempt_result AND a.error_code='PENDING_UPSTREAM' AND v->>'code'='DELTA_MORE_CHANGES'
              AND v->'persistencia_completa'='false'::jsonb))
        OR coalesce(v->'persistence_unknown','[]'::jsonb)<>'[]'::jsonb
        OR concat_ws(' ',v->>'error_code',v->>'code') ~* 'COMMIT|PERSIST|UNCERTAIN|UNKNOWN'
    )
    AND NOT EXISTS (SELECT 1 FROM public.sync_retry_queue q WHERE q.work_item_id=w.id AND q.kind='ACT_SCRAPE_RETRY')
    AND NOT EXISTS (SELECT 1 FROM public.cron_state s
      WHERE s.key='samai_replay_active:'||w.id::text||':'||a.run_date::text)
    AND NOT EXISTS (SELECT 1 FROM public.auto_sync_daily_ledger r
      WHERE r.organization_id=w.organization_id AND r.run_date=c.day AND r.status='RUNNING'
        AND coalesce(r.last_heartbeat_at,r.started_at)>c.ts-interval '3 minutes')
),
candidates AS MATERIALIZED (
  SELECT e.*, CASE WHEN sent.key IS NULL THEN 1 ELSE 2 END AS delivery
  FROM eligible e
  LEFT JOIN public.cron_state sent ON sent.key=e.prefix||':1'
  LEFT JOIN public.cron_state receipt ON receipt.key=e.prefix||':1:net'
  WHERE NOT EXISTS (SELECT 1 FROM public.cron_state done WHERE done.key=e.prefix||':2')
    AND (sent.key IS NULL OR (
      sent.updated_at<e.ts-interval '6 minutes' AND receipt.value->>'request_id' IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM net.http_request_queue q WHERE q.id=(receipt.value->>'request_id')::bigint)
      AND NOT EXISTS (SELECT 1 FROM net._http_response r WHERE r.id=(receipt.value->>'request_id')::bigint
        AND r.status_code BETWEEN 200 AND 499 AND r.status_code NOT IN (408,429))
    ))
),
-- DISPATCH
credentials AS MATERIALIZED (
  SELECT max(decrypted_secret) FILTER (WHERE name='SUPABASE_URL') AS base,
    max(decrypted_secret) FILTER (WHERE name='CRON_SERVICE_KEY') AS secret
  FROM vault.decrypted_secrets
  WHERE EXISTS (SELECT 1 FROM candidates) AND name IN ('SUPABASE_URL','CRON_SERVICE_KEY')
  HAVING count(*)=2 AND count(DISTINCT name)=2
),
locked AS MATERIALIZED (
  SELECT c.* FROM candidates c
  JOIN public.daily_source_attempts a ON (a.run_date,a.work_item_id,a.source,a.attempts,a.updated_at)=
    (c.run_date,c.work_item_id,c.source,c.attempts,c.updated_at)
  WHERE a.status='PENDING' AND a.error_code=c.error_code
    AND EXISTS (SELECT 1 FROM credentials WHERE base ~ '^https://[A-Za-z0-9.-]+/?$' AND length(secret)>0)
  ORDER BY c.delivery,c.updated_at,c.work_item_id
  LIMIT 2 FOR UPDATE OF a SKIP LOCKED
),
reserved AS (
  INSERT INTO public.cron_state(key,value,updated_at)
  SELECT prefix||':'||delivery::text,
    jsonb_build_object('nonce',gen_random_uuid(),'org',organization_id,'source',source,
      'chain_id',chain_id,'manifest_sha256',manifest_sha256,'attempt',attempts,
      'work_item_id',work_item_id,'run_date',run_date,'delivery',delivery),ts
  FROM locked ON CONFLICT(key) DO NOTHING RETURNING key,value,updated_at
),
submitted AS MATERIALIZED (
  SELECT r.key,r.updated_at,r.value->>'source' AS source,
    net.http_post(url:=rtrim(v.base,'/')||'/functions/v1/scheduled-daily-sync',
      headers:=jsonb_build_object('Content-Type','application/json','x-cron-key',v.secret),
      body:=jsonb_build_object('work_item_id',r.value->'work_item_id','org_id',r.value->'org',
        'trigger_source','STORED_RETRY','_stored_retry_day',r.value->'run_date',
        '_stored_retry_nonce',r.value->'nonce','_stored_retry_attempt',r.value->'attempt',
        '_stored_retry_delivery',r.value->'delivery'),
      timeout_milliseconds:=135000) AS request_id
  FROM reserved r CROSS JOIN credentials v
),
recorded AS (
  INSERT INTO public.cron_state(key,value,updated_at)
  SELECT key||':net',jsonb_build_object('request_id',request_id,'source',source),updated_at
  FROM submitted RETURNING value
)
SELECT (SELECT count(*) FROM candidates) AS eligible, count(*) AS submitted,
  coalesce(jsonb_agg(value),'[]'::jsonb) AS receipts FROM recorded;$work$) AS job_id WHERE NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname='vigilancia-entrega-actuaciones-v1') AND EXISTS(SELECT 1 FROM public.work_items WHERE organization_id='__ORG__'::uuid AND lifecycle_state='ACTIVE' AND monitoring_enabled AND scraping_enabled);
