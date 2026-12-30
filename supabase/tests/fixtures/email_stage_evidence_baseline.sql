-- Synthetic schema for email_stage_evidence_acceptance.py. Local PostgreSQL only.
-- Table shapes are the subset the functions touch; the function bodies below are
-- verbatim copies of production on 2026-12-30.
DO $$ BEGIN CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS; END $$;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('test.uid', true),'')::uuid $$;
GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
CREATE TYPE workflow_type AS ENUM ('CGP','PETICION','TUTELA','GOV_PROCEDURE','CPACA','LABORAL','PENAL_906','INDETERMINADO','EJECUTIVO');
CREATE TYPE cgp_phase AS ENUM ('FILING','PROCESS'); CREATE TYPE cgp_phase_source AS ENUM ('AUTO','MANUAL');
CREATE TYPE work_item_lifecycle_state AS ENUM ('ACTIVE','PAUSED','CLOSED','ARCHIVED','DELETED');
CREATE FUNCTION f_unaccent(text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$ SELECT translate($1,'áéíóúüñÁÉÍÓÚÜÑ','aeiouunAEIOUUN') $$;
CREATE TABLE org_members(org uuid, uid uuid);
CREATE FUNCTION is_org_member(uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT EXISTS(SELECT 1 FROM org_members WHERE org=$1 AND uid=auth.uid()) $$;
CREATE TABLE work_items(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL, organization_id uuid, workflow_type workflow_type NOT NULL,
  stage text NOT NULL, radicado text, title text, deleted_at timestamptz, lifecycle_state work_item_lifecycle_state NOT NULL DEFAULT 'ACTIVE',
  stage_inference_enabled boolean DEFAULT true, cgp_phase cgp_phase, cgp_phase_source cgp_phase_source, last_stage_change_source text,
  last_stage_change_at timestamptz, last_stage_change_by_user_id uuid, last_stage_suggestion_id uuid, provider_detail_exposure text NOT NULL DEFAULT 'DESCONOCIDO',
  closure_reason text, closure_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE work_item_email_links(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, organization_id uuid, work_item_id uuid NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  message_id text NOT NULL DEFAULT gen_random_uuid()::text, internet_message_id text, direction text NOT NULL DEFAULT 'received', subject text, sender text, received_at timestamptz,
  attachment_names text[], web_link text, matched_by text NOT NULL DEFAULT 'RADICADO', confidence numeric NOT NULL DEFAULT 1, evidence_type text, link_status text NOT NULL DEFAULT 'CONFIRMED',
  created_at timestamptz NOT NULL DEFAULT now(), evidence_meta jsonb, evidence_subtype text, ai_classified boolean NOT NULL DEFAULT false, conflict_flag boolean NOT NULL DEFAULT false,
  UNIQUE(message_id, work_item_id));
CREATE TABLE work_item_email_link_effects(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), link_id uuid NOT NULL REFERENCES work_item_email_links(id) ON DELETE CASCADE, work_item_id uuid NOT NULL,
  user_id uuid NOT NULL, organization_id uuid, effect_type text NOT NULL CHECK (effect_type IN ('DEADLINE_OPENED','DEADLINE_SATISFIED','STAGE_SUGGESTED','EXPEDIENTE_LINK_OFFERED','NOTICIA_INFORMATIVA','HEARING_SUGGESTED')),
  target_table text, target_id uuid, label text, created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX uq_wiel_effects_ident ON work_item_email_link_effects (link_id, effect_type, COALESCE(target_id,'00000000-0000-0000-0000-000000000000'::uuid));
CREATE TABLE work_item_acts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid, organization_id uuid, work_item_id uuid NOT NULL REFERENCES work_items(id), act_date date, event_date date,
  description text NOT NULL, act_type text, source text, source_reference text, hash_fingerprint text NOT NULL DEFAULT gen_random_uuid()::text UNIQUE, workflow_type text, raw_data jsonb,
  source_radicado text, is_archived boolean DEFAULT false, is_future_dated boolean NOT NULL DEFAULT false, requiere_revision_manual boolean NOT NULL DEFAULT false);
CREATE TABLE work_item_publicaciones(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), work_item_id uuid NOT NULL REFERENCES work_items(id), source text NOT NULL, title text NOT NULL, annotation text, pdf_storage_path text,
  raw_data jsonb, source_radicado text, fecha_providencia timestamptz, fecha_fijacion timestamptz, is_archived boolean DEFAULT false, is_future_dated boolean NOT NULL DEFAULT false, requiere_revision_manual boolean NOT NULL DEFAULT false);
CREATE TABLE work_item_stage_suggestions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), work_item_id uuid NOT NULL REFERENCES work_items(id) ON DELETE CASCADE, organization_id uuid NOT NULL, owner_id uuid NOT NULL,
  source_type text NOT NULL, event_fingerprint text, suggested_stage text, confidence numeric NOT NULL, reason text, status text NOT NULL CHECK (status IN ('PENDING','APPLIED','DISMISSED')), created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(), applied_by_user_id uuid, applied_at timestamptz, event_date date, event_text text, dismiss_reason text, is_regression boolean NOT NULL DEFAULT false);
CREATE UNIQUE INDEX idx_work_item_stage_suggestions_unique_pending ON work_item_stage_suggestions (work_item_id, event_fingerprint) WHERE status='PENDING';
CREATE TABLE work_item_deadlines(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid, organization_id uuid, work_item_id uuid, deadline_type text, label text, description text, trigger_event text, trigger_date date,
  deadline_date date, business_days_count int, status text, calculation_meta jsonb, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), UNIQUE(work_item_id, deadline_type, trigger_date));
CREATE TABLE work_item_hearings(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid, work_item_id uuid, custom_name text, scheduled_at timestamptz, auto_detected boolean, status text, extraction_method text, discovery_type text, notes_plain_text text);
CREATE TABLE despacho_coverage(radicado_prefix text, provider_key text, publishes boolean);
CREATE TABLE workflow_stage_transitions(workflow_type text, from_stage_code text, to_stage_code text, active boolean, requires_explicit_user_action boolean);
CREATE TABLE trigger_error_log(id uuid DEFAULT gen_random_uuid(), trigger_name text, table_name text, error_message text, sqlstate text, work_item_id uuid, created_at timestamptz DEFAULT now());
CREATE FUNCTION radicado_instance(text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT right($1,2) $$;
CREATE FUNCTION canon_act_fingerprint(uuid,date,text,text) RETURNS text LANGUAGE sql AS $$ SELECT md5($1::text||$2::text||$3) $$;
CREATE FUNCTION email_subtype_deadline_type(text,text) RETURNS text LANGUAGE sql AS $$ SELECT CASE WHEN $2 IN ('AUTO_ADMISORIO','INADMISION') THEN 'TERMINO_'||$2 END $$;
CREATE FUNCTION compute_deadline_from_rule(d date, text, text) RETURNS TABLE(deadline_date date, days_amount int, day_type text, norma text, requires_manual_review boolean) LANGUAGE sql AS $$ SELECT d+10,10,'HABIL','fixture',false $$;
CREATE FUNCTION despacho_has_coverage_gap(p_radicado text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT EXISTS(SELECT 1 FROM despacho_coverage c WHERE NOT c.publishes AND left(p_radicado,length(c.radicado_prefix))=c.radicado_prefix) $$;
ALTER TABLE work_items ENABLE ROW LEVEL SECURITY; ALTER TABLE work_item_email_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY own ON work_items FOR SELECT TO authenticated USING (owner_id=auth.uid());
CREATE POLICY own ON work_item_email_links FOR SELECT TO authenticated USING (user_id=auth.uid());
GRANT SELECT ON ALL TABLES IN SCHEMA public TO authenticated;

-- Verbatim production functions.
CREATE OR REPLACE FUNCTION public.corroborate_duplicate_stage_suggestion()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  existing_id uuid;
BEGIN
  IF NEW.status <> 'PENDING' THEN
    RETURN NEW;
  END IF;

  SELECT s.id INTO existing_id
    FROM public.work_item_stage_suggestions s
   WHERE s.work_item_id = NEW.work_item_id
     AND s.suggested_stage = NEW.suggested_stage
     AND s.status = 'PENDING'
   ORDER BY s.created_at
   LIMIT 1;

  IF existing_id IS NULL THEN
    RETURN NEW;
  END IF;

  UPDATE public.work_item_stage_suggestions
     SET reason = left(concat_ws(' | ', reason, NEW.reason), 2000),
         confidence = GREATEST(coalesce(confidence, 0), coalesce(NEW.confidence, 0))
   WHERE id = existing_id;

  RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION public.dismiss_superseded_stage_suggestions()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0;
BEGIN
  WITH stale AS (
    SELECT s.id
      FROM public.work_item_stage_suggestions s
     WHERE s.status = 'PENDING'
       AND EXISTS (
         SELECT 1 FROM public.work_item_acts a
          WHERE a.work_item_id = s.work_item_id
            AND COALESCE(a.is_archived,false) = false
            AND COALESCE(a.act_date, a.event_date) > COALESCE(s.event_date, s.created_at::date)
            AND public.act_is_stage_bearing(COALESCE(a.act_type,'') || ' ' || COALESCE(a.description,''))
       )
  )
  UPDATE public.work_item_stage_suggestions t
     SET status = 'DISMISSED',
         dismiss_reason = 'SUPERADA_POR_EVENTO_POSTERIOR',
         updated_at = now()
    FROM stale WHERE t.id = stale.id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$function$;

CREATE OR REPLACE FUNCTION public.act_is_stage_bearing(p_text text)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
  SELECT COALESCE(p_text,'') <> '' AND (
    lower(public.f_unaccent(p_text)) ~
    '(admite|admisorio|inadmite|subsana|rechaza|mandamiento|notific|emplaza|traslado|contesta|excepcion|saneamiento|audiencia|alegato|sentencia|fallo|recurso|apelacion|reposicion|impugnacion|imputacion|acusacion|preclusion|nulidad|revoca|ejecutoria|cumplimiento|archiva)'
  )
$function$;

CREATE OR REPLACE FUNCTION public.email_subtype_confidence(p_subtype text)
 RETURNS numeric
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
  SELECT CASE p_subtype
    WHEN 'FALLO_SENTENCIA' THEN 0.9 WHEN 'AUTO_ADMISORIO' THEN 0.85
    WHEN 'RECURSO_CONCEDIDO' THEN 0.85
    WHEN 'INADMISION' THEN 0.85 WHEN 'ACTA_REPARTO' THEN 0.8
    WHEN 'CITACION_AUDIENCIA' THEN 0.7 WHEN 'TRASLADO' THEN 0.65
    ELSE 0.6 END
$function$;

CREATE OR REPLACE FUNCTION public.email_subtype_label(p_subtype text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
  SELECT CASE p_subtype
    WHEN 'AUTO_ADMISORIO' THEN 'Auto admisorio' WHEN 'INADMISION' THEN 'Inadmisión'
    WHEN 'RECHAZO_COMPETENCIA' THEN 'Rechazo por competencia'
    WHEN 'TRASLADO' THEN 'Traslado' WHEN 'REQUERIMIENTO' THEN 'Requerimiento'
    WHEN 'CITACION_AUDIENCIA' THEN 'Citación a audiencia' WHEN 'FALLO_SENTENCIA' THEN 'Fallo / sentencia'
    WHEN 'RECURSO_CONCEDIDO' THEN 'Recurso concedido'
    WHEN 'ACTA_REPARTO' THEN 'Acta de reparto' WHEN 'FIJACION_ESTADO' THEN 'Fijación en estado'
    WHEN 'DESISTIMIENTO' THEN 'Desistimiento' WHEN 'NOTIFICACION_PERSONAL' THEN 'Notificación personal'
    WHEN 'ACCESO_EXPEDIENTE' THEN 'Acceso a expediente' WHEN 'ACUSE_AUTOMATICO' THEN 'Acuse automático'
    WHEN 'IMPUTACION' THEN 'Formulación de imputación'
    WHEN 'MEDIDA_ASEGURAMIENTO' THEN 'Medida de aseguramiento'
    WHEN 'ESCRITO_ACUSACION' THEN 'Escrito de acusación'
    WHEN 'ACUSACION' THEN 'Audiencia de formulación de acusación'
    WHEN 'ALLANAMIENTO' THEN 'Allanamiento a cargos'
    WHEN 'PREACUERDO' THEN 'Preacuerdo'
    WHEN 'PRECLUSION' THEN 'Preclusión'
    WHEN 'MANDAMIENTO_PAGO' THEN 'Mandamiento de pago'
    WHEN 'SEGUIR_ADELANTE' THEN 'Ordena seguir adelante la ejecución'
    WHEN 'EXCEPCIONES_MERITO' THEN 'Excepciones de mérito'
    WHEN 'LIQUIDACION_CREDITO' THEN 'Liquidación del crédito'
    WHEN 'AVALUO' THEN 'Avalúo de bienes'
    WHEN 'REMATE' THEN 'Remate'
    ELSE 'Comunicación judicial' END
$function$;

CREATE OR REPLACE FUNCTION public.email_subtype_stage(p_workflow text, p_subtype text, p_subject text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
  SELECT CASE
    WHEN p_subtype = 'ACTA_REPARTO' THEN CASE p_workflow
      WHEN 'CGP' THEN 'RADICADO_CONFIRMED' WHEN 'CPACA' THEN 'DEMANDA_RADICADA'
      WHEN 'TUTELA' THEN 'TUTELA_RADICADA' ELSE 'RADICACION' END
    -- Ejecutivo (CGP): etapas propias del apremio.
    WHEN p_subtype = 'MANDAMIENTO_PAGO' THEN 'MANDAMIENTO_PAGO'
    WHEN p_subtype = 'SEGUIR_ADELANTE' THEN 'SEGUIR_ADELANTE'
    WHEN p_subtype = 'EXCEPCIONES_MERITO' THEN 'EXCEPCIONES_MERITO'
    WHEN p_subtype = 'LIQUIDACION_CREDITO' THEN 'LIQUIDACION_CREDITO'
    WHEN p_subtype = 'AVALUO' THEN 'AVALUO_BIENES'
    WHEN p_subtype = 'REMATE' THEN 'REMATE'
    -- Penal (Ley 906): etapas propias del sistema acusatorio.
    WHEN p_subtype = 'IMPUTACION' THEN 'IMPUTACION'
    WHEN p_subtype = 'MEDIDA_ASEGURAMIENTO' THEN 'MEDIDA_ASEGURAMIENTO'
    WHEN p_subtype = 'ESCRITO_ACUSACION' THEN 'ESCRITO_ACUSACION'
    WHEN p_subtype = 'ACUSACION' THEN 'AUDIENCIA_ACUSACION'
    WHEN p_subtype IN ('ALLANAMIENTO','PREACUERDO') THEN 'SENTENCIA'
    WHEN p_subtype = 'PRECLUSION' THEN 'PRECLUSION'
    WHEN p_subtype = 'AUTO_ADMISORIO' THEN CASE p_workflow
      WHEN 'CGP' THEN 'AUTO_ADMISORIO' WHEN 'CPACA' THEN 'AUTO_ADMISORIO'
      WHEN 'TUTELA' THEN 'TUTELA_ADMITIDA' ELSE 'AUTO_ADMISORIO' END
    WHEN p_subtype = 'INADMISION' THEN 'SUBSANACION'
    WHEN p_subtype = 'TRASLADO' THEN CASE p_workflow
      WHEN 'CPACA' THEN 'TRASLADO_EXCEPCIONES' WHEN 'CGP' THEN 'EXCEPCIONES_PREVIAS' ELSE 'TRASLADO_DEMANDA' END
    WHEN p_subtype = 'CITACION_AUDIENCIA' THEN CASE
      WHEN p_workflow = 'PENAL_906' AND COALESCE(p_subject,'') ~* 'preparatoria' THEN 'PREPARATORIA'
      WHEN p_workflow = 'PENAL_906' AND COALESCE(p_subject,'') ~* 'juicio|concentrada' THEN 'JUICIO_ORAL'
      WHEN p_workflow = 'PENAL_906' AND COALESCE(p_subject,'') ~* 'acusaci[oó]n' THEN 'AUDIENCIA_ACUSACION'
      WHEN COALESCE(p_subject,'') ~* 'pruebas' THEN CASE p_workflow WHEN 'CGP' THEN 'AUDIENCIA_INSTRUCCION' ELSE 'AUDIENCIA_PRUEBAS' END
      ELSE 'AUDIENCIA_INICIAL' END
    WHEN p_subtype = 'RECURSO_CONCEDIDO' THEN CASE p_workflow
      WHEN 'TUTELA' THEN 'FALLO_SEGUNDA_INSTANCIA' ELSE 'RECURSOS' END
    WHEN p_subtype = 'FALLO_SENTENCIA' THEN CASE p_workflow
      WHEN 'CGP' THEN 'ALEGATOS_SENTENCIA' WHEN 'CPACA' THEN 'ALEGATOS_SENTENCIA'
      WHEN 'TUTELA' THEN 'FALLO_PRIMERA_INSTANCIA'
      WHEN 'PENAL_906' THEN 'SENTENCIA'
      ELSE 'ALEGATOS_SENTENCIA' END
    ELSE NULL
  END
$function$;

CREATE OR REPLACE FUNCTION public.stage_rank(p_stage text)
 RETURNS integer
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
  SELECT CASE upper(COALESCE(p_stage,''))
    WHEN 'DRAFTED' THEN 0
    WHEN 'PENDIENTE_CLASIFICACION' THEN 0
    WHEN 'PRECONTENCIOSO' THEN 2
    WHEN 'DEMANDA_POR_RADICAR' THEN 5
    WHEN 'ACTA_RECEIVED' THEN 8
    WHEN 'RADICACION' THEN 10
    WHEN 'RADICADO' THEN 10
    WHEN 'RADICADO_PENDING' THEN 10
    WHEN 'DEMANDA_RADICADA' THEN 10
    WHEN 'TUTELA_RADICADA' THEN 10
    WHEN 'PETICION_RADICADA' THEN 10
    WHEN 'INDAGACION' THEN 10
    WHEN 'NOTICIA_CRIMINAL_INDAGACION' THEN 10
    WHEN 'ADMISION_PENDIENTE' THEN 12
    WHEN 'PENDING_AUTO_ADMISORIO' THEN 12
    WHEN 'SUBSANACION' THEN 15
    WHEN 'RADICADO_CONFIRMED' THEN 15
    WHEN 'ADMISION' THEN 20
    WHEN 'AUTO_ADMISORIO' THEN 20
    WHEN 'TUTELA_ADMITIDA' THEN 20
    WHEN 'MANDAMIENTO_PAGO' THEN 20
    WHEN 'MANDAMIENTO_DE_PAGO' THEN 20
    WHEN 'IMPUTACION' THEN 20
    WHEN 'IMPUTACION_INVESTIGACION' THEN 20
    WHEN 'MEDIDA_ASEGURAMIENTO' THEN 25
    WHEN 'NOTIFICACION' THEN 30
    WHEN 'NOTIFICACION_PERSONAL' THEN 30
    WHEN 'NOTIFICACION_AVISO' THEN 30
    WHEN 'NOTIFICACION_TRASLADOS' THEN 30
    WHEN 'CONSTANCIA_RADICACION' THEN 30
    WHEN 'ESCRITO_ACUSACION' THEN 30
    WHEN 'CONTESTACION' THEN 40
    WHEN 'TRASLADO_DEMANDA' THEN 40
    WHEN 'ACUSACION' THEN 40
    WHEN 'AUDIENCIA_ACUSACION' THEN 40
    WHEN 'REFORMA_DEMANDA' THEN 41
    WHEN 'PRORROGA' THEN 41
    WHEN 'TRASLADO_EXCEPCIONES' THEN 42
    WHEN 'EXCEPCIONES_PREVIAS' THEN 42
    WHEN 'REQUERIMIENTOS_TRASLADOS' THEN 44
    WHEN 'SANEAMIENTO' THEN 50
    WHEN 'CUADERNO' THEN 50
    WHEN 'PREPARATORIA' THEN 55
    WHEN 'AUDIENCIA_PREPARATORIA' THEN 55
    WHEN 'AUDIENCIA_INICIAL' THEN 60
    WHEN 'AUDIENCIA_PRUEBAS' THEN 62
    WHEN 'AUDIENCIA_INSTRUCCION' THEN 62
    WHEN 'AUDIENCIA_INSTRUCCION_JUZGAMIENTO' THEN 62
    WHEN 'JUICIO_ORAL' THEN 62
    WHEN 'ALEGATOS_SENTENCIA' THEN 70
    WHEN 'SENTENCIA' THEN 72
    WHEN 'SENTENCIA_TRAMITE' THEN 72
    WHEN 'FALLO_PRIMERA_INSTANCIA' THEN 72
    WHEN 'RESPUESTA' THEN 72
    WHEN 'FINALIZADO_ABSUELTO' THEN 74
    WHEN 'FINALIZADO_CONDENADO' THEN 74
    WHEN 'RECURSOS' THEN 80
    WHEN 'APELACION' THEN 80
    WHEN 'IMPUGNACION' THEN 80
    WHEN 'SEGUNDA_INSTANCIA' THEN 82
    WHEN 'FALLO_SEGUNDA_INSTANCIA' THEN 82
    WHEN 'EJECUTORIA' THEN 88
    WHEN 'EJECUCION_CUMPLIMIENTO' THEN 90
    WHEN 'CUMPLIMIENTO' THEN 90
    WHEN 'PRECLUSION' THEN 90
    WHEN 'PRECLUSION_TRAMITE' THEN 90
    WHEN 'PRECLUIDO_ARCHIVADO' THEN 95
    WHEN 'ARCHIVADO' THEN 95
    ELSE -1
  END
$function$;

CREATE OR REPLACE FUNCTION public.tg_stage_suggestion_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_current text; v_cr int; v_sr int; v_regresion boolean;
BEGIN
  IF NEW.status <> 'PENDING' THEN RETURN NEW; END IF;

  -- invalid payload: nothing to suggest
  IF NULLIF(btrim(COALESCE(NEW.suggested_stage,'')),'') IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT stage INTO v_current FROM public.work_items WHERE id = NEW.work_item_id;

  -- B2: no-op guard
  IF upper(COALESCE(v_current,'')) = upper(NEW.suggested_stage) THEN
    RETURN NULL;
  END IF;

  v_cr := public.stage_rank(v_current);
  v_sr := public.stage_rank(NEW.suggested_stage);

  -- B1: monotonic guard
  IF v_cr >= 0 AND v_sr >= 0 AND v_sr < v_cr THEN
    v_regresion := public.event_text_indicates_regresion(
                     COALESCE(NEW.event_text,'') || ' ' || COALESCE(NEW.reason,''));
    IF NOT v_regresion OR NULLIF(btrim(COALESCE(NEW.event_text,'')),'') IS NULL THEN
      RETURN NULL;  -- regressive suggestion suppressed
    END IF;
    NEW.is_regression := true;
    NEW.reason := '[REGRESION_PROCESAL] ' || COALESCE(NEW.reason,'')
                  || ' — texto del evento: "' || left(NEW.event_text, 400) || '"';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.tg_stage_suggestion_standing()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.status <> 'PENDING' THEN RETURN NEW; END IF;
  UPDATE public.work_item_stage_suggestions
     SET status = 'DISMISSED',
         dismiss_reason = 'REEMPLAZADA_POR_EVENTO_POSTERIOR',
         updated_at = now()
   WHERE work_item_id = NEW.work_item_id
     AND id <> NEW.id
     AND status = 'PENDING';
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.trg_email_link_effects()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.link_status = 'CONFIRMED' THEN
    PERFORM public.apply_email_evidence_effects(NEW.id);
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.upsert_standing_stage_suggestion(p_work_item_id uuid, p_suggested_stage text, p_confidence numeric, p_reason text, p_source_type text, p_event_fingerprint text, p_event_date date DEFAULT NULL::date, p_event_text text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE wi record; v_id uuid; v_existing record;
BEGIN
  SELECT id, owner_id, organization_id, stage INTO wi FROM public.work_items WHERE id = p_work_item_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  -- already standing for this very event
  SELECT * INTO v_existing FROM public.work_item_stage_suggestions
    WHERE work_item_id = p_work_item_id AND event_fingerprint = p_event_fingerprint LIMIT 1;
  IF FOUND THEN RETURN v_existing.id; END IF;

  -- B4: do not resurrect an older event than the standing one
  IF EXISTS (
    SELECT 1 FROM public.work_item_stage_suggestions
     WHERE work_item_id = p_work_item_id AND status = 'PENDING'
       AND COALESCE(event_date, created_at::date) > COALESCE(p_event_date, CURRENT_DATE)
  ) THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.work_item_stage_suggestions
    (work_item_id, organization_id, owner_id, source_type, event_fingerprint,
     suggested_stage, confidence, reason, status, event_date, event_text)
  VALUES (p_work_item_id, wi.organization_id, wi.owner_id, p_source_type, p_event_fingerprint,
          p_suggested_stage, p_confidence, p_reason, 'PENDING', p_event_date, p_event_text)
  RETURNING id INTO v_id;

  RETURN v_id;  -- NULL when the guard suppressed the row
END;
$function$;

CREATE OR REPLACE FUNCTION public.work_item_detalle_no_expuesto(p_work_item_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.work_items w
     WHERE w.id = p_work_item_id
       AND w.provider_detail_exposure IN ('PROCESO_PRIVADO', 'DETALLE_NO_EXPUESTO')
  )
$function$;

CREATE OR REPLACE FUNCTION public._mcp_stage_vocab()
 RETURNS TABLE(workflow_type text, code text, ord integer, phase text, target_allowed boolean)
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
  SELECT * FROM (VALUES
    ('CGP','PREPARACION',1,'FILING',true),
    ('CGP','RADICADO',2,'FILING',true),
    ('CGP','SUBSANACION',3,'FILING',true),
    ('CGP','ADMISION',4,'PROCESS',true),
    ('CGP','CUADERNO',5,'PROCESS',true),
    ('CGP','NOTIFICACION',6,'PROCESS',true),
    ('CGP','CONTESTACION',7,'PROCESS',true),
    ('CGP','SANEAMIENTO',8,'PROCESS',true),
    ('CGP','AUDIENCIA_INICIAL',9,'PROCESS',true),
    ('CGP','INTERVENCION',10,'PROCESS',true),
    ('CGP','SENTENCIA',11,'PROCESS',true),
    ('CGP','RECURSO',12,'PROCESS',true),
    ('CGP','DRAFTED',NULL,'FILING',false),
    ('CGP','SENT_TO_REPARTO',NULL,'FILING',false),
    ('CGP','ACTA_PENDING',NULL,'FILING',false),
    ('CGP','ACTA_RECEIVED',NULL,'FILING',false),
    ('CGP','RADICADO_PENDING',NULL,'FILING',false),
    ('CGP','RADICADO_CONFIRMED',NULL,'FILING',false),
    ('CGP','PENDING_AUTO_ADMISORIO',NULL,'FILING',false),
    ('CGP','AUTO_ADMISORIO',NULL,'PROCESS',false),
    ('CGP','NOTIFICACION_PERSONAL',NULL,'PROCESS',false),
    ('CGP','NOTIFICACION_AVISO',NULL,'PROCESS',false),
    ('CGP','EXCEPCIONES_PREVIAS',NULL,'PROCESS',false),
    ('CGP','PRONUNCIARSE_EXCEPCIONES',NULL,'PROCESS',false),
    ('CGP','AUDIENCIA_INSTRUCCION',NULL,'PROCESS',false),
    ('CGP','ALEGATOS_SENTENCIA',NULL,'PROCESS',false),
    ('CGP','APELACION',NULL,'PROCESS',false),
    ('CPACA','PRECONTENCIOSO',1,NULL,true),
    ('CPACA','DEMANDA_POR_RADICAR',2,NULL,true),
    ('CPACA','DEMANDA_RADICADA',3,NULL,true),
    ('CPACA','AUTO_ADMISORIO',4,NULL,true),
    ('CPACA','TRASLADO_DEMANDA',5,NULL,true),
    ('CPACA','TRASLADO_EXCEPCIONES',6,NULL,true),
    ('CPACA','AUDIENCIA_INICIAL',7,NULL,true),
    ('CPACA','AUDIENCIA_PRUEBAS',8,NULL,true),
    ('CPACA','ALEGATOS_SENTENCIA',9,NULL,true),
    ('CPACA','RECURSOS',10,NULL,true),
    ('CPACA','EJECUCION_CUMPLIMIENTO',11,NULL,true),
    ('TUTELA','TUTELA_RADICADA',1,NULL,true),
    ('TUTELA','TUTELA_ADMITIDA',2,NULL,true),
    ('TUTELA','FALLO_PRIMERA_INSTANCIA',3,NULL,true),
    ('TUTELA','FALLO_SEGUNDA_INSTANCIA',4,NULL,true),
    ('TUTELA','ARCHIVADO',5,NULL,true),
    ('EJECUTIVO','PREPARACION',1,NULL,true),
    ('EJECUTIVO','RADICACION',2,NULL,true),
    ('EJECUTIVO','SUBSANACION',3,NULL,true),
    ('EJECUTIVO','MANDAMIENTO_PAGO',4,NULL,true),
    ('EJECUTIVO','NOTIFICACION_MANDAMIENTO',5,NULL,true),
    ('EJECUTIVO','EXCEPCIONES_MERITO',6,NULL,true),
    ('EJECUTIVO','TRASLADO_EXCEPCIONES',7,NULL,true),
    ('EJECUTIVO','SEGUIR_ADELANTE',8,NULL,true),
    ('EJECUTIVO','LIQUIDACION_CREDITO',9,NULL,true),
    ('EJECUTIVO','AVALUO_REMATE',10,NULL,true),
    ('EJECUTIVO','TERMINACION_PAGO',11,NULL,true),
    ('EJECUTIVO','DESISTIMIENTO',12,NULL,true),
    ('LABORAL','BORRADOR',1,NULL,true),
    ('LABORAL','RADICACION',2,NULL,true),
    ('LABORAL','REPARTO',3,NULL,true),
    ('LABORAL','ADMISION_PENDIENTE',4,NULL,true),
    ('LABORAL','AUDIENCIA_INICIAL',5,NULL,true),
    ('LABORAL','AUDIENCIA_JUZGAMIENTO',6,NULL,true),
    ('LABORAL','SENTENCIA_1A_INSTANCIA',7,NULL,true),
    ('LABORAL','APELACION',8,NULL,true),
    ('LABORAL','EJECUCION',9,NULL,true),
    ('LABORAL','ARCHIVADO',10,NULL,true),
    ('PENAL_906','INDAGACION',1,NULL,true),
    ('PENAL_906','IMPUTACION',2,NULL,true),
    ('PENAL_906','MEDIDA_ASEGURAMIENTO',3,NULL,true),
    ('PENAL_906','ESCRITO_ACUSACION',4,NULL,true),
    ('PENAL_906','AUDIENCIA_ACUSACION',5,NULL,true),
    ('PENAL_906','PREPARATORIA',6,NULL,true),
    ('PENAL_906','JUICIO_ORAL',7,NULL,true),
    ('PENAL_906','SENTENCIA',8,NULL,true),
    ('PENAL_906','RECURSOS',9,NULL,true),
    ('PENAL_906','PRECLUSION',10,NULL,true),
    ('PENAL_906','ARCHIVO',11,NULL,true)
  ) v(workflow_type, code, ord, phase, target_allowed)
$function$;

CREATE OR REPLACE FUNCTION public.act_is_annulled(p_description text, p_raw jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT COALESCE((p_raw->>'is_annulled')::boolean, false)
      OR UPPER(COALESCE(p_raw->>'estado', '')) = 'ANULADA'
      OR UPPER(COALESCE(p_description, '')) ~ 'ERROR DE INGRESO|ACTUACI[OÓ]N ANULADA';
$function$;

CREATE OR REPLACE FUNCTION public.event_text_indicates_regresion(p_text text)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
  SELECT COALESCE(p_text,'') <> '' AND (
    lower(public.f_unaccent(p_text)) ~
    '(declara la nulidad|nulidad procesal|decreta la nulidad|se declara nulo|\mnulidad\M|revoca|deja sin efecto|dejar sin efecto|repone y revoca|retrotrae|retrotraer)'
  )
$function$;
CREATE OR REPLACE FUNCTION public.apply_email_evidence_effects(p_link_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  l record; wi record; r record;
  v_dl_type text; v_stage text; v_trigger date; v_deadline_id uuid; v_existing record;
  v_sugg_id uuid; v_fp text; v_meta jsonb; v_reason text;
  v_created_deadline boolean := false; v_created_stage boolean := false;
  v_skipped_fulfilled boolean := false; v_gap boolean := false;
  v_aud_raw text; v_aud_ts timestamptz; v_aud_date date; v_aud_id uuid;
  v_aud_created boolean := false; v_hearing_id uuid; v_termino_dias int;
  v_notice text; v_act_id uuid;
  v_reserva boolean := false; v_substantive boolean := false;
  v_marker text; v_exception text;
BEGIN
  SELECT * INTO l FROM public.work_item_email_links WHERE id = p_link_id;
  IF NOT FOUND OR l.link_status <> 'CONFIRMED' THEN
    RETURN jsonb_build_object('skipped','not_confirmed');
  END IF;

  SELECT * INTO wi FROM public.work_items WHERE id = l.work_item_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('skipped','no_work_item'); END IF;

  v_gap := public.despacho_has_coverage_gap(wi.radicado);
  -- ITER43 A3(iii): reserva sumarial (Ley 906). The provider lawfully publishes
  -- nothing, so email is substantive for this matter and only for this matter.
  v_reserva := public.work_item_detalle_no_expuesto(wi.id);
  v_substantive := v_gap OR v_reserva;
  v_marker := CASE WHEN v_reserva
                   THEN 'Fuente: correo (el proveedor no expone el detalle de este proceso)'
                   ELSE 'Fuente: correo (despacho sin publicación en proveedores)' END;
  v_exception := CASE WHEN v_reserva THEN 'PROCESO_PRIVADO_ITER45' ELSE 'COVERAGE_GAP_ITER19' END;

  IF l.evidence_type = 'SGDE_ACCESO_EXPEDIENTE' THEN
    INSERT INTO public.work_item_email_link_effects
      (link_id, work_item_id, user_id, organization_id, effect_type, target_table, target_id, label)
    VALUES (l.id, l.work_item_id, l.user_id, l.organization_id, 'EXPEDIENTE_LINK_OFFERED', NULL, NULL,
            'Enlace de expediente ofrecido')
    ON CONFLICT DO NOTHING;
  END IF;

  IF NULLIF(l.evidence_meta->>'instance_observed','') IS NOT NULL
     AND l.evidence_meta->>'instance_observed' ~ '^0\d$'
     AND COALESCE(public.radicado_instance(wi.radicado), '00') = '00'
     AND l.evidence_meta->>'instance_observed' > '00' THEN
    INSERT INTO public.work_item_email_link_effects
      (link_id, work_item_id, user_id, organization_id, effect_type, target_table, target_id, label)
    VALUES (l.id, l.work_item_id, l.user_id, l.organization_id, 'NOTICIA_INFORMATIVA', NULL, NULL,
            'Según correo del despacho, el radicado aparece en instancia '
              || (l.evidence_meta->>'instance_observed') || '. Verifíquelo en el expediente.')
    ON CONFLICT DO NOTHING;
  END IF;

  IF l.direction <> 'received' OR l.evidence_subtype IS NULL THEN
    RETURN jsonb_build_object('skipped','not_classified_inbound');
  END IF;

  v_trigger := (l.received_at AT TIME ZONE 'America/Bogota')::date;
  v_dl_type := public.email_subtype_deadline_type(wi.workflow_type::text, l.evidence_subtype);
  v_stage   := public.email_subtype_stage(wi.workflow_type::text, l.evidence_subtype, l.subject);
  v_meta := jsonb_build_object(
    'email_evidence', jsonb_build_object(
      'internet_message_id', l.internet_message_id,
      'subject', l.subject,
      'web_link', l.web_link,
      'link_id', l.id,
      'evidence_subtype', l.evidence_subtype),
    'anchor_source','EMAIL_NOTIFICATION',
    'anchor_date', v_trigger,
    'source_primacy', CASE WHEN v_reserva THEN 'EMAIL_PROCESO_PRIVADO'
                           WHEN v_gap THEN 'EMAIL_COVERAGE_GAP'
                           ELSE 'EMAIL_SECONDARY' END,
    'workflow_type', wi.workflow_type::text);

  -- ---- A3(ii) EXCEPTION: hearing citation with a parsed date ----
  v_aud_raw := NULLIF(l.evidence_meta->>'audiencia_fecha', '');
  IF l.evidence_subtype = 'CITACION_AUDIENCIA' AND v_aud_raw IS NOT NULL THEN
    BEGIN
      v_aud_ts := v_aud_raw::timestamptz;
      v_aud_date := (v_aud_ts AT TIME ZONE 'America/Bogota')::date;
    EXCEPTION WHEN others THEN
      v_aud_ts := NULL; v_aud_date := NULL;
    END;
    IF v_aud_date IS NOT NULL THEN
      SELECT id INTO v_aud_id FROM public.work_item_deadlines
        WHERE work_item_id = l.work_item_id AND deadline_type = 'AUDIENCIA'
          AND deadline_date = v_aud_date LIMIT 1;
      IF v_aud_id IS NULL THEN
        INSERT INTO public.work_item_deadlines
          (owner_id, organization_id, work_item_id, deadline_type, label, description,
           trigger_event, trigger_date, deadline_date, business_days_count, status, calculation_meta)
        VALUES (wi.owner_id, wi.organization_id, l.work_item_id, 'AUDIENCIA',
                'Audiencia programada (según correo del despacho)',
                'Citación a audiencia detectada en un correo del despacho: '
                  || COALESCE(l.subject,'(sin asunto)')
                  || ' — sugerencia según correo del despacho; confírmela en el expediente.',
                'EMAIL_CITACION_AUDIENCIA', v_trigger, v_aud_date, NULL,
                'SUGGESTED_BY_EMAIL',
                v_meta || jsonb_build_object('audiencia_at', v_aud_raw,
                                             'exception', CASE WHEN v_reserva THEN 'PROCESO_PRIVADO_ITER45' ELSE 'HEARING_CITATION_ITER19' END,
                                             'nij', l.evidence_meta->>'nij',
                                             'ai_classified', COALESCE(l.ai_classified,false)))
        ON CONFLICT (work_item_id, deadline_type, trigger_date) DO NOTHING
        RETURNING id INTO v_aud_id;
        v_aud_created := v_aud_id IS NOT NULL;
      END IF;

      IF v_aud_ts IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.work_item_hearings
         WHERE work_item_id = l.work_item_id AND scheduled_at = v_aud_ts
      ) THEN
        INSERT INTO public.work_item_hearings
          (organization_id, work_item_id, custom_name, scheduled_at, auto_detected, status,
           extraction_method, discovery_type, notes_plain_text)
        VALUES (wi.organization_id, l.work_item_id,
                CASE WHEN v_reserva THEN 'Audiencia (correo — proceso con reserva sumarial)'
                     ELSE 'Audiencia (según correo del despacho)' END,
                v_aud_ts, true,
                CASE WHEN v_aud_ts > now() THEN 'scheduled' ELSE 'held' END,
                CASE WHEN v_reserva THEN 'email_reserva_iter43' ELSE 'email_citacion_iter19' END,
                CASE WHEN v_aud_ts > now() THEN 'NOVEDAD' ELSE 'HISTORICO_DETECTADO' END,
                CASE WHEN v_reserva THEN v_marker || ' — ' ELSE 'Fecha tomada de un correo del despacho: ' END
                  || COALESCE(l.subject,'(sin asunto)'))
        RETURNING id INTO v_hearing_id;
      END IF;

      IF v_aud_id IS NOT NULL OR v_hearing_id IS NOT NULL THEN
        INSERT INTO public.work_item_email_link_effects
          (link_id, work_item_id, user_id, organization_id, effect_type, target_table, target_id, label)
        VALUES (l.id, l.work_item_id, l.user_id, l.organization_id, 'HEARING_SUGGESTED',
                'work_item_hearings', v_hearing_id,
                CASE WHEN v_reserva THEN v_marker || ' — audiencia: ' ELSE 'Audiencia según correo del despacho: ' END
                  || to_char(v_aud_date, 'DD/MM/YYYY'))
        ON CONFLICT DO NOTHING;
      END IF;
    END IF;
  END IF;

  -- ---- corroboration of an EXISTING term always allowed ----
  IF v_dl_type IS NOT NULL THEN
    SELECT * INTO v_existing FROM public.work_item_deadlines
      WHERE work_item_id = l.work_item_id AND deadline_type = v_dl_type
        AND trigger_date BETWEEN v_trigger - 1 AND v_trigger + 1
      ORDER BY created_at LIMIT 1;
    IF FOUND THEN
      UPDATE public.work_item_deadlines
        SET calculation_meta = COALESCE(calculation_meta,'{}'::jsonb)
              || jsonb_build_object('corroborating_email', v_meta->'email_evidence'),
            updated_at = now()
        WHERE id = v_existing.id;
      v_deadline_id := v_existing.id;
    ELSIF v_substantive THEN
      IF EXISTS (
        SELECT 1 FROM public.work_item_deadlines
         WHERE work_item_id = l.work_item_id AND deadline_type = v_dl_type
           AND status IN ('FULFILLED','FULFILLED_BY_EMAIL_EVIDENCE')
           AND trigger_date BETWEEN v_trigger - 30 AND v_trigger + 30
      ) THEN
        v_skipped_fulfilled := true;
      ELSE
        SELECT * INTO r FROM public.compute_deadline_from_rule(v_trigger, wi.workflow_type::text, v_dl_type);
        v_termino_dias := NULLIF(l.evidence_meta->>'termino_dias','')::int;
        INSERT INTO public.work_item_deadlines
          (owner_id, organization_id, work_item_id, deadline_type, label, description,
           trigger_event, trigger_date, deadline_date, business_days_count, status, calculation_meta)
        VALUES (wi.owner_id, wi.organization_id, l.work_item_id, v_dl_type,
                public.email_subtype_label(l.evidence_subtype) || ' (correo)',
                v_marker || '. ' || COALESCE(l.subject,'(sin asunto)'),
                'EMAIL_' || l.evidence_subtype, v_trigger, r.deadline_date, r.days_amount,
                'SUGGESTED_BY_EMAIL',
                v_meta || jsonb_build_object('day_type', r.day_type, 'norma', r.norma,
                          'exception', v_exception,
                          'requires_manual_review', COALESCE(r.requires_manual_review,false))
                       || CASE WHEN v_termino_dias IS NOT NULL
                               THEN jsonb_build_object('termino_dias_observado', v_termino_dias)
                               ELSE '{}'::jsonb END)
        ON CONFLICT (work_item_id, deadline_type, trigger_date) DO NOTHING
        RETURNING id INTO v_deadline_id;
        v_created_deadline := v_deadline_id IS NOT NULL;
      END IF;
      IF v_deadline_id IS NOT NULL THEN
        INSERT INTO public.work_item_email_link_effects
          (link_id, work_item_id, user_id, organization_id, effect_type, target_table, target_id, label)
        VALUES (l.id, l.work_item_id, l.user_id, l.organization_id, 'DEADLINE_OPENED',
                'work_item_deadlines', v_deadline_id,
                v_marker || ' — ' || public.email_subtype_label(l.evidence_subtype))
        ON CONFLICT DO NOTHING;
      END IF;
    END IF;
  END IF;

  -- ---- substantive source: the email also lands as an actuación ----
  IF v_substantive THEN
    INSERT INTO public.work_item_acts
      (owner_id, organization_id, work_item_id, act_date, description, act_type,
       source, source_reference, hash_fingerprint, workflow_type, raw_data)
    VALUES (wi.owner_id, wi.organization_id, l.work_item_id, v_trigger,
            v_marker || ' — ' || COALESCE(l.subject,'(sin asunto)'),
            public.email_subtype_label(l.evidence_subtype),
            'email', COALESCE(l.internet_message_id, l.id::text),
            public.canon_act_fingerprint(l.work_item_id, v_trigger, v_marker || ' — ' || COALESCE(l.subject,'(sin asunto)'), NULL),
            wi.workflow_type::text,
            jsonb_build_object('email_link_id', l.id,
                               'coverage_gap', v_gap,
                               'reserva_sumarial', v_reserva,
                               'marker', v_marker))
    ON CONFLICT DO NOTHING
    RETURNING id INTO v_act_id;
  END IF;

  -- ---- A1: stage. Provider primacy — email only suggests when substantive ----
  IF v_stage IS NOT NULL AND COALESCE(wi.stage,'') <> v_stage THEN
    IF v_substantive THEN
      v_fp := CASE WHEN v_reserva THEN 'EMAIL_RESERVA:' ELSE 'EMAIL_GAP:' END
              || COALESCE(l.internet_message_id, l.id::text) || ':' || l.evidence_subtype;
      v_reason := v_marker || ' — ' || public.email_subtype_label(l.evidence_subtype)
                  || ': "' || COALESCE(l.subject,'(sin asunto)') || '"';
      v_sugg_id := public.upsert_standing_stage_suggestion(
        l.work_item_id, v_stage, public.email_subtype_confidence(l.evidence_subtype),
        v_reason, 'EMAIL', v_fp, v_trigger, COALESCE(l.subject,''));
      v_created_stage := v_sugg_id IS NOT NULL;
      IF v_sugg_id IS NOT NULL THEN
        INSERT INTO public.work_item_email_link_effects
          (link_id, work_item_id, user_id, organization_id, effect_type, target_table, target_id, label)
        VALUES (l.id, l.work_item_id, l.user_id, l.organization_id, 'STAGE_SUGGESTED',
                'work_item_stage_suggestions', v_sugg_id, 'Sugirió etapa: ' || v_stage)
        ON CONFLICT DO NOTHING;
      END IF;
    ELSE
      v_notice := 'Según correo del despacho, ' || public.email_subtype_label(l.evidence_subtype)
                  || '. Verifíquelo en el expediente.';
      INSERT INTO public.work_item_email_link_effects
        (link_id, work_item_id, user_id, organization_id, effect_type, target_table, target_id, label)
      VALUES (l.id, l.work_item_id, l.user_id, l.organization_id, 'NOTICIA_INFORMATIVA', NULL, NULL, v_notice)
      ON CONFLICT DO NOTHING;
    END IF;
  ELSIF v_dl_type IS NOT NULL AND NOT v_substantive AND v_deadline_id IS NULL
        AND l.evidence_subtype <> 'CITACION_AUDIENCIA' THEN
    INSERT INTO public.work_item_email_link_effects
      (link_id, work_item_id, user_id, organization_id, effect_type, target_table, target_id, label)
    VALUES (l.id, l.work_item_id, l.user_id, l.organization_id, 'NOTICIA_INFORMATIVA', NULL, NULL,
            'Según correo del despacho, ' || public.email_subtype_label(l.evidence_subtype)
              || '. Verifíquelo en el expediente.')
    ON CONFLICT DO NOTHING;
  END IF;

  RETURN jsonb_build_object('coverage_gap', v_gap,
                            'reserva_sumarial', v_reserva,
                            'email_substantive', v_substantive,
                            'deadline_id', v_deadline_id, 'deadline_created', v_created_deadline,
                            'deadline_skipped_fulfilled', v_skipped_fulfilled,
                            'audiencia_deadline_id', v_aud_id, 'audiencia_created', v_aud_created,
                            'hearing_id', v_hearing_id, 'act_id', v_act_id,
                            'stage_suggestion_id', v_sugg_id, 'stage_created', v_created_stage);
END;
$function$;
CREATE TRIGGER trg_work_item_email_links_effects AFTER INSERT OR UPDATE OF link_status, evidence_type, evidence_subtype ON public.work_item_email_links FOR EACH ROW EXECUTE FUNCTION trg_email_link_effects();
CREATE TRIGGER trg_corroborate_duplicate_stage_suggestion BEFORE INSERT ON public.work_item_stage_suggestions FOR EACH ROW EXECUTE FUNCTION corroborate_duplicate_stage_suggestion();
CREATE TRIGGER trg_stage_suggestion_guard BEFORE INSERT ON public.work_item_stage_suggestions FOR EACH ROW EXECUTE FUNCTION tg_stage_suggestion_guard();
CREATE TRIGGER trg_stage_suggestion_standing AFTER INSERT ON public.work_item_stage_suggestions FOR EACH ROW EXECUTE FUNCTION tg_stage_suggestion_standing();
