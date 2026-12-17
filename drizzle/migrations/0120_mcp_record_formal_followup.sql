-- Receipts are append-only. A formal event is evidence, not a deadline anchor.
CREATE TABLE public.formal_followups (
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  tracking_key text NOT NULL,
  work_item_id uuid NOT NULL REFERENCES public.work_items(id) ON DELETE CASCADE,
  authority text NOT NULL,
  task_id uuid REFERENCES public.work_item_tasks(id) ON DELETE SET NULL,
  PRIMARY KEY (owner_id, tracking_key)
);

CREATE TABLE public.formal_followup_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL,
  tracking_key text NOT NULL,
  authority text NOT NULL,
  kind text NOT NULL,
  source_id text NOT NULL,
  occurred_at timestamptz NOT NULL,
  evidence jsonb NOT NULL,
  FOREIGN KEY (owner_id, tracking_key) REFERENCES public.formal_followups(owner_id, tracking_key) ON DELETE CASCADE,
  UNIQUE (owner_id, authority, kind, source_id)
);

ALTER TABLE public.formal_followups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.formal_followup_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.formal_followups, public.formal_followup_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.formal_followups, public.formal_followup_events TO authenticated;
CREATE POLICY own_formal_followups ON public.formal_followups FOR SELECT TO authenticated
  USING (owner_id = auth.uid() AND EXISTS (SELECT 1 FROM public.work_items WHERE id = work_item_id));
CREATE POLICY own_formal_followup_events ON public.formal_followup_events FOR SELECT TO authenticated
  USING (owner_id = auth.uid() AND EXISTS (
    SELECT 1 FROM public.formal_followups AS f
    WHERE f.owner_id = formal_followup_events.owner_id AND f.tracking_key = formal_followup_events.tracking_key));

CREATE OR REPLACE FUNCTION public.mcp_record_formal_followup(
  p_work_item_id uuid, p_tracking_key text, p_authority text, p_event jsonb, p_idempotency_key text
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_item public.work_items%ROWTYPE;
  v_followup public.formal_followups%ROWTYPE;
  v_existing public.formal_followup_events%ROWTYPE;
  v_kind text := p_event->>'clase';
  v_source text := p_event->>'origen_id';
  v_at timestamptz;
  v_task uuid;
  v_event uuid;
  v_prior jsonb;
  v_result jsonb;
BEGIN
  v_prior := public._mcp_begin('record_formal_followup', p_idempotency_key, jsonb_build_object(
    'work_item_id', p_work_item_id, 'tracking_key', p_tracking_key, 'authority', p_authority, 'event', p_event));
  IF v_prior IS NOT NULL THEN RETURN v_prior; END IF;

  IF p_tracking_key IS NULL OR p_tracking_key !~ '^sgc-[0-9a-f]{64}$'
     OR NULLIF(btrim(p_authority), '') IS NULL OR length(p_authority) > 320
     OR jsonb_typeof(p_event) IS DISTINCT FROM 'object' OR octet_length(p_event::text) > 45000
     OR v_kind IS NULL OR v_kind NOT IN ('ENVIO','PRESENTACION','ACUSE','REPARTO','REBOTE','TRASLADO','RESPUESTA')
     OR NULLIF(btrim(v_source), '') IS NULL OR length(v_source) > 1024
     OR NULLIF(btrim(p_event->>'evidence_ref'), '') IS NULL
     OR COALESCE(p_event->>'fecha', '') !~ 'T.*(Z|[+-][0-9]{2}:[0-9]{2})$' THEN
    RAISE EXCEPTION 'EVIDENCIA_FORMAL_INCOMPLETA' USING ERRCODE = 'MCP22';
  END IF;
  v_at := (p_event->>'fecha')::timestamptz;

  SELECT * INTO v_item FROM public.work_items WHERE id = p_work_item_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ASUNTO_NO_ENCONTRADO' USING ERRCODE = 'P0002'; END IF;
  PERFORM public._assert_owner_direct_write(v_item.owner_id, true);
  IF v_item.lifecycle_state::text <> 'ACTIVE' OR v_item.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'ASUNTO_INACTIVO' USING ERRCODE = 'MCP22';
  END IF;

  INSERT INTO public.formal_followups (owner_id, tracking_key, work_item_id, authority)
  VALUES (v_item.owner_id, p_tracking_key, p_work_item_id, p_authority)
  ON CONFLICT (owner_id, tracking_key) DO NOTHING;
  SELECT * INTO STRICT v_followup FROM public.formal_followups
    WHERE owner_id = v_item.owner_id AND tracking_key = p_tracking_key FOR UPDATE;
  IF v_followup.work_item_id IS DISTINCT FROM p_work_item_id OR v_followup.authority IS DISTINCT FROM p_authority THEN
    RAISE EXCEPTION 'SEGUIMIENTO_CON_OTRA_IDENTIDAD' USING ERRCODE = 'MCP22';
  END IF;

  INSERT INTO public.formal_followup_events (owner_id, tracking_key, authority, kind, source_id, occurred_at, evidence)
  VALUES (v_item.owner_id, p_tracking_key, p_authority, v_kind, v_source, v_at, p_event)
  ON CONFLICT (owner_id, authority, kind, source_id) DO NOTHING RETURNING id INTO v_event;
  IF v_event IS NULL THEN
    SELECT * INTO STRICT v_existing FROM public.formal_followup_events
      WHERE owner_id = v_item.owner_id AND authority = p_authority AND kind = v_kind AND source_id = v_source;
    IF v_existing.tracking_key IS DISTINCT FROM p_tracking_key OR v_existing.evidence IS DISTINCT FROM p_event THEN
      RAISE EXCEPTION 'EVENTO_FORMAL_CON_EVIDENCIA_DISTINTA' USING ERRCODE = 'MCP22';
    END IF;
    v_event := v_existing.id;
  END IF;

  v_task := v_followup.task_id;
  IF v_task IS NULL THEN
    INSERT INTO public.work_item_tasks (owner_id, organization_id, work_item_id, title, description, priority, status)
    VALUES (v_item.owner_id, v_item.organization_id, p_work_item_id, 'Seguimiento preventivo de actuación formal',
      'Dirección Jurídica. Cotejar recepción, reparto y hecho inicial del plazo. Autoridad: ' || p_authority ||
      '. Evidencia: ' || left(p_event->>'evidence_ref', 1600) || '. Referencia Windows: ' || p_tracking_key,
      'ALTA', 'PENDIENTE')
    RETURNING id INTO v_task;
    UPDATE public.formal_followups SET task_id = v_task
      WHERE owner_id = v_item.owner_id AND tracking_key = p_tracking_key;
  END IF;
  IF v_kind = 'REBOTE' THEN
    UPDATE public.work_item_tasks
      SET title = 'Revisar rebote acreditado de actuación formal', priority = 'ALTA', status = 'PENDIENTE',
          completed_at = NULL, completed_by = NULL, updated_at = now()
      WHERE id = v_task;
  END IF;

  v_result := jsonb_build_object('work_item_id', p_work_item_id, 'event_id', v_event,
    'task_id', v_task, 'tracking_key', p_tracking_key);
  RETURN public._mcp_finish('record_formal_followup', p_idempotency_key, v_result,
    'work_item', p_work_item_id, NULL, v_result);
END $$;

REVOKE ALL ON FUNCTION public.mcp_record_formal_followup(uuid,text,text,jsonb,text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.mcp_formal_followup_availability()
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT jsonb_build_object('execution_available', permitted, 'available', permitted AND public.mcp_write_allowed())
  FROM (SELECT has_function_privilege(current_user,
    'public.mcp_record_formal_followup(uuid,text,text,jsonb,text)', 'EXECUTE') AS permitted) AS p
$$;
REVOKE ALL ON FUNCTION public.mcp_formal_followup_availability() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mcp_formal_followup_availability() TO authenticated;

CREATE OR REPLACE FUNCTION public.mcp_read_formal_followup(p_work_item_id uuid, p_tracking_key text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT jsonb_build_object(
    'work_item_id', f.work_item_id, 'tracking_key', f.tracking_key, 'task_id', f.task_id,
    'authority', f.authority, 'event_ids', COALESCE((
      SELECT jsonb_agg(e.id ORDER BY e.occurred_at, e.id)
      FROM public.formal_followup_events AS e
      WHERE e.owner_id = f.owner_id AND e.tracking_key = f.tracking_key
    ), '[]'::jsonb))
  FROM public.formal_followups AS f
  WHERE f.owner_id = auth.uid() AND f.work_item_id = p_work_item_id AND f.tracking_key = p_tracking_key
$$;
REVOKE ALL ON FUNCTION public.mcp_read_formal_followup(uuid,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mcp_read_formal_followup(uuid,text) TO authenticated;
