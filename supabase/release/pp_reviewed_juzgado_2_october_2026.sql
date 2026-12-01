-- Apply inside a single transaction, after checking the two official downloads
-- and their content-addressed originals. This does not update any source run.
DO $operation$
DECLARE
  wi constant uuid := 'd4b65a08-a169-4428-a831-9bc57740bf6a';
  org constant uuid := 'a0000000-0000-0000-0000-000000000001';
  docket constant text := '05001400300220190003700';
  primary_article constant text := '276130835';
  sheet_sha constant text := 'ec5854d7c3f509169c78a55d5871c0ee3ab0c2728904b73fb88c45b248b038fa';
  order_sha constant text := '85644561a5dade63d03d6f1f4227f7a17b642df115156fecda8b042ab4eb3b79';
  official constant text := 'https://publicacionesprocesales.ramajudicial.gov.co';
  portlet constant text := 'co_com_avanti_efectosProcesales_PublicacionesEfectosProcesalesPortletV2_INSTANCE_BIyXQFHVaYaq';
  detail constant text := official || '/web/publicaciones-procesales/inicio?p_p_id=' || portlet ||
    '&p_p_lifecycle=0&p_p_state=normal&p_p_mode=view&_' || portlet ||
    '_jspPage=%2FMETA-INF%2Fresources%2Fdetail.jsp&_' || portlet || '_articleId=';
  archive constant text := 'https://storage.googleapis.com/andromeda-pp-documentos-2026/'||docket||'/raw/';
  sheet constant jsonb := jsonb_build_object('sha256',sheet_sha,'bytes',151004,'pages',18,
    'original',archive||'estados/'||sheet_sha||'.pdf',
    'official',official||'/c/document_library/get_file?uuid=fad9396c-115f-a0be-b407-4bf16352bc8c&groupId=6098902',
    'filename','juzgado municipal - civil 002 medellin_27-10-2026.pdf','case_pages',jsonb_build_array(1));
  decision constant jsonb := jsonb_build_object('sha256',order_sha,'bytes',73608,'pages',2,
    'original',archive||'actuaciones/'||primary_article||'/'||order_sha||'.pdf',
    'official',official||'/c/document_library/get_file?uuid=52399e6f-737c-1054-ff04-6feb49209072&groupId=6098902',
    'filename','2019-00037 IncorporaAtiendeSolicitudOrdenaNotificarxS (1).pdf','case_pages',jsonb_build_array(1,2));
  articles jsonb;
  review jsonb;
  item record;
  doc jsonb;
  raw jsonb;
  rec jsonb;
  result jsonb;
  identity_count integer;
  mirrored boolean;
  publication public.work_item_publicaciones;
  ts constant text := '2026-10-27T12:00:00.000Z';
  comment_state constant text := 'Estado impreso 179, página 1, primera fila. Las dos fichas del portal lo identifican como 180. Publicación y fijación: 27/10/2026. La fila indica 26/10/2026 como fecha del auto.';
  comment_order constant text := 'Auto fechado el 23/10/2026. La planilla indica 26/10/2026 y la firma acredita generación electrónica el 26/10/2026. Incorpora un memorial, atiende una solicitud y ordena a Secretaría comunicar la designación del curador. Estado impreso 179; fichas del portal 180.';
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('pp-reviewed-article-files:'||wi::text,0));
  IF NOT EXISTS (SELECT FROM public.work_items WHERE id=wi AND organization_id=org AND radicado_digits=docket) THEN
    RAISE EXCEPTION 'PP_REVIEWED_WORK_ITEM_MISMATCH';
  END IF;
  SELECT jsonb_agg(jsonb_build_object('article_id',a,'detail_url',detail||a,'portal_number','180',
    'portal_publication','2026-10-27','portal_state_date','2026-10-27','folder_id','276121358',
    'detail_snapshot_sha256',s,'order_original',archive||'actuaciones/'||a||'/'||order_sha||'.pdf') ORDER BY a)
    INTO articles FROM (VALUES
      ('276130835','ca11fa902ad1ebd6f63a8963275d9825fd95b98b37c69b0e875636853ea72b90'),
      ('276257879','a75ad1ca620fb08e1e7e67c38dbf9ecf8968b8191d3b04fa748e561621e21514')
    ) AS v(a,s);
  review := jsonb_build_object('docket',docket,'articles',articles,'primary_article',primary_article,
    'sheet_number','179','printed_fixation','2026-10-27','sheet_row_date','2026-10-26',
    'sheet_page',1,'sheet_row',1,'printed_order_date','2026-10-23','order_page',1,
    'order_header','Medellín, veintitrés (23) de octubre de dos mil veintiséis (2026)',
    'electronic_signature_generation','26/10/2026 02:43:51 PM','signature_page',2,
    'sheet',sheet,'order',decision);
  FOR item IN SELECT * FROM (VALUES
    ('Estado Electrónico','estado','Notificación por Estado No.180 de 27 de octubre de 2026',
       'pub_d4b65a08_044ae38a3820a6f2',comment_state,sheet),
    ('Providencia','auto','Providencia 2019-00037 IncorporaAtiendeSolicitudOrdenaNotificarxS (1).pdf — 2026-10-23',
       'pub_d4b65a08_76628882151ff866',comment_order,decision)
  ) AS facts(kind,role,title,fingerprint,annotation,document) LOOP
    doc := item.document;
    raw := jsonb_build_object('article_id',primary_article,'tipo',item.kind,'titulo',item.title,
      'url',detail||primary_article,'pdf_url',doc->>'official','fuente','portal_oficial_publicaciones_procesales',
      'run_type','historical','historical_replay',true,'pp_reviewed_article_files',review,
      'estado_numero','179','planilla_sin_documento',false,
      'recuperacion_oficial',jsonb_build_array(jsonb_build_object('url',doc->>'official',
        'sha256',doc->>'sha256','article_id',primary_article,'id_despacho',left(docket,12),
        'fecha','2026-10-27','bytes',doc->'bytes','paginas',doc->'pages')),
      'raw_data',jsonb_build_object('estado',jsonb_build_object('article_id',primary_article,'numero','179',
        'numero_declarado_portal','180','fecha_publicacion_portal','2026-10-27','fecha_fijacion_impresa','2026-10-27',
        'fecha_estado_declarada_portal','2026-10-27','pdf_url',sheet->>'official'),
        'fecha_providencia_impresa','2026-10-23','fecha_auto_fila_planilla','2026-10-26',
        'gcs_url_pdf_actuacion',decision->>'original','gcs_url_pdf_estado',sheet->>'original',
        'paquete',jsonb_build_object('radicado',docket,'url_original',decision->>'original'),
        'documentos_pdf',jsonb_build_array(jsonb_build_object('tipo','estado','pdf_url',sheet->>'official'),
                                         jsonb_build_object('tipo','auto','pdf_url',decision->>'official'))));
    rec := jsonb_build_object('work_item_id',wi,'organization_id',org,'source_radicado',docket,
      'source','publicaciones','sources',jsonb_build_array('publicaciones'),'tipo_publicacion',item.kind,
      'title',item.title,'annotation',item.annotation,'hash_fingerprint',item.fingerprint,
      'published_at',ts,'fecha_fijacion',ts,'fecha_providencia','2026-10-23T12:00:00.000Z',
      'pdf_url',doc->>'official','pdf_available',false,'entry_url',detail||primary_article,
      'date_source','api_explicit','date_confidence','high','raw_schema_version','publicaciones_v3','raw_data',raw);
    SELECT count(*) INTO identity_count FROM public.work_item_publicaciones p WHERE p.work_item_id=wi
      AND (p.hash_fingerprint=item.fingerprint OR (p.tipo_publicacion=item.kind AND
         (p.raw_data->>'article_id' IN ('276130835','276257879') OR p.pdf_url=doc->>'official')));
    IF identity_count>1 THEN RAISE EXCEPTION 'PP_REVIEWED_AMBIGUOUS_ROWS'; END IF;
    SELECT * INTO publication FROM public.work_item_publicaciones p WHERE p.work_item_id=wi
      AND (p.hash_fingerprint=item.fingerprint OR (p.tipo_publicacion=item.kind AND
         (p.raw_data->>'article_id' IN ('276130835','276257879') OR p.pdf_url=doc->>'official')))
      ORDER BY p.id LIMIT 1 FOR UPDATE;
    IF FOUND THEN
      -- A regional 403 may promote the verified native mirror. Its original
      -- portal link and failure remain bound to this same attachment claim.
      SELECT EXISTS (SELECT FROM public.estado_attachment_queue q WHERE q.publicacion_id=publication.id
        AND q.work_item_id=wi AND q.organization_id=org AND q.remote_url=publication.pdf_url
        AND q.validation_evidence#>>'{original_transport,url}'=doc->>'official'
        AND q.validation_evidence#>>'{original_transport,expected_sha256}'=doc->>'sha256'
        AND q.validation_evidence#>>'{original_transport,replacement}'=publication.pdf_url
        AND q.validation_evidence#>>'{original_transport,failure}'='origin_http_403') INTO mirrored;
      IF publication.provenance->'pp_reviewed_article_files' IS DISTINCT FROM review OR publication.is_archived
        OR publication.organization_id<>org OR (publication.pdf_url IS DISTINCT FROM (doc->>'official') AND NOT mirrored)
        OR publication.hash_fingerprint<>item.fingerprint THEN RAISE EXCEPTION 'PP_REVIEWED_EXISTING_ROW_CONFLICT'; END IF;
    ELSE
      result := public.rpc_upsert_work_item_publicaciones(rec);
      IF (result->>'inserted_count')::int<>1 OR nullif(result->>'persisted_publicacion_id','') IS NULL THEN
        RAISE EXCEPTION 'PP_REVIEWED_INSERT_FAILED %',result; END IF;
      SELECT * INTO STRICT publication FROM public.work_item_publicaciones WHERE id=(result->>'persisted_publicacion_id')::uuid
        AND work_item_id=wi AND organization_id=org AND tipo_publicacion=item.kind AND hash_fingerprint=item.fingerprint;
      IF publication.discovery_type IS DISTINCT FROM 'HISTORICO_DETECTADO' OR publication.is_notifiable IS NOT FALSE
        OR NOT EXISTS (SELECT FROM public.pub_deadline_outcomes o WHERE o.publicacion_id=publication.id
          AND o.outcome='NO_RULE_APPLIED' AND o.deadline_id IS NULL)
        OR EXISTS (SELECT FROM public.pub_deadline_outcomes o WHERE o.publicacion_id=publication.id
          AND (o.outcome<>'NO_RULE_APPLIED' OR o.deadline_id IS NOT NULL)) THEN
        RAISE EXCEPTION 'PP_REVIEWED_HISTORICAL_TERM_REQUIRES_REVIEW'; END IF;
      UPDATE public.work_item_publicaciones SET provenance=coalesce(provenance,'{}')||jsonb_build_object('pp_reviewed_article_files',review)
        WHERE id=publication.id;
    END IF;
    INSERT INTO public.estado_attachment_queue(work_item_id,publicacion_id,organization_id,remote_url,filename)
      VALUES(wi,publication.id,org,publication.pdf_url,doc->>'filename') ON CONFLICT(publicacion_id,remote_url) DO NOTHING;
  END LOOP;
END $operation$;
