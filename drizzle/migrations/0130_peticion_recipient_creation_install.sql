-- Classify only new matters. The presentation, deadline and alert routines stay in place.
CREATE FUNCTION public._peticion_initial_recipient(p_recipient_type text)
RETURNS text LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $$
BEGIN
  CASE p_recipient_type
    WHEN 'ENTIDAD_PRIVADA' THEN RETURN 'PARTICULAR';
    WHEN 'AUTORIDAD_ADMINISTRATIVA' THEN RETURN 'AUTORIDAD';
    ELSE RAISE EXCEPTION 'TIPO_DESTINATARIO_INVALIDO' USING ERRCODE = 'MCP22';
  END CASE;
END $$;

REVOKE ALL ON FUNCTION public._peticion_initial_recipient(text) FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public._peticion_classify_on_insert()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM public.peticion_set_recipient_type(NEW.id, public._peticion_initial_recipient(
    NEW.source_payload->>'peticion_recipient_type_at_creation'));
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION public._peticion_classify_on_insert() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_peticion_classify_on_insert
AFTER INSERT ON public.work_items
FOR EACH ROW
WHEN (NEW.workflow_type = 'PETICION' AND NEW.source_payload ? 'peticion_recipient_type_at_creation')
EXECUTE FUNCTION public._peticion_classify_on_insert();

CREATE FUNCTION public.mcp_create_peticion_v3(
  p_title text, p_client_id uuid, p_peticionario text, p_authority_name text, p_authority_reference text,
  p_presented boolean, p_presented_on date, p_channel text, p_source text, p_support text,
  p_components text[], p_idempotency_key text, p_outlook_evidence_id uuid, p_recipient_type text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  v_prior jsonb;
  v_result jsonb;
  v_status jsonb;
  v_work_item_id uuid;
  v_recipient text;
  v_components text[] := p_components;
BEGIN
  IF p_presented AND p_source = 'OUTLOOK' THEN
    SELECT array_agg(DISTINCT c ORDER BY c) INTO v_components FROM unnest(p_components) AS c;
  END IF;
  v_prior := public._mcp_begin('create_peticion_with_recipient', p_idempotency_key, jsonb_build_array(
    p_title, p_client_id, p_peticionario, p_authority_name, NULLIF(btrim(p_authority_reference), ''),
    p_presented, p_presented_on, p_channel, p_source, p_support, v_components,
    p_outlook_evidence_id, p_recipient_type));
  IF v_prior IS NOT NULL THEN RETURN v_prior; END IF;
  v_recipient := public._peticion_initial_recipient(p_recipient_type);
  IF NULLIF(btrim(p_authority_name), '') IS NULL THEN
    RAISE EXCEPTION 'DESTINATARIO_REQUERIDO' USING ERRCODE = 'MCP22';
  END IF;

  v_result := public.mcp_create_peticion_v2(p_title, p_client_id, p_peticionario, p_authority_name,
    p_authority_reference, p_presented, p_presented_on, p_channel, p_source, p_support,
    p_components, p_idempotency_key, p_outlook_evidence_id);
  v_work_item_id := (v_result->>'work_item_id')::uuid;
  IF (v_result->>'creada')::boolean AND NOT COALESCE((v_result->>'replayed')::boolean, false) THEN
    PERFORM public.peticion_set_recipient_type(v_work_item_id, v_recipient);
  ELSIF (v_result->>'replayed')::boolean THEN
    v_result := v_result || jsonb_build_object('creada', false, 'outcome', 'RECONCILED');
  END IF;

  v_status := public.peticion_status(v_work_item_id, NULL);
  v_result := v_result || jsonb_build_object(
    'recipient_type', v_status->'recipient_type',
    'recipient_attribution', CASE v_status->>'recipient_type'
      WHEN 'PARTICULAR' THEN 'ENTIDAD_PRIVADA'
      WHEN 'AUTORIDAD' THEN 'AUTORIDAD_ADMINISTRATIVA' END,
    'deadlines', COALESCE(v_status->'terms', '[]'::jsonb));
  RETURN public._mcp_finish('create_peticion_with_recipient', p_idempotency_key, v_result,
    'work_item', v_work_item_id, NULL, jsonb_build_object(
      'recipient_type', v_status->'recipient_type', 'creada', v_result->'creada'));
END $$;

REVOKE ALL ON FUNCTION public.mcp_create_peticion_v3(text,uuid,text,text,text,boolean,date,text,text,text,text[],text,uuid,text)
  FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.mcp_create_peticion_v3_availability()
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object(
    'execution_available', p.permitted,
    'available', p.permitted AND public.mcp_access_level() IN ('first_party', 'manage'))
  FROM (SELECT has_function_privilege(current_user,
    'public.mcp_create_peticion_v3(text,uuid,text,text,text,boolean,date,text,text,text,text[],text,uuid,text)',
    'EXECUTE') AS permitted) p
$$;

REVOKE ALL ON FUNCTION public.mcp_create_peticion_v3_availability() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mcp_create_peticion_v3_availability() TO authenticated;
