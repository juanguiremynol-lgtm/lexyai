-- Read-only projection checks for the accepted historical pair.
BEGIN;
DO $test$
DECLARE p public.work_item_publicaciones; damaged public.work_item_publicaciones; target record; total int:=0;
BEGIN
  FOR p IN SELECT * FROM public.work_item_publicaciones WHERE work_item_id='d4b65a08-a169-4428-a831-9bc57740bf6a'
    AND provenance?'pp_reviewed_article_files' LOOP
    SELECT * INTO STRICT target FROM public.pp_reviewed_attachment_mirror(p);
    IF NOT EXISTS (SELECT FROM public.estado_attachment_queue q WHERE q.publicacion_id=p.id AND q.remote_url=target.proxy
      AND q.validation_evidence#>>'{original_transport,url}'=target.official
      AND q.validation_evidence#>>'{original_transport,expected_sha256}'=target.sha
      AND q.validation_evidence#>>'{original_transport,document_kind}'=target.role_name
      AND q.validation_evidence#>>'{original_transport,failure}'='origin_http_403'
      AND q.validation_evidence#>>'{reading,sha256}'=target.sha AND q.status='downloaded') THEN
      RAISE EXCEPTION 'Unconfirmed primary copy'; END IF;
    total:=total+1;
    damaged:=p; damaged.source_radicado:='00000000000000000000000';
    IF EXISTS(SELECT FROM public.pp_reviewed_attachment_mirror(damaged)) THEN RAISE EXCEPTION 'Cross-docket mirror'; END IF;
    damaged:=p; damaged.organization_id:='00000000-0000-0000-0000-000000000000';
    IF EXISTS(SELECT FROM public.pp_reviewed_attachment_mirror(damaged)) THEN RAISE EXCEPTION 'Cross-organization mirror'; END IF;
    damaged:=p; damaged.raw_data:=damaged.raw_data-'recuperacion_oficial';
    IF EXISTS(SELECT FROM public.pp_reviewed_attachment_mirror(damaged)) THEN RAISE EXCEPTION 'Missing official proof'; END IF;
    damaged:=p; damaged.tipo_publicacion:='Traslado';
    IF EXISTS(SELECT FROM public.pp_reviewed_attachment_mirror(damaged)) THEN RAISE EXCEPTION 'Wrong document role'; END IF;
    damaged:=p; damaged.provenance:=jsonb_set(damaged.provenance,ARRAY['pp_reviewed_article_files',
      CASE WHEN target.role_name='estado' THEN 'sheet' ELSE 'order' END,'sha256'],to_jsonb(repeat('a',64)));
    damaged.raw_data:=jsonb_set(damaged.raw_data,'{pp_reviewed_article_files}',damaged.provenance->'pp_reviewed_article_files');
    IF EXISTS(SELECT FROM public.pp_reviewed_attachment_mirror(damaged)) THEN RAISE EXCEPTION 'Wrong digest'; END IF;
  END LOOP;
  IF total<>2 THEN RAISE EXCEPTION 'Expected both reviewed roles'; END IF;
END $test$;
SELECT 2 AS authenticated_originals,10 AS mismatched_inputs_refused;
ROLLBACK;
