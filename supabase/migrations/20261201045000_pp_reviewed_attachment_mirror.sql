-- Only an independently reviewed portal original with an identical SHA-keyed
-- native archive copy may use this alternate transport after a regional 403.
CREATE OR REPLACE FUNCTION public.pp_reviewed_attachment_mirror(p public.work_item_publicaciones)
RETURNS TABLE(role_name text, official text, sha text, object_key text, proxy text)
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  WITH base AS (
    SELECT p.provenance->'pp_reviewed_article_files' AS r,
      CASE p.tipo_publicacion WHEN 'Estado Electrónico' THEN 'estado' WHEN 'Providencia' THEN 'auto' END AS role
    FROM public.work_items w WHERE w.id=p.work_item_id AND w.organization_id=p.organization_id
      AND w.radicado_digits=p.source_radicado AND p.source='publicaciones' AND p.is_archived IS NOT TRUE
      AND p.raw_data->'pp_reviewed_article_files'=p.provenance->'pp_reviewed_article_files'
  ), document AS (
    SELECT r,role,r->CASE role WHEN 'estado' THEN 'sheet' WHEN 'auto' THEN 'order' END AS d FROM base
    WHERE r->>'docket'=p.source_radicado AND p.source_radicado ~ '^[0-9]{23}$'
      AND r->>'primary_article' ~ '^[0-9]{1,30}$' AND p.raw_data#>>'{raw_data,estado,article_id}'=r->>'primary_article'
  ), files AS (
    SELECT r,role,d,d->>'sha256' AS digest,d->>'official' AS url,p.source_radicado ||
      CASE role WHEN 'estado' THEN '/raw/estados/' ELSE '/raw/actuaciones/'||(r->>'primary_article')||'/' END ||
      (d->>'sha256')||'.pdf' AS key FROM document
  )
  SELECT role,url,digest,key,'https://publicaciones-procesales-api-11974381924.us-central1.run.app/pdf/' ||
    rtrim(translate(replace(encode(convert_to(key,'UTF8'),'base64'),E'\n',''),'+/','-_'),'=')
  FROM files WHERE digest ~ '^[0-9a-f]{64}$' AND d->>'original'='https://storage.googleapis.com/andromeda-pp-documentos-2026/'||key
    AND url ~ '^https://publicacionesprocesales\.ramajudicial\.gov\.co/c/document_library/get_file\?uuid=[0-9a-f-]{36}&groupId=[0-9]+$'
    AND p.raw_data->'recuperacion_oficial' @> jsonb_build_array(jsonb_build_object('url',url,'sha256',digest,
      'article_id',r->>'primary_article','id_despacho',left(p.source_radicado,12),'fecha',r->>'printed_fixation',
      'paginas',d->'pages','bytes',d->'bytes'))
    AND p.raw_data#>>'{raw_data,paquete,radicado}'=p.source_radicado;
$$;
REVOKE ALL ON FUNCTION public.pp_reviewed_attachment_mirror(public.work_item_publicaciones) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.pp_project_reviewed_attachment_mirror()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE target record; descriptors jsonb;
BEGIN
  SELECT * INTO target FROM public.pp_reviewed_attachment_mirror(OLD);
  IF NOT FOUND OR NEW.pdf_url IS DISTINCT FROM target.proxy THEN RETURN NEW; END IF;
  SELECT jsonb_agg(CASE WHEN d->>'tipo'=target.role_name AND d->>'pdf_url' IN (target.official,target.proxy)
      THEN d||jsonb_build_object('pdf_url',target.proxy,'url_origen',target.official,'hash_documento',target.sha,
        'hash_origen','clave_sha256_del_original_cloud_cotejada_con_el_portal') ELSE d END ORDER BY position)
    INTO descriptors FROM jsonb_array_elements(NEW.raw_data#>'{raw_data,documentos_pdf}') WITH ORDINALITY e(d,position);
  IF NOT COALESCE(descriptors @> jsonb_build_array(jsonb_build_object('tipo',target.role_name,'pdf_url',target.proxy,
    'url_origen',target.official,'hash_documento',target.sha)),false) THEN
    RAISE EXCEPTION 'PP_REVIEWED_DESCRIPTOR_NOT_BOUND'; END IF;
  NEW.raw_data:=jsonb_set(jsonb_set(NEW.raw_data,'{raw_data,documentos_pdf}',descriptors),'{pdf_url}',to_jsonb(target.proxy));
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.pp_project_reviewed_attachment_mirror() FROM PUBLIC,anon,authenticated;
DROP TRIGGER IF EXISTS trg_z_pp_reviewed_attachment_mirror ON public.work_item_publicaciones;
CREATE TRIGGER trg_z_pp_reviewed_attachment_mirror BEFORE UPDATE OF pdf_url,raw_data ON public.work_item_publicaciones
  FOR EACH ROW WHEN (OLD.provenance ? 'pp_reviewed_article_files') EXECUTE FUNCTION public.pp_project_reviewed_attachment_mirror();

CREATE OR REPLACE FUNCTION public.pp_retry_reviewed_attachment_via_mirror()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE p public.work_item_publicaciones; target record;
BEGIN
  IF NEW.remote_url IS DISTINCT FROM OLD.remote_url OR NEW.storage_path IS NOT NULL
    OR NEW.downloaded_at IS NOT NULL OR NEW.attempt_count>=NEW.max_attempts THEN RETURN NEW; END IF;
  SELECT * INTO p FROM public.work_item_publicaciones WHERE id=NEW.publicacion_id AND work_item_id=NEW.work_item_id
    AND organization_id=NEW.organization_id AND pdf_url=NEW.remote_url FOR UPDATE;
  IF NOT FOUND THEN RETURN NEW; END IF;
  SELECT * INTO target FROM public.pp_reviewed_attachment_mirror(p);
  IF NOT FOUND OR target.official<>NEW.remote_url OR EXISTS (SELECT FROM public.estado_attachment_queue q
    WHERE q.publicacion_id=p.id AND q.remote_url=target.proxy AND q.id<>NEW.id) THEN RETURN NEW; END IF;
  UPDATE public.work_item_publicaciones SET pdf_url=target.proxy WHERE id=p.id;
  NEW.validation_evidence:=coalesce(NEW.validation_evidence,'{}')||jsonb_build_object('original_transport',
    jsonb_build_object('url',target.official,'failure',NEW.last_error,'attempt',NEW.attempt_count,
      'checked_at',NEW.validation_checked_at,'replacement',target.proxy,'archive_key',target.object_key,
      'expected_sha256',target.sha,'document_kind',target.role_name));
  NEW.remote_url:=target.proxy;
  NEW.next_retry_at:=clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.pp_retry_reviewed_attachment_via_mirror() FROM PUBLIC,anon,authenticated;
DROP TRIGGER IF EXISTS trg_pp_reviewed_attachment_mirror_retry ON public.estado_attachment_queue;
CREATE TRIGGER trg_pp_reviewed_attachment_mirror_retry BEFORE UPDATE OF status,last_error ON public.estado_attachment_queue
  FOR EACH ROW WHEN (NEW.status='pending' AND NEW.last_error='origin_http_403'
    AND NEW.remote_url LIKE 'https://publicacionesprocesales.ramajudicial.gov.co/c/document_library/get_file?%')
  EXECUTE FUNCTION public.pp_retry_reviewed_attachment_via_mirror();
