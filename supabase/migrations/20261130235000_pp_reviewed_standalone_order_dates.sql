-- Some historical articles retained an individual order and its user-facing cached PDF only.
CREATE TABLE public.pp_reviewed_standalone_order_dates (
  publication_id uuid NOT NULL REFERENCES public.work_item_publicaciones(id) ON DELETE CASCADE,
  work_item_id uuid NOT NULL,
  docket text NOT NULL CHECK (docket ~ '^[0-9]{23}$'),
  article text NOT NULL CHECK (article ~ '^[0-9]{1,30}$'),
  order_sha256 text NOT NULL CHECK (order_sha256 ~ '^[0-9a-f]{64}$'),
  cache_version text NOT NULL,
  cache_etag text NOT NULL,
  cache_bytes bigint NOT NULL CHECK (cache_bytes > 0),
  cache_path text NOT NULL,
  reviewed_pdf_url text NOT NULL,
  provider_date date NOT NULL,
  printed_order_date date NOT NULL CHECK (printed_order_date <> provider_date),
  previous_order_date timestamptz,
  header_line text NOT NULL,
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(publication_id,order_sha256,cache_version)
);
ALTER TABLE public.pp_reviewed_standalone_order_dates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pp_reviewed_standalone_order_dates FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON public.pp_reviewed_standalone_order_dates TO authenticated,service_role;
CREATE POLICY read_visible_publication ON public.pp_reviewed_standalone_order_dates FOR SELECT TO authenticated
  USING (EXISTS (SELECT FROM public.work_item_publicaciones p WHERE p.id=publication_id
    AND p.work_item_id=pp_reviewed_standalone_order_dates.work_item_id AND p.is_archived IS NOT TRUE));

-- Match the individual order, both historically used proxy URLs and the verified cache generation.
CREATE FUNCTION public.pp_standalone_order_matches(p public.work_item_publicaciones, r public.pp_reviewed_standalone_order_dates)
RETURNS boolean LANGUAGE sql STABLE STRICT SET search_path=pg_catalog AS $$
  WITH paths AS (
    SELECT r.docket || '/raw/actuaciones/' || r.article || '/' AS base,
      'https://publicaciones-procesales-api-11974381924.us-central1.run.app/pdf/' AS proxy,
      p.raw_data#>>'{raw_data,documentos_pdf,0,titulo}' AS filename,
      p.raw_data#>'{raw_data,documento_atribucion}' AS att
  ), docs AS (
    SELECT *, 'https://storage.googleapis.com/andromeda-pp-documentos-2026/' || base || r.order_sha256 || '.pdf' AS original,
      proxy || rtrim(translate(replace(encode(convert_to(base || r.order_sha256 || '.pdf','UTF8'),'base64'),E'\n',''),'+/','-_'),'=') AS addressed,
      proxy || rtrim(translate(replace(encode(convert_to(base || filename,'UTF8'),'base64'),E'\n',''),'+/','-_'),'=') AS named FROM paths
  )
  SELECT COALESCE(p.id=r.publication_id AND p.work_item_id=r.work_item_id AND p.is_archived IS NOT TRUE
    AND lower(p.source) IN ('publicaciones','pp') AND lower(p.tipo_publicacion) IN ('providencia','auto')
    AND p.raw_data->>'article_id'=r.article AND p.raw_data#>>'{raw_data,estado,article_id}'=r.article
    AND p.raw_data#>>'{raw_data,paquete,radicado}'=r.docket AND att->>'radicado'=r.docket
    AND att#>>'{paquete,radicado}'=r.docket AND att#>>'{paquete,tipo_original}'='providencia'
    AND att->>'criterio'='identidad_y_limites_documentales' AND att#>>'{paquete,url_original}'=original
    AND att->'paginas_fuente'='[1]'::jsonb AND att->'originales'->1 IS NULL
    AND att#>>'{originales,0,tipo}'='providencia' AND att#>>'{originales,0,url_original}'=original
    AND att#>'{originales,0,lectura_comprobada}'='true'::jsonb AND att#>>'{originales,0,paginas_renderizadas}'='1'
    AND p.raw_data#>>'{raw_data,documentos_pdf,0,tipo}'='auto' AND p.raw_data#>'{raw_data,documentos_pdf,1}' IS NULL
    AND p.raw_data#>>'{raw_data,documentos_pdf,0,pdf_url}'=addressed AND p.raw_data->>'pdf_url'=addressed
    AND filename ~ '^[A-Za-z0-9_. -]{1,180}[.]pdf$' AND p.pdf_url IN (addressed,named) AND p.pdf_url=r.reviewed_pdf_url
    AND p.pdf_storage_path=r.cache_path AND split_part(r.cache_path,'/',1)=p.id::text
    AND EXISTS (SELECT FROM public.work_items w WHERE w.id=r.work_item_id AND w.radicado_digits=r.docket)
    AND EXISTS (SELECT FROM storage.objects o WHERE o.bucket_id='estado-attachments' AND o.name=r.cache_path
      AND o.version=r.cache_version AND o.metadata->>'size'=r.cache_bytes::text AND o.metadata->>'eTag'=r.cache_etag
      AND o.metadata->>'mimetype'='application/pdf'), false) FROM docs;
$$;
REVOKE ALL ON FUNCTION public.pp_standalone_order_matches(public.work_item_publicaciones,public.pp_reviewed_standalone_order_dates)
  FROM PUBLIC,anon,authenticated,service_role;

-- Caller independently hashes the original and the authenticated download and submits both.
CREATE FUNCTION public.pp_record_standalone_order_date(pub_id uuid,docket text, article text,
  original_sha text, downloaded_sha text, cache_version text, cache_etag text, cache_bytes bigint,
  printed date, heading text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  p public.work_item_publicaciones;
  r public.pp_reviewed_standalone_order_dates;
  previous_review public.pp_reviewed_standalone_order_dates;
  prefix text;
  before_heading text;
  months constant text[] := ARRAY['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
BEGIN
  SELECT * INTO STRICT p FROM public.work_item_publicaciones WHERE id=pub_id FOR UPDATE;
  r.publication_id:=pub_id; r.work_item_id:=p.work_item_id; r.docket:=docket; r.article:=article;
  r.order_sha256:=original_sha; r.reviewed_pdf_url:=p.pdf_url; r.cache_path:=p.pdf_storage_path;
  r.cache_version:=cache_version; r.cache_etag:=cache_etag; r.cache_bytes:=cache_bytes;
  r.printed_order_date:=printed; r.header_line:=heading; r.previous_order_date:=p.fecha_providencia;
  IF (original_sha=downloaded_sha AND original_sha ~ '^[a-f0-9]{64}$' AND cache_bytes>0
      AND public.pp_standalone_order_matches(p,r)) IS NOT TRUE THEN RAISE EXCEPTION 'PP_STANDALONE_BYTES_MISMATCH'; END IF;
  prefix:=p.raw_data#>>'{raw_data,texto_auto}';
  before_heading:=split_part(prefix,heading,1);
  r.provider_date:=(p.raw_data#>>'{raw_data,fecha_iso}')::date;
  IF (r.provider_date<>printed AND p.raw_data#>>'{raw_data,fecha}'=to_char(r.provider_date,'DD/MM/YYYY')
      AND (p.fecha_providencia AT TIME ZONE 'UTC')::date IN (r.provider_date,printed)
      AND split_part(heading,',',1) ~ '^[A-Za-zÁÉÍÓÚÜÑáéíóúüñ][A-Za-zÁÉÍÓÚÜÑáéíóúüñ .-]{1,70}$'
      AND lower(heading)=lower(split_part(heading,',',1)) || format(', %s de %s de %s',
        extract(day from printed)::int, months[extract(month from printed)::int],extract(year from printed)::int)
      AND (SELECT count(*) FROM regexp_split_to_table(prefix,E'\n') ln WHERE btrim(ln,E' \r\t')=heading)=1
      AND EXISTS (SELECT FROM regexp_split_to_table(before_heading,E'\n') ln WHERE lower(btrim(ln)) ~ '^radica'
        AND regexp_replace(ln,'[^0-9]','','g')=docket)
      AND before_heading ~* '(^|\n)[[:blank:]]*(juzgado|tribunal|consejo)[[:blank:]]'
      AND before_heading !~* '(^|\n)[[:blank:]]*(antecedentes|consideraciones|resuelve|decide|agréguese|notifíquese)([[:space:]:.]|$)') IS NOT TRUE
    THEN RAISE EXCEPTION 'PP_STANDALONE_HEADER_MISMATCH'; END IF;
  SELECT * INTO previous_review FROM public.pp_reviewed_standalone_order_dates t
    WHERE t.publication_id=pub_id AND t.order_sha256=original_sha AND t.cache_version=r.cache_version;
  IF FOUND THEN
    IF (previous_review.printed_order_date,previous_review.provider_date,previous_review.header_line)
      IS DISTINCT FROM (printed,r.provider_date,heading) THEN RAISE EXCEPTION 'PP_STANDALONE_REVIEW_CONFLICT'; END IF;
    RETURN 'already_reviewed';
  END IF;
  r.reviewed_at:=now();
  INSERT INTO public.pp_reviewed_standalone_order_dates SELECT r.*;
  UPDATE public.work_item_publicaciones SET fecha_providencia=(printed+time '12:00') AT TIME ZONE 'UTC'
    WHERE id=pub_id AND (fecha_providencia AT TIME ZONE 'UTC')::date IS DISTINCT FROM printed;
  RETURN 'reviewed';
END $$;
REVOKE ALL ON FUNCTION public.pp_record_standalone_order_date(uuid,text,text,text,text,text,text,bigint,date,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.pp_record_standalone_order_date(uuid,text,text,text,text,text,text,bigint,date,text) TO service_role;

CREATE FUNCTION public.pp_preserve_standalone_order_date() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE reviewed date;
BEGIN
  SELECT r.printed_order_date INTO reviewed FROM public.pp_reviewed_standalone_order_dates r
    WHERE r.publication_id=NEW.id AND public.pp_standalone_order_matches(NEW,r);
  IF reviewed IS NOT NULL AND (NEW.fecha_providencia AT TIME ZONE 'UTC')::date IS DISTINCT FROM reviewed THEN
    NEW.fecha_providencia:=(reviewed+time '12:00') AT TIME ZONE 'UTC';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.pp_preserve_standalone_order_date() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER trg_pp_preserve_standalone_order_date BEFORE UPDATE OF fecha_providencia,pdf_storage_path,pdf_url,raw_data
  ON public.work_item_publicaciones FOR EACH ROW EXECUTE FUNCTION public.pp_preserve_standalone_order_date();
NOTIFY pgrst,'reload schema';
