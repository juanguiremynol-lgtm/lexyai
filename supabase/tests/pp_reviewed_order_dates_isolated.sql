-- psql -X -v ON_ERROR_STOP=1 -d EMPTY_DISPOSABLE_DATABASE -f this_file
\set ON_ERROR_STOP on
BEGIN;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE TABLE public.work_items(id uuid primary key, radicado_digits text);
CREATE TABLE public.work_item_publicaciones(id uuid primary key, work_item_id uuid, source text, tipo_publicacion text,
  raw_data jsonb, fecha_providencia timestamptz, fecha_fijacion timestamptz, published_at timestamptz, is_archived boolean, pdf_url text);
ALTER TABLE public.work_item_publicaciones ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.work_item_publicaciones TO authenticated;
CREATE POLICY own_read ON public.work_item_publicaciones FOR SELECT TO authenticated
  USING (work_item_id::text=current_setting('test.visible_id',true));
\ir ../migrations/20261130232000_pp_reviewed_order_dates.sql

INSERT INTO public.work_items VALUES ('00000000-0000-4000-8000-000000000001','00000000000000000000001');
WITH urls AS (
  SELECT 'https://storage.googleapis.com/andromeda-pp-documentos-2026/00000000000000000000001/raw/' AS base
), docs AS (
  SELECT base||'estados/'||repeat('a',64)||'.pdf' AS sheet, base||'actuaciones/123/'||repeat('b',64)||'.pdf' AS decision FROM urls
), native AS (
  SELECT jsonb_build_object('estado',jsonb_build_object('article_id','123'),'paquete',jsonb_build_object('radicado',w.radicado_digits),
    'fecha','02/03/2024','fecha_iso','2024-03-02',
    'texto_auto', E'Radicación: 00000000000000000000001\nJUZGADO DE PRUEBA\nBogotá, 1 de marzo de 2024\nRESUELVE',
    'documento_atribucion',jsonb_build_object('radicado',w.radicado_digits,'criterio','identidad_y_limites_documentales',
      'identidad_planilla',jsonb_build_object('article_id','123'),
      'paquete',jsonb_build_object('radicado',w.radicado_digits,'url_original',docs.decision),
      'paginas_fuente',jsonb_build_array(1),
      'originales',jsonb_build_array(
        jsonb_build_object('tipo','estado','url_original',docs.sheet,'lectura_comprobada',true,'paginas_renderizadas',3),
        jsonb_build_object('tipo','providencia','url_original',docs.decision,'lectura_comprobada',true,'paginas_renderizadas',1)
      ))) AS native FROM public.work_items w,docs
) INSERT INTO public.work_item_publicaciones
  SELECT ('00000000-0000-4000-8000-00000000000'||n)::uuid,'00000000-0000-4000-8000-000000000001','publicaciones',
    CASE WHEN n=4 THEN 'Estado' ELSE 'Providencia' END,jsonb_build_object('article_id','123','raw_data',native,'pdf_url',docs.decision),
    '2024-03-02 12:00Z','2024-03-04 12:00Z','2024-03-04 12:00Z',false,docs.decision FROM native,docs,generate_series(2,4) n;

CREATE FUNCTION pg_temp.submit(pub int DEFAULT 2, sha text DEFAULT repeat('b',64), pg int DEFAULT 2,
  ord_date date DEFAULT '2024-03-01', ln text DEFAULT 'Bogotá, 1 de marzo de 2024')
  RETURNS text LANGUAGE sql AS $$
    SELECT public.pp_record_reviewed_order_date(('00000000-0000-4000-8000-00000000000'||pub)::uuid,
      '00000000000000000000001','123',repeat('a',64),sha,pg,'2024-03-02',ord_date,ln);
$$;

CREATE FUNCTION pg_temp.must_reject(stmt text, reason text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN EXECUTE stmt;
  EXCEPTION WHEN raise_exception THEN IF SQLERRM=reason THEN RETURN; END IF; RAISE;
  END;
  RAISE EXCEPTION 'Unexpected approval for %',stmt;
END $$;
SELECT pg_temp.must_reject('SELECT pg_temp.submit(4)','PP_ORDER_ORIGINALS_MISMATCH');
SELECT pg_temp.must_reject('SELECT pg_temp.submit(2,repeat(''c'',64))','PP_ORDER_ORIGINALS_MISMATCH');
SELECT pg_temp.must_reject('SELECT pg_temp.submit(2,pg=>4)','PP_ORDER_ORIGINALS_MISMATCH');
SELECT pg_temp.must_reject('SELECT pg_temp.submit(2,ord_date=>''2024-03-03'')','PP_ORDER_DATE_REVIEW_MISMATCH');
UPDATE public.work_item_publicaciones SET raw_data=jsonb_set(raw_data,'{raw_data,texto_auto}',
  to_jsonb(E'JUZGADO\nRadicación: 00000000000000000000009\nBogotá, 1 de marzo de 2024'::text)) WHERE right(id::text,1)='3';
SELECT pg_temp.must_reject('SELECT pg_temp.submit(3)','PP_ORDER_DATE_REVIEW_MISMATCH');
UPDATE public.work_item_publicaciones SET raw_data=jsonb_set(raw_data,'{raw_data,texto_auto}',
  to_jsonb(E'Radicación: 00000000000000000000001\nJUZGADO DE PRUEBA\nCita de Bogotá, 1 de marzo de 2024.'::text))
  WHERE right(id::text,1)='3';
SELECT pg_temp.must_reject('SELECT pg_temp.submit(3)','PP_ORDER_DATE_REVIEW_MISMATCH');
UPDATE public.work_item_publicaciones SET raw_data=jsonb_set(raw_data,'{raw_data,texto_auto}',
  to_jsonb(E'Radicación: 00000000000000000000001\nJUZGADO DE PRUEBA\nCONSIDERACIONES\nBogotá, 1 de marzo de 2024'::text))
  WHERE right(id::text,1)='3';
SELECT pg_temp.must_reject('SELECT pg_temp.submit(3)','PP_ORDER_DATE_REVIEW_MISMATCH');
DO $$ BEGIN
  ASSERT pg_temp.submit()='reviewed';
  ASSERT pg_temp.submit()='already_reviewed';
  ASSERT (SELECT count(*)=1 FROM public.pp_reviewed_order_dates);
  ASSERT (SELECT previous_order_date='2024-03-02 12:00Z' AND sheet_row_date='2024-03-02'
    AND printed_order_date='2024-03-01' FROM public.pp_reviewed_order_dates);
  ASSERT (SELECT fecha_providencia='2024-03-01 12:00Z' AND fecha_fijacion='2024-03-04 12:00Z'
    AND published_at='2024-03-04 12:00Z' AND raw_data#>>'{raw_data,fecha_iso}'='2024-03-02'
    FROM public.work_item_publicaciones WHERE right(id::text,1)='2');
  ASSERT (SELECT count(*)=2 FROM public.work_item_publicaciones WHERE fecha_providencia='2024-03-02 12:00Z');
  ASSERT NOT has_function_privilege('authenticated','public.pp_record_reviewed_order_date(uuid,text,text,text,text,integer,date,date,text)','EXECUTE');
  ASSERT NOT has_table_privilege('authenticated','public.pp_reviewed_order_dates','INSERT');
END $$;
SELECT pg_temp.must_reject('SELECT pg_temp.submit(2,pg=>3)','PP_ORDER_DATE_EXISTING_REVIEW_CONFLICT');
UPDATE public.work_item_publicaciones SET fecha_providencia='2024-03-02 12:00Z' WHERE right(id::text,1)='2';
DO $$ BEGIN ASSERT (SELECT fecha_providencia='2024-03-01 12:00Z' FROM public.work_item_publicaciones WHERE right(id::text,1)='2'); END $$;
-- A legitimately replaced PDF must not inherit the old certificate.
UPDATE public.work_item_publicaciones SET raw_data=jsonb_set(raw_data,'{raw_data,documento_atribucion,originales,1,url_original}',
  to_jsonb('https://example.invalid/new.pdf'::text)), fecha_providencia='2024-03-03 12:00Z' WHERE right(id::text,1)='2';
DO $$ BEGIN ASSERT (SELECT fecha_providencia='2024-03-03 12:00Z' FROM public.work_item_publicaciones WHERE right(id::text,1)='2'); END $$;
SET LOCAL ROLE authenticated;
DO $$ BEGIN ASSERT (SELECT count(*)=0 FROM public.pp_reviewed_order_dates); END $$;
SET LOCAL test.visible_id='00000000-0000-4000-8000-000000000001';
DO $$ BEGIN ASSERT (SELECT count(*)=1 FROM public.pp_reviewed_order_dates); END $$;
RESET ROLE;
DELETE FROM public.work_item_publicaciones WHERE right(id::text,1)='2';
DO $$ BEGIN ASSERT (SELECT count(*)=0 FROM public.pp_reviewed_order_dates); END $$;
ALTER TABLE public.work_item_publicaciones ADD COLUMN pdf_storage_path text;
CREATE SCHEMA storage;
CREATE TABLE storage.objects (bucket_id text, name text, version text, metadata jsonb);
\ir ../migrations/20261130235000_pp_reviewed_standalone_order_dates.sql
WITH fixture AS (
  SELECT raw_data,raw_data#>'{raw_data,documento_atribucion,originales,1}' doc,
    'https://publicaciones-procesales-api-11974381924.us-central1.run.app/pdf/' ||
      rtrim(translate(replace(encode(convert_to('00000000000000000000001/raw/actuaciones/123/'||repeat('b',64)||'.pdf','UTF8'),
        'base64'),E'\n',''),'+/','-_'),'=') proxy
  FROM public.work_item_publicaciones WHERE right(id::text,1)='4'
) INSERT INTO public.work_item_publicaciones
  SELECT '00000000-0000-4000-8000-000000000005','00000000-0000-4000-8000-000000000001','publicaciones','Providencia',
    jsonb_set(jsonb_set(jsonb_set(jsonb_set(raw_data || jsonb_build_object('pdf_url',proxy),'{raw_data,documento_atribucion,originales}',
      jsonb_build_array(doc)),'{raw_data,documento_atribucion,paquete,tipo_original}','"providencia"'),
      '{raw_data,documentos_pdf}',jsonb_build_array(jsonb_build_object('tipo','auto','titulo','order.pdf','pdf_url',proxy))),
      '{raw_data,texto_auto}',to_jsonb(E'Radicación: 00000000000000000000001\nJUZGADO DE PRUEBA\nBogotá, 1 de marzo de 2024'::text)),
    '2024-03-02 12:00Z','2024-03-03 12:00Z','2024-03-04 12:00Z',false,proxy,'00000000-0000-4000-8000-000000000005/cached.pdf'
  FROM fixture;
INSERT INTO storage.objects VALUES ('estado-attachments','00000000-0000-4000-8000-000000000005/cached.pdf','one',
  '{"size":"250","eTag":"content","mimetype":"application/pdf"}');
CREATE FUNCTION pg_temp.single(sha text DEFAULT repeat('b',64),gen text DEFAULT 'one',header text DEFAULT 'Bogotá, 1 de marzo de 2024')
  RETURNS text LANGUAGE sql AS $$
    SELECT public.pp_record_standalone_order_date('00000000-0000-4000-8000-000000000005','00000000000000000000001',
      '123',repeat('b',64),sha,gen,'content',250,'2024-03-01',header);
$$;
SELECT pg_temp.must_reject('SELECT pg_temp.single(sha=>repeat(''c'',64))','PP_STANDALONE_BYTES_MISMATCH');
SELECT pg_temp.must_reject('SELECT pg_temp.single(gen=>''two'')','PP_STANDALONE_BYTES_MISMATCH');
SELECT pg_temp.must_reject('SELECT pg_temp.single(header=>''Otra, 1 de marzo de 2024'')','PP_STANDALONE_HEADER_MISMATCH');
DO $$ BEGIN
  ASSERT pg_temp.single()='reviewed';
  ASSERT pg_temp.single()='already_reviewed';
  ASSERT (SELECT count(*)=1 FROM public.pp_reviewed_standalone_order_dates);
  ASSERT (SELECT previous_order_date='2024-03-02 12:00Z' AND provider_date='2024-03-02' AND printed_order_date='2024-03-01'
    FROM public.pp_reviewed_standalone_order_dates);
  ASSERT (SELECT fecha_providencia='2024-03-01 12:00Z' AND fecha_fijacion='2024-03-03 12:00Z' AND published_at='2024-03-04 12:00Z'
    FROM public.work_item_publicaciones WHERE right(id::text,1)='5');
  ASSERT NOT has_function_privilege('authenticated','public.pp_record_standalone_order_date(uuid,text,text,text,text,text,text,bigint,date,text)','execute');
END $$;
UPDATE public.work_item_publicaciones SET fecha_providencia='2024-03-02 12:00Z' WHERE right(id::text,1)='5';
DO $$ BEGIN ASSERT (SELECT fecha_providencia='2024-03-01 12:00Z' FROM public.work_item_publicaciones WHERE right(id::text,1)='5'); END $$;
ALTER TABLE public.work_items ADD COLUMN owner_id uuid, ADD COLUMN organization_id uuid;
UPDATE public.work_items SET owner_id='00000000-0000-4000-8000-000000000001';
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('test.caller',true),'')::uuid$$;
CREATE FUNCTION public.is_business_org_admin(uuid) RETURNS boolean LANGUAGE sql AS $$SELECT false$$;
\ir ../migrations/20261201022000_pp_reviewed_date_reader.sql
SET LOCAL ROLE authenticated;
DO $$ BEGIN ASSERT NOT EXISTS (SELECT FROM public.pp_current_reviewed_order_dates(ARRAY['00000000-0000-4000-8000-000000000005']::uuid[])); END $$;
SET LOCAL test.caller='00000000-0000-4000-8000-000000000001';
DO $$ BEGIN ASSERT (SELECT compared_source='dato_proveedor' AND printed_order_date='2024-03-01' AND compared_date='2024-03-02'
  AND sheet_sha256 IS NULL AND sheet_page IS NULL FROM public.pp_current_reviewed_order_dates(ARRAY['00000000-0000-4000-8000-000000000005']::uuid[])); END $$;
SET LOCAL test.caller='00000000-0000-4000-8000-000000000009';
DO $$ BEGIN ASSERT NOT EXISTS (SELECT FROM public.pp_current_reviewed_order_dates(ARRAY['00000000-0000-4000-8000-000000000005']::uuid[])); END $$;
RESET ROLE;
UPDATE storage.objects SET version='different-copy';
SET LOCAL test.caller='00000000-0000-4000-8000-000000000001';
DO $$ BEGIN ASSERT NOT EXISTS (SELECT FROM public.pp_current_reviewed_order_dates(ARRAY['00000000-0000-4000-8000-000000000005']::uuid[])); END $$;
UPDATE public.work_item_publicaciones SET fecha_providencia='2024-03-05 12:00Z' WHERE right(id::text,1)='5';
DO $$ BEGIN ASSERT (SELECT fecha_providencia='2024-03-05 12:00Z' FROM public.work_item_publicaciones WHERE right(id::text,1)='5'); END $$;
DELETE FROM public.work_item_publicaciones WHERE right(id::text,1)='5';
DO $$ BEGIN ASSERT (SELECT count(*)=0 FROM public.pp_reviewed_standalone_order_dates); END $$;
ROLLBACK;
