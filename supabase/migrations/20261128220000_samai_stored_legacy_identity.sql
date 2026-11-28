-- Stored SAMAI recovery must verify legacy identity before acknowledging a row.
-- Both definitions replace existing functions with identical privileges.
CREATE OR REPLACE FUNCTION public.confirm_samai_stored_act(_work_item_id uuid, _act_id uuid, _fingerprint text, _description text, _act_date date, _indice text, _source_act_id text, _row_version text, _inventory_ref jsonb, _documentos jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE a record; w record; ref_path text;
BEGIN
  IF nullif(current_setting('request.jwt.claims',true),'') IS NOT NULL
     AND coalesce(current_setting('request.jwt.claims',true)::jsonb->>'role','')<>'service_role' THEN
    RAISE EXCEPTION 'SERVICE_ROLE_REQUIRED' USING ERRCODE='42501';
  END IF;
  SELECT id,organization_id,radicado,deleted_at,monitoring_enabled,scraping_enabled,lifecycle_state
    INTO w FROM public.work_items WHERE id=_work_item_id;
  IF NOT FOUND OR w.deleted_at IS NOT NULL OR NOT coalesce(w.monitoring_enabled,false) OR NOT coalesce(w.scraping_enabled,false)
     OR w.lifecycle_state IS DISTINCT FROM 'ACTIVE' OR coalesce(w.radicado,'') !~ '^[0-9]{23}$' THEN RETURN NULL; END IF;
  IF coalesce(_source_act_id,'') !~ '^samai_actuaciones:[0-9]+$' OR coalesce(_row_version,'') !~ '^[0-9]+$'
     OR _indice IS NULL OR _indice='' OR _fingerprint IS NULL OR _description IS NULL
     OR jsonb_typeof(_inventory_ref) IS DISTINCT FROM 'object'
     OR _inventory_ref->'stored_read_only' IS DISTINCT FROM 'true'::jsonb
     OR coalesce(_inventory_ref->>'sha256','') !~ '^[a-f0-9]{64}$' THEN RETURN NULL; END IF;
  ref_path := '/stored/actuaciones/'||split_part(_source_act_id,':',2)||'/inventory?numero_radicacion='||w.radicado||'&snapshot_id=';
  IF left(_inventory_ref->>'path',length(ref_path)) IS DISTINCT FROM ref_path
     OR substring(_inventory_ref->>'path' FROM length(ref_path)+1) !~ '^[a-f0-9]{64}$' THEN RETURN NULL; END IF;
  SELECT id,source,sources,act_date,description,organization_id,work_item_id,is_archived,hash_fingerprint,
    raw_data,documentos,documentos_observados_en INTO a FROM public.work_item_acts WHERE id=_act_id FOR SHARE;
  IF NOT FOUND OR a.work_item_id IS DISTINCT FROM w.id OR a.organization_id IS DISTINCT FROM w.organization_id OR coalesce(a.is_archived,true)
     OR a.hash_fingerprint IS DISTINCT FROM _fingerprint OR a.description IS DISTINCT FROM _description
     OR a.act_date IS DISTINCT FROM _act_date OR (coalesce(a.source,'')<>'samai' AND NOT coalesce('samai'=ANY(a.sources),false))
     OR regexp_replace(coalesce(a.raw_data->>'origen_indice',a.raw_data->>'indice'), '^0+(?=[0-9]+$)', '') IS DISTINCT FROM regexp_replace(_indice, '^0+(?=[0-9]+$)', '') THEN RETURN NULL; END IF;
  IF _documentos IS NULL THEN
    IF coalesce((_inventory_ref->>'document_count')::integer,-1)<>0
       OR coalesce(jsonb_array_length(a.documentos),0)<>0 THEN RETURN NULL; END IF;
  ELSIF jsonb_typeof(_documentos) IS DISTINCT FROM 'array' OR jsonb_typeof(a.documentos) IS DISTINCT FROM 'array'
     OR NOT (a.documentos @> _documentos)
     OR (jsonb_typeof(a.raw_data->'documentos')='array' AND NOT ((a.raw_data->'documentos') @> _documentos)) THEN
    RETURN NULL;
  END IF;
  -- Pure confirmation: even provenance-only raw_data updates can fire legal
  -- effect triggers. The caller keeps native references in cron_state page
  -- receipts; this function never writes an act or changes its row version.
  RETURN jsonb_build_object('id',a.id,'source',a.source,'hash_fingerprint',a.hash_fingerprint,
    'description',a.description,'documentos',NULL,'documentos_observados_en',a.documentos_observados_en,
    'raw_data',jsonb_build_object('actuacion',a.raw_data->'actuacion','anotacion',a.raw_data->'anotacion',
      'indice',a.raw_data->'indice','origen_indice',a.raw_data->'origen_indice','origen_clave',a.raw_data->'origen_clave',
      'origen_solicitud',a.raw_data->'origen_solicitud','origen_radicada_en',a.raw_data->'origen_radicada_en',
      'raw_inventory_ref',_inventory_ref,'source_act_id',_source_act_id,'source_row_version',_row_version));
END
$function$;

CREATE OR REPLACE FUNCTION public.read_samai_stored_act_documents(_work_item_id uuid, _act_id uuid, _fingerprint text, _act_date date, _indice text, _source_act_id text, _row_version text, _inventory_ref jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE a record; w record; result jsonb; ref_path text; raw jsonb;
BEGIN
 IF nullif(current_setting('request.jwt.claims',true),'') IS NOT NULL
 AND coalesce(current_setting('request.jwt.claims',true)::jsonb->>'role','')<>'service_role' THEN
  RAISE EXCEPTION 'SERVICE_ROLE_REQUIRED' USING ERRCODE='42501'; END IF;
 SELECT id,organization_id,radicado,deleted_at,monitoring_enabled,scraping_enabled,lifecycle_state INTO w
 FROM public.work_items WHERE id=_work_item_id;
 IF NOT FOUND OR w.deleted_at IS NOT NULL OR NOT coalesce(w.monitoring_enabled,false)
 OR NOT coalesce(w.scraping_enabled,false) OR w.lifecycle_state IS DISTINCT FROM 'ACTIVE'
 OR coalesce(w.radicado,'') !~ '^[0-9]{23}$' THEN RETURN NULL; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.work_item_provider_enrollment WHERE work_item_id=w.id
  AND provider_key='samai' AND scope='ACTS' AND enabled=true) THEN RETURN NULL; END IF;
 IF coalesce(_source_act_id,'') !~ '^samai_actuaciones:[0-9]+$' OR coalesce(_row_version,'') !~ '^[0-9]+$'
 OR coalesce(_indice,'')='' OR coalesce(_fingerprint,'')=''
 OR jsonb_typeof(_inventory_ref) IS DISTINCT FROM 'object'
 OR _inventory_ref->'stored_read_only' IS DISTINCT FROM 'true'::jsonb
 OR coalesce(_inventory_ref->>'sha256','') !~ '^[a-f0-9]{64}$' THEN RETURN NULL; END IF;
 ref_path:='/stored/actuaciones/'||split_part(_source_act_id,':',2)||'/inventory?numero_radicacion='||w.radicado||'&snapshot_id=';
 IF left(_inventory_ref->>'path',length(ref_path)) IS DISTINCT FROM ref_path
 OR substring(_inventory_ref->>'path' FROM length(ref_path)+1) !~ '^[a-f0-9]{64}$' THEN RETURN NULL; END IF;
 SELECT id,work_item_id,organization_id,is_archived,hash_fingerprint,source,sources,
 act_date,fecha_registro_source,description,raw_data,documentos,documentos_observados_en,xmin::text AS version
 INTO a FROM public.work_item_acts WHERE id=_act_id;
 IF NOT FOUND OR a.work_item_id IS DISTINCT FROM w.id OR a.organization_id IS DISTINCT FROM w.organization_id
 OR coalesce(a.is_archived,true) OR a.hash_fingerprint IS DISTINCT FROM _fingerprint
 OR a.act_date IS DISTINCT FROM _act_date
 OR (coalesce(a.source,'')<>'samai' AND NOT coalesce('samai'=ANY(a.sources),false))
 THEN RETURN NULL; END IF;
 IF regexp_replace(coalesce(a.raw_data->>'origen_indice',a.raw_data->>'indice'), '^0+(?=[0-9]+$)', '') IS DISTINCT FROM regexp_replace(_indice, '^0+(?=[0-9]+$)', '') THEN
   IF coalesce(a.raw_data->>'origen_indice',a.raw_data->>'indice','') <> ''

      OR NOT EXISTS (
        SELECT 1 FROM public.cron_state m
        JOIN public.cron_state p ON p.key LIKE 'samai_replay:' || w.id::text || ':' || (m.value->>'run') || ':%'
        CROSS JOIN LATERAL jsonb_array_elements(p.value->'rows') incoming
        WHERE m.key LIKE ('samai_replay_active:' || w.id::text || ':%')
          AND m.value->>'organization'=w.organization_id::text AND m.value->>'radicado'=w.radicado
          AND m.value->>'snapshot_id'=substring(_inventory_ref->>'path' FROM length(ref_path)+1)
          AND p.value->>'state'='running' AND p.value->>'snapshot_id'=m.value->>'snapshot_id'
          AND m.value->'inventory' @> jsonb_build_array(jsonb_build_object('source_act_id',_source_act_id,'row_version',_row_version))
          AND incoming#>>'{raw_data,source_act_id}'=_source_act_id
          AND incoming#>>'{raw_data,source_row_version}'=_row_version
          AND incoming#>'{raw_data,raw_inventory_ref}'=_inventory_ref
          AND incoming->>'indice'=_indice AND (incoming->>'fecha')::date=a.act_date
          AND incoming->>'actuacion'=a.raw_data->>'actuacion'
          AND incoming->>'anotacion'=a.raw_data->>'anotacion'
          AND (
            (a.raw_data->>'origen_solicitud' ~ '^[0-9]{4,}$' AND
             substring(incoming->>'anotacion' FROM '(?i)solicitud\s+No\.?\s*([0-9]{4,})')=a.raw_data->>'origen_solicitud')
            OR (nullif(a.raw_data->>'origen_solicitud','') IS NULL
              AND a.description=concat_ws(' - ',incoming->>'actuacion',incoming->>'anotacion')
              AND nullif(incoming->>'anotacion','') IS NOT NULL
              AND incoming->>'fecha_registro'=a.fecha_registro_source::text
              AND _inventory_ref->>'document_count'='0'
              AND (incoming->>'anexos_count'='0' OR (
                incoming->>'anexos_count' ~ '^[1-9][0-9]*$'
                AND a.raw_data#>>'{anexos_inventario,anunciados}'=incoming->>'anexos_count'
                AND a.raw_data#>>'{anexos_inventario,enlaces_registrados}'='0'
                AND a.raw_data#>>'{anexos_inventario,estado}' IN ('desconocido','restringido','sesion_requerida','error')))
              AND coalesce(nullif(incoming->'documentos','null'::jsonb),'[]'::jsonb)='[]'::jsonb
              AND coalesce(nullif(a.documentos,'null'::jsonb),'[]'::jsonb)='[]'::jsonb
              AND coalesce(nullif(a.raw_data->'documentos','null'::jsonb),'[]'::jsonb)='[]'::jsonb)
            OR (nullif(a.raw_data->>'origen_solicitud','') IS NULL AND EXISTS (
              SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.documentos)='array' THEN a.documentos ELSE '[]'::jsonb END) kept
              JOIN jsonb_array_elements(CASE WHEN jsonb_typeof(incoming->'documentos')='array' THEN incoming->'documentos' ELSE '[]'::jsonb END) official
                ON official->>'id'=kept->>'id' AND official->>'sha256'=kept->>'sha256'
              WHERE nullif(kept->>'id','') IS NOT NULL AND kept->>'sha256' ~ '^[0-9a-f]{64}$'
                AND kept->>'radicado'=w.radicado AND official->>'radicado'=w.radicado
                AND _indice ~ '^[0-9]+$'
                AND regexp_replace(kept->>'indice_actuacion','^0+(?=[0-9]+$)','')=_indice
                AND regexp_replace(official->>'indice_actuacion','^0+(?=[0-9]+$)','')=_indice
            ))
          )
          AND (a.description=concat_ws(' - ',incoming->>'actuacion',incoming->>'anotacion')
            OR (length(a.description)>3 AND right(a.description,3)='...' AND
                starts_with(concat_ws(' - ',incoming->>'actuacion',incoming->>'anotacion'),left(a.description,length(a.description)-3))))
          AND NOT EXISTS (SELECT 1 FROM public.work_item_acts other WHERE other.work_item_id=w.id AND other.id<>a.id
            AND other.is_archived IS FALSE AND other.source='samai' AND other.act_date=a.act_date
            AND other.raw_data->>'anotacion'=incoming->>'anotacion' AND other.raw_data->>'actuacion'=incoming->>'actuacion')
      ) THEN RETURN NULL; END IF;
   raw:=jsonb_set(a.raw_data,'{origen_indice}',to_jsonb(_indice),true);
 END IF;
 raw:=coalesce(raw,a.raw_data);
 IF raw?'documentos' THEN raw:=jsonb_set(raw,'{documentos}',public._samai_project_document_history(raw->'documentos','r:')); END IF;
 result:=jsonb_build_object('version',a.version,'row',jsonb_build_object('id',a.id,'source',a.source,
  'hash_fingerprint',a.hash_fingerprint,'act_date',a.act_date,'description',a.description,'raw_data',raw,
  'documentos',public._samai_project_document_history(a.documentos,'c:'),'documentos_observados_en',a.documentos_observados_en));
 IF octet_length(result::text)>4*1024*1024 THEN RAISE EXCEPTION 'SAMAI_STORED_DOCUMENT_PROJECTION_TOO_LARGE'; END IF;
 RETURN result;
END $function$;
