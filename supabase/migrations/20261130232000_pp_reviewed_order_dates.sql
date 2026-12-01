-- Source dates may legitimately disagree: retain both readings with the original PDF identities.
CREATE TABLE public.pp_reviewed_order_dates (
  publication_id uuid NOT NULL REFERENCES public.work_item_publicaciones(id) ON DELETE CASCADE,
  work_item_id uuid NOT NULL,
  docket text NOT NULL CHECK (docket ~ '^[0-9]{23}$'),
  article text NOT NULL CHECK (article ~ '^[0-9]{1,30}$'),
  sheet_sha256 text NOT NULL CHECK (sheet_sha256 ~ '^[a-f0-9]{64}$'),
  order_sha256 text NOT NULL CHECK (order_sha256 ~ '^[a-f0-9]{64}$'),
  reviewed_pdf_url text NOT NULL,
  sheet_page integer NOT NULL CHECK (sheet_page > 0),
  order_page integer NOT NULL CHECK (order_page = 1),
  sheet_row_date date NOT NULL,
  printed_order_date date NOT NULL CHECK (printed_order_date <> sheet_row_date),
  previous_order_date timestamptz,
  header_line text NOT NULL,
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (publication_id, sheet_sha256, order_sha256)
);
ALTER TABLE public.pp_reviewed_order_dates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pp_reviewed_order_dates FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.pp_reviewed_order_dates TO authenticated, service_role;
CREATE POLICY read_visible_publication ON public.pp_reviewed_order_dates FOR SELECT TO authenticated
  USING (EXISTS (SELECT FROM public.work_item_publicaciones p
    WHERE p.id=publication_id AND p.work_item_id=pp_reviewed_order_dates.work_item_id AND p.is_archived IS NOT TRUE));

CREATE FUNCTION public.pp_order_originals_match(
  p_raw jsonb, p_pdf_url text, docket text, article text, sheet_sha text, order_sha text, sheet_page integer
) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS $$
  WITH evidence AS (
    SELECT p_raw#>'{raw_data,documento_atribucion}' AS att,
           'https://storage.googleapis.com/andromeda-pp-documentos-2026/' || docket || '/raw/' AS prefix
  ), urls AS (
    SELECT att, prefix || 'estados/' || sheet_sha || '.pdf' AS sheet,
           prefix || 'actuaciones/' || article || '/' || order_sha || '.pdf' AS decision FROM evidence
  )
  SELECT COALESCE(p_raw->>'article_id'=article AND p_raw#>>'{raw_data,estado,article_id}'=article
    AND p_pdf_url=p_raw->>'pdf_url' AND p_pdf_url IN (decision,
      'https://publicaciones-procesales-api-11974381924.us-central1.run.app/pdf/' ||
      rtrim(translate(replace(encode(convert_to(docket || '/raw/actuaciones/' || article || '/' || order_sha || '.pdf',
        'UTF8'),'base64'),E'\n',''),'+/','-_'),'='))
    AND p_raw#>>'{raw_data,paquete,radicado}'=docket AND att->>'radicado'=docket
    AND att->>'criterio'='identidad_y_limites_documentales'
    AND att#>>'{identidad_planilla,article_id}'=article
    AND att#>>'{paquete,radicado}'=docket AND att#>>'{paquete,url_original}'=decision
    AND EXISTS (SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(att->'paginas_fuente')='array'
      THEN att->'paginas_fuente' ELSE '[]'::jsonb END) pg WHERE pg='1'::jsonb)
    AND (SELECT count(*) FILTER (WHERE d->>'tipo'='estado')=1
      AND count(*) FILTER (WHERE d->>'tipo'='providencia')=1
      AND bool_or(d->>'tipo'='estado' AND d->>'url_original'=sheet AND d->'lectura_comprobada'='true'::jsonb
        AND CASE WHEN d->>'paginas_renderizadas' ~ '^[0-9]{1,6}$' THEN (d->>'paginas_renderizadas')::integer >= sheet_page END)
      AND bool_or(d->>'tipo'='providencia' AND d->>'url_original'=decision AND d->'lectura_comprobada'='true'::jsonb
        AND CASE WHEN d->>'paginas_renderizadas' ~ '^[0-9]{1,6}$' THEN (d->>'paginas_renderizadas')::integer >= 1 END)
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(att->'originales')='array'
        THEN att->'originales' ELSE '[]'::jsonb END) d), false) FROM urls;
$$;
REVOKE ALL ON FUNCTION public.pp_order_originals_match(jsonb,text,text,text,text,text,integer) FROM PUBLIC, anon, authenticated;

-- A reviewer reads and hashes BOTH original PDFs before submitting their exact page readings.
CREATE FUNCTION public.pp_record_reviewed_order_date(
  pub_id uuid, docket text, article text, sheet_sha text, order_sha text,
  sheet_page integer, sheet_date date, order_date date, header_line text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  p public.work_item_publicaciones;
  old_review public.pp_reviewed_order_dates;
  before_date text;
  expected_suffix text;
  month_names constant text[] := ARRAY['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
BEGIN
  SELECT * INTO STRICT p FROM public.work_item_publicaciones WHERE id=pub_id FOR UPDATE;
  IF (p.is_archived IS NOT TRUE AND lower(p.source) IN ('pp','publicaciones') AND lower(p.tipo_publicacion) IN ('auto','providencia')
      AND EXISTS (SELECT FROM public.work_items w WHERE w.id=p.work_item_id AND w.radicado_digits=docket)
      AND public.pp_order_originals_match(p.raw_data,p.pdf_url,docket,article,sheet_sha,order_sha,sheet_page)) IS NOT TRUE THEN
    RAISE EXCEPTION 'PP_ORDER_ORIGINALS_MISMATCH';
  END IF;
  -- Verify a full case caption and court before exactly one standalone date heading;
  -- a citation in the reasons, a date in the caption or another docket is insufficient.
  before_date := split_part(p.raw_data#>>'{raw_data,texto_auto}', header_line, 1);
  expected_suffix := format(', %s de %s de %s', extract(day from order_date)::int,
    month_names[extract(month from order_date)::int], extract(year from order_date)::int);
  IF (docket ~ '^[0-9]{23}$' AND article ~ '^[0-9]{1,30}$'
      AND sheet_sha ~ '^[0-9a-f]{64}$' AND order_sha ~ '^[0-9a-f]{64}$' AND sheet_page > 0
      AND sheet_date<>order_date AND p.raw_data#>>'{raw_data,fecha_iso}'=to_char(sheet_date,'YYYY-MM-DD')
      AND p.raw_data#>>'{raw_data,fecha}'=to_char(sheet_date,'DD/MM/YYYY')
      AND length(header_line) BETWEEN 10 AND 140
      AND split_part(header_line,',',1) ~ '^[A-Za-zÁÉÍÓÚÜÑáéíóúüñ][A-Za-zÁÉÍÓÚÜÑáéíóúüñ .-]{1,70}$'
      AND lower(header_line)=lower(split_part(header_line,',',1)) || expected_suffix
      AND (SELECT count(*) FROM regexp_split_to_table(p.raw_data#>>'{raw_data,texto_auto}', E'\n') ln
           WHERE btrim(ln,E' \t\r')=header_line)=1
      AND EXISTS (SELECT FROM regexp_split_to_table(before_date,E'\n') ln WHERE
          lower(btrim(ln)) ~ '^radica' AND regexp_replace(ln,'[^0-9]','','g')=docket)
      AND before_date ~* '(^|\n)[[:blank:]]*(juzgado|tribunal|consejo)[[:blank:]]'
      AND before_date !~* '(^|\n)[[:blank:]]*(antecedentes|consideraciones|resuelve|decide|agréguese|notifíquese)([[:space:]:.]|$)'
      AND (p.fecha_providencia IS NULL OR (p.fecha_providencia AT TIME ZONE 'UTC')::date IN (sheet_date,order_date))) IS NOT TRUE THEN
    RAISE EXCEPTION 'PP_ORDER_DATE_REVIEW_MISMATCH';
  END IF;
  SELECT * INTO old_review FROM public.pp_reviewed_order_dates r
    WHERE r.publication_id=pub_id AND r.sheet_sha256=sheet_sha AND r.order_sha256=order_sha;
  IF FOUND THEN
    IF ROW(old_review.work_item_id, old_review.docket, old_review.article, old_review.sheet_page, old_review.sheet_row_date,
      old_review.printed_order_date, old_review.header_line) IS DISTINCT FROM
      ROW(p.work_item_id, docket, article, sheet_page, sheet_date, order_date, header_line) THEN
      RAISE EXCEPTION 'PP_ORDER_DATE_EXISTING_REVIEW_CONFLICT';
    END IF;
    RETURN 'already_reviewed';
  END IF;
  INSERT INTO public.pp_reviewed_order_dates(publication_id,work_item_id,docket,article,sheet_sha256,order_sha256,reviewed_pdf_url,
    sheet_page,order_page,sheet_row_date,printed_order_date,previous_order_date,header_line)
    VALUES(pub_id,p.work_item_id,docket,article,sheet_sha,order_sha,p.pdf_url,sheet_page,1,sheet_date,order_date,p.fecha_providencia,header_line);
  UPDATE public.work_item_publicaciones SET fecha_providencia=(order_date + time '12:00') AT TIME ZONE 'UTC'
    WHERE id=pub_id AND (fecha_providencia AT TIME ZONE 'UTC')::date IS DISTINCT FROM order_date;
  RETURN 'reviewed';
END $$;
REVOKE ALL ON FUNCTION public.pp_record_reviewed_order_date(uuid,text,text,text,text,integer,date,date,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.pp_record_reviewed_order_date(uuid,text,text,text,text,integer,date,date,text) TO service_role;

-- Only a replay for the same case, article and two original PDF objects may reuse a reading.
CREATE FUNCTION public.pp_preserve_reviewed_order_date() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE confirmed date;
BEGIN
  IF NEW.is_archived IS TRUE OR (lower(NEW.source) IN ('pp','publicaciones') AND
      lower(NEW.tipo_publicacion) IN ('auto','providencia')) IS NOT TRUE THEN RETURN NEW; END IF;
  SELECT r.printed_order_date INTO confirmed FROM public.pp_reviewed_order_dates r
    JOIN public.work_items w ON w.id=r.work_item_id AND w.radicado_digits=r.docket
    WHERE r.publication_id=NEW.id AND r.work_item_id=NEW.work_item_id
      AND public.pp_order_originals_match(NEW.raw_data,NEW.pdf_url,r.docket,r.article,r.sheet_sha256,r.order_sha256,r.sheet_page);
  IF confirmed IS NOT NULL AND (NEW.fecha_providencia AT TIME ZONE 'UTC')::date IS DISTINCT FROM confirmed THEN
    NEW.fecha_providencia := (confirmed + time '12:00') AT TIME ZONE 'UTC';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.pp_preserve_reviewed_order_date() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER trg_pp_preserve_reviewed_order_date BEFORE UPDATE OF fecha_providencia,raw_data,pdf_url ON public.work_item_publicaciones
  FOR EACH ROW EXECUTE FUNCTION public.pp_preserve_reviewed_order_date();
NOTIFY pgrst, 'reload schema';
