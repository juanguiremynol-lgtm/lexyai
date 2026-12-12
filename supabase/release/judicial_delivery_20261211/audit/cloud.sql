WITH wanted AS (
  SELECT DISTINCT left(pair,24) AS k,right(pair,1) AS p
  FROM unnest(ARRAY[/*APP_PAIRS*/'']::text[]) AS q(pair)
  WHERE pair ~ '^[0-9a-f]{24}[cspe]$'
), targets AS (
  SELECT 'c' AS p,numero_radicacion AS r,0::bigint AS wid FROM public.cpnu_snapshots
  UNION ALL SELECT 's',radicado,id FROM public.samai_work_items
  UNION ALL SELECT 'e',radicado,id FROM public.samai_estados_work_items
  UNION ALL SELECT 'p',radicado,id FROM public.pp_work_items
), scope AS (
  SELECT w.k,w.p,t.r,t.wid
  FROM wanted w LEFT JOIN targets t ON t.p=w.p
    AND left(encode(sha256(convert_to('v1/'||t.r,'UTF8')),'hex'),24)=w.k
), facts AS (
  SELECT t.k,t.p,
    coalesce(nullif(ltrim(btrim(row->>'consActuacion'),'0'),''),btrim(row->>'idRegActuacion')) AS native,
    coalesce(row->>'_idProceso',row->>'idProceso') AS process_id,
    left(coalesce(row->>'fechaActuacion',row->>'fecha_actuacion'),10) AS d1,
    left(coalesce(row->>'fechaRegistro',row->>'fecha_registro'),10) AS d2,
    false AS withheld
  FROM scope t JOIN public.cpnu_snapshots snap ON t.p='c' AND snap.numero_radicacion=t.r
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(snap.snapshot::jsonb->'actuacionesTotal')='array'
    THEN snap.snapshot::jsonb->'actuacionesTotal' ELSE '[]'::jsonb END) AS a(row)
  WHERE coalesce(snap.snapshot::jsonb->>'restringido','false') <> 'true'
    AND coalesce(snap.snapshot::jsonb->>'contractStatus','') <> 'RESTRICTED_BY_PROVIDER'
  UNION ALL
  SELECT t.k,t.p,a.indice::text,NULL,left(a.fecha_actuacion::text,10),left(a.fecha_registro::text,10),false
  FROM scope t JOIN public.samai_actuaciones a ON t.p='s' AND a.work_item_id=t.wid
  UNION ALL
  SELECT t.k,t.p,a.id::text,NULL,left(a.fecha_actuacion::text,10),
    CASE WHEN f.id IS NOT NULL THEN left(a.fecha_estado::text,10) END,false
  FROM scope t JOIN public.samai_estados_actuaciones a ON t.p='e' AND a.work_item_id=t.wid
  LEFT JOIN public.samai_estados_fijaciones f ON f.id=a.fecha_estado_fijacion_id
  UNION ALL
  SELECT t.k,t.p,CASE WHEN a.documento_atribucion#>>'{identidad_planilla,seleccion}'='ROLLING_ARCHIVE_CASE_PACKET'
    THEN a.documento_atribucion#>>'{identidad_planilla,article_id}' ELSE e.article_id::text END,NULL,
    CASE WHEN d.v ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN left(d.v,10)
         WHEN d.v ~ '^[0-9]{2}/[0-9]{2}/[0-9]{4}$' THEN right(d.v,4)||'-'||substr(d.v,4,2)||'-'||left(d.v,2) END,NULL,
    coalesce(a.documento_atribucion->>'asociacion_no_acreditada','false') NOT IN ('false','')
  FROM scope t JOIN public.pp_actuaciones a ON t.p='p' AND a.work_item_id=t.wid
  LEFT JOIN public.pp_estados e ON e.id=a.estado_id
  CROSS JOIN LATERAL (SELECT a.documento_atribucion->>'fecha_publicacion_portal' AS v) d
), normalized AS (
  SELECT *, CASE WHEN btrim(native) ~ '^[0-9]+$'
   AND (p<>'c' OR process_id ~ '^[1-9][0-9]*$')
   THEN (CASE WHEN p='c' THEN process_id||'/' ELSE '' END)||nullif(ltrim(btrim(native),'0'),'') END AS ident
  FROM facts WHERE NOT withheld
), grouped AS (
  SELECT k,p,count(*) AS raw_n,count(DISTINCT ident) AS ids,
    count(*) FILTER(WHERE ident IS NULL) AS unknown,
    count(*) FILTER(WHERE d1 IS NULL OR (p IN ('c','s') AND d2 IS NULL)) AS missing_date,
    count(ident)-count(DISTINCT ident) AS repeated,
    count(DISTINCT (ident,d1,d2)) FILTER(WHERE ident IS NOT NULL)-count(DISTINCT ident) AS conflicts,
    encode(sha256(convert_to(string_agg(DISTINCT ident COLLATE "C",',' ORDER BY ident COLLATE "C"),'UTF8')),'hex') AS ih,
    encode(sha256(convert_to(string_agg(DISTINCT (ident||'/'||coalesce(d1,'-')||'/'||coalesce(d2,'-')) COLLATE "C",','
       ORDER BY (ident||'/'||coalesce(d1,'-')||'/'||coalesce(d2,'-')) COLLATE "C"),'UTF8')),'hex') AS dh
  FROM normalized GROUP BY k,p
), cases AS (
  SELECT t.k,t.p,count(t.wid) AS matches,
    CASE WHEN t.p='c' AND count(t.wid)>0 THEN bool_or(
       coalesce(s.snapshot::jsonb->>'restringido','false')='true'
       OR coalesce(s.snapshot::jsonb->>'contractStatus','')='RESTRICTED_BY_PROVIDER') END AS restricted,
    CASE WHEN t.p='c' AND count(t.wid)>0 THEN bool_and(
       s.detalle_completo AND coalesce(jsonb_typeof(s.snapshot::jsonb->'actuacionesTotal'),'')='array'
       AND coalesce(s.snapshot::jsonb->>'found','false')='true') END AS cpnu_detail,
    CASE WHEN t.p='c' THEN max(s.fetched_at) END AS cpnu_observed
  FROM scope t LEFT JOIN public.cpnu_snapshots s ON t.p='c' AND s.numero_radicacion=t.r
  GROUP BY t.k,t.p
)
SELECT s.k,s.p,s.matches,s.restricted,s.cpnu_detail,s.cpnu_observed,
  coalesce(g.raw_n,0) AS raw_n,coalesce(g.ids,0) AS ids,
  coalesce(g.unknown,0) AS unknown,coalesce(g.missing_date,0) AS missing_date,
  coalesce(g.repeated,0) AS repeated,coalesce(g.conflicts,0) AS conflicts,g.ih,g.dh,
  coalesce(w.n,0) AS withheld
FROM cases s LEFT JOIN grouped g USING (k,p)
LEFT JOIN (SELECT k,p,count(*) AS n FROM facts WHERE withheld GROUP BY k,p) w USING (k,p)
ORDER BY s.p,s.k;
