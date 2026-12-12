WITH scope AS (
  SELECT DISTINCT w.id,w.organization_id,
    left(encode(sha256(convert_to('v1/'||regexp_replace(w.radicado,'[^0-9]','','g'),'UTF8')),'hex'),24) k,
    left(encode(sha256(convert_to(w.id::text,'UTF8')),'hex'),16) wi,
    (w.workflow_type='TUTELA') AS tutela,
    e.provider_key AS provider,
    CASE e.provider_key WHEN 'cpnu' THEN 'c' WHEN 'samai' THEN 's'
      WHEN 'publicaciones' THEN 'p' WHEN 'samai_estados' THEN 'e' END AS p
  FROM public.work_items w
  JOIN public.work_item_provider_enrollment e ON e.work_item_id=w.id AND e.organization_id=w.organization_id
  WHERE w.organization_id='__ORG__'::uuid AND w.lifecycle_state='ACTIVE' AND w.deleted_at IS NULL
    AND (w.stage IS NULL OR w.stage::text NOT IN
      ('ARCHIVADO','FINALIZADO','EJECUTORIADO','PRECLUIDO_ARCHIVADO','FINALIZADO_ABSUELTO','FINALIZADO_CONDENADO'))
    AND w.scraping_enabled AND w.monitoring_enabled AND regexp_replace(w.radicado,'[^0-9]','','g') ~ '^[0-9]{23}$'
    AND (w.workflow_type::text='TUTELA'
      OR (w.workflow_type::text='CPACA' AND e.provider_key IN ('samai','samai_estados'))
      OR (w.workflow_type::text IN ('CGP','EJECUTIVO','LABORAL','PENAL_906')
          AND e.provider_key IN ('cpnu','publicaciones')))
    AND e.enabled AND ((e.scope='ACTS' AND e.provider_key IN ('cpnu','samai'))
      OR (e.scope='PUBS' AND e.provider_key IN ('publicaciones','samai_estados')))
), facts AS (
  SELECT s.wi,s.k,s.p,
    CASE WHEN lower(a.source)=s.provider THEN
      coalesce(nullif(btrim(a.raw_data->>'origen_indice'),''),nullif(btrim(a.raw_data->>'indice'),''),
        nullif(btrim(a.raw_data->>'consActuacion'),''),nullif(btrim(a.raw_data->>'idRegActuacion'),'')) END AS native,
    coalesce(a.raw_data->>'_idProceso',a.raw_data->>'idProceso') AS process_id,
    left(a.act_date::text,10) as d1,left(a.fecha_registro_source::text,10) as d2,
    (lower(a.source) IS DISTINCT FROM s.provider) AS indirect
  FROM scope s JOIN public.work_item_acts a ON a.work_item_id=s.id AND a.organization_id=s.organization_id
   AND a.is_archived IS NOT TRUE
   AND (lower(a.source)=s.provider OR to_jsonb(a.sources) ? s.provider)
  WHERE s.p IN ('s','c')
  UNION ALL
  SELECT s.wi,s.k,s.p,
    CASE WHEN lower(b.source) IS DISTINCT FROM s.provider THEN NULL
      WHEN s.p='p' THEN coalesce(nullif(b.raw_data->>'article_id',''),
        nullif(b.raw_data#>>'{estado,article_id}',''),nullif(b.raw_data#>>'{raw_data,estado,article_id}',''),
        CASE WHEN (b.raw_data->>'key') ~ '^(estado|individual):[0-9]+:' THEN split_part(b.raw_data->>'key',':',2) END)
      ELSE substring(coalesce(b.raw_data->>'source_act_id',b.raw_data#>>'{raw_data,source_act_id}',
         b.raw_data->>'key',b.raw_data->>'asset_id') from '^samai_estados_actuaciones:([0-9]+)$') END,
    NULL,
    CASE WHEN s.p='p' THEN left(b.published_at::text,10) ELSE left(b.fecha_providencia::text,10) END,
    CASE WHEN s.p='e' THEN left(b.fecha_fijacion::text,10) END,
    (lower(b.source) IS DISTINCT FROM s.provider)
  FROM scope s JOIN public.work_item_publicaciones b ON b.work_item_id=s.id AND b.organization_id=s.organization_id
   AND b.is_archived IS NOT TRUE
   AND (lower(b.source)=s.provider OR to_jsonb(b.sources) ? s.provider)
  WHERE s.p IN ('p','e')
), normalized AS (
  SELECT *, CASE WHEN btrim(native) ~ '^[0-9]+$'
   AND (p<>'c' OR process_id ~ '^[1-9][0-9]*$')
   THEN (CASE WHEN p='c' THEN process_id||'/' ELSE '' END)||nullif(ltrim(btrim(native),'0'),'') END AS ident
  FROM facts
), grouped AS (
  SELECT wi,k,p,count(*) AS raw_n,count(DISTINCT ident) AS ids,
    count(*) FILTER(WHERE ident IS NULL) AS unknown,
    count(*) FILTER(WHERE d1 IS NULL OR (p IN ('c','s') AND d2 IS NULL)) AS missing_date,
    count(*) FILTER(WHERE indirect) AS shared,
    count(ident)-count(DISTINCT ident) AS repeated,
    count(DISTINCT (ident,d1,d2)) FILTER(WHERE ident IS NOT NULL)-count(DISTINCT ident) AS conflicts,
    encode(sha256(convert_to(string_agg(DISTINCT ident COLLATE "C",',' ORDER BY ident COLLATE "C"),'UTF8')),'hex') AS ih,
    encode(sha256(convert_to(string_agg(DISTINCT (ident||'/'||coalesce(d1,'-')||'/'||coalesce(d2,'-')) COLLATE "C",','
       ORDER BY (ident||'/'||coalesce(d1,'-')||'/'||coalesce(d2,'-')) COLLATE "C"),'UTF8')),'hex') AS dh
  FROM normalized GROUP BY wi,k,p
)
SELECT count(*) OVER () AS scope_total,s.k,s.wi,s.p,s.tutela,coalesce(g.raw_n,0) AS raw_n,coalesce(g.ids,0) AS ids,
  coalesce(g.unknown,0) AS unknown,coalesce(g.missing_date,0) AS missing_date,coalesce(g.shared,0) AS shared,
  coalesce(g.repeated,0) AS repeated,coalesce(g.conflicts,0) AS conflicts,g.ih,g.dh
FROM scope s LEFT JOIN grouped g USING (wi,k,p)
ORDER BY s.p,s.k,s.wi;
