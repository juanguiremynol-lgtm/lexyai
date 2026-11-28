-- Bounded SAMAI attachment enrichment. Historical variants remain on the
-- database server, and the existing JS document merge decides current proof.
-- No raw_data UPDATE: attachment observations must not replay legal effects.
CREATE OR REPLACE FUNCTION public._samai_project_document_history(_docs jsonb,_prefix text)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path=public,pg_temp AS $fn$
DECLARE d jsonb; i int:=0; out_docs jsonb:='[]'::jsonb;
BEGIN
 IF _docs IS NULL OR _docs='null'::jsonb THEN RETURN _docs; END IF;
 IF jsonb_typeof(_docs)<>'array' THEN RAISE EXCEPTION 'SAMAI_STORED_DOCUMENT_SHAPE'; END IF;
 FOR d IN SELECT value FROM jsonb_array_elements(_docs) LOOP
  IF jsonb_typeof(d)<>'object' OR d?'__samai_stored_slots'
    OR (d?'metadata_variants' AND jsonb_typeof(d->'metadata_variants')<>'array') THEN
    RAISE EXCEPTION 'SAMAI_STORED_DOCUMENT_SHAPE'; END IF;
  out_docs:=out_docs||jsonb_build_array((d-'metadata_variants')||jsonb_build_object('__samai_stored_slots',jsonb_build_array(_prefix||i)));
  i:=i+1;
 END LOOP;
 RETURN out_docs;
END $fn$;

CREATE OR REPLACE FUNCTION public._samai_strip_document_handles(_value jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path=public,pg_temp AS $fn$
DECLARE result jsonb; entry record;
BEGIN
 IF jsonb_typeof(_value)='object' THEN
  result:='{}'::jsonb;
  FOR entry IN SELECT key,value FROM jsonb_each(_value) WHERE key<>'__samai_stored_slots' LOOP
   result:=result||jsonb_build_object(entry.key,public._samai_strip_document_handles(entry.value));
  END LOOP;
  RETURN result;
 ELSIF jsonb_typeof(_value)='array' THEN
  SELECT coalesce(jsonb_agg(public._samai_strip_document_handles(value) ORDER BY n),'[]'::jsonb)
   INTO result FROM jsonb_array_elements(_value) WITH ORDINALITY t(value,n);
  RETURN result;
 END IF;
 RETURN _value;
END $fn$;

CREATE OR REPLACE FUNCTION public.read_samai_stored_act_documents(
 _work_item_id uuid,_act_id uuid,_fingerprint text,_act_date date,_indice text,
 _source_act_id text,_row_version text,_inventory_ref jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $fn$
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
 act_date,description,raw_data,documentos,documentos_observados_en,xmin::text AS version
 INTO a FROM public.work_item_acts WHERE id=_act_id;
 IF NOT FOUND OR a.work_item_id IS DISTINCT FROM w.id OR a.organization_id IS DISTINCT FROM w.organization_id
 OR coalesce(a.is_archived,true) OR a.hash_fingerprint IS DISTINCT FROM _fingerprint
 OR a.act_date IS DISTINCT FROM _act_date
 OR (coalesce(a.source,'')<>'samai' AND NOT coalesce('samai'=ANY(a.sources),false))
 OR coalesce(a.raw_data->>'origen_indice',a.raw_data->>'indice') IS DISTINCT FROM _indice THEN RETURN NULL; END IF;
 raw:=a.raw_data;
 IF raw?'documentos' THEN raw:=jsonb_set(raw,'{documentos}',public._samai_project_document_history(raw->'documentos','r:')); END IF;
 result:=jsonb_build_object('version',a.version,'row',jsonb_build_object('id',a.id,'source',a.source,
  'hash_fingerprint',a.hash_fingerprint,'act_date',a.act_date,'description',a.description,'raw_data',raw,
  'documentos',public._samai_project_document_history(a.documentos,'c:'),'documentos_observados_en',a.documentos_observados_en));
 IF octet_length(result::text)>4*1024*1024 THEN RAISE EXCEPTION 'SAMAI_STORED_DOCUMENT_PROJECTION_TOO_LARGE'; END IF;
 RETURN result;
END $fn$;

CREATE OR REPLACE FUNCTION public.merge_samai_stored_act_documents(
 _work_item_id uuid,_act_id uuid,_fingerprint text,_act_date date,_indice text,
 _source_act_id text,_row_version text,_inventory_ref jsonb,
 _expected_version text,_documentos jsonb,_observed_at timestamptz
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $fn$
DECLARE a record; projected jsonb; d jsonb; prior jsonb; slot text;
 seen text[]:='{}'; expected text[]:='{}'; histories jsonb; restored jsonb:='[]'::jsonb;
 result jsonb; old_count int; new_observed timestamptz; original_raw jsonb; current_docs jsonb;
BEGIN
 IF nullif(current_setting('request.jwt.claims',true),'') IS NOT NULL
 AND coalesce(current_setting('request.jwt.claims',true)::jsonb->>'role','')<>'service_role' THEN
  RAISE EXCEPTION 'SERVICE_ROLE_REQUIRED' USING ERRCODE='42501'; END IF;
 IF _observed_at IS NULL OR _observed_at>clock_timestamp()+interval '5 minutes'
 OR _observed_at<'2000-01-01'::timestamptz OR _expected_version IS NULL
 OR octet_length(_documentos::text)>4*1024*1024 THEN RAISE EXCEPTION 'SAMAI_STORED_DOCUMENT_INPUT_INVALID'; END IF;
 -- Same lock order as canonical finalization. A stale worker cannot modify
 -- an archived/deleted/replaced work item or overwrite another act writer.
 PERFORM 1 FROM public.work_items WHERE id=_work_item_id FOR SHARE;
 SELECT id,documentos,raw_data,documentos_observados_en,hash_fingerprint,xmin::text AS version
 INTO a FROM public.work_item_acts WHERE id=_act_id AND work_item_id=_work_item_id FOR UPDATE;
 IF NOT FOUND OR a.version IS DISTINCT FROM _expected_version THEN RETURN NULL; END IF;
 projected:=public.read_samai_stored_act_documents(_work_item_id,_act_id,_fingerprint,_act_date,_indice,
  _source_act_id,_row_version,_inventory_ref);
 IF projected IS NULL THEN RAISE EXCEPTION 'SAMAI_STORED_DOCUMENT_IDENTITY_UNVERIFIED'; END IF;
 original_raw:=a.raw_data;
 IF jsonb_typeof(a.documentos)='array' THEN
  FOR old_count IN 0..jsonb_array_length(a.documentos)-1 LOOP expected:=array_append(expected,'c:'||old_count); END LOOP;
 END IF;
 IF jsonb_typeof(a.raw_data->'documentos')='array' THEN
  FOR old_count IN 0..jsonb_array_length(a.raw_data->'documentos')-1 LOOP expected:=array_append(expected,'r:'||old_count); END LOOP;
 END IF;
 IF _documentos IS NULL OR _documentos='null'::jsonb THEN
  IF cardinality(expected)>0 THEN RAISE EXCEPTION 'SAMAI_STORED_DOCUMENT_SLOT_MISSING'; END IF;
  restored:=a.documentos;
 ELSIF jsonb_typeof(_documentos) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'SAMAI_STORED_DOCUMENT_SHAPE';
 ELSE
  FOR d IN SELECT value FROM jsonb_array_elements(_documentos) LOOP
   IF jsonb_typeof(d)<>'object' OR (d?'__samai_stored_slots' AND jsonb_typeof(d->'__samai_stored_slots')<>'array')
    OR (d?'metadata_variants' AND jsonb_typeof(d->'metadata_variants')<>'array') THEN RAISE EXCEPTION 'SAMAI_STORED_DOCUMENT_SHAPE'; END IF;
   histories:='[]'::jsonb;
   FOR slot IN SELECT jsonb_array_elements_text(coalesce(d->'__samai_stored_slots','[]'::jsonb)) LOOP
    IF NOT (slot=ANY(expected)) OR slot=ANY(seen) THEN RAISE EXCEPTION 'SAMAI_STORED_DOCUMENT_SLOT_INVALID'; END IF;
    seen:=array_append(seen,slot);
    prior:=CASE left(slot,2) WHEN 'c:' THEN a.documentos->(substring(slot FROM 3)::int)
     ELSE a.raw_data->'documentos'->(substring(slot FROM 3)::int) END;
    -- A server-issued history handle is not authority to associate a different
    -- file. Require exact retained identity, URL or primary descriptor.
    IF (nullif(prior->>'sha256','') IS NOT NULL AND nullif(d->>'sha256','') IS NOT NULL AND prior->>'sha256'<>d->>'sha256')
     OR NOT coalesce(((prior->>'sha256' ~* '^[a-f0-9]{64}$' AND prior->>'sha256'=d->>'sha256')
     OR (prior->>'gcs_url'=d->>'gcs_url' AND prior->>'gcs_url' ~ '^https://storage[.]googleapis[.]com/andromeda-samai-documentos-2026/[^?#]+$'
      AND prior#>>'{pdf_verificacion,sha256}' ~* '^[a-f0-9]{64}$'
      AND prior#>>'{pdf_verificacion,sha256}'=d#>>'{pdf_verificacion,sha256}')
     OR (nullif(prior->>'id','') IS NOT NULL AND prior->>'id'=d->>'id')
     OR (nullif(prior->>'tokenDocumento','') IS NOT NULL AND prior->>'tokenDocumento'=d->>'tokenDocumento')
     OR EXISTS(SELECT 1 FROM jsonb_each_text(prior) p JOIN jsonb_each_text(d) q ON p.value=q.value
      WHERE p.key IN('url','gcs_url','url_origen','urlDescarga','urlVer')
       AND q.key IN('url','gcs_url','url_origen','urlDescarga','urlVer')
       AND nullif(prior->>'id','') IS NULL AND nullif(d->>'id','') IS NULL
       AND nullif(prior->>'tokenDocumento','') IS NULL AND nullif(d->>'tokenDocumento','') IS NULL
       AND p.value ~ '^https://samaicore[.]consejodeestado[.]gov[.]co/api/DescargarProvidenciaPublica/[0-9]{7}/[0-9]{23}/[^/?#]+/[0-9]+$'
       AND position('/'||substring(_inventory_ref->>'path' FROM 'numero_radicacion=([0-9]{23})')||'/' IN p.value)>0)
     OR prior-'metadata_variants'=d-'metadata_variants'-'__samai_stored_slots'),false) THEN
      RAISE EXCEPTION 'SAMAI_STORED_DOCUMENT_ASSOCIATION_UNVERIFIED'; END IF;
    IF jsonb_typeof(prior->'metadata_variants')='array' THEN histories:=histories||(prior->'metadata_variants'); END IF;
   END LOOP;
   histories:=histories||public._samai_strip_document_handles(coalesce(d->'metadata_variants','[]'::jsonb));
   -- Exact JSONB equality, not containment: a shorter observation must never
   -- erase another version containing additional proof. Deduplicate once on
   -- the server rather than repeatedly serializing giant variant histories.
   SELECT coalesce(jsonb_agg(value ORDER BY first_seen),'[]'::jsonb) INTO histories
    FROM (SELECT value,min(n) AS first_seen FROM jsonb_array_elements(histories) WITH ORDINALITY t(value,n) GROUP BY value) distinct_history;
   d:=public._samai_strip_document_handles(d-'metadata_variants');
   IF jsonb_array_length(histories)>0 THEN d:=d||jsonb_build_object('metadata_variants',histories); END IF;
   restored:=restored||jsonb_build_array(d);
  END LOOP;
  IF cardinality(seen)<>cardinality(expected) THEN RAISE EXCEPTION 'SAMAI_STORED_DOCUMENT_SLOT_MISSING'; END IF;
 END IF;
 -- Preserve the original source clock, and never regress an existing document
 -- observation. This is stored ingestion, not another judicial consultation.
 new_observed:=greatest(a.documentos_observados_en,_observed_at);
 IF restored IS DISTINCT FROM a.documentos OR new_observed IS DISTINCT FROM a.documentos_observados_en THEN
  UPDATE public.work_item_acts SET documentos=restored,documentos_observados_en=new_observed,
   last_seen_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=_act_id;
 END IF;
 -- No raw_data change, no legal-effect trigger, and no giant return payload.
 result:=projected->'row';
 result:=jsonb_set(result,'{raw_data}',coalesce(original_raw-'documentos','{}'::jsonb));
 IF jsonb_typeof(restored)='array' THEN
  SELECT coalesce(jsonb_agg(value-'metadata_variants' ORDER BY n),'[]'::jsonb) INTO current_docs
   FROM jsonb_array_elements(restored) WITH ORDINALITY t(value,n);
 ELSE current_docs:='null'::jsonb; END IF;
 result:=jsonb_set(result,'{documentos}',current_docs);
 result:=jsonb_set(result,'{documentos_observados_en}',to_jsonb(new_observed));
 IF octet_length(result::text)>4*1024*1024 THEN RAISE EXCEPTION 'SAMAI_STORED_DOCUMENT_PROJECTION_TOO_LARGE'; END IF;
 RETURN result||jsonb_build_object('stored_document_enrichment',true,'original_raw_preserved',true);
END $fn$;

REVOKE ALL ON FUNCTION public._samai_project_document_history(jsonb,text),public._samai_strip_document_handles(jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.read_samai_stored_act_documents(uuid,uuid,text,date,text,text,text,jsonb),
 public.merge_samai_stored_act_documents(uuid,uuid,text,date,text,text,text,jsonb,text,jsonb,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.read_samai_stored_act_documents(uuid,uuid,text,date,text,text,text,jsonb),
 public.merge_samai_stored_act_documents(uuid,uuid,text,date,text,text,text,jsonb,text,jsonb,timestamptz) TO service_role;
