-- Restore the prior read projection and retain recorded classifications.

CREATE OR REPLACE FUNCTION public.peticion_status(p_work_item_id uuid, p_today date DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_today date := COALESCE(p_today, (now() AT TIME ZONE 'America/Bogota')::date);
  v_wi record; v_s record; v_comps jsonb; v_alerts jsonb; v_overall text;
BEGIN
  SELECT id, workflow_type::text AS wf, created_at, lifecycle_state::text AS lc, deleted_at
    INTO v_wi FROM public.work_items WHERE id = p_work_item_id;
  IF NOT FOUND OR v_wi.wf <> 'PETICION' THEN RETURN NULL; END IF;
  SELECT * INTO v_s FROM public.peticion_work_item_state WHERE work_item_id = p_work_item_id;

  SELECT COALESCE(jsonb_agg(x ORDER BY x->>'component'), '[]'::jsonb) INTO v_comps FROM (
    SELECT jsonb_build_object(
      'deadline_id', d.id,
      'component', d.calculation_meta->>'component',
      'label', public.peticion_component_label(d.calculation_meta->>'component'),
      'days', d.business_days_count,
      'first_business_day', CASE WHEN d.trigger_date IS NOT NULL
          THEN public.add_business_days_sql(COALESCE((d.calculation_meta->>'anchor_date')::date, d.trigger_date), 1, 'ADMINISTRATIVO'::public.term_class) END,
      'expected_due_date', d.deadline_date,
      'next_tutela_review_date', CASE WHEN d.deadline_date IS NOT NULL
          THEN public.add_business_days_sql(d.deadline_date, 1, 'ADMINISTRATIVO'::public.term_class) END,
      'business_days_left', CASE WHEN d.deadline_date IS NOT NULL AND v_today <= d.deadline_date
          THEN public._peticion_admin_days_left(v_today, d.deadline_date) END,
      'status', CASE
          WHEN d.status = 'MET' THEN 'ANSWERED'
          WHEN d.deadline_date IS NULL THEN 'REQUIERE_REVISION_TERMINO'
          WHEN v_today > d.deadline_date THEN 'OVERDUE'
          ELSE 'ACTIVE' END,
      'due_kind', CASE
          WHEN d.supersedes_deadline_id IS NOT NULL AND d.trigger_event ILIKE '%PRORROGA%' THEN 'EFECTIVO_POR_PRORROGA_REVISADA'
          WHEN d.anchor_source = 'PRESENTACION_DOCUMENTADA' THEN 'PROVISIONAL_OPERATIVO_DESDE_PRESENTACION'
          ELSE 'EFECTIVO' END,
      'legal_basis', public.peticion_component_basis(d.calculation_meta->>'component'),
      'attribution', 'AUTORIDAD_ADMINISTRATIVA',
      'obligation_note', 'Plazo de respuesta a cargo de la autoridad; al abogado le corresponde evaluar tutela o actuación procedente si vence sin respuesta de fondo.',
      'alert_expected', CASE
          WHEN d.status = 'MET' OR d.deadline_date IS NULL THEN NULL
          WHEN v_today >= public.add_business_days_sql(d.deadline_date, 1, 'ADMINISTRATIVO'::public.term_class) THEN 'PETICION_OVERDUE'
          WHEN v_today <= d.deadline_date AND public._peticion_admin_days_left(v_today, d.deadline_date) <= 3 THEN 'PETICION_DEADLINE'
          END
    ) AS x
    FROM public.work_item_deadlines d
    WHERE d.work_item_id = p_work_item_id
      AND d.deadline_type LIKE 'RESPUESTA_PETICION_%'
      AND d.status IN ('PENDING','REQUIERE_REVISION_MANUAL','PENDING_REVIEW','MET')
      AND COALESCE(d.deadline_status,'VIGENTE') NOT IN ('SUPERSEDED_BY_EXTENSION','SUPERSEDED_BY_REANCHOR')
  ) q;

  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', a.id, 'alert_type', a.alert_type, 'severity', a.severity,
           'status', a.status, 'title', a.title, 'deadline_id', a.payload->>'deadline_id', 'fired_at', a.fired_at)
           ORDER BY a.fired_at DESC), '[]'::jsonb)
    INTO v_alerts FROM public.alert_instances a
   WHERE a.entity_id = p_work_item_id AND a.alert_type IN ('PETICION_DEADLINE','PETICION_OVERDUE')
     AND a.status NOT IN ('RESOLVED','CANCELLED','DISMISSED','SUPERSEDED');

  v_overall := CASE
    WHEN v_s.sent_at IS NULL THEN 'FALTA_FECHA_PRESENTACION'
    WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(v_comps) c WHERE c->>'status' = 'OVERDUE') THEN 'OVERDUE'
    WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(v_comps) c WHERE c->>'status' = 'ACTIVE') THEN 'ACTIVE'
    WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(v_comps) c WHERE c->>'status' = 'REQUIERE_REVISION_TERMINO') THEN 'PENDING_EVIDENCE'
    WHEN jsonb_array_length(v_comps) > 0 THEN 'ANSWERED'
    ELSE 'PENDING_EVIDENCE' END;

  RETURN jsonb_build_object(
    'evaluated_on', v_today, 'timezone', 'America/Bogota',
    'fecha_creacion_ficha', v_wi.created_at,
    'fecha_presentacion', v_s.sent_at,
    'fuente_fecha', v_s.presentation_source,
    'soporte', v_s.presentation_support,
    'anchor_source', v_s.anchor_source,
    'anchor_version', v_s.anchor_version,
    'components', COALESCE(to_jsonb(v_s.components), '[]'::jsonb),
    'referencia_autoridad', v_s.authority_radicado,
    'recepcion_acreditada', v_s.authority_received_at IS NOT NULL,
    'status', v_overall,
    'terms', v_comps,
    'alerts_active', v_alerts,
    'monitoring_route', 'ADMINISTRATIVO: correo Outlook vinculado + revisión diaria de términos; sin consulta judicial automática',
    'falta', CASE WHEN v_s.sent_at IS NULL THEN jsonb_build_object('code','FALTA_FECHA_PRESENTACION',
      'como_completar', 'Registrar la fecha de presentación en la ficha de la petición (app) o crearla con fecha desde el asistente. Nunca se usa la fecha de creación de la ficha.') END,
    'silencio_positivo', 'Nunca se aplica automáticamente desde el mero envío; requiere revisión humana.'
  );
END $$;
REVOKE ALL ON FUNCTION public.peticion_status(uuid, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.peticion_status(uuid, date) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
