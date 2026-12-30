-- Corroborated stage evidence from confirmed court email (2026-12-30).
--
-- Every confirmed inbound court email whose subtype maps to a stage of a
-- judicial workflow now ends in exactly one durable decision row, whether or
-- not the court has a coverage gap:
--   PROPOSED  actionable suggestion pending for the lawyer
--   REVIEW    durable review: no safe suggestion can be offered
--   APPLIED   stage advanced, backed by an official act or verified providencia
--   REACHED   the matter already records that stage or a later one
--   RESOLVED  the lawyer applied or dismissed the proposal
--   SUPERSEDED the email was reclassified
-- Provider primacy is unchanged: email alone never moves a stage. No deadline,
-- judicial notification, closure or cron is touched. Emails processed before
-- this migration are not replayed; see v_email_stage_omissions.

DO $pre$
BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc
       WHERE oid = 'public.apply_email_evidence_effects(uuid)'::regprocedure)
     IS DISTINCT FROM '2e3d129be154be9a147a4ef12902f7e3' THEN
    RAISE EXCEPTION 'apply_email_evidence_effects differs from the reviewed baseline; aborting';
  END IF;
END $pre$;

-- ---------------------------------------------------------------- ledger
CREATE TABLE public.stage_evidence_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_item_id uuid NOT NULL REFERENCES public.work_items(id) ON DELETE CASCADE,
  -- SET NULL: removing an email link must not erase why a stage was advanced.
  link_id uuid REFERENCES public.work_item_email_links(id) ON DELETE SET NULL,
  user_id uuid NOT NULL,
  organization_id uuid,
  internet_message_id text,
  evidence_subtype text NOT NULL,
  email_date date,
  from_stage text,
  target_stage text NOT NULL,
  status text NOT NULL CHECK (status IN ('PROPOSED','REVIEW','APPLIED','REACHED','RESOLVED','SUPERSEDED')),
  reason_codes text[] NOT NULL DEFAULT '{}',
  corroboration jsonb,
  suggestion_id uuid REFERENCES public.work_item_stage_suggestions(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (link_id, evidence_subtype)
);
REVOKE ALL ON public.stage_evidence_decisions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.stage_evidence_decisions TO authenticated;
GRANT ALL ON public.stage_evidence_decisions TO service_role;
ALTER TABLE public.stage_evidence_decisions ENABLE ROW LEVEL SECURITY;
-- Same audience as work_item_email_link_effects. Writers are definer functions only.
CREATE POLICY stage_evidence_decisions_select ON public.stage_evidence_decisions
  FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid())
         OR (organization_id IS NOT NULL AND public.is_org_member(organization_id)));
CREATE INDEX stage_evidence_decisions_work_item_idx ON public.stage_evidence_decisions (work_item_id, status);
CREATE INDEX stage_evidence_decisions_suggestion_idx ON public.stage_evidence_decisions (suggestion_id);
CREATE INDEX stage_evidence_decisions_user_idx ON public.stage_evidence_decisions (user_id);
CREATE INDEX stage_evidence_decisions_org_idx ON public.stage_evidence_decisions (organization_id);

-- ---------------------------------------------------------------- catalogue
-- Legacy inference codes -> movable catalogue codes (mirrors
-- INFERENCE_TO_DASHBOARD_BUCKET in src/lib/cgp-stages.ts). Unknown codes pass through.
CREATE FUNCTION public.stage_catalog_code(p_workflow text, p_stage text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path TO 'public' AS $function$
  SELECT CASE p_workflow
    WHEN 'CGP' THEN CASE p_stage
      WHEN 'DRAFTED' THEN 'PREPARACION' WHEN 'SENT_TO_REPARTO' THEN 'PREPARACION'
      WHEN 'ACTA_PENDING' THEN 'PREPARACION' WHEN 'ACTA_RECEIVED' THEN 'PREPARACION'
      WHEN 'RADICADO_PENDING' THEN 'RADICADO' WHEN 'RADICADO_CONFIRMED' THEN 'RADICADO'
      WHEN 'PENDING_AUTO_ADMISORIO' THEN 'RADICADO' WHEN 'AUTO_ADMISORIO' THEN 'ADMISION'
      WHEN 'NOTIFICACION_PERSONAL' THEN 'NOTIFICACION' WHEN 'NOTIFICACION_AVISO' THEN 'NOTIFICACION'
      WHEN 'EXCEPCIONES_PREVIAS' THEN 'CONTESTACION' WHEN 'PRONUNCIARSE_EXCEPCIONES' THEN 'SANEAMIENTO'
      WHEN 'AUDIENCIA_INSTRUCCION' THEN 'INTERVENCION' WHEN 'ALEGATOS_SENTENCIA' THEN 'SENTENCIA'
      WHEN 'APELACION' THEN 'RECURSO' WHEN 'RECURSOS' THEN 'RECURSO' ELSE p_stage END
    WHEN 'EJECUTIVO' THEN CASE p_stage
      WHEN 'AVALUO_BIENES' THEN 'AVALUO_REMATE' WHEN 'REMATE' THEN 'AVALUO_REMATE' ELSE p_stage END
    WHEN 'LABORAL' THEN CASE p_stage
      WHEN 'ALEGATOS_SENTENCIA' THEN 'SENTENCIA_1A_INSTANCIA' WHEN 'RECURSOS' THEN 'APELACION' ELSE p_stage END
    ELSE p_stage END
$function$;

CREATE FUNCTION public.stage_catalog_position(p_workflow text, p_stage text)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $function$
  SELECT v.ord FROM public._mcp_stage_vocab() v
   WHERE v.workflow_type = p_workflow AND v.target_allowed
     AND v.code = public.stage_catalog_code(p_workflow, p_stage)
$function$;

-- ---------------------------------------------------------------- official facts
-- Reads the court's own wording. Anything that is not plainly the decision
-- itself (notices, drafts, appeals, reforms, "admisorio y/o inadmisorio") is
-- NULL or AMBIGUO, never a corroboration.
CREATE FUNCTION public.official_stage_fact(p_text text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path TO 'public' AS $function$
  WITH t AS (
    SELECT btrim(regexp_replace(lower(public.f_unaccent(COALESCE(p_text,''))), '\s+', ' ', 'g'), ' .-') AS x
  )
  SELECT CASE
    WHEN x ~ '(decreta|declara) (la )?nulidad|nulidad de lo actuado|dej[ao]\w* sin (efecto|valor)'
      OR x ~ '^auto .*revoca (el |la )?(auto|mandamiento|sentencia|fallo|providencia)' THEN 'SIN_EFECTO'
    WHEN x ~ '^auto (que )?rechaz\w*($| -| (de )?(la |el )?(demanda|tutela|accion|plano|por competencia))'
      OR x ~ '^auto .* - rechaza (la |el )?(demanda|tutela|accion)' THEN 'RECHAZO'
    WHEN x ~ '^auto (que )?inadmi' THEN 'INADMISION'
    WHEN x ~ '^auto (que )?admi' AND x ~ '(inadmi|no admi|niega (la )?admi)' THEN 'AMBIGUO'
    WHEN x ~ '^auto (que )?(admite|admitiendo|admisorio|admision)\M'
     AND x !~ '(recurso|apelacion|impugnacion|reforma|adicion|sustitucion|llamamiento|coadyuvan|reconvencion|desist|incidente|intervencion|interviniente|acumula|corrige|aclara)'
      THEN 'AUTO_ADMISORIO'
    WHEN x ~ '^auto (que )?(libra|librando|ordena librar)( el)? mandamiento'
     AND x !~ '(niega|abstien|corrige|aclara|adicion|acumula|recurso)' THEN 'MANDAMIENTO_PAGO'
    WHEN x ~ '^auto (que )?orden\w+ seguir adelante'
     AND x !~ '(niega|abstien|corrige|aclara|adicion|acumula|recurso)' THEN 'SEGUIR_ADELANTE'
    WHEN x ~ '^(sentencia|fallo)\M'
     AND x !~ '(segunda|2a|2da|aclara|corrige|complement|adicion|anticipada|parcial|proyecto|apelacion|impugnacion|confirma|revoca|modifica|incidente|desacato|consulta|nulidad)'
      THEN 'FALLO_SENTENCIA'
    ELSE NULL END
  FROM t
$function$;

-- A publication counts only as a verified providencia: stored PDF, full
-- 23-digit radicado on the source row and in the document binding, and a fact
-- stated by the court's table or by the operative text. Titles and file names
-- are never read.
CREATE FUNCTION public.verified_providencia_fact(p public.work_item_publicaciones, p_radicado text)
RETURNS text LANGUAGE plpgsql IMMUTABLE SET search_path TO 'public' AS $function$
DECLARE d jsonb := p.raw_data->'raw_data'; v_table text; v_text text; v_body text;
BEGIN
  IF p_radicado !~ '^\d{23}$' OR p.source_radicado IS DISTINCT FROM p_radicado
     OR COALESCE(p.is_archived, false) OR p.is_future_dated OR p.requiere_revision_manual
     OR NULLIF(p.pdf_storage_path, '') IS NULL OR jsonb_typeof(d) IS DISTINCT FROM 'object' THEN
    RETURN NULL;
  END IF;
  IF p.source = 'samai_estados' THEN
    IF regexp_replace(COALESCE(d->>'Radicacion',''), '\D', '', 'g') = p_radicado
       AND NULLIF(d->>'hash_documento','') IS NOT NULL THEN
      RETURN public.official_stage_fact(d->>'Actuación');
    END IF;
    RETURN NULL;
  ELSIF p.source <> 'publicaciones' THEN
    RETURN NULL;
  END IF;
  IF d->'paquete'->>'radicado' IS DISTINCT FROM p_radicado
     OR jsonb_typeof(d->'paquete'->'paginas_caso') IS DISTINCT FROM 'array'
     OR d->'paquete'->'paginas_caso' = '[]'::jsonb THEN
    RETURN NULL;
  END IF;
  IF d->>'fuente' = 'tabla_estado' THEN v_table := public.official_stage_fact(d->>'descripcion'); END IF;
  v_body := lower(public.f_unaccent(COALESCE(d->>'texto_auto','')));
  IF position(p_radicado IN regexp_replace(v_body, '[^0-9a-z]', '', 'g')) > 0
     AND v_body ~ '(resuelve|dispone)[\s:.\-]*((primero|1)[\s:.º°\-]*)?admitir (la |el )?(presente |anterior )?(demanda|accion|solicitud de tutela|tutela)'
     AND v_body !~ '(inadmi|rechaz|seria del caso|no hay lugar|no admit|reconvencion|reforma|llamamiento)' THEN
    v_text := 'AUTO_ADMISORIO';
  END IF;
  IF v_table IS NOT NULL AND v_text IS NOT NULL AND v_table <> v_text THEN RETURN 'AMBIGUO'; END IF;
  RETURN COALESCE(v_table, v_text);
END $function$;

-- Email-sourced acts are excluded by construction: the same email re-recorded
-- as an actuacion is not a second source.
CREATE FUNCTION public.stage_official_evidence(p_work_item_id uuid)
RETURNS TABLE(relation text, source_id uuid, source text, event_date date, fact text, wording text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $function$
  WITH w AS (SELECT id, regexp_replace(COALESCE(radicado,''), '\D', '', 'g') AS rad
               FROM public.work_items WHERE id = p_work_item_id)
  SELECT * FROM (
    SELECT 'ACTUACION'::text, a.id, a.source, a.act_date, public.official_stage_fact(a.description), a.description
      FROM w JOIN public.work_item_acts a ON a.work_item_id = w.id
     WHERE a.source IN ('cpnu','samai') AND a.source_radicado = w.rad AND w.rad ~ '^\d{23}$'
       AND NOT COALESCE(a.is_archived, false) AND NOT a.is_future_dated AND NOT a.requiere_revision_manual
       AND NOT public.act_is_annulled(a.description, a.raw_data)
    UNION ALL
    SELECT 'PROVIDENCIA', p.id, p.source,
           (COALESCE(p.fecha_providencia, p.fecha_fijacion) AT TIME ZONE 'America/Bogota')::date,
           public.verified_providencia_fact(p, w.rad),
           COALESCE(p.raw_data->'raw_data'->>'Actuación', p.raw_data->'raw_data'->>'descripcion')
      FROM w JOIN public.work_item_publicaciones p ON p.work_item_id = w.id
  ) e(relation, source_id, source, event_date, fact, wording)
  WHERE e.fact IS NOT NULL AND e.event_date IS NOT NULL
$function$;

-- ---------------------------------------------------------------- durable, visible trace
CREATE FUNCTION public._stage_evidence_trace(p_decision_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE d public.stage_evidence_decisions; v_label text; v_why text;
BEGIN
  SELECT * INTO d FROM public.stage_evidence_decisions WHERE id = p_decision_id;
  IF NOT FOUND OR d.link_id IS NULL THEN RETURN; END IF;
  IF d.status = 'REVIEW' THEN
    v_why := CASE d.reason_codes[1]
      WHEN 'CONTRADICE_FUENTE_OFICIAL' THEN 'la fuente oficial registra una decisión distinta'
      WHEN 'COLISION_DE_RADICADO' THEN 'el correo menciona o está vinculado a otro radicado'
      WHEN 'SIN_ETAPA_EN_CATALOGO' THEN 'el catálogo de este flujo no tiene una etapa equivalente'
      WHEN 'SUGERENCIAS_DESACTIVADAS' THEN 'las sugerencias automáticas están desactivadas en este asunto'
      WHEN 'ASUNTO_NO_ACTIVO' THEN 'el asunto no está activo'
      WHEN 'DESCARTADA_POR_USUARIO' THEN 'ya se descartó una propuesta igual'
      WHEN 'PROPUESTA_OFICIAL_PENDIENTE' THEN 'hay otra propuesta de fuente oficial por decidir'
      WHEN 'POSIBLE_REGRESION' THEN 'podría implicar un retroceso procesal'
      ELSE 'no se pudo dejar una propuesta vigente' END;
    v_label := 'Etapa por revisar: ' || d.target_stage || ' — ' || v_why || '. Verifíquelo en el expediente.';
  ELSIF d.status = 'APPLIED' THEN
    v_label := 'Etapa actualizada a ' || d.target_stage || ': correo y '
      || CASE d.corroboration->>'relation' WHEN 'ACTUACION' THEN 'actuación oficial' ELSE 'providencia verificada' END
      || ' del ' || to_char((d.corroboration->>'event_date')::date, 'DD/MM/YYYY');
  ELSE
    DELETE FROM public.work_item_email_link_effects
     WHERE link_id = d.link_id AND target_table = 'stage_evidence_decisions' AND target_id = d.id;
    RETURN;
  END IF;
  INSERT INTO public.work_item_email_link_effects
    (link_id, work_item_id, user_id, organization_id, effect_type, target_table, target_id, label)
  SELECT l.id, l.work_item_id, l.user_id, l.organization_id, 'NOTICIA_INFORMATIVA',
         'stage_evidence_decisions', d.id, v_label
    FROM public.work_item_email_links l WHERE l.id = d.link_id
  ON CONFLICT (link_id, effect_type, (COALESCE(target_id, '00000000-0000-0000-0000-000000000000'::uuid)))
  DO UPDATE SET label = EXCLUDED.label;
END $function$;

-- ---------------------------------------------------------------- the single decision point
CREATE FUNCTION public.evaluate_email_stage_evidence(p_link_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE
  l public.work_item_email_links; wi public.work_items; d public.stage_evidence_decisions;
  c record; x record; s public.work_item_stage_suggestions;
  v_wf text; v_raw text; v_target text; v_rad text; v_day date; v_from int; v_to int;
  v_substantive boolean; v_reserva boolean; v_status text; v_codes text[] := '{}';
  v_corr jsonb; v_sugg uuid; v_fp text; v_subject text; v_subject_digits text; v_reason text;
  v_phase text; v_auto constant text[] := ARRAY['AUTO_ADMISORIO','MANDAMIENTO_PAGO','SEGUIR_ADELANTE','FALLO_SENTENCIA'];
  v_system_dismissals constant text[] := ARRAY['SUPERADA_POR_EVENTO_POSTERIOR','REEMPLAZADA_POR_EVENTO_POSTERIOR',
    'REGRESIVA_ITER19','FUENTE_SECUNDARIA_ITER19','NOOP_ITER19','INVALIDA_ITER19',
    'EVIDENCIA_RECLASIFICADA','CONTRADICHA_POR_FUENTE_OFICIAL'];
BEGIN
  -- Lock the matter first, then read: concurrent evidence for the same matter
  -- serialises here and the second transaction sees what the first committed.
  SELECT w.* INTO wi FROM public.work_items w
   WHERE w.id = (SELECT work_item_id FROM public.work_item_email_links WHERE id = p_link_id)
     FOR NO KEY UPDATE;
  IF NOT FOUND OR wi.deleted_at IS NOT NULL THEN RETURN jsonb_build_object('skipped','no_live_work_item'); END IF;
  SELECT * INTO l FROM public.work_item_email_links WHERE id = p_link_id;
  IF NOT FOUND OR l.link_status <> 'CONFIRMED' OR l.direction <> 'received' OR l.evidence_subtype IS NULL THEN
    RETURN jsonb_build_object('skipped','not_confirmed_inbound');
  END IF;
  v_wf := wi.workflow_type::text;
  IF v_wf IN ('PETICION','GOV_PROCEDURE') THEN RETURN jsonb_build_object('skipped','not_judicial'); END IF;

  -- Reclassified email: withdraw what the previous reading proposed.
  UPDATE public.work_item_stage_suggestions g
     SET status = 'DISMISSED', dismiss_reason = 'EVIDENCIA_RECLASIFICADA', updated_at = now()
    FROM public.stage_evidence_decisions o
   WHERE o.link_id = l.id AND o.evidence_subtype <> l.evidence_subtype AND o.status = 'PROPOSED'
     AND g.id = o.suggestion_id AND g.status = 'PENDING' AND g.source_type = 'EMAIL'
     AND NOT EXISTS (SELECT 1 FROM public.stage_evidence_decisions z
                      WHERE z.suggestion_id = g.id AND z.id <> o.id AND z.status = 'PROPOSED');
  FOR x IN UPDATE public.stage_evidence_decisions SET status = 'SUPERSEDED', updated_at = now()
            WHERE link_id = l.id AND evidence_subtype <> l.evidence_subtype AND status IN ('PROPOSED','REVIEW')
            RETURNING id LOOP
    PERFORM public._stage_evidence_trace(x.id);
  END LOOP;

  v_raw := public.email_subtype_stage(v_wf, l.evidence_subtype, l.subject);
  IF v_raw IS NULL THEN RETURN jsonb_build_object('skipped','unmapped_subtype'); END IF;

  SELECT * INTO d FROM public.stage_evidence_decisions
   WHERE link_id = l.id AND evidence_subtype = l.evidence_subtype;
  IF d.status IN ('APPLIED','REACHED','RESOLVED') THEN
    RETURN jsonb_build_object('status', d.status, 'decision_id', d.id, 'replayed', true);
  END IF;
  -- A mail sync rewriting identical columns must not turn into a history replay.
  IF d.id IS NULL AND current_setting('andromeda.email_link_rewrite', true) = 'on' THEN
    RETURN jsonb_build_object('skipped','unchanged_historical_link');
  END IF;

  v_reserva := public.work_item_detalle_no_expuesto(wi.id);
  v_substantive := v_reserva OR public.despacho_has_coverage_gap(wi.radicado);
  v_target := public.stage_catalog_code(v_wf, v_raw);
  v_to := public.stage_catalog_position(v_wf, v_raw);
  v_from := public.stage_catalog_position(v_wf, wi.stage);
  IF v_to IS NULL THEN v_target := v_raw; END IF;
  v_rad := regexp_replace(COALESCE(wi.radicado,''), '\D', '', 'g');
  v_day := (l.received_at AT TIME ZONE 'America/Bogota')::date;
  v_subject := lower(public.f_unaccent(COALESCE(l.subject,'')));
  v_subject_digits := regexp_replace(v_subject, '[\s.–—_/-]', '', 'g');

  -- 1. Already there, or later: never move back.
  IF public.stage_catalog_code(v_wf, wi.stage) = v_target THEN
    v_status := 'REACHED'; v_codes := ARRAY['ETAPA_YA_REGISTRADA'];
  ELSIF (v_from IS NOT NULL AND v_to IS NOT NULL AND v_to < v_from)
     OR ((v_from IS NULL OR v_to IS NULL) AND public.stage_rank(v_raw) >= 0
         AND public.stage_rank(v_raw) < public.stage_rank(wi.stage)) THEN
    IF NOT public.event_text_indicates_regresion(l.subject) THEN
      v_status := 'REACHED'; v_codes := ARRAY['ETAPA_POSTERIOR_REGISTRADA'];
    ELSIF NOT v_substantive THEN
      v_status := 'REVIEW'; v_codes := ARRAY['POSIBLE_REGRESION'];
    END IF;
  END IF;

  IF v_status IS NULL THEN
    -- 2. Official evidence for, and against.
    SELECT e.* INTO c FROM public.stage_official_evidence(wi.id) e
     WHERE e.fact = l.evidence_subtype AND e.event_date BETWEEN v_day - 45 AND v_day + 5
       AND (right(v_rad, 2) = '00' OR e.wording ~* '(demanda|tutela|acci[oó]n)')
     ORDER BY abs(e.event_date - v_day), e.relation, e.source_id LIMIT 1;
    IF FOUND THEN
      v_corr := jsonb_build_object('relation', c.relation, 'source_id', c.source_id, 'source', c.source,
                                   'event_date', c.event_date, 'wording', left(c.wording, 300));
    END IF;
    SELECT e.* INTO x FROM public.stage_official_evidence(wi.id) e
     WHERE e.event_date <= v_day + 45 AND CASE
       WHEN e.fact = 'SIN_EFECTO' THEN e.event_date >= COALESCE((v_corr->>'event_date')::date, v_day - 30)
       WHEN l.evidence_subtype <> 'AUTO_ADMISORIO' THEN false
       WHEN e.fact = 'RECHAZO' THEN e.event_date >= COALESCE((v_corr->>'event_date')::date, v_day - 180)
       WHEN e.fact IN ('INADMISION','AMBIGUO') THEN e.event_date >= COALESCE((v_corr->>'event_date')::date, v_day - 5)
       ELSE false END
     ORDER BY e.event_date DESC, e.source_id LIMIT 1;

    IF FOUND THEN
      v_status := 'REVIEW'; v_codes := ARRAY['CONTRADICE_FUENTE_OFICIAL'];
      v_corr := jsonb_build_object('supporting', v_corr, 'conflicting', jsonb_build_object(
        'relation', x.relation, 'source_id', x.source_id, 'source', x.source,
        'event_date', x.event_date, 'fact', x.fact, 'wording', left(x.wording, 300)));
    ELSIF (EXISTS (SELECT 1 FROM regexp_matches(v_subject_digits, '\d{23}', 'g')) AND position(v_rad IN v_subject_digits) = 0)
       OR (l.internet_message_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.work_item_email_links o JOIN public.work_items ow ON ow.id = o.work_item_id
             WHERE o.internet_message_id = l.internet_message_id AND o.user_id = l.user_id AND o.id <> l.id
               AND o.link_status = 'CONFIRMED' AND ow.deleted_at IS NULL
               AND regexp_replace(COALESCE(ow.radicado,''), '\D', '', 'g') <> v_rad)) THEN
      v_status := 'REVIEW'; v_codes := ARRAY['COLISION_DE_RADICADO'];
    ELSIF COALESCE(wi.lifecycle_state::text, 'ACTIVE') NOT IN ('ACTIVE','PAUSED') THEN
      v_status := 'REVIEW'; v_codes := ARRAY['ASUNTO_NO_ACTIVO'];
    ELSIF wi.stage_inference_enabled IS FALSE THEN
      v_status := 'REVIEW'; v_codes := ARRAY['SUGERENCIAS_DESACTIVADAS'];
    ELSIF v_to IS NULL AND NOT v_substantive THEN
      v_status := 'REVIEW'; v_codes := ARRAY['SIN_ETAPA_EN_CATALOGO'];
    ELSIF wi.organization_id IS NULL THEN
      v_status := 'REVIEW'; v_codes := ARRAY['ASUNTO_SIN_ORGANIZACION'];
    ELSIF EXISTS (SELECT 1 FROM public.work_item_stage_suggestions g
                   WHERE g.work_item_id = wi.id AND g.status = 'DISMISSED'
                     AND public.stage_catalog_code(v_wf, g.suggested_stage) = v_target
                     AND NOT COALESCE(g.dismiss_reason = ANY (v_system_dismissals), false)
                     AND abs(COALESCE(g.event_date, g.created_at::date) - v_day) <= 45) THEN
      v_status := 'REVIEW'; v_codes := ARRAY['DESCARTADA_POR_USUARIO'];
    END IF;
  END IF;

  IF v_status IS NULL THEN
    -- 3. Why this may not be applied without the lawyer. Empty = unequivocal.
    v_codes := array_remove(ARRAY[
      CASE WHEN v_corr IS NULL THEN 'SIN_CORROBORACION' END,
      CASE WHEN NOT l.evidence_subtype = ANY (v_auto) THEN 'TIPO_REQUIERE_CONFIRMACION' END,
      CASE WHEN wi.last_stage_change_source = 'MANUAL_USER' OR wi.last_stage_change_by_user_id IS NOT NULL
           THEN 'ETAPA_FIJADA_POR_USUARIO' END,
      CASE WHEN COALESCE(wi.lifecycle_state::text,'ACTIVE') <> 'ACTIVE' THEN 'ASUNTO_EN_PAUSA' END,
      CASE WHEN l.user_id <> wi.owner_id THEN 'CORREO_DE_OTRO_USUARIO' END,
      CASE WHEN l.conflict_flag THEN 'VINCULO_EN_CONFLICTO' END,
      CASE WHEN lower(COALESCE(l.sender,'')) !~ '@([a-z0-9-]+\.)*(ramajudicial|consejodeestado|cortesuprema|corteconstitucional)\.gov\.co>?$'
           THEN 'REMITENTE_NO_JUDICIAL' END,
      CASE WHEN v_subject ~ '^\s*(re|rta|respuesta)\s*:'
             OR v_subject ~ '(inadmi|no admi|rechaz|memorial|segunda instancia|impugnacion|apelacion|incidente|desacato|reconvencion|reforma|llamamiento)'
           THEN 'ASUNTO_DEL_CORREO_AMBIGUO' END,
      CASE WHEN v_from IS NULL OR v_to IS NULL THEN 'ETAPA_FUERA_DE_CATALOGO' END,
      CASE WHEN EXISTS (SELECT 1 FROM public.workflow_stage_transitions t WHERE t.workflow_type = v_wf AND t.active)
            AND NOT EXISTS (SELECT 1 FROM public.workflow_stage_transitions t
                  WHERE t.workflow_type = v_wf AND t.active AND t.from_stage_code = wi.stage
                    AND t.to_stage_code = v_target AND NOT t.requires_explicit_user_action)
           THEN 'TRANSICION_NO_AUTOMATICA' END
    ], NULL);

    IF v_codes = '{}' THEN
      SELECT v.phase INTO v_phase FROM public._mcp_stage_vocab() v WHERE v.workflow_type = v_wf AND v.code = v_target;
      SELECT g.id INTO v_sugg FROM public.work_item_stage_suggestions g
       WHERE g.work_item_id = wi.id AND g.status = 'PENDING'
         AND public.stage_catalog_code(v_wf, g.suggested_stage) = v_target ORDER BY g.created_at LIMIT 1;
      UPDATE public.work_items SET stage = v_target,
             last_stage_change_source = 'EVIDENCE_CORROBORATED', last_stage_change_at = now(),
             last_stage_change_by_user_id = NULL,
             last_stage_suggestion_id = COALESCE(v_sugg, last_stage_suggestion_id),
             cgp_phase = CASE WHEN v_phase IS NOT NULL THEN v_phase::public.cgp_phase ELSE cgp_phase END,
             cgp_phase_source = CASE WHEN v_phase IS NOT NULL THEN 'AUTO'::public.cgp_phase_source ELSE cgp_phase_source END,
             updated_at = now()
       WHERE id = wi.id;
      v_status := 'APPLIED';
      UPDATE public.work_item_stage_suggestions g SET status = 'APPLIED', applied_at = now(), updated_at = now()
       WHERE g.work_item_id = wi.id AND g.status = 'PENDING'
         AND public.stage_catalog_code(v_wf, g.suggested_stage) = v_target;
      UPDATE public.work_item_stage_suggestions g
         SET status = 'DISMISSED', dismiss_reason = 'SUPERADA_POR_EVENTO_POSTERIOR', updated_at = now()
       WHERE g.work_item_id = wi.id AND g.status = 'PENDING'
         AND public.stage_catalog_position(v_wf, g.suggested_stage) < v_to;
    ELSE
      -- 4. Actionable proposal. An official proposal is never displaced by email.
      SELECT * INTO s FROM public.work_item_stage_suggestions g
       WHERE g.work_item_id = wi.id AND g.status = 'PENDING'
         AND public.stage_catalog_code(v_wf, g.suggested_stage) = v_target ORDER BY g.created_at LIMIT 1;
      IF s.id IS NULL AND NOT v_substantive AND EXISTS (
           SELECT 1 FROM public.work_item_stage_suggestions g
            WHERE g.work_item_id = wi.id AND g.status = 'PENDING' AND g.source_type <> 'EMAIL') THEN
        v_status := 'REVIEW'; v_codes := array_prepend('PROPUESTA_OFICIAL_PENDIENTE', v_codes);
      ELSE
        IF s.id IS NULL THEN
          v_fp := CASE WHEN v_reserva THEN 'EMAIL_RESERVA:' WHEN v_substantive THEN 'EMAIL_GAP:' ELSE 'EMAIL_EVIDENCE:' END
                  || COALESCE(l.internet_message_id, l.id::text) || ':' || l.evidence_subtype;
          v_reason := CASE WHEN v_reserva THEN 'Fuente: correo (el proveedor no expone el detalle de este proceso)'
                           WHEN v_substantive THEN 'Fuente: correo (despacho sin publicación en proveedores)'
                           WHEN v_corr IS NULL THEN 'Según correo del despacho, aún sin actuación oficial que lo respalde; verifíquelo en el expediente'
                           ELSE 'Según correo del despacho, con respaldo oficial del '
                                || to_char((v_corr->>'event_date')::date, 'DD/MM/YYYY') || '; requiere su confirmación' END
                      || ' — ' || public.email_subtype_label(l.evidence_subtype)
                      || ': "' || COALESCE(l.subject, '(sin asunto)') || '"';
          v_sugg := public.upsert_standing_stage_suggestion(wi.id, v_target,
                      public.email_subtype_confidence(l.evidence_subtype), v_reason, 'EMAIL', v_fp, v_day, COALESCE(l.subject,''));
          SELECT * INTO s FROM public.work_item_stage_suggestions g WHERE g.id = v_sugg AND g.status = 'PENDING';
        END IF;
        IF s.id IS NULL THEN
          v_status := 'REVIEW'; v_codes := array_prepend('PROPUESTA_NO_VIGENTE', v_codes); v_sugg := NULL;
        ELSE
          v_status := 'PROPOSED'; v_sugg := s.id;
          INSERT INTO public.work_item_email_link_effects
            (link_id, work_item_id, user_id, organization_id, effect_type, target_table, target_id, label)
          VALUES (l.id, l.work_item_id, l.user_id, l.organization_id, 'STAGE_SUGGESTED',
                  'work_item_stage_suggestions', v_sugg, 'Sugirió etapa: ' || v_target)
          ON CONFLICT DO NOTHING;
        END IF;
      END IF;
    END IF;
  END IF;

  -- An official contradiction also withdraws the email proposal it contradicts.
  IF v_codes[1] = 'CONTRADICE_FUENTE_OFICIAL' AND d.suggestion_id IS NOT NULL THEN
    UPDATE public.work_item_stage_suggestions
       SET status = 'DISMISSED', dismiss_reason = 'CONTRADICHA_POR_FUENTE_OFICIAL', updated_at = now()
     WHERE id = d.suggestion_id AND status = 'PENDING' AND source_type = 'EMAIL';
  END IF;

  INSERT INTO public.stage_evidence_decisions AS t
    (work_item_id, link_id, user_id, organization_id, internet_message_id, evidence_subtype, email_date,
     from_stage, target_stage, status, reason_codes, corroboration, suggestion_id)
  VALUES (wi.id, l.id, l.user_id, l.organization_id, l.internet_message_id, l.evidence_subtype, v_day,
          wi.stage, v_target, v_status, v_codes, v_corr, COALESCE(v_sugg, d.suggestion_id))
  ON CONFLICT (link_id, evidence_subtype) DO UPDATE
    SET from_stage = EXCLUDED.from_stage, target_stage = EXCLUDED.target_stage, status = EXCLUDED.status,
        reason_codes = EXCLUDED.reason_codes, corroboration = EXCLUDED.corroboration,
        suggestion_id = EXCLUDED.suggestion_id, updated_at = now()
  RETURNING t.* INTO d;
  PERFORM public._stage_evidence_trace(d.id);

  RETURN jsonb_build_object('status', d.status, 'decision_id', d.id, 'target_stage', d.target_stage,
                            'reason_codes', to_jsonb(d.reason_codes), 'corroboration', d.corroboration,
                            'suggestion_id', CASE WHEN d.status = 'PROPOSED' THEN d.suggestion_id END);
END $function$;

-- ---------------------------------------------------------------- late official evidence
CREATE FUNCTION public.reconcile_stage_evidence(p_work_item_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE r record; n int := 0;
BEGIN
  -- Same lock as the email path, taken BEFORE looking for open decisions.
  PERFORM 1 FROM public.work_items WHERE id = p_work_item_id FOR NO KEY UPDATE;
  FOR r IN SELECT o.link_id FROM public.stage_evidence_decisions o
            WHERE o.work_item_id = p_work_item_id AND o.status IN ('PROPOSED','REVIEW') AND o.link_id IS NOT NULL
            ORDER BY o.email_date, o.created_at LOOP
    PERFORM public.evaluate_email_stage_evidence(r.link_id);
    n := n + 1;
  END LOOP;
  RETURN n;
END $function$;

CREATE FUNCTION public.trg_reconcile_stage_evidence()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
BEGIN
  IF TG_TABLE_NAME = 'work_item_publicaciones' THEN
    IF public.verified_providencia_fact(NEW, NEW.source_radicado) IS NULL THEN RETURN NULL; END IF;
  END IF;
  PERFORM public.reconcile_stage_evidence(NEW.work_item_id);
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Never lose provider evidence because a derived decision failed.
  RAISE WARNING '[TRIGGER_SAFE] % on % failed: % (SQLSTATE: %)', TG_NAME, TG_TABLE_NAME, SQLERRM, SQLSTATE;
  INSERT INTO public.trigger_error_log (trigger_name, table_name, error_message, sqlstate, work_item_id)
  VALUES (TG_NAME, TG_TABLE_NAME, SQLERRM, SQLSTATE, NEW.work_item_id);
  RETURN NULL;
END $function$;

-- zz: after trg_update_actuaciones_count, which already locks the matter.
CREATE TRIGGER trg_zz_reconcile_stage_evidence
  AFTER INSERT OR UPDATE OF description, act_date, source_radicado, is_archived ON public.work_item_acts
  FOR EACH ROW WHEN (NEW.source IN ('cpnu','samai') AND public.official_stage_fact(NEW.description) IS NOT NULL)
  EXECUTE FUNCTION public.trg_reconcile_stage_evidence();
CREATE TRIGGER trg_zz_reconcile_stage_evidence
  AFTER INSERT OR UPDATE OF pdf_storage_path, raw_data, source_radicado, fecha_providencia, fecha_fijacion, is_archived
  ON public.work_item_publicaciones
  FOR EACH ROW WHEN (NEW.source IN ('publicaciones','samai_estados') AND NEW.pdf_storage_path IS NOT NULL)
  EXECUTE FUNCTION public.trg_reconcile_stage_evidence();

-- A proposal may be closed elsewhere (lawyer, nightly hygiene, newer event).
-- The decision follows it, so an automatic dismissal becomes a review, not a loss.
CREATE FUNCTION public.trg_stage_suggestion_closed()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE r record; v_wf text; v_stage text; v_new text; v_code text;
BEGIN
  SELECT workflow_type::text, stage INTO v_wf, v_stage FROM public.work_items WHERE id = NEW.work_item_id;
  IF NEW.status = 'APPLIED' THEN v_new := 'RESOLVED'; v_code := 'PROPUESTA_APLICADA';
  ELSIF COALESCE(NEW.dismiss_reason,'') NOT IN ('SUPERADA_POR_EVENTO_POSTERIOR','REEMPLAZADA_POR_EVENTO_POSTERIOR',
                                               'EVIDENCIA_RECLASIFICADA','CONTRADICHA_POR_FUENTE_OFICIAL') THEN
    v_new := 'RESOLVED'; v_code := 'DESCARTADA_POR_USUARIO';
  ELSIF public.stage_catalog_position(v_wf, v_stage) >= public.stage_catalog_position(v_wf, NEW.suggested_stage) THEN
    v_new := 'REACHED'; v_code := 'ETAPA_POSTERIOR_REGISTRADA';
  ELSE v_new := 'REVIEW'; v_code := 'PROPUESTA_NO_VIGENTE'; END IF;
  FOR r IN UPDATE public.stage_evidence_decisions SET status = v_new, reason_codes = ARRAY[v_code], updated_at = now()
            WHERE suggestion_id = NEW.id AND status = 'PROPOSED' RETURNING id LOOP
    PERFORM public._stage_evidence_trace(r.id);
  END LOOP;
  RETURN NULL;
END $function$;
CREATE TRIGGER trg_zz_stage_suggestion_closed AFTER UPDATE OF status ON public.work_item_stage_suggestions
  FOR EACH ROW WHEN (OLD.status = 'PENDING' AND NEW.status IN ('APPLIED','DISMISSED'))
  EXECUTE FUNCTION public.trg_stage_suggestion_closed();

-- ---------------------------------------------------------------- entry points
CREATE OR REPLACE FUNCTION public.trg_email_link_effects()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.link_status = 'CONFIRMED' THEN
    -- Mail syncs rewrite these columns with identical values.
    PERFORM set_config('andromeda.email_link_rewrite', CASE WHEN TG_OP = 'UPDATE'
      AND ROW(OLD.link_status, OLD.evidence_type, OLD.evidence_subtype)
          IS NOT DISTINCT FROM ROW(NEW.link_status, NEW.evidence_type, NEW.evidence_subtype)
      THEN 'on' ELSE 'off' END, true);
    PERFORM public.apply_email_evidence_effects(NEW.id);
    PERFORM set_config('andromeda.email_link_rewrite', 'off', true);
  END IF;
  RETURN NEW;
END;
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
  v_judicial boolean; v_eval jsonb;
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

  -- ---- A1: stage. Provider primacy: email alone never moves a stage. For
  -- judicial workflows every mapped transition ends in a durable decision,
  -- with or without a coverage gap (evaluate_email_stage_evidence).
  v_judicial := wi.workflow_type::text NOT IN ('PETICION','GOV_PROCEDURE');
  IF v_judicial THEN
    BEGIN
      v_eval := public.evaluate_email_stage_evidence(l.id);
    EXCEPTION WHEN OTHERS THEN
      -- The link itself must survive; the gap stays visible in v_email_stage_omissions.
      v_eval := jsonb_build_object('error', SQLSTATE);
      INSERT INTO public.trigger_error_log (trigger_name, table_name, error_message, sqlstate, work_item_id)
      VALUES ('evaluate_email_stage_evidence', 'work_item_email_links', SQLERRM, SQLSTATE, l.work_item_id);
    END;
    v_sugg_id := (v_eval->>'suggestion_id')::uuid;
    v_created_stage := v_sugg_id IS NOT NULL;
  END IF;
  IF v_stage IS NOT NULL AND COALESCE(wi.stage,'') <> v_stage THEN
    IF v_judicial THEN
      -- A decision that already speaks for itself needs no second notice.
      IF NOT v_substantive AND COALESCE(v_eval->>'status','') NOT IN ('PROPOSED','REVIEW','APPLIED') THEN
        INSERT INTO public.work_item_email_link_effects
          (link_id, work_item_id, user_id, organization_id, effect_type, target_table, target_id, label)
        VALUES (l.id, l.work_item_id, l.user_id, l.organization_id, 'NOTICIA_INFORMATIVA', NULL, NULL,
                'Según correo del despacho, ' || public.email_subtype_label(l.evidence_subtype)
                  || '. Verifíquelo en el expediente.')
        ON CONFLICT DO NOTHING;
      END IF;
    ELSIF v_substantive THEN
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
                            'stage_suggestion_id', v_sugg_id, 'stage_created', v_created_stage,
                            'stage_evidence', v_eval);
END;
$function$;

-- ---------------------------------------------------------------- read-only audit
CREATE VIEW public.v_email_stage_omissions WITH (security_invoker = true) AS
SELECT l.id AS link_id, w.id AS work_item_id, w.owner_id, w.organization_id, w.radicado,
       w.workflow_type::text AS workflow_type, l.evidence_subtype, l.received_at, l.subject,
       w.stage AS current_stage, t.target_stage,
       CASE
         WHEN t.target_position IS NULL THEN 'SIN_ETAPA_EN_CATALOGO'
         WHEN t.current_position >= t.target_position THEN 'ETAPA_YA_ALCANZADA'
         WHEN EXISTS (SELECT 1 FROM public.work_item_email_link_effects e
                       WHERE e.link_id = l.id AND e.effect_type = 'STAGE_SUGGESTED') THEN 'TUVO_PROPUESTA'
         ELSE 'OMITIDO' END AS situacion
  FROM public.work_item_email_links l
  JOIN public.work_items w ON w.id = l.work_item_id
  CROSS JOIN LATERAL (
    SELECT public.stage_catalog_code(w.workflow_type::text, r.raw_stage) AS target_stage,
           public.stage_catalog_position(w.workflow_type::text, r.raw_stage) AS target_position,
           public.stage_catalog_position(w.workflow_type::text, w.stage) AS current_position, r.raw_stage
      FROM (SELECT public.email_subtype_stage(w.workflow_type::text, l.evidence_subtype, l.subject) AS raw_stage) r
  ) t
 WHERE l.link_status = 'CONFIRMED' AND l.direction = 'received' AND l.evidence_subtype IS NOT NULL
   AND t.raw_stage IS NOT NULL AND w.deleted_at IS NULL
   AND w.workflow_type::text NOT IN ('PETICION','GOV_PROCEDURE')
   AND NOT EXISTS (SELECT 1 FROM public.stage_evidence_decisions d WHERE d.link_id = l.id);
COMMENT ON VIEW public.v_email_stage_omissions IS
  'Read-only: confirmed court emails mapped to a stage that have no evidence decision (processed before 2026-12-30, or whose evaluation failed). OMITIDO rows need a lawyer; nothing replays them.';

-- ---------------------------------------------------------------- privileges
REVOKE ALL ON public.v_email_stage_omissions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.v_email_stage_omissions TO authenticated, service_role;
REVOKE EXECUTE ON FUNCTION
  public.stage_catalog_code(text,text), public.stage_catalog_position(text,text), public.official_stage_fact(text),
  public.verified_providencia_fact(public.work_item_publicaciones,text), public.stage_official_evidence(uuid),
  public._stage_evidence_trace(uuid), public.evaluate_email_stage_evidence(uuid), public.reconcile_stage_evidence(uuid),
  public.trg_reconcile_stage_evidence(), public.trg_stage_suggestion_closed(),
  public.apply_email_evidence_effects(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stage_catalog_code(text,text), public.stage_catalog_position(text,text)
  TO authenticated, service_role;
-- official_stage_fact runs in a trigger WHEN clause as the writing role; it is pure text matching.
GRANT EXECUTE ON FUNCTION public.official_stage_fact(text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.evaluate_email_stage_evidence(uuid), public.reconcile_stage_evidence(uuid),
  public.stage_official_evidence(uuid), public.apply_email_evidence_effects(uuid) TO service_role;
