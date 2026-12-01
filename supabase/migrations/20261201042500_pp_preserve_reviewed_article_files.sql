-- Attribute reviewed role-specific files to their source articles even when a
-- later provider replay announces the same estado without its planilla.
CREATE OR REPLACE FUNCTION public.pp_preserve_reviewed_article_files()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  review jsonb := OLD.provenance->'pp_reviewed_article_files';
  native jsonb := NEW.raw_data->'raw_data';
  incoming_article text := NEW.raw_data->>'article_id';
  alias jsonb;
  order_url text;
  sheet_proxy text;
  order_proxy text;
BEGIN
  IF NEW.is_archived IS TRUE OR NEW.raw_data IS NOT DISTINCT FROM OLD.raw_data THEN RETURN NEW; END IF;
  IF NEW.work_item_id IS DISTINCT FROM OLD.work_item_id OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
    OR NEW.hash_fingerprint IS DISTINCT FROM OLD.hash_fingerprint OR NEW.tipo_publicacion IS DISTINCT FROM OLD.tipo_publicacion
    OR NEW.source IS DISTINCT FROM 'publicaciones' OR OLD.source IS DISTINCT FROM NEW.source THEN
    RAISE EXCEPTION 'PP_REVIEWED_ARTICLE_IDENTITY_CHANGED';
  END IF;
  SELECT a INTO alias FROM jsonb_array_elements(review->'articles') a
    WHERE a->>'article_id'=incoming_article;
  order_url := alias->>'order_original';
  sheet_proxy := 'https://publicaciones-procesales-api-11974381924.us-central1.run.app/pdf/' ||
    rtrim(translate(replace(encode(convert_to(split_part(review#>>'{sheet,original}',
      'https://storage.googleapis.com/andromeda-pp-documentos-2026/',2),'UTF8'),'base64'),E'\n',''),'+/','-_'),'=');
  order_proxy := 'https://publicaciones-procesales-api-11974381924.us-central1.run.app/pdf/' ||
    rtrim(translate(replace(encode(convert_to(split_part(order_url,
      'https://storage.googleapis.com/andromeda-pp-documentos-2026/',2),'UTF8'),'base64'),E'\n',''),'+/','-_'),'=');
  IF (alias IS NOT NULL AND order_url IS NOT NULL
    AND native#>>'{estado,article_id}'=incoming_article
    AND native#>>'{paquete,radicado}'=review->>'docket'
    AND native->>'gcs_url_pdf_actuacion'=order_url
    AND native#>>'{paquete,url_original}'=order_url
    AND native#>>'{estado,fecha_publicacion_portal}'=alias->>'portal_publication'
    AND (native#>>'{estado,numero}') IN (review->>'sheet_number',alias->>'portal_number')
    AND (nullif(native#>>'{estado,fecha_fijacion_impresa}','') IS NULL
      OR native#>>'{estado,fecha_fijacion_impresa}'=review->>'printed_fixation')
    AND (nullif(native->>'fecha_providencia_impresa','') IS NULL
      OR native->>'fecha_providencia_impresa'=review->>'printed_order_date')
    AND NOT EXISTS (SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(native->'documentos_pdf')='array'
        THEN native->'documentos_pdf' ELSE '[]'::jsonb END) d WHERE
        (CASE d->>'tipo'
          WHEN 'estado' THEN d->>'pdf_url' IN (review#>>'{sheet,official}', review#>>'{sheet,original}', sheet_proxy)
          WHEN 'auto' THEN d->>'pdf_url' IN (review#>>'{order,official}', order_url, order_proxy)
          ELSE false END) IS NOT TRUE)
    AND (nullif(native->>'gcs_url_pdf_estado','') IS NULL
      OR native->>'gcs_url_pdf_estado'=review#>>'{sheet,original}')
    AND (nullif(native#>>'{estado,pdf_url}','') IS NULL
      OR native#>>'{estado,pdf_url}' IN (review#>>'{sheet,official}',review#>>'{sheet,original}'))) IS NOT TRUE THEN
    RAISE EXCEPTION 'PP_REVIEWED_ARTICLE_NEW_EVIDENCE_REQUIRES_REVIEW';
  END IF;
  -- Preserve the complete earlier record and its proven roles. The two
  -- upstream copies already have their independent source URLs in provenance.
  NEW.raw_data := OLD.raw_data;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.pp_preserve_reviewed_article_files() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_pp_reviewed_article_files ON public.work_item_publicaciones;
CREATE TRIGGER trg_pp_reviewed_article_files BEFORE UPDATE OF raw_data ON public.work_item_publicaciones
  FOR EACH ROW WHEN (OLD.provenance ? 'pp_reviewed_article_files')
  EXECUTE FUNCTION public.pp_preserve_reviewed_article_files();
