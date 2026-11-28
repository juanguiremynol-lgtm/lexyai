-- Exact unchanged observations can be confirmed in PostgreSQL without sending
-- multi-megabyte historical document variants into an Edge function. No act
-- writes occur; native provenance remains in the caller's durable receipt.
-- A mismatch uses canonical enrichment and never counts as a duplicate.
CREATE OR REPLACE FUNCTION public.confirm_samai_stored_act(
  _work_item_id uuid,_act_id uuid,_fingerprint text,_description text,_act_date date,
  _indice text,_source_act_id text,_row_version text,_inventory_ref jsonb,_documentos jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp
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
     OR coalesce(a.raw_data->>'origen_indice',a.raw_data->>'indice') IS DISTINCT FROM _indice THEN RETURN NULL; END IF;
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
REVOKE ALL ON FUNCTION public.confirm_samai_stored_act(uuid,uuid,text,text,date,text,text,text,jsonb,jsonb)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_samai_stored_act(uuid,uuid,text,text,date,text,text,text,jsonb,jsonb) TO service_role;
