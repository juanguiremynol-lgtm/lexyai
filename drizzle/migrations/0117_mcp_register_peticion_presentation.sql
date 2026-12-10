-- The owner releases the new write separately after reviewing the exact migration.
CREATE OR REPLACE FUNCTION public.mcp_register_peticion_presentation(
  p_work_item_id uuid,
  p_expected_client_id uuid,
  p_presented_on date,
  p_source text,
  p_support text,
  p_components text[],
  p_evidence_id uuid,
  p_evidence_sha256 text,
  p_email_link_id uuid,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_prior jsonb;
  v_item public.work_items%ROWTYPE;
  v_state public.peticion_work_item_state%ROWTYPE;
  v_components text[];
  v_digest text := lower(btrim(p_evidence_sha256));
  v_status jsonb;
  v_result jsonb;
  v_created boolean := false;
BEGIN
  SELECT array_agg(DISTINCT c ORDER BY c) INTO v_components FROM unnest(p_components) AS c;
  v_prior := public._mcp_begin('register_peticion_presentation', p_idempotency_key, jsonb_build_object(
    'work_item_id', p_work_item_id, 'client_id', p_expected_client_id, 'presented_on', p_presented_on,
    'source', p_source, 'support', p_support, 'components', v_components,
    'evidence_id', p_evidence_id, 'sha256', v_digest, 'email_link_id', p_email_link_id
  ));
  IF v_prior IS NOT NULL THEN RETURN v_prior; END IF;

  SELECT * INTO v_item FROM public.work_items WHERE id = p_work_item_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ASUNTO_NO_ENCONTRADO' USING ERRCODE = 'P0002'; END IF;
  PERFORM public._assert_owner_direct_write(v_item.owner_id, true);
  IF v_item.workflow_type::text <> 'PETICION' OR v_item.lifecycle_state::text <> 'ACTIVE'
     OR v_item.deleted_at IS NOT NULL OR p_expected_client_id IS NULL
     OR v_item.client_id IS DISTINCT FROM p_expected_client_id THEN
    RAISE EXCEPTION 'PETICION_EXISTENTE_NO_COTEJADA' USING ERRCODE = 'MCP22';
  END IF;
  IF p_presented_on IS NULL OR p_evidence_id IS NULL OR v_digest IS NULL OR v_digest !~ '^[0-9a-f]{64}$'
     OR NULLIF(btrim(p_support), '') IS NULL OR length(p_support) > 820
     OR v_components IS NULL OR array_position(v_components, NULL) IS NOT NULL
     OR NOT (v_components <@ ARRAY['DOCUMENTOS_INFORMACION','GENERAL_INTERVENCION','CONSULTA','ESPECIAL'])
     OR (p_source IS NULL OR p_source NOT IN ('USUARIO_DECLARADO','OUTLOOK','PLATAFORMA'))
     OR (p_source = 'OUTLOOK') IS DISTINCT FROM (p_email_link_id IS NOT NULL) THEN
    RAISE EXCEPTION 'SOPORTE_FECHA_Y_COMPONENTES_REQUERIDOS' USING ERRCODE = 'MCP22';
  END IF;

  SELECT * INTO v_state FROM public.peticion_work_item_state WHERE work_item_id = p_work_item_id FOR UPDATE;
  IF FOUND AND (v_state.anchor_source IS NOT NULL OR v_state.sent_at IS NOT NULL) THEN
    IF v_state.anchor_source IS DISTINCT FROM 'PRESENTACION_DOCUMENTADA'
       OR v_state.sent_at IS DISTINCT FROM p_presented_on
       OR NOT (v_components @> COALESCE(v_state.components, '{}'::text[])
           AND v_components <@ COALESCE(v_state.components, '{}'::text[])) THEN
      RAISE EXCEPTION 'PRESENTACION_YA_REGISTRADA_REQUIERE_REVISION' USING ERRCODE = 'MCP22';
    END IF;
  ELSE
    PERFORM public.peticion_register_presentation(p_work_item_id, p_presented_on, p_source,
      btrim(p_support) || ' | Recibo: ' || p_evidence_id::text || ' | SHA-256: ' || v_digest,
      v_components, NULL, NULL, true, p_email_link_id);
    v_created := true;
  END IF;

  v_status := public.peticion_status(p_work_item_id, NULL);
  v_result := jsonb_build_object(
    'ok', true, 'work_item_id', p_work_item_id, 'presented_on', p_presented_on,
    'presentation_registered', v_created, 'anchor_version', v_status->'anchor_version',
    'recepcion_acreditada', v_status->'recepcion_acreditada',
    'terms', COALESCE(v_status->'terms', '[]'::jsonb));
  RETURN public._mcp_finish('register_peticion_presentation', p_idempotency_key, v_result,
    'work_item', p_work_item_id, NULL, jsonb_build_object('evidence_id', p_evidence_id, 'sha256', v_digest)
      || v_result);
END $$;

REVOKE ALL ON FUNCTION public.mcp_register_peticion_presentation(uuid,uuid,date,text,text,text[],uuid,text,uuid,text)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.mcp_peticion_presentation_availability()
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT jsonb_build_object('execution_available', permitted, 'available', permitted AND public.mcp_write_allowed())
  FROM (SELECT has_function_privilege(current_user,
    'public.mcp_register_peticion_presentation(uuid,uuid,date,text,text,text[],uuid,text,uuid,text)', 'EXECUTE') AS permitted) AS p
$$;

REVOKE ALL ON FUNCTION public.mcp_peticion_presentation_availability() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mcp_peticion_presentation_availability() TO authenticated;
