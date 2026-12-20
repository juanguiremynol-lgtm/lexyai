-- Trusted observation of a sent Outlook message. Never accepts an email link or
-- hash supplied by the MCP caller as proof. The Edge verifier owns ingestion.
CREATE TABLE public.peticion_outlook_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  connection_id uuid REFERENCES public.user_email_connections(id) ON DELETE SET NULL,
  client_id uuid NOT NULL,
  message_id text NOT NULL CHECK (length(message_id) BETWEEN 1 AND 1024),
  internet_message_id text NOT NULL CHECK (length(internet_message_id) BETWEEN 1 AND 1024),
  sent_at timestamptz NOT NULL,
  recipients text[] NOT NULL,
  recipient_email text NOT NULL CHECK (recipient_email = lower(btrim(recipient_email)) AND recipient_email <> ''),
  sender text NOT NULL,
  subject text,
  has_attachments boolean NOT NULL DEFAULT false,
  web_link text,
  conversation_id text,
  authority_name text NOT NULL CHECK (length(btrim(authority_name)) BETWEEN 1 AND 300),
  document_ref text CHECK (length(document_ref) BETWEEN 1 AND 120),
  document_version integer CHECK (document_version > 0),
  windows_evidence_id uuid,
  windows_evidence_sha256 text CHECK (windows_evidence_sha256 ~ '^[0-9a-f]{64}$'),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Retain the consumed ID across the matter's lifecycle, including purge.
  work_item_id uuid,
  UNIQUE (user_id, internet_message_id),
  CHECK ((document_ref IS NULL) = (document_version IS NULL)),
  CHECK (recipient_email = ANY(recipients))
);

CREATE UNIQUE INDEX peticion_outlook_evidence_document_idx
  ON public.peticion_outlook_evidence (user_id, upper(document_ref), document_version, recipient_email)
  WHERE document_ref IS NOT NULL;
CREATE UNIQUE INDEX peticion_outlook_evidence_receipt_idx
  ON public.peticion_outlook_evidence (user_id, windows_evidence_id, recipient_email)
  WHERE windows_evidence_id IS NOT NULL;

ALTER TABLE public.peticion_outlook_evidence ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.peticion_outlook_evidence FROM PUBLIC, anon, authenticated, service_role;
-- Some managed environments add default grants to SQL console roles that
-- bypass RLS. Remove those grants from this proof ledger before enabling it.
DO $evidence_acl$
DECLARE v_role text;
BEGIN
  FOR v_role IN
    SELECT DISTINCT pg_get_userbyid(a.grantee)
    FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
    WHERE c.oid = 'public.peticion_outlook_evidence'::regclass
      AND a.grantee <> 0 AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('REVOKE ALL ON public.peticion_outlook_evidence FROM %I', v_role);
  END LOOP;
END $evidence_acl$;
GRANT SELECT, INSERT ON public.peticion_outlook_evidence TO service_role;

CREATE OR REPLACE FUNCTION public.mcp_create_peticion_v2(
  p_title text, p_client_id uuid, p_peticionario text, p_authority_name text, p_authority_reference text,
  p_presented boolean, p_presented_on date, p_channel text, p_source text, p_support text,
  p_components text[], p_idempotency_key text, p_outlook_evidence_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_prior jsonb;
  v_evidence public.peticion_outlook_evidence%ROWTYPE;
  v_item public.work_items%ROWTYPE;
  v_state public.peticion_work_item_state%ROWTYPE;
  v_created jsonb;
  v_status jsonb;
  v_result jsonb;
  v_match_count integer;
  v_id uuid;
  v_link_id uuid;
  v_components text[];
  v_outcome text;
  v_ref text := NULLIF(btrim(p_authority_reference), '');
BEGIN
  -- The installed RPC remains canonical for the existing non-Outlook contract,
  -- including the request hash of previously committed calls.
  IF NOT COALESCE(p_presented, false) OR p_source IS DISTINCT FROM 'OUTLOOK' THEN
    IF p_outlook_evidence_id IS NOT NULL THEN
      PERFORM public.mcp_assert_write();
      RAISE EXCEPTION 'EVIDENCIA_OUTLOOK_ORIGEN_INCOMPATIBLE' USING ERRCODE = 'MCP22';
    END IF;
    RETURN public.mcp_create_peticion(p_title, p_client_id, p_peticionario, p_authority_name,
      p_authority_reference, p_presented, p_presented_on, p_channel, p_source, p_support,
      p_components, p_idempotency_key);
  END IF;

  SELECT array_agg(DISTINCT c ORDER BY c) INTO v_components FROM unnest(p_components) AS c;
  v_prior := public._mcp_begin('create_peticion', p_idempotency_key, jsonb_build_object(
    't', p_title, 'c', p_client_id, 'p', p_peticionario, 'a', p_authority_name, 'r', v_ref,
    'pr', p_presented, 'd', p_presented_on, 'ch', p_channel, 's', p_source, 'sup', p_support,
    'comp', v_components, 'outlook_evidence_id', p_outlook_evidence_id));
  IF v_prior IS NOT NULL THEN RETURN v_prior; END IF;

  IF p_outlook_evidence_id IS NULL THEN
    RAISE EXCEPTION 'OUTLOOK_REQUIERE_EVIDENCIA_VERIFICADA' USING ERRCODE = 'MCP22';
  END IF;
  IF p_channel IS DISTINCT FROM 'EMAIL_OFICIAL' THEN
    RAISE EXCEPTION 'CANAL_INVALIDO' USING ERRCODE = 'MCP22';
  END IF;
  IF p_presented_on IS NULL OR p_presented_on < DATE '2000-01-01'
     OR p_presented_on > (now() AT TIME ZONE 'America/Bogota')::date THEN
    RAISE EXCEPTION 'FECHA_PRESENTACION_INVALIDA' USING ERRCODE = 'MCP22';
  END IF;
  IF NULLIF(btrim(p_support), '') IS NULL OR length(btrim(p_support)) > 900 THEN
    RAISE EXCEPTION 'SOPORTE_REQUERIDO' USING ERRCODE = 'MCP22';
  END IF;
  IF v_components IS NULL OR array_position(v_components, NULL) IS NOT NULL
     OR NOT (v_components <@ ARRAY['DOCUMENTOS_INFORMACION','GENERAL_INTERVENCION','CONSULTA','ESPECIAL']) THEN
    RAISE EXCEPTION 'COMPONENTES_INVALIDOS' USING ERRCODE = 'MCP22';
  END IF;
  IF length(v_ref) > 120 THEN
    RAISE EXCEPTION 'REFERENCIA_DEMASIADO_LARGA' USING ERRCODE = 'MCP22';
  END IF;

  -- The row lock also serializes different idempotency keys for the same message.
  SELECT * INTO v_evidence FROM public.peticion_outlook_evidence
   WHERE id = p_outlook_evidence_id AND user_id = auth.uid() FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'EVIDENCIA_OUTLOOK_NO_DISPONIBLE' USING ERRCODE = 'MCP04';
  END IF;
  IF v_evidence.client_id IS DISTINCT FROM p_client_id
     OR lower(normalize(btrim(v_evidence.authority_name))) IS DISTINCT FROM lower(normalize(btrim(p_authority_name))) THEN
    RAISE EXCEPTION 'EVIDENCIA_OUTLOOK_IDENTIDAD_INCOMPATIBLE' USING ERRCODE = 'MCP09';
  END IF;
  IF (v_evidence.sent_at AT TIME ZONE 'America/Bogota')::date IS DISTINCT FROM p_presented_on THEN
    RAISE EXCEPTION 'EVIDENCIA_OUTLOOK_FECHA_INCOMPATIBLE' USING ERRCODE = 'MCP22';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.clients
      WHERE id = p_client_id AND owner_id = auth.uid() AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'CLIENTE_NO_ENCONTRADO' USING ERRCODE = 'MCP04';
  END IF;
  IF v_evidence.work_item_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.user_email_connections
     WHERE id = v_evidence.connection_id AND user_id = auth.uid()
       AND provider = 'outlook' AND status = 'CONNECTED'
  ) THEN
    RAISE EXCEPTION 'EVIDENCIA_OUTLOOK_NO_DISPONIBLE' USING ERRCODE = 'MCP04';
  END IF;

  SELECT count(DISTINCT l.work_item_id), min(l.work_item_id::text)::uuid
    INTO v_match_count, v_id
    FROM public.work_item_email_links l
   WHERE l.user_id = auth.uid() AND l.link_status = 'CONFIRMED' AND l.direction = 'sent'
     AND (l.internet_message_id = v_evidence.internet_message_id
       OR (l.connection_id = v_evidence.connection_id AND l.message_id = v_evidence.message_id));
  IF v_match_count > 1 OR (v_id IS NOT NULL AND v_evidence.work_item_id IS NOT NULL
                           AND v_id <> v_evidence.work_item_id) THEN
    RAISE EXCEPTION 'EVIDENCIA_OUTLOOK_MULTIPLES_ASUNTOS' USING ERRCODE = 'MCP09';
  END IF;

  v_id := COALESCE(v_evidence.work_item_id, v_id);
  IF v_id IS NOT NULL THEN
    SELECT * INTO v_item FROM public.work_items WHERE id = v_id AND owner_id = auth.uid() FOR UPDATE;
    IF NOT FOUND OR v_item.lifecycle_state::text <> 'ACTIVE' OR v_item.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'PETICION_EXISTENTE_NO_ACTIVA' USING ERRCODE = 'MCP09';
    END IF;
    IF v_item.workflow_type::text <> 'PETICION' OR v_item.client_id IS DISTINCT FROM p_client_id
       OR lower(normalize(btrim(v_item.authority_name))) IS DISTINCT FROM lower(normalize(btrim(p_authority_name)))
       OR (v_item.authority_email IS NOT NULL AND lower(btrim(v_item.authority_email)) <> v_evidence.recipient_email) THEN
      RAISE EXCEPTION 'EVIDENCIA_OUTLOOK_IDENTIDAD_INCOMPATIBLE' USING ERRCODE = 'MCP09';
    END IF;

    SELECT * INTO v_state FROM public.peticion_work_item_state WHERE work_item_id = v_id FOR UPDATE;
    SELECT l.id INTO v_link_id FROM public.work_item_email_links l
     WHERE l.user_id = auth.uid() AND l.work_item_id = v_id AND l.link_status = 'CONFIRMED'
       AND l.direction = 'sent' AND (l.internet_message_id = v_evidence.internet_message_id
       OR (l.connection_id = v_evidence.connection_id AND l.message_id = v_evidence.message_id))
     ORDER BY COALESCE(l.id = v_state.presentation_email_link_id, false) DESC, l.created_at, l.id
     LIMIT 1;

    IF v_link_id IS NULL THEN
      RAISE EXCEPTION 'PRESENTACION_YA_REGISTRADA_REQUIERE_REVISION' USING ERRCODE = 'MCP09';
    END IF;
    IF v_state.sent_at IS NOT NULL OR v_state.anchor_source IS NOT NULL THEN
      IF v_state.sent_at IS DISTINCT FROM p_presented_on OR v_state.presentation_source IS DISTINCT FROM 'OUTLOOK'
         OR v_state.presentation_email_link_id IS DISTINCT FROM v_link_id
         OR NOT (v_components @> v_state.components AND v_components <@ v_state.components) THEN
        RAISE EXCEPTION 'PRESENTACION_YA_REGISTRADA_REQUIERE_REVISION' USING ERRCODE = 'MCP09';
      END IF;
      v_outcome := 'ALREADY_EXISTS';
    ELSE
      v_outcome := 'RECONCILED';
    END IF;
    IF v_ref IS NOT NULL AND v_state.authority_radicado IS NOT NULL AND v_ref <> v_state.authority_radicado THEN
      RAISE EXCEPTION 'EVIDENCIA_OUTLOOK_IDENTIDAD_INCOMPATIBLE' USING ERRCODE = 'MCP09';
    END IF;
  ELSE
    v_created := public.mcp_create_work_item('PETICION', NULL, NULL, p_title, p_client_id, p_peticionario,
      p_authority_name, p_authority_name, NULL, 'peticion-outlook:' || v_evidence.id::text);
    v_id := (v_created->'work_item'->>'id')::uuid;
    IF v_id IS NULL THEN RAISE EXCEPTION 'CREACION_FALLIDA' USING ERRCODE = 'P0001'; END IF;
    SELECT * INTO STRICT v_item FROM public.work_items WHERE id = v_id;
    UPDATE public.work_items SET authority_email = v_evidence.recipient_email WHERE id = v_id;
    INSERT INTO public.work_item_email_links
      (user_id, organization_id, work_item_id, connection_id, message_id, internet_message_id,
       conversation_id, direction, subject, sender, recipients, received_at, has_attachments, web_link,
       matched_by, matched_value, confidence, evidence_type, link_status, low_content,
       ai_classified, ai_classified_at, evidence_meta)
    VALUES
      (v_item.owner_id, v_item.organization_id, v_id, v_evidence.connection_id, v_evidence.message_id,
       v_evidence.internet_message_id, v_evidence.conversation_id, 'sent', v_evidence.subject, v_evidence.sender,
       v_evidence.recipients, v_evidence.sent_at, v_evidence.has_attachments, v_evidence.web_link,
       'MANUAL', 'presentación cotejada en Outlook', 1, 'OTRO', 'CONFIRMED', false, false, now(),
       jsonb_build_object('admin_class','ENVIO','legal_anchor',false,
         'provenance', jsonb_build_object('source','OUTLOOK_SENT_ITEMS','verified_evidence_id',v_evidence.id)))
    RETURNING id INTO v_link_id;
    v_outcome := 'CREATED';
  END IF;

  IF v_outcome <> 'ALREADY_EXISTS' THEN
    INSERT INTO public.peticion_events
      (work_item_id, organization_id, owner_id, event_code, event_date, source, notes, metadata, created_by)
    SELECT v_id, v_item.organization_id, v_item.owner_id, 'EMAIL_ENVIO_OBSERVADO', p_presented_on, 'EMAIL_EVIDENCE',
      'Envío cotejado en Elementos enviados de Outlook.',
      jsonb_build_object('message_key', v_evidence.internet_message_id, 'link_id', v_link_id,
        'verified_evidence_id', v_evidence.id, 'admin_class', 'ENVIO', 'direction', 'sent', 'legal_anchor', false),
      auth.uid()
    WHERE NOT EXISTS (SELECT 1 FROM public.peticion_events e WHERE e.work_item_id = v_id
      AND e.source = 'EMAIL_EVIDENCE' AND e.metadata->>'message_key' = v_evidence.internet_message_id);
    PERFORM public.peticion_register_presentation(v_id, p_presented_on, 'OUTLOOK', btrim(p_support),
      v_components, NULL, NULL, true, v_link_id);
    UPDATE public.peticion_work_item_state SET authority_radicado = COALESCE(v_ref, authority_radicado)
     WHERE work_item_id = v_id;
  END IF;
  UPDATE public.peticion_outlook_evidence SET work_item_id = v_id WHERE id = v_evidence.id AND work_item_id IS NULL;
  v_status := public.peticion_status(v_id, NULL);
  v_result := jsonb_build_object('ok', true, 'outcome', v_outcome, 'work_item_id', v_id,
    'work_item', public._mcp_wi_snapshot(v_id), 'created_at', v_item.created_at,
    'creada', v_outcome = 'CREATED', 'presentacion_registrada', true,
    'recepcion_acreditada', v_status->'recepcion_acreditada', 'admitida', false,
    'presented_on', p_presented_on, 'presented_at', v_evidence.sent_at, 'source', 'OUTLOOK',
    'channel', p_channel, 'status', v_status->>'status', 'email_link_id', v_link_id,
    'evidence_id', v_evidence.id, 'deadlines', COALESCE(v_status->'terms','[]'::jsonb),
    'monitoring_route', v_status->>'monitoring_route',
    'alert_state', jsonb_build_object('active', COALESCE(v_status->'alerts_active','[]'::jsonb),
      'producer', 'Revisión diaria de peticiones'));
  RETURN public._mcp_finish('create_peticion', p_idempotency_key, v_result, 'work_item', v_id, NULL,
    jsonb_build_object('outcome', v_outcome, 'evidence_id', v_evidence.id, 'email_link_id', v_link_id));
END $$;

REVOKE ALL ON FUNCTION public.mcp_create_peticion_v2(text,uuid,text,text,text,boolean,date,text,text,text,text[],text,uuid)
  FROM PUBLIC, anon, authenticated;
DO $mutation_acl$
DECLARE
  v_signature regprocedure := 'public.mcp_create_peticion_v2(text,uuid,text,text,text,boolean,date,text,text,text,text[],text,uuid)';
  v_role text;
BEGIN
  FOR v_role IN
    SELECT DISTINCT pg_get_userbyid(a.grantee) FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
    WHERE p.oid = v_signature AND a.grantee <> 0 AND a.grantee <> p.proowner
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', v_signature, v_role);
  END LOOP;
END $mutation_acl$;

CREATE OR REPLACE FUNCTION public.mcp_create_peticion_v2_availability()
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT jsonb_build_object('execution_available', permitted, 'available', permitted AND public.mcp_write_allowed())
  FROM (SELECT has_function_privilege(current_user,
    'public.mcp_create_peticion_v2(text,uuid,text,text,text,boolean,date,text,text,text,text[],text,uuid)', 'EXECUTE') AS permitted) AS p
$$;

REVOKE ALL ON FUNCTION public.mcp_create_peticion_v2_availability() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mcp_create_peticion_v2_availability() TO authenticated;

NOTIFY pgrst, 'reload schema';
