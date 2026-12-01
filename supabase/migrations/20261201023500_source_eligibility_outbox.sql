-- Wake the existing lifecycle bridge on source eligibility changes. The bridge
-- reads global eligibility after commit and transports the actual lifecycle in
-- both state fields. An enrollment change is not a lifecycle transition.
-- The existing AFTER INSERT trigger kick_existing_lifecycle_broadcaster wakes
-- the canonical authenticated job at transaction commit; never send twice.
CREATE OR REPLACE FUNCTION public.enqueue_source_eligibility_refresh(_matter public.work_items)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public
AS $$
DECLARE
  tx_key text:=pg_current_xact_id()::text;
  occurred timestamptz:=clock_timestamp();
BEGIN
  IF _matter.id IS NULL OR _matter.radicado IS NULL OR _matter.radicado !~ '^[0-9]{23}$'
     OR _matter.workflow_type::text NOT IN ('CGP','EJECUTIVO','CPACA','LABORAL','PENAL_906','TUTELA')
     OR _matter.lifecycle_state::text NOT IN ('ACTIVE','CLOSED','ARCHIVED','DELETED') THEN RETURN; END IF;
  -- Coalesce only this transaction, this case key and this matter. A pending
  -- row from another transaction may already be in flight and cannot stand in
  -- for an update committed later. Global ANY is computed by the consumer.
  IF EXISTS (SELECT FROM public.gcp_lifecycle_outbox o WHERE o.work_item_id=_matter.id
    AND o.radicado=_matter.radicado AND o.reason='GLOBAL_PROVIDER_ELIGIBILITY_CHANGED'
    AND o.metadata->>'eligibility_tx'=tx_key) THEN RETURN; END IF;
  LOOP
    INSERT INTO public.gcp_lifecycle_outbox(work_item_id,radicado,workflow_type,prev_state,new_state,
      reason,actor,metadata,occurred_at)
    VALUES(_matter.id,_matter.radicado,_matter.workflow_type::text,_matter.lifecycle_state,_matter.lifecycle_state,
      'GLOBAL_PROVIDER_ELIGIBILITY_CHANGED','SYSTEM',jsonb_build_object('eligibility_tx',tx_key,'source_only',true),occurred)
    ON CONFLICT(work_item_id,occurred_at) DO NOTHING;
    EXIT WHEN FOUND;
    occurred:=occurred+interval '1 microsecond';
  END LOOP;
END
$$;

CREATE OR REPLACE FUNCTION public.queue_work_item_eligibility_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public
AS $$
BEGIN
  IF OLD.radicado IS DISTINCT FROM NEW.radicado THEN
    PERFORM public.enqueue_source_eligibility_refresh(OLD);
    PERFORM public.enqueue_source_eligibility_refresh(NEW);
  ELSIF OLD.lifecycle_state IS NOT DISTINCT FROM NEW.lifecycle_state
    AND ((OLD.monitoring_enabled IS TRUE AND OLD.scraping_enabled IS TRUE AND OLD.deleted_at IS NULL)
       IS DISTINCT FROM (NEW.monitoring_enabled IS TRUE AND NEW.scraping_enabled IS TRUE AND NEW.deleted_at IS NULL))
    THEN PERFORM public.enqueue_source_eligibility_refresh(NEW);
  END IF;
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION public.queue_enrollment_eligibility_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public
AS $$
DECLARE
  prior_item uuid;
  new_item uuid;
  old_provider text;
  new_provider text;
  matter public.work_items;
BEGIN
  IF TG_OP<>'INSERT' THEN
    IF OLD.enabled IS TRUE AND OLD.provider_key IN ('cpnu','publicaciones','samai','samai_estados') THEN
      prior_item:=OLD.work_item_id; old_provider:=OLD.provider_key;
    END IF;
  END IF;
  IF TG_OP<>'DELETE' THEN
    IF NEW.enabled IS TRUE AND NEW.provider_key IN ('cpnu','publicaciones','samai','samai_estados') THEN
      new_item:=NEW.work_item_id; new_provider:=NEW.provider_key;
    END IF;
  END IF;
  IF (prior_item,old_provider) IS NOT DISTINCT FROM (new_item,new_provider) THEN RETURN NULL; END IF;
  -- Never suppress based on another organization's current flags, or on the
  -- current local scraping gate. A concurrent transaction can change either.
  FOR matter IN SELECT w.* FROM public.work_items w WHERE w.id IN (prior_item,new_item) ORDER BY w.id LOOP
    PERFORM public.enqueue_source_eligibility_refresh(matter);
  END LOOP;
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION public.enqueue_source_eligibility_refresh(public.work_items),
  public.queue_work_item_eligibility_change(), public.queue_enrollment_eligibility_change()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_source_eligibility_work_item ON public.work_items;
CREATE TRIGGER trg_source_eligibility_work_item AFTER UPDATE OF scraping_enabled,monitoring_enabled,deleted_at,radicado
  ON public.work_items FOR EACH ROW EXECUTE FUNCTION public.queue_work_item_eligibility_change();
DROP TRIGGER IF EXISTS trg_source_eligibility_enrollment ON public.work_item_provider_enrollment;
CREATE TRIGGER trg_source_eligibility_enrollment AFTER INSERT OR DELETE OR UPDATE OF work_item_id,provider_key,enabled
  ON public.work_item_provider_enrollment FOR EACH ROW EXECUTE FUNCTION public.queue_enrollment_eligibility_change();
